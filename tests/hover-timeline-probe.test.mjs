import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  THRESHOLDS,
  REQUIRED_SCENARIOS,
  lastMark,
  recoveryMs,
  longestDimPlateau,
  downsample,
  maxJitter,
  minOpacity,
  dimFraction,
  parseDataLines,
  evaluateScenario,
  evaluateAll,
  judge,
  formatReport,
  formatJudge,
  describeEnv,
  newestFile,
  checkDistFreshness,
  writeCsv
} from '../scripts/probe-hover-timeline.mjs'
import { runHoverTimelineProbe, resolveProbeMode, DEFAULTS, PROBE_OPACITY, DATA_TAG } from '../src/main/hover-timeline-probe.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

/* ------------------------------------------------------------------
 * 合成时间线：按 CSS 过渡的语义造 opacity 曲线，用来验证判定口径。
 * 改前（≤v0.3.5）：离开方向 transition-delay 180ms + 160ms 过渡 → 340ms 才回满；
 * 阶段 1 之后：无延迟 → 160ms 回满。判定必须是「改前红、改后绿」。
 * ------------------------------------------------------------------ */
const STEP = 16
const DIM = 0.4

/** 构造 [t, opacity] 采样序列：holdMs 内保持 DIM，之后用 riseMs 线性回到 1，再采到 totalMs */
function timeline({ holdMs = 0, riseMs = 160, totalMs = 620, dim = DIM, step = STEP } = {}) {
  const samples = []
  for (let t = 0; t <= totalMs; t += step) {
    let o = dim
    if (t >= holdMs) o = Math.min(1, dim + (1 - dim) * ((t - holdMs) / riseMs))
    samples.push([t, Math.round(o * 1000) / 1000])
  }
  return samples
}

const dataLine = (obj) => `HOVER-TIMELINE-DATA ${JSON.stringify(obj)}`

/* ---------------- 阈值与基础函数 ---------------- */

test('阈值与方案 §5.3 口径一致', () => {
  assert.equal(THRESHOLDS.recoverMs, 260)
  assert.equal(THRESHOLDS.opaque, 0.99)
  assert.equal(THRESHOLDS.plateauMs, 250)
  assert.equal(THRESHOLDS.plateauEps, 0.01)
  assert.equal(THRESHOLDS.jitterStepMs, 150)
  assert.equal(THRESHOLDS.jitterMax, 0.05)
})

test('lastMark：取最后一个指定类型；没有则 null', () => {
  const marks = [[10, 'pointermove'], [40, 'exit-request'], [41, 'pointerleave'], [42, 'exit-sent']]
  assert.equal(lastMark(marks, ['pointerleave']), 41)
  assert.equal(lastMark(marks, ['exit-sent']), 42)
  assert.equal(lastMark(marks, ['pointercancel']), null)
  assert.equal(lastMark([], ['pointerleave']), null)
  assert.equal(lastMark(undefined, ['pointerleave']), null)
})

test('recoveryMs：从锚点起第一次 ≥0.99 的耗时；边界值算通过；永不到达给 null', () => {
  const samples = [[0, 0.4], [100, 0.5], [259, 0.98], [260, 0.99], [300, 1]]
  assert.equal(recoveryMs(samples, 0), 260)
  assert.equal(recoveryMs(samples, 40), 220, '锚点之后重新计时')
  assert.equal(recoveryMs(samples, null), null)
  assert.equal(recoveryMs([[0, 0.4], [600, 0.5]], 0), null)
  assert.equal(recoveryMs([], 0), null)
})

test('longestDimPlateau：识别「钉在淡化值」的平台，忽略不透明平台与过短平台', () => {
  // 改前典型形态：0..600ms 一直 0.4（振荡期被钉住）
  const stuck = []
  for (let t = 0; t <= 600; t += STEP) stuck.push([t, 0.4])
  const plateau = longestDimPlateau(stuck)
  assert.ok(plateau, '必须识别出平台')
  assert.ok(plateau.dur >= 250, `平台时长 ${plateau.dur} 应 ≥250ms`)
  assert.ok(Math.abs(plateau.value - 0.4) < 0.005)

  // 不透明平台不算（没淡化 ≠ 卡住）
  const opaque = []
  for (let t = 0; t <= 600; t += STEP) opaque.push([t, 1])
  assert.equal(longestDimPlateau(opaque), null)

  // 200ms 的短平台不够长
  const short = []
  for (let t = 0; t <= 200; t += STEP) short.push([t, 0.4])
  assert.equal(longestDimPlateau(short), null)

  // 变化超过 eps（0.01）的窗口不构成平台
  const varying = []
  for (let t = 0; t <= 600; t += STEP) varying.push([t, t % 200 < 100 ? 0.4 : 0.42])
  assert.equal(longestDimPlateau(varying), null, '极差 0.02 > eps 不得判成平台')
})

test('longestDimPlateau：自定义阈值必须真的生效（不能静默回落到默认值）', () => {
  // 一段 120ms、极差 0.03 的平台：默认 250ms/0.01 看不出来，自定义 100ms/0.05 必须能看出
  const samples = []
  for (let t = 0; t <= 120; t += 16) samples.push([t, 0.4 + (t % 32 === 0 ? 0 : 0.03)])
  assert.equal(longestDimPlateau(samples), null, '默认阈值下 120ms/0.03 不算平台')
  const custom = longestDimPlateau(samples, { minMs: 100, eps: 0.05 })
  assert.ok(custom, '传对象时必须用传入的 minMs/eps')
  assert.ok(custom.dur >= 100)
  // 传整份 THRESHOLDS（旧写法）会被当成默认值：minMs/eps 键名不同 → 这正是被修的 bug
  assert.equal(longestDimPlateau(samples, THRESHOLDS), null, 'THRESHOLDS 里没有 minMs/eps 键，不得当阈值用')
  // 通过 evaluateScenario 走一遍，证明它真的把阈值传下去了
  const scn = { scenario: 'E2', samples: [...samples, [140, 1]], marks: [[0, 'exit-sent']], meta: { kind: 'oscillate', assert: true } }
  assert.equal(evaluateScenario(scn).metrics.plateauMs, 0, '默认阈值：不判平台')
  const loose = evaluateScenario(scn, { ...THRESHOLDS, plateauMs: 100, plateauEps: 0.05, recoverMs: 1 })
  assert.ok(loose.metrics.plateauMs >= 100, '自定义 plateauMs 必须生效')
})

test('downsample：按 150ms 网格取点；maxJitter 用下采样后的相邻差', () => {
  const samples = []
  for (let t = 0; t <= 600; t += STEP) samples.push([t, 0.4])
  const ds = downsample(samples, 150)
  assert.equal(ds.length, 4, `0/160/320/480 共 4 点（间隔 ≥150ms），实际 ${ds.length}`)
  assert.deepEqual(ds.map((s) => s[0]), [0, 160, 320, 480], '每格取第一个到达的样本')

  // 稳定 0.4（±0.002 噪声）：抖动远小于阈值
  const steady = []
  for (let t = 0; t <= 3300; t += STEP) steady.push([t, t % 320 < 160 ? 0.4 : 0.402])
  assert.ok(maxJitter(steady) <= 0.01, `稳定悬停的抖动应极小，实际 ${maxJitter(steady)}`)

  // 呼吸式抖动（0.4 ↔ 0.6）：必须被抓到
  const breathing = []
  for (let t = 0; t <= 3300; t += STEP) breathing.push([t, t % 300 < 150 ? 0.4 : 0.6])
  assert.ok(maxJitter(breathing) > THRESHOLDS.jitterMax, `呼吸抖动应超过阈值，实际 ${maxJitter(breathing)}`)

  assert.equal(maxJitter([[0, 0.4]]), null, '样本不足给 null')
})

/* ---------------- 数据行解析 ---------------- */

test('parseDataLines：只吃数据行，损坏行/普通日志行忽略', () => {
  const stdout = [
    '[smoke] state = idle',
    dataLine({ scenario: 'E1', samples: [[0, 0.4]], marks: [] }),
    'HOVER-TIMELINE-DATA {不是 JSON',
    'HOVER-TIMELINE-DATA {"samples":[]}',
    dataLine({ scenario: 'E3', samples: [], marks: [[1, 'exit-sent']] })
  ].join('\n')
  const parsed = parseDataLines(stdout)
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed.map((p) => p.scenario), ['E1', 'E3'])
  assert.deepEqual(parseDataLines(''), [])
  assert.deepEqual(parseDataLines(undefined), [])
})

/* ---------------- 场景判定：改前红 / 改后绿 ---------------- */

test('E1（驻留 30ms，方案原样）：只记录不判定，但仍给出恢复耗时', () => {
  // 30ms 驻留时 opacity 还在 0.95 附近：即便有 180ms 延迟也会很快回到 0.99 → 不能用来判定
  const scn = {
    scenario: 'E1',
    samples: timeline({ holdMs: 0, riseMs: 160 }),
    marks: [[0, 'exit-sent']],
    meta: { kind: 'recover', assert: false, dwellMs: 30 }
  }
  const r = evaluateScenario(scn)
  assert.equal(r.ok, null, '参考场景不得影响退出码')
  assert.equal(typeof r.metrics.recoverMs, 'number')
  assert.match(r.detail, /recover=\d+ms/)
  assert.match(r.detail, /仅参考/)
})

test('E1dim：改前 340ms 判红，阶段 1 之后 160ms 判绿', () => {
  const pre = {
    scenario: 'E1dim',
    // 改前（≤v0.3.5）：离开方向 180ms 延迟 + 160ms 过渡 → 约 340ms 才回满
    samples: timeline({ holdMs: 180, riseMs: 160 }),
    marks: [[0, 'pointerleave'], [1, 'exit-sent']],
    meta: { kind: 'recover', assert: true, dimOpacity: 0.4 }
  }
  const preResult = evaluateScenario(pre)
  assert.equal(preResult.ok, false, '改前必须判红（探针灵敏）')
  assert.ok(preResult.metrics.recoverMs >= 300, `改前应记录到 ≥300ms，实际 ${preResult.metrics.recoverMs}`)

  const post = {
    scenario: 'E1dim',
    samples: timeline({ holdMs: 0, riseMs: 160 }),
    marks: [[0, 'pointerleave'], [1, 'exit-sent']],
    meta: { kind: 'recover', assert: true, dimOpacity: 0.4 }
  }
  const postResult = evaluateScenario(post)
  assert.equal(postResult.ok, true, '阶段 1 之后必须判绿')
  assert.ok(postResult.metrics.recoverMs <= THRESHOLDS.recoverMs)
})

test('E1dim：移出后始终没回满 → 判红且报「未读到」', () => {
  const samples = []
  for (let t = 0; t <= 620; t += STEP) samples.push([t, 0.4])
  const r = evaluateScenario({
    scenario: 'E1dim',
    samples,
    marks: [[0, 'exit-sent']],
    meta: { kind: 'recover', assert: true, dimOpacity: 0.4 }
  })
  assert.equal(r.ok, false)
  assert.equal(r.metrics.recoverMs, null)
  assert.match(r.detail, /未读到/)
})

test('灵敏度守卫：场景没真的变淡时一律判红，绝不允许假绿', () => {
  // E1dim：进入就没变淡（dimOpacity=1）
  const flat = []
  for (let t = 0; t <= 620; t += STEP) flat.push([t, 1])
  const recover = evaluateScenario({
    scenario: 'E1dim',
    samples: flat,
    marks: [[0, 'exit-sent']],
    meta: { kind: 'recover', assert: true, dimOpacity: 1 }
  })
  assert.equal(recover.ok, false)
  assert.match(recover.detail, /未进入淡化态/)

  // E2：振荡期根本没变淡 → 「无平台」也不能算通过
  const osc = evaluateScenario({
    scenario: 'E2',
    samples: flat,
    marks: [[0, 'exit-sent']],
    meta: { kind: 'oscillate', assert: true }
  })
  assert.equal(osc.ok, false)
  assert.match(osc.detail, /场景未生效/)

  // E3：一直不透明 → 抖动 0，但不得因此判绿
  const still = evaluateScenario({ scenario: 'E3', samples: flat, marks: [], meta: { kind: 'still', assert: true } })
  assert.equal(still.ok, false)
  assert.match(still.detail, /未进入淡化态/)
})

test('judge：必备场景在场但 ok===null（assert 关闭）→ 归入 unjudged 并判失败', () => {
  const scenarios = greenScenarios().map((s) => (s.scenario === 'E1dim'
    ? { ...s, meta: { ...s.meta, assert: false } }
    : s))
  const verdict = judge({ code: 0, scenarios })
  assert.equal(verdict.ok, false, 'present 但没被判定不能算通过')
  assert.deepEqual(verdict.missing, [], '场景是在场的，不属于 missing')
  assert.deepEqual(verdict.unjudged, ['E1dim'])
  assert.match(formatJudge(verdict), /必备场景未被判定：E1dim/)
  assert.match(formatJudge(verdict), /未判定 E1dim/)
})

test('judge：必备场景丢了 meta.kind（被当跳过）→ 同样判失败', () => {
  const scenarios = greenScenarios().map((s) => (s.scenario === 'E2' ? { ...s, meta: {} } : s))
  const verdict = judge({ code: 0, scenarios })
  assert.equal(verdict.ok, false, 'kind 丢失 → evaluateScenario 归为跳过 → ok=null')
  assert.deepEqual(verdict.unjudged, ['E2'])
  assert.equal(verdict.exitCode, 1)
})

test('judge：三个必备场景全部真通过才算绿（present≠通过）', () => {
  // 把 E3 也改成未判定：三个都 unjudged → 依旧必须失败
  const scenarios = greenScenarios().map((s) => (s.scenario === 'E3' ? { ...s, meta: { kind: 'skip', assert: false } } : s))
  const verdict = judge({ code: 0, scenarios })
  assert.equal(verdict.ok, false)
  assert.deepEqual(verdict.unjudged, ['E3'])
  // 而真绿色的那套必须还是绿（防止改严后误伤）
  assert.equal(judge({ code: 0, scenarios: greenScenarios() }).ok, true)
})

test('minOpacity / dimFraction：给出「是否真的变淡」的直接证据', () => {
  const samples = [[0, 0.4], [16, 0.42], [32, 1], [48, 0.9]]
  assert.equal(minOpacity(samples), 0.4)
  assert.equal(dimFraction(samples), 0.75, '4 点中有 3 点 <0.99')
  assert.equal(minOpacity([]), null)
  assert.equal(dimFraction([]), null)
})

test('E2：改前整段淡化平台判红；阶段 1 之后无平台且停手回满判绿', () => {
  // 改前：振荡期被钉在 0.4，停手后仍有 180ms 延迟 → 平台 + 恢复 340ms
  const preSamples = []
  for (let t = 0; t <= 600; t += STEP) preSamples.push([t, 0.4])
  for (let t = 616; t <= 1220; t += STEP) {
    const o = t < 780 ? 0.4 : Math.min(1, 0.4 + 0.6 * ((t - 780) / 160))
    preSamples.push([t, Math.round(o * 1000) / 1000])
  }
  const pre = evaluateScenario({
    scenario: 'E2',
    samples: preSamples,
    marks: [[600, 'exit-sent']],
    meta: { kind: 'oscillate', assert: true }
  })
  assert.equal(pre.ok, false, '改前的淡化平台必须判红')
  assert.ok(pre.metrics.plateauMs >= 250)

  // 阶段 1 之后：振荡期 opacity 在 0.4~0.62 之间来回，停手后 160ms 回满
  const postSamples = []
  for (let t = 0; t <= 600; t += STEP) postSamples.push([t, t % 32 < 16 ? 0.44 : 0.62])
  for (let t = 616; t <= 1220; t += STEP) {
    const o = t < 600 ? 0.44 : Math.min(1, 0.44 + 0.56 * ((t - 600) / 160))
    postSamples.push([t, Math.round(o * 1000) / 1000])
  }
  const post = evaluateScenario({
    scenario: 'E2',
    samples: postSamples,
    marks: [[600, 'exit-sent']],
    meta: { kind: 'oscillate', assert: true }
  })
  assert.equal(post.metrics.plateauMs, 0, '振荡期不得被判成平台')
  assert.equal(post.ok, true, '阶段 1 之后必须判绿')
})

test('E3：稳定淡化判绿；呼吸式抖动判红；全段 0.95（没到位的淡化）也必须判红', () => {
  const steady = []
  for (let t = 0; t <= 3300; t += STEP) steady.push([t, 0.4])
  const ok = evaluateScenario({ scenario: 'E3', samples: steady, marks: [], meta: { kind: 'still', assert: true } })
  assert.equal(ok.ok, true)

  const breathing = []
  for (let t = 0; t <= 3300; t += STEP) breathing.push([t, t % 300 < 150 ? 0.4 : 0.6])
  const bad = evaluateScenario({ scenario: 'E3', samples: breathing, marks: [], meta: { kind: 'still', assert: true } })
  assert.equal(bad.ok, false)
  assert.ok(bad.metrics.jitter > THRESHOLDS.jitterMax)

  // 0.95 恒定：抖动是 0，但从未到 dimmedMax=0.9 以下 → 不得当成「稳定淡化」判绿
  const halfDim = []
  for (let t = 0; t <= 3300; t += STEP) halfDim.push([t, 0.95])
  const half = evaluateScenario({ scenario: 'E3', samples: halfDim, marks: [], meta: { kind: 'still', assert: true } })
  assert.equal(half.ok, false, '全段 0.95 必须判红（灵敏度守卫用 dimmedMax）')
  assert.equal(half.metrics.dimFraction, 0, '0.95 不在 <0.9 的范围内')
  assert.match(half.detail, /未进入淡化态/)
})

test('E4：跳过场景不参与判定（不得把「没测到」当「通过」）', () => {
  const r = evaluateScenario({
    scenario: 'E4',
    samples: [],
    marks: [],
    meta: { kind: 'skip', assert: false, reason: '拖动需移动系统光标' }
  })
  assert.equal(r.ok, null)
  assert.match(r.detail, /跳过/)
})

test('formatReport：只列行，不代替总判定下结论（避免“缺场景/进程崩”被漏掉）', () => {
  const results = evaluateAll([
    { scenario: 'E1', samples: timeline({ holdMs: 0, riseMs: 160 }), marks: [[0, 'exit-sent']], meta: { kind: 'recover', assert: false } },
    { scenario: 'E4', samples: [], marks: [], meta: { kind: 'skip', assert: false, reason: '无法注入' } }
  ])
  const text = formatReport(results)
  assert.match(text, /E1/)
  assert.match(text, /E4/)
  assert.match(text, /跳过/)
  assert.doesNotMatch(text, /结论/, '结论只能由 judge 给（它才知道进程码与必备场景）')
})

/* ---------------- 总判定 judge（B1）：进程码 + 必备场景 + 逐场景 ---------------- */

/** 一套“全部达标”的最小数据（E1dim/E2/E3 都在，且都是绿的） */
function greenScenarios() {
  return [
    {
      scenario: 'E1dim',
      samples: timeline({ holdMs: 0, riseMs: 160 }),
      marks: [[0, 'pointerleave']],
      meta: { kind: 'recover', assert: true, dimOpacity: 0.4 }
    },
    {
      scenario: 'E2',
      samples: [
        ...Array.from({ length: 39 }, (_, i) => [i * 16, i % 2 ? 0.44 : 0.62]),
        ...Array.from({ length: 40 }, (_, i) => [624 + i * 16, Math.min(1, 0.44 + 0.56 * (i / 10))])
      ],
      marks: [[608, 'exit-sent']],
      meta: { kind: 'oscillate', assert: true }
    },
    { scenario: 'E3', samples: Array.from({ length: 200 }, (_, i) => [i * 16, 0.4]), marks: [], meta: { kind: 'still', assert: true } }
  ]
}

test('judge：进程正常 + 必备场景齐全 + 逐项通过 → 退出码 0', () => {
  const verdict = judge({ code: 0, scenarios: greenScenarios() })
  assert.equal(verdict.ok, true, formatJudge(verdict))
  assert.equal(verdict.exitCode, 0)
  assert.deepEqual(verdict.missing, [])
  assert.deepEqual(verdict.failed, [])
  assert.match(formatJudge(verdict), /退出码 0/)
})

test('judge：子进程退出码非 0 即失败（哪怕数据全绿也不能当过）', () => {
  const verdict = judge({ code: 1, scenarios: greenScenarios() })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.exitCode, 1)
  assert.equal(verdict.processFailed, true)
  assert.match(formatJudge(verdict), /子进程退出码非 0/)
  assert.match(formatJudge(verdict), /进程异常/)
})

test('judge：缺必备场景即失败，并在文本里点名', () => {
  const scenarios = greenScenarios().filter((s) => s.scenario !== 'E2')
  const verdict = judge({ code: 0, scenarios })
  assert.equal(verdict.ok, false)
  assert.deepEqual(verdict.missing, ['E2'])
  assert.match(formatJudge(verdict), /缺必备场景：E2/)
  assert.ok(REQUIRED_SCENARIOS.includes('E1dim') && REQUIRED_SCENARIOS.includes('E2') && REQUIRED_SCENARIOS.includes('E3'))
})

test('judge：逐场景判红即失败（改前基线形态）', () => {
  const scenarios = greenScenarios().map((s) => (s.scenario === 'E1dim'
    ? { ...s, samples: timeline({ holdMs: 180, riseMs: 160 }) }
    : s))
  const verdict = judge({ code: 0, scenarios })
  assert.equal(verdict.ok, false)
  assert.deepEqual(verdict.failed, ['E1dim'])
  assert.match(formatJudge(verdict), /判红 E1dim/)
})

test('judge：空数据/无参数不抛错，也不得判绿', () => {
  for (const args of [{}, undefined, { code: 0, scenarios: [] }, { code: 0 }, { code: 0, scenarios: [null] }]) {
    const verdict = judge(args)
    assert.equal(verdict.ok, false)
    assert.equal(verdict.exitCode, 1)
  }
})

test('describeEnv：把环境快照打出来（没带 meta.env 时明确说无法确认）', () => {
  assert.match(describeEnv([{ meta: { env: { clickThrough: false, scale: 1, page: 'pet.html' } } }]), /clickThrough=false scale=1 page=pet\.html/)
  assert.match(describeEnv([{}]), /未带 meta\.env/)
})

test('checkDistFreshness：没构建、dist 比 src 旧都要报错，重新构建后才放行', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-fresh-'))
  const distDir = path.join(base, 'dist')
  const srcDir = path.join(base, 'src', 'renderer')
  const assetsDir = path.join(distDir, 'assets')
  fs.mkdirSync(assetsDir, { recursive: true })
  fs.mkdirSync(path.join(srcDir, 'robot'), { recursive: true })

  // 1) 根本没构建：dist/pet.html 缺失
  const missing = checkDistFreshness({ distDir, srcDir })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'missing')
  assert.match(missing.message, /pet\.html/)

  const pet = path.join(distDir, 'pet.html')
  const distAsset = path.join(assetsDir, 'pet-abc.js')
  const srcFile = path.join(srcDir, 'robot', 'pet.js')
  fs.writeFileSync(pet, 'x')
  fs.writeFileSync(distAsset, 'x')
  fs.writeFileSync(srcFile, 'x')
  const old = new Date('2026-01-01T00:00:00Z')
  const mid = new Date('2026-01-02T00:00:00Z')
  const fresh = new Date('2026-01-03T00:00:00Z')

  // 2) 改了 src/renderer 但没重新 build：dist 最新文件早于 src 最新文件
  fs.utimesSync(pet, old, old)
  fs.utimesSync(distAsset, old, old)
  fs.utimesSync(srcFile, mid, mid)
  const stale = checkDistFreshness({ distDir, srcDir })
  assert.equal(stale.ok, false)
  assert.equal(stale.reason, 'stale')
  assert.match(stale.message, /dist 过期/)
  assert.equal(path.basename(stale.srcNewest.file), 'pet.js')
  assert.equal(path.basename(stale.distNewest.file), 'pet-abc.js')

  // 3) 重新构建（dist 比 src 新）→ 放行
  fs.utimesSync(pet, fresh, fresh)
  fs.utimesSync(distAsset, fresh, fresh)
  const ok = checkDistFreshness({ distDir, srcDir })
  assert.equal(ok.ok, true)
  assert.equal(ok.reason, null)
  assert.equal(ok.message, '')
})

test('newestFile：递归取最新文件，空目录/不存在目录给 null', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-newest-'))
  const nested = path.join(base, 'a', 'b')
  fs.mkdirSync(nested, { recursive: true })
  const shallow = path.join(base, 'shallow.txt')
  const deep = path.join(nested, 'deep.txt')
  fs.writeFileSync(shallow, 'x')
  fs.writeFileSync(deep, 'x')
  fs.utimesSync(shallow, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
  fs.utimesSync(deep, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'))
  assert.equal(path.basename(newestFile(base).file), 'deep.txt', '必须递归到子目录')
  assert.equal(newestFile(path.join(base, 'nope')), null, '目录不存在给 null')
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-empty-'))
  assert.equal(newestFile(empty), null, '空目录给 null')
})

test('writeCsv：写出采样点与标记注释，路径可指定', () => {
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-csv-')), 'out.csv')
  const file = writeCsv([{ scenario: 'E1dim', samples: [[0, 0.4, 1], [16, 0.42, 1]], marks: [[0, 'pointerleave']] }], target)
  assert.equal(file, target)
  const text = fs.readFileSync(target, 'utf8')
  assert.match(text, /E1dim,0,0\.4,1/)
  assert.match(text, /E1dim,16,0\.42,1/)
  assert.match(text, /0:pointerleave/)
})

/* ---------------- 渲染层采样器（真跑一遍假 DOM） ---------------- */

/**
 * 采样器是注入渲染页的普通脚本：用假 window/document 跑起来，
 * 验证「开始 → 定时采 → 打点 → 停止」这条链路真的可用，而不只是字符串长得对。
 */
function runSampler() {
  let clock = 1000
  const classes = new Set(['pet-stage', 'hover-fade-enabled'])
  let opacity = '0.4'
  const listeners = new Map()
  const intervals = []
  const cleared = []
  const scale = { classList: { contains: () => false } }
  const stage = { classList: { contains: (c) => classes.has(c) } }
  const app = {
    getBoundingClientRect: () => ({ width: 240, height: 280 }),
    addEventListener: (type, fn) => { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn) }
  }
  const document = {
    querySelector: (sel) => (sel === '.pet-stage' ? stage : sel === '.pet-scale' ? scale : null),
    getElementById: (id) => (id === 'app' ? app : null)
  }
  const sandbox = {
    performance: { now: () => clock },
    document,
    getComputedStyle: () => ({ opacity }),
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length },
    clearInterval: (id) => cleared.push(id),
    Math,
    Number,
    JSON,
    String
  }
  sandbox.window = sandbox
  vm.runInNewContext(read('scripts/hover-timeline-sampler.js'), sandbox)
  const raw = sandbox.__hoverTimeline
  // vm 上下文里的数组是本域外的 Array：过一道 JSON 变回本域普通对象再断言
  const plain = (v) => JSON.parse(JSON.stringify(v))
  const api = {
    start: () => raw.start(),
    mark: (label) => raw.mark(label),
    stop: () => plain(raw.stop()),
    probe: () => plain(raw.probe())
  }
  return {
    api,
    tick: (ms = 16) => { clock += ms; intervals.at(-1)?.fn() },
    listeners,
    classes,
    cleared,
    intervals,
    setOpacity: (v) => { opacity = String(v) }
  }
}

test('采样器：start/定时采样/mark/stop 全链路可用，且采样间隔 16ms', () => {
  const env = runSampler()
  assert.ok(env.api, '必须挂载 window.__hoverTimeline')
  assert.equal(env.api.start(), true)
  assert.equal(env.intervals.length, 1)
  assert.equal(env.intervals[0].ms, 16, '采样间隔必须是 16ms')

  env.tick()
  const data = env.api.stop()
  assert.equal(data.sampleMs, 16)
  assert.ok(data.samples.length >= 2, `至少 t=0 与 t=16 两条样本，实际 ${data.samples.length}`)
  assert.deepEqual(data.samples[0].slice(0, 2), [0, 0.4])
  assert.deepEqual(data.samples[1].slice(0, 2), [16, 0.4])
  assert.equal(env.cleared.length, 1, 'stop 必须清掉定时器')

  env.api.start()
  env.api.mark('exit-sent')
  const marked = env.api.stop()
  assert.deepEqual(marked.marks.map((m) => m[1]), ['exit-sent'])
})

test('采样器：指针事件打点、hovering 标记与 probe() 快照', () => {
  const env = runSampler()
  env.api.start()
  // 采样器只观察事件（passive 监听），事件一到就记一条标签
  for (const type of ['pointermove', 'pointerleave', 'pointerover', 'pointercancel']) {
    assert.ok(env.listeners.get(type)?.length, `${type} 必须被监听（用于时间轴对齐）`)
    env.listeners.get(type)[0]()
  }
  env.classes.add('is-hovering')
  env.tick()
  const data = env.api.stop()
  assert.deepEqual(data.marks.map((m) => m[1]), ['pointermove', 'pointerleave', 'pointerover', 'pointercancel'])
  const lastSample = data.samples.at(-1)
  assert.equal(lastSample[2], 1, '悬停中必须带上 hovering=1')

  const snap = env.api.probe()
  assert.equal(snap.w, 240)
  assert.equal(snap.h, 280)
  assert.equal(snap.hovering, true)
  assert.equal(snap.fadeEnabled, true)
  assert.equal(snap.opacity, 0.4)
})

test('采样器只观察：不写 class、不写 style、不派发事件（否则会改变被测对象）', () => {
  const src = read('scripts/hover-timeline-sampler.js')
  assert.doesNotMatch(src, /classList\.(add|remove|toggle)/, '采样器不得改 class')
  assert.doesNotMatch(src, /\.style\./, '采样器不得写内联样式')
  assert.doesNotMatch(src, /dispatchEvent/, '采样器不得派发事件')
  assert.doesNotMatch(src, /setTimeout/, '采样器只用 setInterval 采样，避免额外时序源')
  assert.match(src, /getComputedStyle/, '必须读 computed opacity')
})

/* ---------------- 驱动器（S1）：用假渲染页真跑一遍 runHoverTimelineProbe ---------------- */

/**
 * 假渲染页：真 sampler + 一个按 CSS 语义演进的 opacity 模型（可配 delay，模拟改前/改后）。
 * - getComputedStyle 每次读都返回「此刻」的插值（等价于 transition 中的 computed opacity）
 * - sendInputEvent 按命中矩形改 hovering，mouseLeave 直接离开
 * - executeJavaScript 把 sampler 装进 vm，并转发 __hoverTimeline 的调用
 */
function makeFakeRenderer({ delayMs = 180, durMs = 160, dim = 0.4 } = {}) {
  const rect = { left: 36, top: 5, right: 204, bottom: 280 }
  const appRect = { left: 0, top: 0, right: 240, bottom: 280, width: 240, height: 280 }
  const classes = new Set(['pet-stage', 'hover-fade-enabled'])
  const listeners = new Map()
  let hovering = false
  let from = 1
  let at = performance.now()
  const now = () => performance.now()
  const opacityNow = () => {
    const t = now() - at
    const hold = hovering ? 0 : delayMs
    const target = hovering ? dim : 1
    if (t <= hold) return from
    const p = Math.min(1, (t - hold) / durMs)
    return from + (target - from) * p
  }
  const setHovering = (next) => {
    if (next === hovering) return
    from = opacityNow()
    hovering = next
    at = now()
    // .is-hovering 是真实的锁存出口：sampler 的 probe()/hovering 读的就是它
    if (next) classes.add('is-hovering')
    else classes.delete('is-hovering')
  }
  const inRect = (x, y) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom

  const stage = { classList: { contains: (c) => classes.has(c) } }
  const scale = { getBoundingClientRect: () => rect }
  const app = {
    getBoundingClientRect: () => appRect,
    addEventListener: (type, fn) => { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn) }
  }
  const document = {
    querySelector: (sel) => (sel === '.pet-stage' ? stage : sel === '.pet-scale' ? scale : null),
    getElementById: (id) => (id === 'app' ? app : null)
  }
  const sandbox = {
    performance: { now: () => now() },
    document,
    getComputedStyle: () => ({ opacity: String(Number(opacityNow().toFixed(4))) }),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    Math,
    Number,
    JSON,
    String
  }
  sandbox.window = sandbox
  const ctx = vm.createContext(sandbox)

  return {
    hovering: () => hovering,
    win: {
      webContents: {
        executeJavaScript: async (code) => {
          if (!String(code).includes('__hoverTimeline')) {
            vm.runInContext(String(code), ctx) // 注入 sampler 本体
            return undefined
          }
          const result = vm.runInContext(String(code), ctx)
          return result === undefined ? undefined : JSON.parse(JSON.stringify(result))
        },
        sendInputEvent: (ev) => {
          if (ev.type === 'mouseLeave') setHovering(false)
          else if (ev.type === 'mouseMove') setHovering(inRect(ev.x, ev.y))
        }
      }
    }
  }
}

/** 压短驱动器的等待窗口（只影响跑多久，不影响 CSS 模型的 180+160ms 语义） */
const FAST_OPTS = {
  opaqueMs: 380,
  settleMs: 240,
  shortDwellMs: 30,
  sampleMs: 420,
  oscMs: 260,
  oscHalfMs: 4,
  stillMs: 320
}

test('驱动器：真跑一遍场景，产出可解析数据行，且改前模型下 E1dim/E2 判红（整条链路）', async () => {
  const fake = makeFakeRenderer({ delayMs: 180, durMs: 160 })
  const lines = []
  const errors = []
  const { scenarios } = await runHoverTimelineProbe(fake.win, {
    root: ROOT,
    log: (m) => lines.push(m),
    error: (m) => errors.push(m),
    opts: FAST_OPTS,
    env: { clickThrough: false, scale: 1, page: 'pet.html' }
  })

  assert.deepEqual(scenarios, ['E1', 'E1dim', 'E2', 'E3', 'E4'])
  assert.equal(lines.filter((l) => l.startsWith(`${DATA_TAG} `)).length, 5, '每个场景一行数据')
  assert.ok(errors.some((e) => /E4 跳过/.test(e)), 'E4 必须显式声明跳过')

  const parsed = parseDataLines(lines.join('\n'))
  assert.equal(parsed.length, 5)
  const byName = Object.fromEntries(parsed.map((s) => [s.scenario, s]))
  // 环境快照必须回写（I2）：否则无法确认这份数据是哪个模式/缩放/页面
  assert.deepEqual(byName.E1dim.meta.env, { clickThrough: false, scale: 1, page: 'pet.html' })
  assert.ok(Array.isArray(byName.E1dim.meta.inside) && byName.E1dim.meta.inside.length === 2)
  assert.ok(byName.E1dim.samples.length > 5, '必须真的采到样本')
  assert.ok(byName.E1dim.samples.some((s) => s[1] <= PROBE_OPACITY.dimWaitMax), '必须先真的变淡')
  assert.ok(byName.E1dim.marks.some((m) => m[1] === 'exit-sent'), '必须有移出锚点')

  const verdict = judge({ code: 0, scenarios: parsed })
  assert.equal(verdict.ok, false, '改前模型（180ms 延迟）不得判绿')
  assert.deepEqual(verdict.failed.sort(), ['E1dim', 'E2'].sort())
  assert.equal(verdict.missing.length, 0, '五个场景都跑了，不该缺必备场景')
})

test('驱动器：点选错时必须整轮失败，并在报错里带矩形（不产出假时间线）', async () => {
  const fake = makeFakeRenderer()
  // 把「命中矩形」挪到窗口外：注入的鼠标点永远命中不了
  fake.win.webContents.sendInputEvent = () => {}
  await assert.rejects(
    () => runHoverTimelineProbe(fake.win, { root: ROOT, opts: { ...FAST_OPTS, opaqueMs: 10 }, env: {} }),
    (err) => {
      assert.match(err.message, /进入悬停失败/)
      assert.match(err.message, /rect|\[\d+,\d+,\d+,\d+\]/, '报错必须带矩形')
      assert.match(err.message, /120,140/, '报错必须带试图命中的点')
      return true
    }
  )
})

/* ---------------- 模式解析（S9）：用行为断言代替源码字符串匹配 ---------------- */

test('resolveProbeMode：三个开关互相独立，只有冒烟隐藏窗口', () => {
  assert.deepEqual(resolveProbeMode({}), { probe: false, smoke: false, dev: false, ephemeral: false, visible: true })

  const probe = resolveProbeMode({ VLLM_PET_PROBE_TIMELINE: '1' })
  assert.deepEqual(probe, { probe: true, smoke: false, dev: false, ephemeral: true, visible: true }, '探针：临时会话但窗口可见')

  const smoke = resolveProbeMode({ VLLM_PET_SMOKE: '1' })
  assert.deepEqual(smoke, { probe: false, smoke: true, dev: false, ephemeral: true, visible: false }, '冒烟：必须隐藏窗口')

  const both = resolveProbeMode({ VLLM_PET_PROBE_TIMELINE: '1', VLLM_PET_SMOKE: '1' })
  assert.equal(both.visible, false, '两个开关同时置位时以冒烟为准（隐藏），spawner 会显式把 SMOKE 置 0')
  assert.equal(resolveProbeMode({ VLLM_PET_DEV: '1' }).dev, true)
  assert.equal(resolveProbeMode({ VLLM_PET_PROBE_TIMELINE: 'true' }).probe, false, '只认 1')
})

test('驱动器参数：默认值与方案口径一致（16ms 采样由 sampler 负责）', () => {
  assert.equal(DEFAULTS.shortDwellMs, 30, 'E1 保留方案原样的 30ms 驻留')
  assert.equal(DEFAULTS.stillMs, 3300, 'E3 沿用 3.3s 口径')
  assert.equal(DEFAULTS.oscHalfMs * 2, 30, 'E2 振荡周期 30ms')
  assert.ok(PROBE_OPACITY.dimWaitMax < 1 && PROBE_OPACITY.dimmedMax < 1)
})

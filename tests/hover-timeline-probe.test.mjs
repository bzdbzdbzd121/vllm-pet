import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  THRESHOLDS,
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
  formatReport,
  writeCsv
} from '../scripts/probe-hover-timeline.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

/* ------------------------------------------------------------------
 * 合成时间线：按 CSS 过渡的语义造 opacity 曲线，用来验证判定口径。
 * 现状（HEAD）：离开方向 transition-delay 180ms + 160ms 过渡 → 340ms 才回满；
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
    // 现状：离开方向 180ms 延迟 + 160ms 过渡 → 约 340ms 才回满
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

test('E3：稳定淡化判绿；呼吸式抖动判红', () => {
  const steady = []
  for (let t = 0; t <= 3300; t += STEP) steady.push([t, 0.4])
  const ok = evaluateScenario({ scenario: 'E3', samples: steady, marks: [], meta: { kind: 'still', assert: true } })
  assert.equal(ok.ok, true)

  const breathing = []
  for (let t = 0; t <= 3300; t += STEP) breathing.push([t, t % 300 < 150 ? 0.4 : 0.6])
  const bad = evaluateScenario({ scenario: 'E3', samples: breathing, marks: [], meta: { kind: 'still', assert: true } })
  assert.equal(bad.ok, false)
  assert.ok(bad.metrics.jitter > THRESHOLDS.jitterMax)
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

test('evaluateAll / formatReport：只记录的场景不拉低结论，失败场景进结论行', () => {
  const results = evaluateAll([
    { scenario: 'E1', samples: timeline({ holdMs: 0, riseMs: 160 }), marks: [[0, 'exit-sent']], meta: { kind: 'recover', assert: false } },
    { scenario: 'E1dim', samples: timeline({ holdMs: 180, riseMs: 160 }), marks: [[0, 'exit-sent']], meta: { kind: 'recover', assert: true, dimOpacity: 0.4 } },
    { scenario: 'E4', samples: [], marks: [], meta: { kind: 'skip', assert: false, reason: '无法注入' } }
  ])
  const text = formatReport(results)
  assert.match(text, /E1dim/)
  assert.match(text, /未通过/)
  assert.match(text, /E4/)
  assert.match(text, /跳过/)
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

/* ---------------- 主进程接线（防止探针模式被误删/误改成隐藏窗口） ---------------- */

test('main.js：探针模式走可见窗口 + 关后台节流，且不落进冒烟截图路径', () => {
  const src = read('src/main/main.js')
  assert.match(src, /VLLM_PET_PROBE_TIMELINE/, '必须识别探针模式环境变量')
  assert.match(src, /disable-renderer-backgrounding/)
  assert.match(src, /disable-background-timer-throttling/)
  assert.match(src, /show: !HEADLESS_SMOKE/, '探针模式窗口必须可见（隐藏窗口会节流）')
  assert.match(src, /if \(PROBE_TIMELINE\) runTimelineProbeCapture\(\)/)
  assert.match(src, /if \(HEADLESS_SMOKE\) runSmokeCapture\(\)/, '截图只属于冒烟模式')
  assert.match(src, /from '\.\/hover-timeline-probe\.js'/)
  assert.ok(fs.existsSync(path.join(ROOT, 'src/main/hover-timeline-probe.js')))
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/hover-timeline-sampler.js')))
})

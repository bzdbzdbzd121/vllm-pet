#!/usr/bin/env node
/**
 * probe-hover-timeline.mjs — 悬停淡化「透明度时间线」探针（阶段 0 取证）
 *
 * 与 scripts/probe-hover.mjs 的区别（不要混用）：
 *   - probe-hover.mjs 测**命中区**（合成 pointermove + 读 .is-hovering），复用冒烟模式、窗口隐藏；
 *   - 本探针测**时间线**（读 computed opacity），窗口必须可见（隐藏窗口会节流渲染与定时器），
 *     所以走专用模式 VLLM_PET_PROBE_TIMELINE=1（见 src/main/main.js）。
 *
 * 流程：spawn Electron（探针模式）→ 主进程逐场景打印 `HOVER-TIMELINE-DATA <json>` →
 * 本文件按阈值判定 → 打印表格 + 写 CSV → 有断言失败则退出码 1。
 *
 * 前置：先 `npm run build`。
 * 用法：node scripts/probe-hover-timeline.mjs
 * 环境变量：
 *   VLLM_PET_PROBE_TIMELINE_CSV  结果 CSV 路径（默认写到系统临时目录）
 *
 * 覆盖范围：只覆盖**指针模式**（clickThrough=false）的 CSS 时间线；穿透会话不在本探针范围内
 * （探针模式不进穿透会话，渲染层收不到 clickThrough=true）。环境快照（clickThrough/scale/page）
 * 会随每个数据行回写并在报告里打印，别把一次指针模式的结果当成跨模式证据。
 * 子进程环境：显式 VLLM_PET_PROBE_TIMELINE=1 / VLLM_PET_SMOKE=0 / VLLM_PET_DEV=0，
 * 避免外部残留的 SMOKE 把窗口变成隐藏（隐藏窗口会节流，测不出时间线）。
 *
 * 阈值来自方案 §5.3/E1–E4；改前基线里 E1dim/E2 **预期为红**（这正是探针灵敏度的证据）。
 * 判定函数是纯函数并导出，tests/hover-timeline-probe.test.mjs 用合成时间线验证「改前红/改后绿」。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const DATA_TAG = 'HOVER-TIMELINE-DATA'

/** 判定阈值（方案 §5.3）：恢复 ≤260ms（实测口径，等价 160ms 过渡 + 余量）；平台/抖动沿用文档口径 */
export const THRESHOLDS = {
  recoverMs: 260,
  opaque: 0.99,
  plateauMs: 250,
  plateauEps: 0.01,
  jitterStepMs: 150,
  jitterMax: 0.05,
  /** 超过它就是「没真的变淡」：灵敏度守卫用它，避免 0.4/0.45 等裸数字散落在调用点 */
  dimmedMax: 0.9
}

/** 必备场景：缺任何一个就无法得出结论（宁可报失败，不可只凭剩下几个判绿） */
export const REQUIRED_SCENARIOS = ['E1dim', 'E2', 'E3']

/** 取时间线上最后一个指定类型（或标签）的打点时刻；没有给 null */
export function lastMark(marks, types) {
  let found = null
  for (const [t, type] of marks || []) {
    if (types.includes(type)) found = t
  }
  return found
}

/** 从 anchorMs 起，第一次读到 opacity ≥ opaque 的毫秒数；始终没读到给 null */
export function recoveryMs(samples, anchorMs, opaque = THRESHOLDS.opaque) {
  if (!Array.isArray(samples) || anchorMs === null || anchorMs === undefined) return null
  for (const sample of samples) {
    const [t, opacity] = sample
    if (t < anchorMs) continue
    if (opacity >= opaque) return t - anchorMs
  }
  return null
}

/**
 * 最长的「淡化平台」：连续 ≥ minMs、极差 ≤ eps、且数值明显低于不透明（<0.99）。
 * 「平台」= 透明度钉在淡化值上不动 —— 这就是用户看到的「卡住」。
 * 数值恒为 1 的区间不算平台（那是「根本没淡化」，不是本缺陷）。
 */
export function longestDimPlateau(samples, { minMs = THRESHOLDS.plateauMs, eps = THRESHOLDS.plateauEps } = {}) {
  let best = null
  const list = Array.isArray(samples) ? samples : []
  for (let i = 0; i < list.length; i += 1) {
    let lo = list[i][1]
    let hi = lo
    for (let j = i; j < list.length; j += 1) {
      const o = list[j][1]
      lo = Math.min(lo, o)
      hi = Math.max(hi, o)
      if (hi - lo > eps) break // 窗口内出现明显变化：这个起点不再可能构成平台
      const dur = list[j][0] - list[i][0]
      if (dur >= minMs && (lo + hi) / 2 < THRESHOLDS.opaque) {
        if (!best || dur > best.dur) best = { start: list[i][0], end: list[j][0], dur, value: (lo + hi) / 2 }
      }
    }
  }
  return best
}

/** 按 stepMs 下采样（取每条网格线上第一个到达的样本），用于「每 150ms 看一次」的口径 */
export function downsample(samples, stepMs = THRESHOLDS.jitterStepMs) {
  const out = []
  let next = -Infinity
  for (const sample of samples || []) {
    if (sample[0] < next) continue
    out.push(sample)
    next = sample[0] + stepMs
  }
  return out
}

/** 下采样后相邻两点 opacity 差的最大绝对值（呼吸式抖动指标）；样本不足给 null */
export function maxJitter(samples, stepMs = THRESHOLDS.jitterStepMs) {
  const list = downsample(samples, stepMs)
  if (list.length < 2) return null
  let max = 0
  for (let i = 1; i < list.length; i += 1) max = Math.max(max, Math.abs(list[i][1] - list[i - 1][1]))
  return Math.round(max * 1000) / 1000
}

/** 解析主进程打出的数据行（忽略损坏行，不让一条坏数据毁掉整轮） */
export function parseDataLines(stdout) {
  const out = []
  for (const raw of String(stdout || '').split('\n')) {
    const line = raw.trim()
    if (!line.startsWith(`${DATA_TAG} `)) continue
    const payload = line.slice(DATA_TAG.length + 1)
    try {
      const parsed = JSON.parse(payload)
      if (parsed && typeof parsed.scenario === 'string') out.push(parsed)
    } catch { /* 损坏行忽略 */ }
  }
  return out
}

/** 采样序列里的最小 opacity（用于「场景到底有没有真的让我们变淡」的灵敏度守卫） */
export function minOpacity(samples) {
  const list = (samples || []).map((s) => s[1]).filter((v) => Number.isFinite(v))
  return list.length ? Math.min(...list) : null
}

/**
 * 淡化样本占比：opacity < opaque 的点占比。
 * 灵敏度守卫请传 `dimmedMax`（0.9）：用默认的 0.99 会把「0.95 这种没到位的读数」当成已淡化。
 */
export function dimFraction(samples, opaque = THRESHOLDS.opaque) {
  const list = (samples || []).filter((s) => Number.isFinite(s[1]))
  if (!list.length) return null
  return list.filter((s) => s[1] < opaque).length / list.length
}

/**
 * 判定单个场景。
 * 返回 { scenario, ok, metrics, detail }：ok 为 null = 只记录（参考数据/跳过），不参与退出码。
 */
export function evaluateScenario(scenario, thresholds = THRESHOLDS) {
  const { scenario: name, samples = [], marks = [], meta = {} } = scenario || {}
  const kind = meta.kind || 'skip'
  // 移出时刻：优先用渲染层真实收到的 pointerleave，其次用驱动器打的显式锚点
  const anchor = lastMark(marks, ['pointerleave', 'pointercancel']) ?? lastMark(marks, ['exit-sent'])

  if (kind === 'recover') {
    const ms = recoveryMs(samples, anchor, thresholds.opaque)
    // 灵敏度守卫：没真的变淡过的话，「很快回满」毫无意义（会假绿）
    const dimmed = Number.isFinite(meta.dimOpacity) && meta.dimOpacity <= thresholds.dimmedMax
    const ok = meta.assert ? (dimmed && ms !== null && ms <= thresholds.recoverMs) : null
    const dwell = meta.dwellMs === undefined ? '' : `驻留 ${meta.dwellMs}ms`
    const detail = !dimmed && meta.assert
      ? `未进入淡化态（dimOpacity=${meta.dimOpacity ?? 'null'}），时间线不可信`
      : ms === null
        ? `移出后未读到 ≥${thresholds.opaque}（采样 ${samples.length} 点）${dwell ? `，${dwell}` : ''}`
        : `recover=${ms}ms（阈值 ≤${thresholds.recoverMs}ms）${dwell ? `，${dwell}` : ''}${meta.assert ? '' : '，仅参考'}`
    return {
      scenario: name,
      ok,
      metrics: { recoverMs: ms, dimOpacity: meta.dimOpacity ?? null },
      detail
    }
  }

  if (kind === 'oscillate') {
    const plateau = longestDimPlateau(samples, { minMs: thresholds.plateauMs, eps: thresholds.plateauEps })
    const ms = recoveryMs(samples, anchor, thresholds.opaque)
    const low = minOpacity(samples)
    // 灵敏度守卫：振荡期完全没变淡，说明场景没打中命中区（不是「没平台」）
    const sawDim = low !== null && low <= thresholds.dimmedMax
    const ok = meta.assert
      ? sawDim && plateau === null && ms !== null && ms <= thresholds.recoverMs
      : null
    const parts = []
    if (!sawDim && meta.assert) parts.push(`振荡期没有变淡（min opacity=${low ?? 'null'}），场景未生效`)
    parts.push(plateau
      ? `淡化平台 ${plateau.dur}ms @${plateau.value.toFixed(3)}（阈值 <${thresholds.plateauMs}ms）`
      : `无淡化平台（阈值 <${thresholds.plateauMs}ms）`)
    parts.push(ms === null ? '停手后未回满' : `recover=${ms}ms（阈值 ≤${thresholds.recoverMs}ms）`)
    return {
      scenario: name,
      ok,
      metrics: { recoverMs: ms, plateauMs: plateau?.dur ?? 0, minOpacity: low },
      detail: parts.join('；')
    }
  }

  if (kind === 'still') {
    const jitter = maxJitter(samples, thresholds.jitterStepMs)
    // 口径必须是 dimmedMax（0.9）而不是 opaque（0.99）：全段 0.95 的“没到位的淡化”不能被当成淡化态
    const dimmed = dimFraction(samples, thresholds.dimmedMax)
    // 灵敏度守卫：「一直不透明」的抖动也是 0，不能因此判绿
    const sawDim = dimmed !== null && dimmed >= 0.5
    const ok = meta.assert ? sawDim && jitter !== null && jitter <= thresholds.jitterMax : null
    const detail = !sawDim && meta.assert
      ? `未进入淡化态（淡化样本占比 ${dimmed === null ? 'null' : dimmed.toFixed(2)}），抖动不予判定`
      : jitter === null
        ? `样本不足（${samples.length} 点）`
        : `抖动 ${jitter}（阈值 ≤${thresholds.jitterMax}；${samples.length} 点，每 ${thresholds.jitterStepMs}ms 取一次）`
    return { scenario: name, ok, metrics: { jitter, dimFraction: dimmed }, detail }
  }

  return { scenario: name, ok: null, metrics: {}, detail: meta.reason ? `跳过：${meta.reason}` : '跳过' }
}

export function evaluateAll(scenarios, thresholds = THRESHOLDS) {
  return (scenarios || []).map((scn) => evaluateScenario(scn, thresholds))
}

/** 表格文本（不通过的行标 ❌，只记录的行标「参考」，跳过标「跳过」） */
export function formatReport(results) {
  const flag = (ok) => (ok === null ? '参考' : ok ? '✅ ' : '❌ ')
  const width = Math.max(2, ...results.map((r) => String(r.scenario).length))
  return results.map((r) => `[probe-timeline] ${String(r.scenario).padEnd(width)} ${flag(r.ok)} ${r.detail}`).join('\n')
}

/**
 * 总判定（纯函数）：子进程退出码 + 必备场景**真的被判为通过**，两者全绿才算通过。
 * 三类假绿都要堵住：
 *   1. 探针进程崩了仍可能打出一半数据 → 看 code；
 *   2. 必备场景缺失 → missing；
 *   3. 必备场景在场但 ok===null（assert:false / meta.kind 丢失被当跳过）→ unjudged，
 *      不能因为“行里有这个场景名”就算它通过。
 */
export function judge({ code, scenarios } = {}, thresholds = THRESHOLDS) {
  const list = Array.isArray(scenarios) ? scenarios : []
  const results = evaluateAll(list, thresholds)
  const byName = new Map(results.map((r) => [r.scenario, r]))
  const missing = REQUIRED_SCENARIOS.filter((id) => !byName.has(id))
  // 必备场景「在场但没被判定」（ok===null）= 未判定，同样算失败；判红由 failed 负责
  const unjudged = REQUIRED_SCENARIOS.filter((id) => byName.has(id) && byName.get(id).ok === null)
  const failed = results.filter((r) => r.ok === false).map((r) => r.scenario)
  const processFailed = code !== 0
  const ok = !processFailed && missing.length === 0 && unjudged.length === 0 && failed.length === 0
  return { ok, exitCode: ok ? 0 : 1, processFailed, missing, unjudged, failed, results }
}

/** 总判定的文本：逐场景表 + 缺场景/未判定/进程异常/退出码 */
export function formatJudge(verdict) {
  const lines = [formatReport(verdict.results || [])]
  if (verdict.missing?.length) lines.push(`[probe-timeline] 缺必备场景：${verdict.missing.join(', ')}（缺任何一项都不能判绿）`)
  if (verdict.unjudged?.length) {
    lines.push(`[probe-timeline] 必备场景未被判定：${verdict.unjudged.join(', ')}`
      + '（ok=null：assert 关闭或 meta.kind 丢失，不能算通过）')
  }
  if (verdict.processFailed) lines.push('[probe-timeline] 子进程退出码非 0：探针异常结束，结果不可信')
  lines.push(verdict.ok
    ? '[probe-timeline] 结论：必备场景齐全且逐项通过、进程正常 → 退出码 0'
    : `[probe-timeline] 结论：未通过（${[
      ...(verdict.processFailed ? ['进程异常'] : []),
      ...(verdict.missing?.length ? [`缺 ${verdict.missing.join('/')}`] : []),
      ...(verdict.unjudged?.length ? [`未判定 ${verdict.unjudged.join('/')}`] : []),
      ...(verdict.failed?.length ? [`判红 ${verdict.failed.join('/')}`] : [])
    ].join('，')}）→ 退出码 ${verdict.exitCode}`)
  return lines.join('\n')
}

/** 环境快照（来自数据行的 meta.env）：证明这份结果测的是什么模式/缩放/页面 */
export function describeEnv(scenarios) {
  const env = (scenarios || []).map((s) => s?.meta?.env).find(Boolean)
  if (!env) return '[probe-timeline] 环境：数据行未带 meta.env（无法确认模式）'
  return `[probe-timeline] 环境：clickThrough=${env.clickThrough === true} scale=${env.scale ?? '-'} page=${env.page ?? '-'}`
}

/** 写 CSV：每个采样点一行，文件头用注释行带出场景标记，便于人工对齐 */
export function writeCsv(scenarios, filePath) {
  const out = ['# hover-timeline probe', '# 每行：scenario,t_ms,opacity,hovering', '# 场景前的注释行带出事件标记（t_ms:type）']
  for (const scn of scenarios || []) {
    const marks = (scn.marks || []).map(([t, type]) => `${t}:${type}`).join(' ')
    out.push(`# ${scn.scenario} marks: ${marks}`)
    for (const [t, opacity, hovering] of scn.samples || []) {
      out.push(`${scn.scenario},${t},${opacity},${hovering ?? ''}`)
    }
  }
  const target = filePath || path.join(os.tmpdir(), `hover-timeline-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, `${out.join('\n')}\n`)
  return target
}

/**
 * 目录里最新的普通文件（递归）；目录不存在/为空给 null。用于 dist 新鲜度校验。
 * @returns {{ file: string, mtimeMs: number } | null}
 */
export function newestFile(dir) {
  let best = null
  const walk = (d) => {
    let entries
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const p = path.join(d, entry.name)
      if (entry.isDirectory()) {
        walk(p)
        continue
      }
      let st
      try {
        st = fs.statSync(p)
      } catch {
        continue
      }
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: p, mtimeMs: st.mtimeMs }
    }
  }
  walk(dir)
  return best
}

/**
 * dist 新鲜度校验（纯函数，路径可注入以便单测）：
 *   - `dist/pet.html` 不存在 → missing（根本没构建）
 *   - `dist` 里最新文件早于 `src/renderer` 里最新文件 → stale（改了渲染层没重新构建）
 * 为什么必须校验：时间线探针跑的是 dist 里的打包产物，拿旧 dist 测出来的数字与当前源码无关，
 * 很容易把「旧版已经/尚未有 180ms」当成结论。
 */
export function checkDistFreshness({ distDir, srcDir } = {}) {
  const petHtml = path.join(distDir, 'pet.html')
  if (!fs.existsSync(petHtml)) {
    return { ok: false, reason: 'missing', message: `[probe-timeline] 未找到 ${petHtml}（dist 没构建过）` }
  }
  const dist = newestFile(distDir)
  const src = newestFile(srcDir)
  if (dist && src && dist.mtimeMs < src.mtimeMs) {
    return {
      ok: false,
      reason: 'stale',
      distNewest: dist,
      srcNewest: src,
      message: '[probe-timeline] dist 过期：src/renderer 里有比 dist 更新的文件'
        + `（${path.basename(src.file)} ${new Date(src.mtimeMs).toISOString()}`
        + ` > ${path.basename(dist.file)} ${new Date(dist.mtimeMs).toISOString()}）`
    }
  }
  return { ok: true, reason: null, distNewest: dist, srcNewest: src, message: '' }
}

/** 起一个探针模式 Electron，收齐 stdout/stderr；超时强杀 */
function runElectron({ timeoutMs = 90000 } = {}) {
  return new Promise((resolve) => {
    const electronBin = path.join(ROOT, 'node_modules', '.bin', isWin ? 'electron.cmd' : 'electron')
    const child = spawn(electronBin, ['.'], {
      cwd: ROOT,
      env: {
        ...process.env,
        // 三个开关显式给定：外部残留的 SMOKE 会把窗口变成隐藏（丢帧/节流），DEV 会去连 dev server
        VLLM_PET_PROBE_TIMELINE: '1',
        VLLM_PET_SMOKE: '0',
        VLLM_PET_DEV: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: isWin
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => { stdout += String(c) })
    child.stderr.on('data', (c) => { stderr += String(c) })
    const killer = setTimeout(() => {
      console.error('[probe-timeline] 超时，强制结束')
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('exit', (code) => {
      clearTimeout(killer)
      resolve({ code, stdout, stderr })
    })
  })
}

/** 非数据行（启动/调试信息）在失败时打出来，便于定位，不干扰成功路径 */
function printTail(text, limit = 20) {
  const lines = String(text || '').split('\n').filter((l) => l.trim() && !l.includes(DATA_TAG))
  for (const line of lines.slice(-limit)) console.error(`  | ${line}`)
}

async function main() {
  // 先确认 dist 是当前源码构建出来的：否则测的是旧产物，数字与结论都不可信
  const freshness = checkDistFreshness({
    distDir: path.join(ROOT, 'dist'),
    srcDir: path.join(ROOT, 'src', 'renderer')
  })
  if (!freshness.ok) {
    console.error(freshness.message)
    console.error('[probe-timeline] 请先运行 npm run build 再重跑探针')
    process.exit(1)
  }

  console.log('[probe-timeline] 启动探针模式（可见窗口）…')
  const { code, stdout, stderr } = await runElectron()
  const scenarios = parseDataLines(stdout)
  if (!scenarios.length) {
    console.error(`[probe-timeline] 没有拿到任何 ${DATA_TAG} 行（exit=${code}）`)
    printTail(stderr || stdout)
    process.exit(1)
  }

  const verdict = judge({ code, scenarios })
  console.log(`\n${describeEnv(scenarios)}`)
  console.log(formatJudge(verdict))
  console.log(`[probe-timeline] CSV: ${writeCsv(scenarios, process.env.VLLM_PET_PROBE_TIMELINE_CSV)}`)

  if (verdict.exitCode !== 0) {
    console.error('[probe-timeline] 有未通过项 → 退出码 1（探针灵敏：改前基线应复现失败）')
    if (code !== 0) printTail(stderr || stdout)
  }
  process.exit(verdict.exitCode)
}

// 只有直接运行时才跑主流程（被测试 import 时不启动 Electron）
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((err) => {
    console.error('[probe-timeline] 运行失败', err)
    process.exit(1)
  })
}

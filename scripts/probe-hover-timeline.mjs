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
  jitterMax: 0.05
}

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

/** 淡化样本占比：opacity < 0.99 的点占比（「一直不透明」不能当成「稳定淡化」） */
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
    const dimmed = Number.isFinite(meta.dimOpacity) && meta.dimOpacity <= 0.9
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
    const plateau = longestDimPlateau(samples, thresholds)
    const ms = recoveryMs(samples, anchor, thresholds.opaque)
    const low = minOpacity(samples)
    // 灵敏度守卫：振荡期完全没变淡，说明场景没打中命中区（不是「没平台」）
    const sawDim = low !== null && low <= 0.9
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
    const dimmed = dimFraction(samples)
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
  const lines = results.map((r) => `[probe-timeline] ${String(r.scenario).padEnd(width)} ${flag(r.ok)} ${r.detail}`)
  const failed = results.filter((r) => r.ok === false).map((r) => r.scenario)
  const verdict = failed.length
    ? `结论：${failed.join(' / ')} 未通过（改前基线预期 E1dim / E2 为红）`
    : '结论：全部通过的场景都通过（改前基线里 E1dim / E2 应至少一个为红）'
  return [...lines, `[probe-timeline] ${verdict}`].join('\n')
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

/** 起一个探针模式 Electron，收齐 stdout/stderr；超时强杀 */
function runElectron({ timeoutMs = 90000 } = {}) {
  return new Promise((resolve) => {
    const electronBin = path.join(ROOT, 'node_modules', '.bin', isWin ? 'electron.cmd' : 'electron')
    const child = spawn(electronBin, ['.'], {
      cwd: ROOT,
      env: { ...process.env, VLLM_PET_PROBE_TIMELINE: '1' },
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
  if (!fs.existsSync(path.join(ROOT, 'dist', 'pet.html'))) {
    console.error('[probe-timeline] 未找到 dist/pet.html，请先运行 npm run build')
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

  const results = evaluateAll(scenarios)
  console.log(`\n${formatReport(results)}`)
  console.log(`[probe-timeline] CSV: ${writeCsv(scenarios, process.env.VLLM_PET_PROBE_TIMELINE_CSV)}`)

  const failed = results.some((r) => r.ok === false)
  if (failed) {
    console.log('[probe-timeline] 有断言未通过 → 退出码 1（探针灵敏：改前基线应复现失败）')
    process.exit(1)
  }
  console.log('[probe-timeline] 全部断言通过 → 退出码 0')
  process.exit(0)
}

// 只有直接运行时才跑主流程（被测试 import 时不启动 Electron）
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((err) => {
    console.error('[probe-timeline] 运行失败', err)
    process.exit(1)
  })
}

/**
 * hover-timeline-probe.js — 阶段 0 取证：端到端 opacity 时间线探针（主进程侧驱动器）
 *
 * 只在 `VLLM_PET_PROBE_TIMELINE=1` 时被 main.js 调用（见 createWindow），正常启动不加载。
 *
 * 分工：
 *   - 本文件：把 scripts/hover-timeline-sampler.js 注入渲染页，用 webContents.sendInputEvent
 *     造「进入/移出/振荡/静止」，每 16ms 采一次 `.pet-scale` 的 computed opacity，
 *     最后把**原始时间线**打成一行 `HOVER-TIMELINE-DATA <json>` 交回运行器。
 *   - scripts/probe-hover-timeline.mjs：解析数据行、按阈值判定、输出表格与 CSV。
 * 为什么判定不在主进程：判定口径要能被 `node --test` 直接 import（不启动 Electron），
 * 所以「采集」和「解释」分开，这里不做任何阈值判断。
 *
 * 说明（与方案的差异）：方案里 E1 是「悬停 30ms 后移出」。30ms 的驻留到不了淡化值，
 * 移出时 opacity 还很接近 1，180ms 延迟几乎测不出来（会假绿）。因此同时采两次：
 *   - E1   30ms 驻留 —— 保留方案原样的参考数据，**不判定**
 *   - E1dim 驻留到淡化到位 —— 承载「≤260ms 恢复」这条断言（现状应 ≥340ms）
 *
 * E4（拖动回弹）无法在这里注入：拖动是主进程用 screen.getCursorScreenPoint() 跟随**系统光标**，
 * sendInputEvent 不移动系统光标 → 只声明跳过，绝不把「没测到」当「通过」。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 数据行前缀：运行器按前缀解析（一行一个场景） */
export const DATA_TAG = 'HOVER-TIMELINE-DATA'
/** 渲染层采样器（相对仓库根） */
export const SAMPLER_FILE = path.join('scripts', 'hover-timeline-sampler.js')

/** 场景时长参数（阈值在运行器里；这里只管跑多久） */
export const DEFAULTS = {
  settleMs: 460, // 进入后等淡化到位（160ms 过渡 + 余量）
  opaqueMs: 460, // 退出后等回到不透明
  shortDwellMs: 30, // E1 原样：悬停 30ms 就移出
  sampleMs: 620, // 移出后的采样时长（覆盖 180ms 延迟 + 160ms 过渡 + 余量）
  oscMs: 600, // E2 振荡总时长
  oscHalfMs: 15, // 半周期（进 15ms / 出 15ms → 30ms 周期）
  stillMs: 3300 // E3 静止悬停时长（沿用 DEVELOPMENT.md 的 3.3s 口径）
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 跑完整套场景，逐个场景打印一行数据。
 * @param {import('electron').BrowserWindow} win
 * @param {{ root: string, log?: Function, error?: Function, opts?: object }} options
 * @returns {Promise<{ scenarios: string[] }>} 已产出的场景名
 */
export async function runHoverTimelineProbe(win, options = {}) {
  const { root, log = () => {}, error = () => {}, opts = {} } = options
  const cfg = { ...DEFAULTS, ...opts }
  const contents = win.webContents
  const js = (code) => contents.executeJavaScript(code)

  const samplerSrc = fs.readFileSync(path.join(root, SAMPLER_FILE), 'utf8')
  log('[probe-timeline] 开始采集（约 8s）：请不要移动鼠标，真实指针事件会混进时间线')
  await js(samplerSrc)

  const geom = await waitReady(contents)
  const inside = { x: Math.round(geom.w / 2), y: Math.round(geom.h / 2) }
  // 退出点取左上留白：命中矩形左边界约 36 CSS px（1 档缩放），(10, h/2) 恒在矩形外
  const outside = { x: 10, y: Math.round(geom.h / 2) }
  const base = { inside: [inside.x, inside.y], outside: [outside.x, outside.y], geom }

  const move = (pt) => contents.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y })
  const leave = () => contents.sendInputEvent({ type: 'mouseLeave' })
  const startSampling = () => js('window.__hoverTimeline.start()')
  const mark = (label) => js(`window.__hoverTimeline.mark(${JSON.stringify(label)})`)
  const stopSampling = () => js('window.__hoverTimeline.stop()')
  const scenarios = []
  const emit = (name, meta, data) => {
    scenarios.push(name)
    const record = {
      scenario: name,
      samples: Array.isArray(data?.samples) ? data.samples : [],
      marks: Array.isArray(data?.marks) ? data.marks : [],
      meta: { ...base, ...meta }
    }
    log(`${DATA_TAG} ${JSON.stringify(record)}`)
  }

  // ---- E1（方案原样：驻留 30ms）：只留参考数据，不判定 ----
  move(outside)
  await sleep(cfg.opaqueMs)
  await startSampling()
  move(inside)
  await sleep(cfg.shortDwellMs)
  await mark('exit-request')
  leave()
  move(outside)
  await mark('exit-sent')
  await sleep(cfg.sampleMs)
  emit('E1', { kind: 'recover', assert: false, dwellMs: cfg.shortDwellMs, note: '驻留 30ms 到不了淡化值，仅作参考' }, await stopSampling())

  // ---- E1dim（驻留到淡化到位）：承载「移出后 ≤260ms 回满」断言 ----
  move(outside)
  await sleep(cfg.opaqueMs)
  move(inside)
  const dim = await waitOpacity(contents, (o) => o !== null && o <= 0.45, cfg.settleMs)
  if (!dim || dim.opacity === null || dim.opacity > 0.9) {
    error(`[probe-timeline] 警告：${cfg.settleMs}ms 内没等到淡化到位（opacity=${dim?.opacity ?? 'null'}），E1dim 将判红`)
  }
  await startSampling()
  await sleep(60) // 先留几条淡化平台样本，便于人工核对
  await mark('exit-request')
  leave()
  move(outside)
  await mark('exit-sent')
  await sleep(cfg.sampleMs)
  emit('E1dim', {
    kind: 'recover',
    assert: true,
    dimOpacity: dim?.opacity ?? null,
    note: '驻留到淡化到位后移出'
  }, await stopSampling())

  // ---- E2（30ms 周期振荡 600ms 后停手）：不得出现淡化平台 ----
  move(outside)
  await sleep(cfg.opaqueMs)
  await startSampling()
  const oscStart = Date.now()
  while (Date.now() - oscStart < cfg.oscMs) {
    move(inside)
    await sleep(cfg.oscHalfMs)
    move(outside)
    await sleep(cfg.oscHalfMs)
  }
  move(outside) // 停手前确保最后一条是「移出」
  await mark('exit-sent')
  await sleep(cfg.sampleMs)
  emit('E2', { kind: 'oscillate', assert: true, oscMs: cfg.oscMs, oscHalfMs: cfg.oscHalfMs }, await stopSampling())

  // ---- E3（指针停在宠物上不动 3.3s）：opacity 不得呼吸式抖动 ----
  move(inside)
  const dim3 = await waitOpacity(contents, (o) => o !== null && o <= 0.45, cfg.settleMs)
  if (!dim3 || dim3.opacity === null || dim3.opacity > 0.9) {
    error(`[probe-timeline] 警告：${cfg.settleMs}ms 内没等到淡化到位（opacity=${dim3?.opacity ?? 'null'}），E3 将判红`)
  }
  await startSampling()
  await sleep(cfg.stillMs)
  emit('E3', { kind: 'still', assert: true, stillMs: cfg.stillMs }, await stopSampling())
  move(outside)

  // ---- E4（拖动回弹）：无法注入，显式跳过 ----
  error('[probe-timeline] E4 跳过：拖动跟随系统光标，sendInputEvent 不移动 OS 光标')
  emit('E4', { kind: 'skip', assert: false, reason: '拖动需移动系统光标，sendInputEvent 不移动 OS 光标' }, null)

  return { scenarios }
}

/** 等渲染页就绪：拿到容器尺寸且悬停淡化确实启用（关掉的话所有透明度都会是 1，判定会假绿） */
async function waitReady(contents, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await contents.executeJavaScript('window.__hoverTimeline?.probe?.() ?? null')
    if (last && last.w > 0 && last.h > 0) {
      if (!last.fadeEnabled) {
        throw new Error('悬停淡化未启用（.hover-fade-enabled 缺失）：探针测不出时间线，请用默认配置的临时 userData 重跑')
      }
      return last
    }
    await sleep(50)
  }
  throw new Error(`渲染页未就绪：拿不到 #app 尺寸（最后读数 ${JSON.stringify(last)}）`)
}

/** 轮询 opacity 直到满足条件或超时（返回最后一次读数） */
async function waitOpacity(contents, predicate, timeoutMs, stepMs = 16) {
  const deadline = Date.now() + timeoutMs
  let st = null
  while (Date.now() < deadline) {
    st = await contents.executeJavaScript('window.__hoverTimeline.probe()')
    if (st && predicate(st.opacity)) return st
    await sleep(stepMs)
  }
  return st
}

/**
 * main.js — Electron 主进程：透明无边框桌宠窗口 + 托盘 + 轮询服务 + IPC
 *
 * 环境变量：
 *   VLLM_PET_DEV=1    加载 vite dev server（http://localhost:5173/pet.html）
 *   VLLM_PET_SMOKE=1  冒烟模式：临时 userData、隐藏窗口、截图后自动退出
 *   VLLM_PET_PROBE_TIMELINE=1  时间线探针模式（阶段 0 取证）：临时 userData、**可见**窗口、
 *     关闭后台节流，跑完 opacity 时间线后自动退出（入口：scripts/probe-hover-timeline.mjs）
 *     注意：探针模式不读 VLLM_PET_SMOKE_*，且**不覆盖**穿透会话（只测指针模式的 CSS 时间线）
 */
import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  screen,
  nativeImage,
  powerMonitor,
  dialog,
  shell,
  clipboard
} from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { ConfigStore } from './config-store.js'
import { createHoverMonitor, sampleCursorOnce, shouldRunHoverMonitor } from './hover-monitor.js'
import { resolveProbeMode, runHoverTimelineProbe } from './hover-timeline-probe.js'
import { PollerService } from './poller-service.js'
import { UpdateService } from './updater.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const BASE_W = 240
const BASE_H = 280
/* 状态气泡已收入舞台底部留白区，窗口无需额外加高 */
const STATUS_H = 0

/** 按缩放与是否显示状态文本计算窗口尺寸 */
function windowSize(config) {
  const scale = Number(config.window?.scale) > 0 ? Number(config.window.scale) : 1
  const extra = config.showStatus === false ? 0 : STATUS_H
  return [Math.round(BASE_W * scale), Math.round((BASE_H + extra) * scale)]
}

/* ---------------- 运行模式（三个独立开关，纯函数在 hover-timeline-probe.js） ---------------- */
// 探针模式只借用冒烟的「临时 userData + 不建托盘/更新」两件事：
// 它不继承 VLLM_PET_SMOKE_* 的任何入口（PAGE/SIZE/HASH/APIBASE/SCALE/DELAY 仍由 SMOKE 把关），
// 也不会因为外部残留 VLLM_PET_SMOKE=1 变成隐藏窗口（spawner 显式把 SMOKE/DEV 置 0）。
const MODE = resolveProbeMode(process.env)
const PROBE_TIMELINE = MODE.probe
const SMOKE = MODE.smoke
const EPHEMERAL = MODE.ephemeral
const DEV = MODE.dev

if (PROBE_TIMELINE) {
  // 160ms 级的时间线不能被后台节流扭曲；只在探针模式追加，正常运行零影响
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-background-timer-throttling')
}

if (EPHEMERAL) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-pet-smoke-'))
  app.setPath('userData', tmp)
  console.log(`[${PROBE_TIMELINE ? 'probe-timeline' : 'smoke'}] userData =`, tmp)
}

/**
 * 平台闸门：只有 Windows/macOS 进入「穿透 + 悬停」路径（阶段 0 裁决 §2.2）。
 * Linux 恒 false，理由（实测，勿随手加回来）：
 *   1) 上游 electron#52456：43.x 在 X11 上 setIgnoreMouseEvents 不生效，点击被吞；
 *   2) 穿透模式（ignore=true）下 screen.getCursorScreenPoint() 读数冻结 —— 单信号无法自证，
 *      冻结检测不成立，只能靠平台闸门。
 * 保留 true 的前提：该平台通过阶段 0 裁决 §3「2A」的三项实测（穿透有效 / forward 有效 / 读数不冻结）。
 */
const HOVER_SUPPORTED_PLATFORMS = ['win32', 'darwin']
const HOVER_SUPPORTED = HOVER_SUPPORTED_PLATFORMS.includes(process.platform)
// 穿透悬停诊断日志：VLLM_PET_DEBUG_HOVER=1 打开（默认关闭 → 下面所有分支都不执行，零性能影响）
const HOVER_DEBUG = process.env.VLLM_PET_DEBUG_HOVER === '1'
const hoverDebug = HOVER_DEBUG ? (msg) => console.log('[hover-debug]', msg) : null

let win = null
let settingsWin = null
let hoverMonitor = null
let hoverMode = false // 当前推给渲染层的「穿透悬停会话是否激活」
let powerPaused = false // 锁屏/休眠（与 power:pause 广播同步）
let tray = null
let store = null
let poller = null
let updater = null
let dragSession = null
// 每个错误码只弹一次托盘气泡，避免更新循环里反复打扰
let lastBalloonCode = null
// 托盘更新项的上一次文案：进度推送时只改数字就不必重建整个菜单（避免托盘闪烁）
let lastTrayHintKey = null

/* ---------------- 穿透悬停监控 ---------------- */
/**
 * 会话条件：穿透开 + 悬停功能开 + 窗口可见 + 未最小化 + 未锁屏 + 非冒烟（+ 平台支持）。
 * 平台不支持时 shouldRunHoverMonitor 恒 false → 零行为（不起定时器、不推送、状态不变）。
 * 探针模式也传 smoke=true：时间线探针只覆盖指针模式，不进穿透会话（否则指针确认链路会混进时间线）。
 */
function hoverSessionActive() {
  if (!win || win.isDestroyed()) return false
  const config = store.load()
  return shouldRunHoverMonitor({
    supported: HOVER_SUPPORTED,
    clickThrough: !!config.window?.clickThrough,
    enabled: config.hoverFade?.enabled !== false,
    visible: win.isVisible(),
    minimized: win.isMinimized(),
    locked: powerPaused,
    smoke: SMOKE || PROBE_TIMELINE
  })
}

function initHoverMonitor() {
  if (hoverMonitor) return hoverMonitor
  hoverMonitor = createHoverMonitor({
    supported: HOVER_SUPPORTED,
    getCursor: () => screen.getCursorScreenPoint(),
    getBounds: () => (win && !win.isDestroyed() ? win.getContentBounds() : null),
    send: (payload) => {
      if (win && !win.isDestroyed()) win.webContents.send('hover:cursor', payload)
    },
    log: (...args) => console.warn(...args),
    debug: hoverDebug,
    // 监控自己判定「读不到全局光标」→ 渲染层回到指针模式（失焦复位等行为也随之恢复）
    onDegrade: () => {
      hoverMode = false
      if (win && !win.isDestroyed()) win.webContents.send('hover:mode', { clickThrough: false })
    }
  })
  return hoverMonitor
}

/**
 * 同步「模式 + 监控」。
 * - 进入会话：先推模式（渲染层据此停用 blur 复位），再启动监控（首采样即种子）
 * - 退出会话：停监控（内部会推 null 清状态）再推模式
 * - `resend`：页面加载完成/重载后的握手，强制重发一次模式与当前光标
 */
function syncHoverMonitor({ resend = false } = {}) {
  if (!win || win.isDestroyed()) return
  initHoverMonitor()
  const active = hoverSessionActive()
  if (active === hoverMode) {
    if (active && resend) {
      win.webContents.send('hover:mode', { clickThrough: true })
      hoverMonitor.sync()
    }
    return
  }
  hoverMode = active
  if (active) {
    hoverDebug?.(`session: 进入穿透悬停会话（supported=${HOVER_SUPPORTED}）`)
    win.webContents.send('hover:mode', { clickThrough: true })
    hoverMonitor.start()
  } else {
    const config = store.load()
    hoverDebug?.(`session: 退出穿透悬停会话（clickThrough=${!!config.window?.clickThrough} enabled=${
      config.hoverFade?.enabled !== false} visible=${win?.isVisible?.()} minimized=${win?.isMinimized?.()} locked=${powerPaused}）`)
    hoverMonitor.stop()
    win.webContents.send('hover:mode', { clickThrough: false })
  }
}

/* ---------------- 窗口 ---------------- */
function createWindow() {
  const config = store.load()
  // 冒烟模式可用环境变量指定页面与窗口尺寸（便于截预览页/大尺寸）
  const smokePage = SMOKE ? (process.env.VLLM_PET_SMOKE_PAGE || 'pet.html') : null
  const smokeSize = SMOKE && process.env.VLLM_PET_SMOKE_SIZE
    ? process.env.VLLM_PET_SMOKE_SIZE.split('x').map(Number)
    : null
  const [w, h] = smokeSize || windowSize(config)

  let x = config.window?.x
  let y = config.window?.y
  if (typeof x !== 'number' || typeof y !== 'number') {
    const area = screen.getPrimaryDisplay().workArea
    x = area.x + area.width - w - 40
    y = area.y + area.height - h - 20
  }

  win = new BrowserWindow({
    width: w,
    height: h,
    x,
    y,
    transparent: true,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: MODE.visible,
    alwaysOnTop: config.window?.alwaysOnTop !== false,
    opacity: config.window?.opacity ?? 1,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  win.setAlwaysOnTop(config.window?.alwaysOnTop !== false, 'screen-saver')
  // 在所有桌面空间可见（macOS Spaces / Linux 工作区）：左右切换桌面时宠物不消失
  win.setVisibleOnAllWorkspaces(config.window?.allWorkspaces !== false, { visibleOnFullScreen: true })
  if (config.window?.clickThrough) win.setIgnoreMouseEvents(true, { forward: true })

  if (DEV) {
    win.loadURL('http://localhost:5173/pet.html')
  } else {
    // 冒烟可经 VLLM_PET_SMOKE_HASH 带 hash（预览页 #skin=..&state=..）
    win.loadFile(path.join(ROOT, 'dist', smokePage || 'pet.html'), {
      hash: SMOKE ? (process.env.VLLM_PET_SMOKE_HASH || '') : ''
    })
  }

  // 穿透悬停：页面加载完成后握手（重发模式 + 当前光标），窗口可见性/最小化变化时同步
  initHoverMonitor()
  win.webContents.on('did-finish-load', () => syncHoverMonitor({ resend: true }))
  win.on('show', () => syncHoverMonitor())
  win.on('hide', () => syncHoverMonitor())
  win.on('minimize', () => syncHoverMonitor())
  win.on('restore', () => syncHoverMonitor())
  win.on('closed', () => {
    hoverMonitor?.stop()
    hoverMode = false
    win = null
  })
  if (SMOKE) runSmokeCapture()
  if (PROBE_TIMELINE) runTimelineProbeCapture()
  return win
}

/** 配置变更后即时应用窗口相关字段 */
function applyWindowConfig(config) {
  if (!win) return
  win.setSize(...windowSize(config))
  win.setAlwaysOnTop(config.window?.alwaysOnTop !== false, 'screen-saver')
  win.setVisibleOnAllWorkspaces(config.window?.allWorkspaces !== false, { visibleOnFullScreen: true })
  win.setIgnoreMouseEvents(!!config.window?.clickThrough, { forward: true })
  if (typeof config.window?.opacity === 'number') win.setOpacity(config.window.opacity)
  // 穿透或功能开关变了 → 会话条件随之变化（不改 setIgnoreMouseEvents 的任何语义）
  syncHoverMonitor()
}

/* ---------------- 托盘 ---------------- */
function createTray() {
  const iconPath = path.join(ROOT, 'build', 'icons', 'trayTemplate.png')
  let image = nativeImage.createFromPath(iconPath)
  if (image.isEmpty()) image = nativeImage.createEmpty()
  if (process.platform === 'darwin') image.setTemplateImage(true)

  tray = new Tray(image)
  tray.setToolTip('vLLM Pet · 小V')
  rebuildTrayMenu()
}

function rebuildTrayMenu() {
  if (!tray) return
  const config = store.load()
  const menu = Menu.buildFromTemplate([
    { label: '⚙️ 打开设置', click: () => openSettingsWindow() },
    ...updateMenuItems(),
    { type: 'separator' },
    {
      label: '窗口置顶',
      type: 'checkbox',
      checked: config.window?.alwaysOnTop !== false,
      click: (item) => store.save({ window: { alwaysOnTop: item.checked } }) && applyAndRefresh()
    },
    // Windows 没有桌面空间概念，该选项仅 macOS/Linux 展示
    ...(process.platform === 'win32' ? [] : [{
      label: '在所有桌面显示',
      type: 'checkbox',
      checked: config.window?.allWorkspaces !== false,
      click: (item) => store.save({ window: { allWorkspaces: item.checked } }) && applyAndRefresh()
    }]),
    {
      label: '鼠标穿透',
      type: 'checkbox',
      checked: !!config.window?.clickThrough,
      click: (item) => store.save({ window: { clickThrough: item.checked } }) && applyAndRefresh()
    },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ])
  tray.setContextMenu(menu)
  const state = updater?.getState?.()
  if (state?.phase === 'failed' && state.errorCode) {
    tray.setToolTip(`vLLM Pet · 更新失败（${state.errorCode}）`)
  } else if (state?.phase === 'staged') {
    tray.setToolTip(`vLLM Pet · 更新已就绪${state.version ? ` v${state.version}` : ''}`)
  } else {
    tray.setToolTip('vLLM Pet · 小V')
  }
}

/**
 * 托盘里的更新项：完全由 updater 的状态对象算出（取代旧的 progressText 旁路），
 * 所以「检查中 / 下载中 / 已就绪 / 失败」不会各自说一套。
 */
function updateMenuItems() {
  const item = updater?.trayItem?.() || { label: '🔄 检查更新', enabled: false, action: 'none' }
  const items = []
  if (item.action === 'details') {
    items.push({ label: item.label, enabled: true, click: () => showUpdateFailure() })
  } else if (item.action === 'cancel') {
    // 下载期可点：中止请求 → 下载层清 .part → 状态复位（就绪之后不提供取消）
    items.push({ label: item.label, enabled: true, click: () => updater.cancel() })
  } else if (item.action === 'check') {
    items.push({
      label: item.label,
      enabled: true,
      click: () => updater.check({ manual: true }).catch(() => {})
    })
  } else {
    items.push({ label: item.label, enabled: false })
  }
  // 有保留的安装包（停止自动安装后）才出现「重试安装」；就绪/安装中不出现
  if (updater?.canRetryInstall?.()) {
    items.push({
      label: '🔁 重试安装（用保留的安装包）',
      click: () => {
        updater.retryInstall().then((res) => {
          if (!res?.ok) showUpdateFailure()
        })
      }
    })
  }
  return items
}

/** 失败详情：原因 + 建议 + 安装包路径 + 日志路径（退出码只作诊断字段） */
function showUpdateFailure() {
  const failure = updater?.getLastFailure?.()
  if (!failure) {
    updater?.check({ manual: true }).catch(() => {})
    return
  }
  const detail = [
    failure.detail ? `诊断：${failure.detail}` : null,
    `建议：${failure.hint}`,
    failure.pkgPath ? `保留的安装包：${failure.pkgPath}` : null,
    `日志：${failure.logPath}`
  ]
    .filter(Boolean)
    .join('\n')
  const buttons = ['复制诊断信息', '打开日志文件夹', '关闭']
  dialog
    .showMessageBox(settingsWin || win || undefined, {
      type: 'warning',
      message: `更新失败：${failure.title}（${failure.code}）`,
      detail,
      buttons,
      noLink: true
    })
    .then((r) => {
      const picked = buttons[r.response]
      if (picked === '复制诊断信息') clipboard.writeText(buildDiagnostics(failure))
      else if (picked === '打开日志文件夹' && failure.logPath) shell.showItemInFolder(failure.logPath)
    })
    .catch(() => {})
}

/** 诊断文本：码 + 详情 + 版本 + 日志路径（「复制诊断信息」与面板共用） */
function buildDiagnostics(failure) {
  return [
    `vLLM Pet 更新诊断`,
    `版本：v${app.getVersion()}`,
    `平台：${process.platform}-${process.arch}`,
    `错误码：${failure.code} ${failure.title ? `（${failure.title}）` : ''}`,
    failure.detail ? `诊断：${failure.detail}` : null,
    failure.pkgPath ? `保留的安装包：${failure.pkgPath}` : null,
    `日志：${failure.logPath}`,
    `时间：${new Date().toISOString()}`
  ]
    .filter(Boolean)
    .join('\n')
}

/** 更新状态变化：重建托盘（文案真变才重建）+ 推给设置面板 + 失败时弹一次托盘气泡 */
function onUpdateState(state) {
  const item = updater?.trayItem?.()
  const key = item ? `${item.label}|${item.enabled}` : ''
  if (key !== lastTrayHintKey) {
    lastTrayHintKey = key
    rebuildTrayMenu()
  }
  for (const w of [win, settingsWin]) {
    try {
      if (w && !w.isDestroyed?.()) w.webContents.send('update:state', state)
    } catch {
      /* 窗口正在关闭：忽略 */
    }
  }
  if (state.phase === 'failed' && state.errorCode) {
    if (state.errorCode !== lastBalloonCode) {
      lastBalloonCode = state.errorCode
      try {
        // Windows 专用；其他平台是 no-op
        tray?.displayBalloon?.({
          iconType: 'warning',
          title: 'vLLM Pet · 更新失败',
          content: `更新失败（${state.errorCode}），点击托盘菜单查看详情。`
        })
      } catch {
        /* 平台上不支持气泡：托盘菜单项仍能看到失败 */
      }
    }
  } else {
    lastBalloonCode = null
  }
}

function applyAndRefresh() {
  applyWindowConfig(store.load())
  rebuildTrayMenu()
}

/* ---------------- 设置窗口 ---------------- */
function openSettingsWindow() {
  if (settingsWin) {
    settingsWin.focus()
    return
  }
  settingsWin = new BrowserWindow({
    width: 480,
    height: 700,
    minWidth: 420,
    minHeight: 560,
    show: !SMOKE,
    title: 'vLLM Pet 设置',
    autoHideMenuBar: true,
    backgroundColor: '#0e1a22',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  if (process.platform === 'darwin') app.dock?.show()
  if (DEV) {
    settingsWin.loadURL('http://localhost:5173/settings.html')
  } else {
    settingsWin.loadFile(path.join(ROOT, 'dist', 'settings.html'))
  }
  settingsWin.on('closed', () => {
    settingsWin = null
    // 设置窗关闭后恢复无 Dock 图标（桌宠常驻托盘）
    if (process.platform === 'darwin' && !SMOKE) app.dock?.hide()
  })
  // 面板是后打开的：加载完成后主动推一次当前状态，否则「启动恢复出的失败」在面板里看不到
  settingsWin.webContents.on('did-finish-load', () => {
    const state = updater?.getState?.()
    if (!state) return
    try {
      if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('update:state', state)
    } catch {
      /* 窗口正在关闭：忽略 */
    }
  })
}

/* ---------------- 皮肤目录 ---------------- */
function skinsDir() {
  return path.join(app.getPath('userData'), 'skins')
}

function listSkins() {
  const list = [{ name: 'default-robot', displayName: '小V · 默认机器人', builtin: true }]
  try {
    for (const entry of fs.readdirSync(skinsDir(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const skinFile = path.join(skinsDir(), entry.name, 'skin.json')
      if (!fs.existsSync(skinFile)) continue
      try {
        const json = JSON.parse(fs.readFileSync(skinFile, 'utf8'))
        list.push({
          name: entry.name,
          displayName: json.displayName || entry.name,
          builtin: false
        })
      } catch { /* 跳过损坏皮肤 */ }
    }
  } catch { /* skins 目录不存在 */ }
  return list
}

function loadSkin(name) {
  if (typeof name !== 'string' || /[\\/]|\.\./.test(name)) return null
  const dir = path.join(skinsDir(), name)
  const skinFile = path.join(dir, 'skin.json')
  if (!fs.existsSync(skinFile)) return null
  try {
    const json = JSON.parse(fs.readFileSync(skinFile, 'utf8'))
    const assets = {}
    for (const file of fs.readdirSync(dir)) {
      const ext = path.extname(file).toLowerCase()
      const mime = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext]
      if (!mime) continue
      const buf = fs.readFileSync(path.join(dir, file))
      assets[file] = `data:${mime};base64,${buf.toString('base64')}`
    }
    return { ...json, name, assets }
  } catch {
    return null
  }
}

/* ---------------- 拖动 ---------------- */
function startDrag() {
  if (!win || dragSession) return
  const startCursor = screen.getCursorScreenPoint()
  const [startX, startY] = win.getPosition()
  dragSession = setInterval(() => {
    if (!win) return
    const cursor = screen.getCursorScreenPoint()
    win.setPosition(startX + cursor.x - startCursor.x, startY + cursor.y - startCursor.y)
  }, 16)
}

function endDrag() {
  if (!dragSession) return
  clearInterval(dragSession)
  dragSession = null
  if (win) {
    const [x, y] = win.getPosition()
    store.save({ window: { x, y } })
  }
}

/* ---------------- IPC ---------------- */
function registerIpc() {
  ipcMain.handle('config:get', () => store.load())
  ipcMain.handle('config:save', (_e, patch) => {
    const saved = store.save(patch && typeof patch === 'object' ? patch : {})
    applyWindowConfig(saved)
    rebuildTrayMenu()
    poller.restart()
    // 通知宠物窗口应用新配置（动画映射/皮肤/睡眠时长等）
    win?.webContents.send('config:changed', saved)
    return saved
  })
  ipcMain.handle('skins:list', () => listSkins())
  ipcMain.handle('skins:load', (_e, name) => loadSkin(name))
  ipcMain.handle('update:check', () => updater?.check({ manual: true }))
  // 取消只作用于下载阶段；其它阶段返回 { ok: false, reason }（界面据此不提供取消）
  ipcMain.handle('update:cancel', () => updater?.cancel() || { ok: false, reason: 'no-updater' })
  // 用保留的安装包重试安装（拉起助手并退出）
  ipcMain.handle('update:retry-install', () => updater?.retryInstall() || { ok: false, reason: 'no-updater' })
  // 在系统文件管理器中定位日志
  ipcMain.handle('update:open-log', () => {
    const logPath = updater?.log?.logPath
    if (!logPath) return { ok: false, reason: 'no-log' }
    shell.showItemInFolder(logPath)
    return { ok: true, logPath }
  })
  // 只读：最近一次失败详情 + 诊断文本（面板的「复制诊断信息」用）
  ipcMain.handle('update:failure', () => {
    const failure = updater?.getLastFailure?.()
    // canRetryInstall 只汇报主进程已有的门禁结果（包在不在/版本够不够/是否忙碌），不由渲染层重算
    const canRetryInstall = updater?.canRetryInstall?.() === true
    if (!failure) return { canRetryInstall, diagnostics: null }
    return { ...failure, canRetryInstall, diagnostics: buildDiagnostics(failure) }
  })
  ipcMain.on('settings:open', () => openSettingsWindow())
  ipcMain.on('window:click-through', (_e, v) => {
    store.save({ window: { clickThrough: !!v } })
    applyAndRefresh()
  })
  ipcMain.on('window:always-on-top', (_e, v) => {
    store.save({ window: { alwaysOnTop: !!v } })
    applyAndRefresh()
  })
  // 穿透悬停：渲染层启动/重载后主动拉取一次（避免「启动时光标已在宠物上却不淡化」）
  ipcMain.handle('hover:cursor:get', () => {
    // 握手必须拿到「此刻」的光标：复用 sync 的单次采样（不重启轮询、不加权威）。
    // 不能直接返回 getState().cursor —— 事件源会话里轮询已停，那是上一次推送的残值，
    // 页面重载后光标已移出窗口时会“驻留淡化”。
    const cursor = hoverMode && hoverMonitor ? hoverMonitor.sync() : null
    if (HOVER_DEBUG) {
      const st = hoverMonitor?.getState?.() || {}
      hoverDebug?.(`handshake: mode=${hoverMode} cursor=${cursor ? 'inside' : 'null'} source=${st.source ?? '-'} running=${!!st.running} seed=${!!st.seed}`)
    }
    const state = hoverMonitor?.getState?.() || {}
    return {
      clickThrough: hoverMode,
      cursor: cursor ?? null,
      // 调试/验收用：来源与是否在轮询（渲染层不依赖这两个字段）
      source: state.source ?? null,
      running: !!state.running
    }
  })
  // 阶段 3：事件饥饿单发复核的**纯采样**通道（与上面的握手并列，但**不调 sync()**）。
  // 只回答「此刻光标在哪」：不带会话/权威/推送副作用，读了不会改变任何主进程状态。
  ipcMain.handle('hover:cursor:peek', () => sampleCursorOnce({
    getCursor: () => screen.getCursorScreenPoint(),
    getBounds: () => (win && !win.isDestroyed() ? win.getContentBounds() : null)
  }))
  // 渲染层收到「带坐标的转发指针事件」时上报一次 → 事件源取得权威、主进程停轮询
  ipcMain.on('hover:event', () => hoverMonitor?.reportEvent({ hasCoords: true }))
  // 渲染层诊断（VLLM_PET_DEBUG_HOVER=1）：状态源/锁存/清状态调用栈统一在终端打印
  ipcMain.on('hover:debug', (_e, msg) => hoverDebug?.(`[renderer] ${msg}`))
  ipcMain.on('drag:start', startDrag)
  ipcMain.on('drag:end', endDrag)
  ipcMain.on('app:quit', () => app.quit())
}

/* ---------------- 冒烟模式 ---------------- */
function runSmokeCapture() {
  const deadline = setTimeout(() => {
    console.error('[smoke] 超时：页面未就绪')
    app.exit(1)
  }, 20000)

  win.webContents.once('did-finish-load', () => {
    // 默认 2.5s；需要捕获离线等延迟状态时用 VLLM_PET_SMOKE_DELAY 加大
    const delay = Math.max(0, Number(process.env.VLLM_PET_SMOKE_DELAY) || 2500)
    setTimeout(async () => {
      // 精度探针：只在冒烟模式下、且显式请求时生效（正常运行路径零影响）
      if (process.env.VLLM_PET_SMOKE_HOVER_PROBE === '1') {
        try {
          const probe = fs.readFileSync(path.join(ROOT, 'scripts', 'hover-probe.js'), 'utf8')
          const result = String(await win.webContents.executeJavaScript(probe))
          console.log('[hover-probe]', result)
          clearTimeout(deadline)
          // 探针自己给出结论：fail=0 才算通过（便于 scripts/probe-hover.mjs 汇总三档）
          app.exit(/\bfail=0\b/.test(result) ? 0 : 1)
        } catch (err) {
          console.error('[hover-probe] 采样失败', err)
          clearTimeout(deadline)
          app.exit(1)
        }
        return
      }
      try {
        if (process.env.VLLM_PET_SMOKE_DEBUG) {
          const dbg = await win.webContents.executeJavaScript(`(() => {
            const el = document.querySelector('.pet-status')
            if (!el) return 'no-el'
            const r = el.getBoundingClientRect()
            return JSON.stringify({ rectW: r.width, styleW: el.style.width,
              iw: innerWidth, text: el.textContent, bodyChildren: document.body.children.length })
          })()`)
          console.log('[smoke-debug]', dbg)
        }
        const image = await win.webContents.capturePage()
        const out = path.join(process.cwd(), 'smoke-pet.png')
        fs.writeFileSync(out, image.toPNG())
        console.log('[smoke] 截图已保存:', out)
        clearTimeout(deadline)
        app.exit(0)
      } catch (err) {
        console.error('[smoke] 截图失败', err)
        clearTimeout(deadline)
        app.exit(1)
      }
    }, 2500)
  })
}

/* ---------------- 时间线探针模式 ---------------- */
/**
 * 阶段 0 取证：把可见窗口下的 opacity 时间线跑一遍，逐场景打印 HOVER-TIMELINE-DATA 行。
 * 判定（阈值 / 红绿）在 scripts/probe-hover-timeline.mjs，主进程只负责跑场景与退出码。
 */
function runTimelineProbeCapture() {
  const deadline = setTimeout(() => {
    console.error('[probe-timeline] 超时：场景未跑完')
    app.exit(1)
  }, 60000)
  win.webContents.once('did-finish-load', async () => {
    try {
      const config = store.load()
      await runHoverTimelineProbe(win, {
        root: ROOT,
        log: (m) => console.log(m),
        error: (m) => console.error(m),
        // 环境快照写进每个数据行：事后能确认「测的是指针模式、几档缩放、哪个页面」
        env: {
          clickThrough: hoverMode,
          scale: Number(config.window?.scale) > 0 ? Number(config.window.scale) : 1,
          page: 'pet.html'
        }
      })
      clearTimeout(deadline)
      app.exit(0)
    } catch (err) {
      console.error('[probe-timeline] 运行失败', err)
      clearTimeout(deadline)
      app.exit(1)
    }
  })
}

/* ---------------- 生命周期 ---------------- */
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) { win.show(); win.focus() }
  })

  app.whenReady().then(() => {
    if (process.platform === 'darwin') app.dock?.hide()
    store = new ConfigStore(app.getPath('userData'))
    // 冒烟模式可预置服务地址（指向 mock-vllm 做端到端验证）
    if (SMOKE && process.env.VLLM_PET_SMOKE_APIBASE) {
      store.save({ apiBase: process.env.VLLM_PET_SMOKE_APIBASE })
    }
    // 冒烟模式可预置缩放，验证放大后状态文本布局
    if (SMOKE && process.env.VLLM_PET_SMOKE_SCALE) {
      const s = Number(process.env.VLLM_PET_SMOKE_SCALE)
      if (Number.isFinite(s) && s > 0) store.save({ window: { scale: s } })
    }
    // 冒烟模式可预置皮肤，验证内置换色皮肤渲染
    if (SMOKE && process.env.VLLM_PET_SMOKE_SKIN) {
      store.save({ skin: process.env.VLLM_PET_SMOKE_SKIN })
    }
    registerIpc()
    createWindow()
    if (!EPHEMERAL) {
      createTray()
      poller = new PollerService({
        getConfig: () => store.load(),
        onStatus: (snap) => win?.webContents.send('status:update', snap)
      })
      poller.start()
      updater = new UpdateService({
        // 自动检查 6 小时节流：读/写 config.update.lastCheckAt
        getUpdateConfig: () => store.load().update || {},
        markCheckedAt: (ts) => store.save({ update: { lastCheckAt: ts } }),
        onState: (state) => onUpdateState(state),
        parentWindow: () => settingsWin || win
      })
      // 启动恢复：上次装完有没有生效只看版本（失败时保留安装包并把原因带回来）
      updater.recover()
      // recover 没有凭据时不会触发状态变化，这里手动刷一次，让托盘项从「不可点」变为可用
      rebuildTrayMenu()
      updater.scheduleAutoCheck()
      // 锁屏/系统休眠时暂停动画与轮询（省电）；恢复时 poller.start() 立即重新采样
      const setPowerPaused = (paused) => {
        powerPaused = !!paused
        win?.webContents.send('power:pause', paused)
        if (paused) poller?.stop()
        else poller?.start()
        // 锁屏/休眠：立即停穿透悬停并清状态；解锁/唤醒按当前光标重新判定
        syncHoverMonitor()
      }
      powerMonitor.on('suspend', () => setPowerPaused(true))
      powerMonitor.on('resume', () => setPowerPaused(false))
      powerMonitor.on('lock-screen', () => setPowerPaused(true))
      powerMonitor.on('unlock-screen', () => setPowerPaused(false))
      // 首次运行（未配置服务地址）自动打开设置窗口
      if (!store.load().apiBase) openSettingsWindow()
    } else {
      // 冒烟模式仍创建 poller 以验证装配；apiBase 默认空 → 不会访问外网
      poller = new PollerService({
        getConfig: () => store.load(),
        onStatus: (snap) => {
          console.log(`[${PROBE_TIMELINE ? 'probe-timeline' : 'smoke'}] state =`, snap.state, 'hint =', snap.hint || '', 'err =', snap.error || '')
          win?.webContents.send('status:update', snap)
        }
      })
      poller.start()
    }
  })

  app.on('window-all-closed', () => {
    // 桌宠常驻托盘，关窗不退出；仅非 darwin 且无托盘时退出
    if (EPHEMERAL) app.quit()
  })
  app.on('before-quit', () => {
    // 已暂存的 Windows 更新在这一刻才启动助手（一次性标记在 updater 内部）
    updater?.prepareForQuit()
    poller?.stop()
    hoverMonitor?.stop()
    endDrag()
  })
}

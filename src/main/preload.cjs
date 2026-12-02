/**
 * preload.cjs — contextBridge，向渲染层暴露 window.vllmPet
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('vllmPet', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (patch) => ipcRenderer.invoke('config:save', patch),

  onStatus: (cb) => {
    const listener = (_event, snap) => cb(snap)
    ipcRenderer.on('status:update', listener)
    return () => ipcRenderer.removeListener('status:update', listener)
  },
  onOpenSettings: (cb) => {
    const listener = () => cb()
    ipcRenderer.on('ui:open-settings', listener)
    return () => ipcRenderer.removeListener('ui:open-settings', listener)
  },
  onConfigChanged: (cb) => {
    const listener = (_event, config) => cb(config)
    ipcRenderer.on('config:changed', listener)
    return () => ipcRenderer.removeListener('config:changed', listener)
  },
  // 穿透悬停：模式（是否处于穿透悬停会话）+ 主进程轮询到的光标（0..1 归一化，null = 不在窗口内）
  onHoverMode: (cb) => {
    const listener = (_event, payload) => cb(payload)
    ipcRenderer.on('hover:mode', listener)
    return () => ipcRenderer.removeListener('hover:mode', listener)
  },
  onHoverCursor: (cb) => {
    const listener = (_event, payload) => cb(payload)
    ipcRenderer.on('hover:cursor', listener)
    return () => ipcRenderer.removeListener('hover:cursor', listener)
  },
  getHoverState: () => ipcRenderer.invoke('hover:cursor:get'),
  // 阶段 3：单发复核用的纯采样（不触发主进程 sync/推送）
  peekHoverCursor: () => ipcRenderer.invoke('hover:cursor:peek'),
  // 诊断（VLLM_PET_DEBUG_HOVER=1）：渲染层把状态源/锁存/清状态栈发到主进程统一打印
  debugHoverEnabled: process.env.VLLM_PET_DEBUG_HOVER === '1',
  // 时间线探针会话（VLLM_PET_PROBE_TIMELINE=1）：渲染层据此**不接线** D4 复核，
  // 否则 400ms 后会用真实物理光标把合成时间线的淡化清掉（E3 必红）
  probeTimeline: process.env.VLLM_PET_PROBE_TIMELINE === '1',
  debugHover: (msg) => ipcRenderer.send('hover:debug', String(msg)),
  // 事件源存活证明：渲染层收到「带坐标的转发指针事件」时上报一次（穿透会话内）
  reportHoverEvent: () => ipcRenderer.send('hover:event'),

  onPowerPause: (cb) => {
    const listener = (_event, paused) => cb(paused)
    ipcRenderer.on('power:pause', listener)
    return () => ipcRenderer.removeListener('power:pause', listener)
  },
  openSettings: () => ipcRenderer.send('settings:open'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  // 取消下载：只在 downloading 生效，其它阶段主进程返回 { ok: false, reason }
  cancelUpdate: () => ipcRenderer.invoke('update:cancel'),
  // 用保留的安装包重试安装（拉起助手并退出）
  retryInstall: () => ipcRenderer.invoke('update:retry-install'),
  // 在系统文件管理器中定位更新日志
  openUpdateLog: () => ipcRenderer.invoke('update:open-log'),
  // 只读：最近一次失败详情 + 诊断文本
  getUpdateFailure: () => ipcRenderer.invoke('update:failure'),
  // 更新状态推送（单一状态源：阶段、版本、进度、错误码、日志路径）
  onUpdateState: (cb) => {
    const listener = (_event, state) => cb(state)
    ipcRenderer.on('update:state', listener)
    return () => ipcRenderer.removeListener('update:state', listener)
  },

  listSkins: () => ipcRenderer.invoke('skins:list'),
  loadSkin: (name) => ipcRenderer.invoke('skins:load', name),

  setClickThrough: (v) => ipcRenderer.send('window:click-through', v),
  setAlwaysOnTop: (v) => ipcRenderer.send('window:always-on-top', v),
  dragStart: () => ipcRenderer.send('drag:start'),
  dragEnd: () => ipcRenderer.send('drag:end'),
  quit: () => ipcRenderer.send('app:quit'),

  platform: process.platform
})

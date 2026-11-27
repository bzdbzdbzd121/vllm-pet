import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 接线测试：阶段 1 的关键行为有两处**只能从源码结构上守住**（纯函数测不到）：
 *   1. Windows 暂存只写凭据与脚本，**不启动**助手（否则「稍后」又会留下悬挂进程）；
 *   2. 助手只在 before-quit（prepareForQuit）启动，且启动 6 小时节流、启动恢复真的接上了。
 * 与 tests/hover-fade-wiring.test.mjs 同一套路：读源码断言接线，不实例化 Electron。
 */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const UPDATER = read('src/main/updater.js')
const MAIN = read('src/main/main.js')
const PRELOAD = read('src/main/preload.cjs')
const PANEL = read('src/renderer/ui/settings-panel.js')
const CORE = read('src/shared/update-core.js')
const DOWNLOAD = read('src/main/download.js')

/** 截取一个方法体（从「两个空格缩进的方法定义」到下一个同缩进的方法/结尾），
 *  用于「在这个方法里不该出现 X」这类断言（避免命中注释里的提及） */
function methodBody(src, signature) {
  const start = src.indexOf(`\n  ${signature}`)
  assert.ok(start >= 0, `找不到方法 ${signature}`)
  const rest = src.slice(start + signature.length + 3)
  const end = rest.search(/\n {2}(?:async )?[_a-zA-Z]+\s*\(/)
  return end < 0 ? rest : rest.slice(0, end)
}

test('update-core: cmd 生成器已删除，只保留 VBS 助手', () => {
  assert.doesNotMatch(CORE, /buildWindowsApplyScript/)
  assert.doesNotMatch(CORE, /tasklist/)
  assert.match(CORE, /export function buildWindowsHelperScript/)
  assert.match(CORE, /export function buildProbeScript/)
  assert.match(CORE, /export function spawnPlanFor/)
})

test('updater: Windows 暂存不启动进程（只写 pending.json 与 VBS 脚本）', () => {
  const body = methodBody(UPDATER, 'async _stageWindows(')
  assert.doesNotMatch(body, /spawn\(/, '暂存阶段不得 spawn')
  assert.doesNotMatch(body, /_spawnHelper/, '暂存阶段不得启动助手')
  assert.match(body, /buildWindowsHelperScript/)
  assert.match(body, /writePending/)
  assert.match(body, /clearResult/) // 上一次的回执不能影响这次判定
  assert.match(body, /_probeScriptHost/)
})

test('updater: 助手只在 prepareForQuit 启动，且有一次性标记', () => {
  const body = methodBody(UPDATER, 'prepareForQuit()')
  assert.match(body, /_commitStarted/, '必须有一次性标记，避免 before-quit 被多次触发时重复启动')
  assert.match(body, /_spawnHelperPlan|_spawnDirectPlan/)

  // spawnPlanFor 只出现在「提交/降级」三处；暂存阶段不出现
  const plans = UPDATER.match(/spawnPlanFor\(/g) || []
  assert.equal(plans.length, 3, 'spawnPlanFor 只应在提交阶段调用（主路 + 降级 + 失败兜底）')
})

test('updater: 启动恢复靠版本核验，失败保留安装包并记录失败详情', () => {
  const body = methodBody(UPDATER, 'recover()')
  assert.match(body, /decideRecovery/)
  assert.match(body, /mergeHelperLog/)
  assert.match(body, /rotate/)
  assert.match(body, /_cleanupStaged/) // 成功才清场
  assert.match(body, /_lastFailure/) // 失败要能把原因带到界面
})

test('updater: 检查请求 15 秒超时 + 自动检查 6 小时节流 + 失败分类', () => {
  assert.match(UPDATER, /CHECK_TIMEOUT_MS = 15_000/)
  assert.match(UPDATER, /AUTO_CHECK_MIN_INTERVAL_MS = 6 \* 60 \* 60 \* 1000/)
  assert.match(UPDATER, /lastCheckAt/)
  assert.match(UPDATER, /classifyError\('check'/)
  assert.match(UPDATER, /rateLimitReset/)
})

test('updater: 失败对话框不自己重跑检查（重试由 check 在守卫释放后发起）', () => {
  const dialog = methodBody(UPDATER, 'async _failureDialog(')
  assert.doesNotMatch(dialog, /this\.check\(/, '对话框内重试会命中 _checkInFlight 守卫变成空操作')
  assert.match(dialog, /return 'retry'/)
  // check() 的失败对话框必须在 finally（守卫释放）之后
  const once = methodBody(UPDATER, 'async _runCheckOnce(')
  const finallyIdx = once.indexOf('this._checkInFlight = false')
  const dialogIdx = once.indexOf('await this._failureDialog(')
  assert.ok(finallyIdx > 0 && dialogIdx > finallyIdx, '对话框必须在释放守卫之后')
})

test('updater: 路径统一走注入的 UpdateLog（不在别处重算 userDataDir）', () => {
  const calls = UPDATER.match(/app\.getPath\('userData'\)/g) || []
  assert.equal(calls.length, 1, '只允许构造 UpdateLog 时出现一次')
  assert.match(UPDATER, /this\.log\.updateDir/)
  assert.match(UPDATER, /this\.log\.helperLogPath/)
  assert.match(UPDATER, /this\.log\.resultPath/)
})

test('updater: 提交时写 committedAt（未提交不算失败）', () => {
  assert.match(methodBody(UPDATER, 'prepareForQuit()'), /pending\.committedAt = new Date\(\)\.toISOString\(\)/)
})

test('updater: 安装重试有上限，到上限与「重试无意义」走同一收尾', () => {
  assert.match(UPDATER, /MAX_INSTALL_ATTEMPTS = 3/)
  assert.match(UPDATER, /retryBlockedReason\(pending, decision, fs\.existsSync\)/)
  // A：到上限不能只记日志就 return（会留下 pending + _staged → 检查与安装双断）
  const commit = methodBody(UPDATER, 'prepareForQuit()')
  assert.match(commit, /_abandonAutoInstall\(/)
  const abandon = methodBody(UPDATER, '_abandonAutoInstall(')
  assert.match(abandon, /clearPending\(\)/)
  assert.match(abandon, /clearResult\(\)/)
  assert.match(abandon, /this\._staged = null/)
  assert.match(abandon, /_transition\('FAIL'/) // 界面不得再显示「退出时安装」
  // recover 的同一条收尾路径
  assert.match(methodBody(UPDATER, 'recover()'), /_abandonAutoInstall\(/)
  // F：'staged' 要切到 STAGED 状态
  assert.match(methodBody(UPDATER, 'recover()'), /RESTORE_STAGED/)
})

test('updater: 检查走串行队列（并发请求排队，重试不靠递归/实例标志）', () => {
  assert.match(UPDATER, /this\._checkQueue\.push\(item\)/)
  assert.match(UPDATER, /while \(outcome\.retry\)/)
  const body = methodBody(UPDATER, 'check({')
  assert.doesNotMatch(body, /this\.check\(/, 'check 不得递归调用自己')
  assert.doesNotMatch(UPDATER, /return this\.check\(\{ manual: true \}\)/)
})

test('updater: 对话框的 Esc 落在安全项（稍后 / 退出时安装）', () => {
  // 默认 Esc = 最后一项（下载完成 = 「退出时安装」、前往下载 = 「取消」）
  assert.match(UPDATER, /cancelId: Math\.max\(0, Math\.min\(buttons\.length - 1, cancelIndex\)\)/)
  // 检查提示三项：Esc 必须落在「稍后提醒」，不能是「查看发布页」
  assert.match(UPDATER, /\{ cancelIndex: 1 \}/)
  assert.match(UPDATER, /choice === 1 \|\| choice === 2/)
})

test('main: 托盘由状态驱动、失败弹气泡、before-quit 提交、启动即恢复', () => {
  assert.match(MAIN, /function rebuildTrayMenu\(\)/)
  assert.doesNotMatch(MAIN, /rebuildTrayMenu\(text\)/)
  assert.match(MAIN, /updater\?\.trayItem\?\.\(\)/)
  assert.match(MAIN, /webContents\.send\('update:state'/)
  assert.match(MAIN, /displayBalloon/)
  assert.match(MAIN, /prepareForQuit\(\)/)
  assert.match(MAIN, /updater\.recover\(\)/)
  assert.match(MAIN, /lastCheckAt/)
})

test('main: 设置窗口加载完成后主动推一次当前状态（面板后打开也能看到失败）', () => {
  const hook = /settingsWin\.webContents\.on\('did-finish-load',[\s\S]{0,400}?\n  \}\)/.exec(MAIN)
  assert.ok(hook, '缺少 did-finish-load 钩子')
  assert.match(hook[0], /updater\?\.getState\?\.\(\)/)
  assert.match(hook[0], /send\('update:state'/) 
})

test('preload: 暴露 onUpdateState 订阅且可解绑', () => {
  assert.match(PRELOAD, /onUpdateState: \(cb\) =>/)
  assert.match(PRELOAD, /ipcRenderer\.on\('update:state'/)
  assert.match(PRELOAD, /removeListener\('update:state'/)
})

test('preload + main: 取消下载的 IPC 链路接通', () => {
  assert.match(PRELOAD, /cancelUpdate: \(\) => ipcRenderer\.invoke\('update:cancel'\)/)
  assert.match(MAIN, /ipcMain\.handle\('update:cancel'/)
  // 托盘在 downloading 期要能点：action=cancel → updater.cancel()
  assert.match(MAIN, /item\.action === 'cancel'[\s\S]{0,120}updater\.cancel\(\)/)
})

test('settings-panel: 下载期按钮变「取消更新」，并显示进度/速率', () => {
  assert.match(PANEL, /dataset\.mode = downloading \? 'cancel' : 'check'/)
  assert.match(PANEL, /cancelUpdate/)
  assert.match(PANEL, /formatBps/)
  assert.match(PANEL, /此阶段不能取消/) // 就绪后的文案不得暗示可撤销
})

test('updater: 下载层接线（signal / expectedBytes / 分层超时不再用单一 120s）', () => {
  assert.match(UPDATER, /downloadFile\(asset\.url, pkgPath, \{/)
  const body = methodBody(UPDATER, 'async _downloadAndStage(')
  assert.match(body, /signal: ctrl\.signal/) // 取消要用外部 signal
  assert.match(body, /expectedBytes/) // 体积校验与总上限估算
  assert.match(body, /httpStatus/) // E_DL_HTTP_* 可定性
  assert.match(body, /E\.CANCELLED/) // 取消不是失败
  assert.match(body, /_checkDiskSpace/) // 磁盘预检接到流程里
  assert.match(UPDATER, /_cleanupStaleUpdateFiles\(\)/) // 启动清理接到 recover 里
  assert.doesNotMatch(UPDATER, /120_000/, '旧的单一 120s 总超时应已删除')
})

test('updater: 启动清理规则覆盖旧包/旧 cmd/过期脚本，且跳过 pending 引用', () => {
  const cleanup = methodBody(UPDATER, '_cleanupStaleUpdateFiles()')
  // 旧 cmd 与过期助手脚本（用字面量子串，避免正则转义歧义）
  assert.ok(cleanup.includes('apply-update.*\\.(cmd|vbs)'))
  assert.match(cleanup, /probe-/) // 一次性探针
  assert.match(cleanup, /\.part/) // 残留下载临时文件
  assert.match(cleanup, /pending\?\.pkgPath/) // pending 引用的包要跳过
  assert.match(cleanup, /pending\?\.scriptPath/)
  assert.match(cleanup, /pendingPath/) // 协议文件本身也不在清理范围
  // 停止自动安装后保留的安装包：kept.json 纳入 keep 集合，否则下次启动就被当无引用旧包删掉
  assert.match(cleanup, /this\.log\.readKept\(\)/)
  assert.match(cleanup, /this\.log\.keptPath/)
  // 安装包清理只在 Windows 生效：POSIX 没有 pending 协议保护“已下载等脚本搬运”的包
  assert.match(cleanup, /cleanupPackages = process\.platform === 'win32'/)
  assert.match(UPDATER, /_keepPackageForManualInstall\(/)
  assert.match(methodBody(UPDATER, '_abandonAutoInstall('), /_keepPackageForManualInstall\(/)
})

test('download: 体积校验/续传起点取落盘文件，删除有重试且不影响定性', () => {
  assert.match(DOWNLOAD, /const onDisk = partBytesOnDisk\(partPath\)/) // 最终体积校验
  assert.match(DOWNLOAD, /const offset = wantResume \? partBytesOnDisk\(partPath\) : 0/) // 续传起点
  assert.match(DOWNLOAD, /partBytesOnDisk\(partPath\) !== offset/) // 响应到达后的一致性复查
  assert.match(DOWNLOAD, /safeRemovePart\(partPath/) // 删除统一走带重试的实现
  const cancelBranch = /lastError\.code === E\.CANCELLED[\s\S]{0,200}/.exec(DOWNLOAD)[0]
  assert.match(cancelBranch, /safeRemovePart/)
  assert.match(cancelBranch, /throw lastError/)
})

test('settings-panel: 更新区显示阶段与错误码，并在关闭时解订阅', () => {
  assert.match(PANEL, /data-update-status/)
  assert.match(PANEL, /onUpdateState/)
  assert.match(PANEL, /phaseText/)
  assert.match(PANEL, /错误码/)
  assert.match(PANEL, /_offUpdate\?\.\(\)/)
})

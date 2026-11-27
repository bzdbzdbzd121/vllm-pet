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

test('阶段 3：形态守卫 / 重试安装 / 打开日志 / 复制诊断的接线', () => {
  // 形态守卫在选包之前
  assert.match(UPDATER, /_formGuard\(\)/)
  assert.match(UPDATER, /PORTABLE_EXECUTABLE_FILE/)
  assert.match(UPDATER, /PORTABLE_EXECUTABLE_DIR/)
  assert.match(UPDATER, /app\.isPackaged === false/)
  assert.match(UPDATER, /E\.UNSUPPORTED_PORTABLE/)
  assert.match(UPDATER, /E\.UNSUPPORTED_DEV/)
  // 中性码，不再拿开发模式当通用兜底
  assert.match(UPDATER, /!target \? E\.UNSUPPORTED_INSTALL : E\.NO_ASSET/)
  // 重试安装不依赖 pending：版本号从保留包文件名反解
  assert.match(UPDATER, /versionFromPackageName\(path\.basename\(pkgPath\)\)/)
  assert.match(UPDATER, /canRetryInstall\(\)/)
  // 托盘：失败态多一个「重试安装」
  assert.match(MAIN, /updateMenuItems\(\)/)
  assert.match(MAIN, /重试安装/)
  assert.match(MAIN, /updater\?\.canRetryInstall\?\.\(\)/)
  // IPC 与 preload
  assert.match(MAIN, /ipcMain\.handle\('update:retry-install'/)
  assert.match(MAIN, /ipcMain\.handle\('update:open-log'/)
  assert.match(MAIN, /ipcMain\.handle\('update:failure'/)
  assert.match(PRELOAD, /retryInstall: \(\) => ipcRenderer\.invoke\('update:retry-install'\)/)
  assert.match(PRELOAD, /openUpdateLog: \(\) => ipcRenderer\.invoke\('update:open-log'\)/)
  assert.match(PRELOAD, /getUpdateFailure: \(\) => ipcRenderer\.invoke\('update:failure'\)/)
  // 面板：三个按钮 + 复制诊断兜底
  assert.match(PANEL, /btn-open-log/)
  assert.match(PANEL, /btn-copy-diag/)
  assert.match(PANEL, /btn-retry-install/)
  assert.match(PANEL, /getUpdateFailure/)
  assert.match(PANEL, /copyText\(/)
})

test('返工：「重试安装」的可见性由主进程 canRetryInstall() 决定，且不伪造错误码', () => {
  // 面板：失败态先隐藏，再按主进程汇报的 canRetryInstall 决定显示
  assert.match(PANEL, /retryBtn\.hidden = true/)
  assert.match(PANEL, /failure\?\.canRetryInstall !== true/)
  assert.match(PANEL, /this\._lastState !== state/)
  // 主进程：只汇报已有门禁结果，不在此处改判定
  assert.match(MAIN, /const canRetryInstall = updater\?\.canRetryInstall\?\.\(\) === true/)
  assert.match(MAIN, /return \{ \.\.\.failure, canRetryInstall, diagnostics:/)
  // 渲染层不得再伪造错误码，也不得只对某一种 reason 反馈
  assert.doesNotMatch(PANEL, /E_STAGE_FAIL/)
  assert.match(PANEL, /retryReasonText\(res\?\.reason\)/)
  assert.match(PANEL, /showUpdateFeedback\(/)
})

test('阶段 3：config:save 不得把忙碌期托盘项改回可点（托盘只由状态对象重建）', () => {
  const save = /ipcMain\.handle\('config:save'[\s\S]*?\n  \}\)/.exec(MAIN)[0]
  assert.match(save, /rebuildTrayMenu\(\)/)
  assert.doesNotMatch(save, /progressText|label:/, '保存配置时不能自己拼托盘文案')
  // rebuildTrayMenu 的更新项来自 updater.trayItem()（状态对象），且无参
  assert.match(MAIN, /function rebuildTrayMenu\(\)/)
  assert.match(MAIN, /updater\?\.trayItem\?\.\(\)/)
})

test('阶段 3：macOS 解压后删 zip（阶段 2 审查遗留）', () => {
  const mac = methodBody(UPDATER, 'async _stageMac(')
  assert.match(mac, /fs\.rmSync\(zipPath/)
  // 删除发生在解压/校验之后、spawn 换包脚本之前
  assert.ok(mac.indexOf('extractZip') < mac.indexOf('fs.rmSync(zipPath'))
  assert.ok(mac.indexOf('fs.rmSync(zipPath') < mac.indexOf('_spawnHelper'))
})

test('阶段 3 返工：T7 与「重试安装」门禁要写进文档', () => {
  const readme = read('README.md')
  const dev = read('DEVELOPMENT.md')
  // T7：取消不弹对话框的结论已落文档
  assert.match(readme, /取消\*\*不弹对话框\*\*/)
  assert.match(dev, /取消\*\*不弹对话框\*\*/)
  // 门禁：仅失败态 + 有保留包；忙碌期不得出现
  assert.match(readme, /失败态下\*\*托盘会出现/)
  assert.match(dev, /只在\*\*失败态且存在保留的安装包\*\*时出现/)
  // 代码里的门禁与文档一致
  const gate = /canRetryInstall\(\) \{[\s\S]{0,220}?\n  \}/.exec(UPDATER)[0]
  assert.match(gate, /this\.state\.phase !== PHASE\.FAILED/)
  assert.match(UPDATER, /BUSY_PHASES\.includes\(this\.state\.phase\)/)
  assert.match(UPDATER, /isNewerVersion\(version, this\.getVersion\(\)\)/)
})

test('阶段 3：README / DEVELOPMENT / 界面三处限制文案一致', () => {
  const readme = read('README.md')
  const dev = read('DEVELOPMENT.md')
  // 取消边界
  for (const text of [readme, dev]) {
    assert.match(text, /取消只(覆盖|作用于)下载阶段|取消只覆盖下载阶段/)
  }
  // 就绪后不可取消：托盘 / 对话框 / README 都要说
  assert.match(readme, /取消不了/)
  assert.match(UPDATER, /此时无法取消/)
  assert.match(read('src/renderer/ui/settings-panel.js'), /此阶段不能取消/)
  // 装完一定回得来 + 降级路径例外
  assert.match(readme, /装完一定回得来（降级路径除外）/)
  assert.match(readme, /降级路径/)
  // 日志路径与错误码表位置
  assert.match(readme, /logs\\update\.log|logs\/update\.log/)
  assert.match(readme, /update-errors\.js/)
  assert.match(readme, /真机验证|尚未在真机上验证/)
  assert.match(dev, /自我更新：实现与验证现状/)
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
  // （T8 起改为先经 _pruneKept 修剪「版本 ≤ 当前版本」的条目，再纳入 keep 集合）
  assert.match(cleanup, /this\._pruneKept\(\)/)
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

/**
 * updater.js — 应用内自我更新
 *
 * 为什么不用 electron-updater：macOS 上它强制要求 Apple 开发者签名；
 * 而程序内通过 fetch 下载的文件不会被打 quarantine 标记，未签名包也能顺畅自更新。
 *
 * 各平台方案（阶段 1 现状）：
 *   macOS（.app）       — 下载 zip → ditto 解压 → 守护脚本换包（旧包入废纸篓）→ 重启
 *   Windows（NSIS 安装版）— 下载 Setup.exe → 校验 → 写 pending.json 与 VBS 助手脚本（**不启动**）
 *                          → 退出时（before-quit）才启动 wscript 助手：等退出 → 安装 → 无条件拉起 → 写结果
 *   Linux（AppImage）    — 下载新 AppImage 到同目录 .new → 守护脚本换文件（.old 备份）→ 重启
 *   其他（deb / 便携版 / 开发模式 / 无写权限）— 自动降级为跳 Release 页手动更新
 *
 * 平台差异（刻意保留，勿误以为已统一）：macOS/Linux 的助手脚本仍在「暂存时」启动，
 * 也没有 pending/result 回执与版本核验 —— 本环境无实机可验证，相关硬化列入后续项（方案 §3.6 / §6.3 P4）。
 *
 * 安装阶段的成败只看版本：这个辅助式安装器成功路径不把退出码置 0，失败路径是裸 Quit（不赋码），
 * 所以「退出码 0 = 成功」会误判。判定逻辑在 shared/update-recovery.js（纯函数，可 100% 单测）。
 */
import { app, dialog, shell, net, clipboard } from 'electron'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  UPDATE_REPO,
  releasesApiUrl,
  releasePageUrl,
  isNewerVersion,
  parseVersion,
  parseRelease,
  pickAsset,
  buildApplyScript,
  buildWindowsHelperScript,
  buildProbeScript,
  spawnPlanFor,
  resolveHelperHost,
  stagedPackageName,
  versionFromPackageName,
  helperScriptName,
  probeScriptName,
  wscriptPath,
  diskRequiredBytes,
  hasEnoughDiskSpace
} from '../shared/update-core.js'
import { classifyError, errorInfo, E } from '../shared/update-errors.js'
import { createUpdateState, statusAfter, trayItemFor, canCancel, PHASE } from '../shared/update-state.js'
import { decideRecovery } from '../shared/update-recovery.js'
import { UpdateLog } from './update-log.js'
import { downloadFile, extractZip, findAppBundle } from './download.js'

/** 检查更新的请求上限（原 8 秒太紧：慢链路/代理首包经常 8 秒开外） */
const CHECK_TIMEOUT_MS = 15_000
/** 自动检查节流：配额 60 次/小时，6 小时一次足够 */
const AUTO_CHECK_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000
/** 宿主探针上限（写一个 token 文件即算可用） */
const PROBE_TIMEOUT_MS = 2000
/** 助手等待旧进程退出的看门狗 */
const HELPER_WAIT_MAX_SEC = 60
/** 安装看门狗（辅助式静默安装的实测上限远小于此） */
const HELPER_INSTALL_MAX_SEC = 600
/** 自动重试安装的总次数上限（含首次）：超过就不再在退出时提交，保证用户能退出应用 */
const MAX_INSTALL_ATTEMPTS = 3
/** 忙碌阶段：这些阶段不允许「重试安装」（它会立即退出应用） */
const BUSY_PHASES = Object.freeze([
  PHASE.CHECKING,
  PHASE.PROMPTING,
  PHASE.DOWNLOADING,
  PHASE.VERIFYING,
  PHASE.STAGING,
  PHASE.COMMITTING
])
/** 进度推送节流：≥250 ms 或 ≥1% 变化才推一次（否则托盘与面板会每块数据闪一下） */
const PROGRESS_MIN_INTERVAL_MS = 250
const PROGRESS_MIN_STEP_PCT = 1

/** 看门狗上限可用环境变量临时缩短（仅用于真机验证，见方案 §7.C.2） */
function watchdogSec(envName, fallbackSec) {
  const ms = Number(process.env[envName])
  return Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms / 1000)) : fallbackSec
}

export class UpdateService {
  /**
   * @param {{
   *   repo?: string,
   *   getVersion?: () => string,
   *   getUpdateConfig?: () => { autoCheck?: boolean, lastCheckAt?: number },
   *   markCheckedAt?: (ts: number) => void,
   *   onState?: (state: object) => void,
   *   parentWindow?: () => import('electron').BrowserWindow|null,
   *   log?: UpdateLog,
   *   userDataDir?: string
   * }} opts
   */
  constructor({
    repo = UPDATE_REPO,
    getVersion,
    getUpdateConfig,
    markCheckedAt,
    onState,
    parentWindow,
    log,
    userDataDir,
    downloadPolicy = null,
    probeHost = null
  } = {}) {
    this.repo = repo
    this.getVersion = getVersion || (() => app.getVersion())
    this.getUpdateConfig = getUpdateConfig || (() => ({ autoCheck: true }))
    this.markCheckedAt = markCheckedAt || (() => {})
    this.onState = onState || (() => {})
    this.parentWindow = parentWindow || (() => null)
    this.log = log || new UpdateLog({ userDataDir: userDataDir || app.getPath('userData') })
    /** 下载策略覆盖（仅测试/真机验证用；null = 用 download.js 的默认策略） */
    this.downloadPolicy = downloadPolicy
    /** 宿主探针覆盖（仅测试用）：返回 boolean，替代真实 spawn wscript */
    this.probeHost = probeHost
    this.state = createUpdateState({ logPath: this.log.logPath })
    /** 已暂存、等退出时安装的更新（Windows 侧才有回执协议） */
    this._staged = null
    /** before-quit 可能被多次触发（或某个处理器取消了退出）→ 只允许启动一次助手 */
    this._commitStarted = false
    this._checkInFlight = false
    /** 检查队列：串行执行，并发请求排队而不是丢弃 */
    this._checkQueue = []
    this._checkRunning = false
    /** 当前下载/检查请求的中止句柄（取消用） */
    this._opAbort = null
    this._lastFailure = null
    this._lastEmit = 0
    this._lastPct = 0
    /** 用户点了「重试」：登记到当前流程退出后（守卫已释放）再真的重跑一次 */
    this._retryRequested = false
  }

  /** 当前状态快照（单一事实来源，供托盘/面板/IPC 读取） */
  getState() {
    return { ...this.state }
  }

  /** 最近一次失败的详情（托盘「查看详情」与对话框共用） */
  getLastFailure() {
    return this._lastFailure ? { ...this._lastFailure } : null
  }

  /** 托盘菜单项（由状态对象算出，取代旧的 progressText 旁路） */
  trayItem() {
    return trayItemFor(this.state, (code) => errorInfo(code))
  }

  /** 启动后延时自动检查（静默：无更新/失败都不打扰，只写日志） */
  scheduleAutoCheck(delayMs = 6000) {
    setTimeout(() => {
      if (this.getUpdateConfig()?.autoCheck === false) return
      this.check({ manual: false }).catch(() => {})
    }, delayMs)
  }

  /* ------------------------------------------------------------------ *
   * 启动恢复：安装阶段到底成没成，只看「跑起来的进程自己报的版本」
   * ------------------------------------------------------------------ */

  /**
   * 启动时调用一次。有 pending.json 就判定上次安装的结果；成功则清场，失败则保留安装包并给出原因。
   * @returns {null|{ outcome: string, code: string|null, title?: string, hint?: string,
   *                 retryable?: boolean, detail?: string, logPath?: string, pkgPath?: string }}
   */
  recover() {
    // 启动时轮转日志（超过 1 MiB 就换新文件，保留 3 份）
    this.log.rotate()
    // 上次中断/取消残留的下载临时文件与过期脚本，不留在磁盘上（pending 引用的除外）
    this._cleanupStaleUpdateFiles()
    // 先把助手日志并入主日志（助手是独立进程，只有下次启动才读得到）
    const merged = this.log.mergeHelperLog()
    if (merged > 0) this.log.append('recover', '已并入更新助手日志', { fields: `lines=${merged}` })

    const pending = this.log.readPending()
    if (!pending) return null

    const actualVersion = this.getVersion()
    const decision = decideRecovery({ pending, actualVersion, result: this.log.readResult() })
    this.log.append('recover', `上次更新的判定：${decision.outcome}`, {
      code: decision.code,
      fields: decision.detail
    })

    if (decision.outcome === 'ok') {
      this._cleanupStaged(pending)
      // 安装已成功：版本 ≤ 当前版本的保留包留着没意义
      this._pruneKept(actualVersion)
      // 用重启后的版本核验成功，记一行就好，不打扰用户
      this.log.append('recover', '上次更新已生效', { fields: `version=${actualVersion}` })
      return decision
    }

    // 未提交（用户选了「退出时安装」但一直没退出，或被强制结束）→ 不是失败，继续等下次退出
    if (decision.outcome === 'staged') {
      this._staged = { ...pending, kind: 'win-nsis', restored: true }
      this._commitStarted = false
      // 状态也要切到 STAGED：否则托盘/面板显示「空闲」而磁盘上明明有一个待安装的更新
      this._transition('RESTORE_STAGED', { version: pending.version })
      this.log.append('recover', '上次更新尚未提交，等下次退出时安装', {
        fields: `version=${pending.version} attempts=${pending.attempts ?? 1}`
      })
      return decision
    }

    const info = errorInfo(decision.code)
    // 重试策略（保证用户总能退出应用）：
    //   - 提权被拒 / 安装包已不在 / 重试次数用尽 → 停止自动安装（清凭据、保留安装包、状态可重新检查）
    //   - 其余情况 → 保留凭据，下次退出再试
    const blockedReason = retryBlockedReason(pending, decision, fs.existsSync)
    const attemptsExhausted = (Number(pending.attempts) || 1) >= MAX_INSTALL_ATTEMPTS
    if (blockedReason || attemptsExhausted) {
      this._abandonAutoInstall(info, {
        reason: blockedReason || `已达重试上限 ${MAX_INSTALL_ATTEMPTS} 次`,
        detail: decision.detail,
        pkgPath: pending.pkgPath || null
      })
    } else {
      this._staged = { ...pending, kind: 'win-nsis', restored: true }
      this._commitStarted = false
      this._lastFailure = {
        code: info.code,
        title: info.title,
        hint: info.hint,
        retryable: info.retryable,
        detail: decision.detail,
        logPath: this.log.logPath,
        pkgPath: pending.pkgPath || null
      }
      this._setState(
        statusAfter(this.state, 'FAIL', { errorCode: info.code, version: pending.version || null })
      )
    }
    return { ...decision, ...this._lastFailure }
  }

  /**
   * 停止自动安装：清凭据与回执、保留安装包、状态切成失败并说明原因。
   * 效果：托盘不再说「退出时会安装」，`check()` 也不再因 `_staged` 早退（用户能重新检查）。
   */
  _abandonAutoInstall(info, { reason, detail = null, pkgPath = null } = {}) {
    const candidate = pkgPath || this._staged?.pkgPath || null
    // 保留安装包：登记到 kept.json，否则下次启动的清理会把它当“无引用旧包”删掉，
    // 而失败详情里又让用户“手动运行保留的安装包”。
    const keptPkg = this._keepPackageForManualInstall(candidate)
    this.log.append('install', '停止自动安装', {
      code: info.code,
      fields: `reason=${reason}${keptPkg ? ` kept=${path.basename(keptPkg)}` : ''}`
    })
    this.log.clearPending()
    this.log.clearResult()
    this._staged = null
    this._commitStarted = false
    this._lastFailure = {
      code: info.code,
      title: info.title,
      // T1：重试已停止，就不能再沿用「点重试安装」的通用建议
      hint: keptPkg
        ? `自动重试已停止：请手动运行保留下来的安装包（${path.basename(keptPkg)}），或重新点「检查更新」`
        : '自动重试已停止：请重新点「检查更新」，或去发布页手动下载',
      retryable: false,
      detail: [detail, `自动重试已停止（${reason}）`].filter(Boolean).join(' | '),
      logPath: this.log.logPath,
      pkgPath: keptPkg
    }
    this._transition('FAIL', { errorCode: info.code })
    return this._lastFailure
  }

  /**
   * 是否有可复用的保留安装包（托盘/面板「重试安装」入口用）。
   * 门禁：仅失败态 + 没有已就绪的更新 + 包还在。
   * 下载中/检查中绝不出现——点它会立刻 app.quit()，会把正在进行的下载丢掉。
   */
  canRetryInstall() {
    if (this._staged) return false
    if (this.state.phase !== PHASE.FAILED) return false
    return !!this._keptPackage()
  }

  /**
   * 修剪 kept.json（T8）：剔除文件已不存在的条目，以及**版本 ≤ baseline** 的条目
   * ——那种包装了也不会升级，留着只会让「重试安装」做无用功。
   * @param {string} [againstVersion] 比较基准，默认当前运行版本
   * @returns {string[]} 修剪后剩下的路径
   */
  _pruneKept(againstVersion = this.getVersion()) {
    const entries = this.log.readKept()
    const baseline = parseVersion(againstVersion) ? againstVersion : null
    const kept = []
    let changed = false
    for (const pkg of entries) {
      let exists = false
      try {
        exists = fs.existsSync(pkg)
      } catch {
        exists = false
      }
      if (!exists) {
        changed = true
        continue
      }
      const version = versionFromPackageName(path.basename(pkg))
      if (baseline && version && !isNewerVersion(version, baseline)) {
        changed = true
        continue
      }
      kept.push(pkg)
    }
    if (changed) this.log.writeKept(kept)
    return kept
  }

  /** 取一个真实存在的保留安装包路径（kept.json 优先，其次本次会话的失败记录） */
  _keptPackage() {
    const candidates = [...this.log.readKept(), this._lastFailure?.pkgPath].filter(Boolean)
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate
      } catch {
        /* 忽略无法访问的路径 */
      }
    }
    return null
  }

  /**
   * 「重试安装」：用保留的安装包重新暂存并立即退出安装。
   * 不依赖已清掉的 pending（§9 T2）：版本号从文件名反解，凭据与助手脚本重新生成。
   * @returns {Promise<{ ok: boolean, reason?: string, phase?: string, version?: string }>}
   */
  async retryInstall() {
    if (this._staged) return { ok: false, reason: 'already-staged', phase: this.state.phase }
    if (BUSY_PHASES.includes(this.state.phase)) {
      // 忙碌期不允许第二条安装路径：retryInstall 会 app.quit()，会中断下载/检查
      return { ok: false, reason: 'busy', phase: this.state.phase }
    }
    const pkgPath = this._keptPackage()
    if (!pkgPath) return { ok: false, reason: 'pkg-missing' }
    if (process.platform !== 'win32') return { ok: false, reason: 'unsupported-platform' }
    const formBlock = this._formGuard()
    if (formBlock) return { ok: false, reason: 'unsupported-form', code: formBlock.code }
    const target = this._installTarget()
    if (!target || target.kind !== 'win-nsis') return { ok: false, reason: 'no-target' }
    const version = versionFromPackageName(path.basename(pkgPath))
    if (!version) return { ok: false, reason: 'bad-name', pkgPath }
    // 装了也不会升级（版本 ≤ 当前版本）→ 视为无效保留包，顺手修剪 kept.json
    if (!isNewerVersion(version, this.getVersion())) {
      this._pruneKept(this.getVersion())
      return { ok: false, reason: 'not-newer', version, current: this.getVersion() }
    }
    try {
      this._assertExecutable(pkgPath)
    } catch (err) {
      return { ok: false, reason: 'bad-package', code: err?.code || E.VERIFY_MAGIC, pkgPath }
    }

    const updateDir = this.log.updateDir
    fs.mkdirSync(updateDir, { recursive: true })
    const now = new Date()
    const scriptPath = path.join(updateDir, helperScriptName(process.pid, now))
    const waitMaxSec = watchdogSec('VLLM_PET_UPDATE_WAIT_WATCHDOG_MS', HELPER_WAIT_MAX_SEC)
    const installMaxSec = watchdogSec('VLLM_PET_UPDATE_INSTALL_WATCHDOG_MS', HELPER_INSTALL_MAX_SEC)
    fs.writeFileSync(scriptPath, buildWindowsHelperScript({ waitMaxSec, installMaxSec }), 'ascii')
    const probeOk = this.probeHost ? await this.probeHost() : await this._probeScriptHost(updateDir, now)
    const { host, degraded } = resolveHelperHost({ platform: process.platform, probeOk })
    const pending = {
      version,
      pkgPath,
      targetExe: target.path,
      host,
      scriptPath,
      logPath: this.log.helperLogPath,
      resultPath: this.log.resultPath,
      waitMaxSec,
      installMaxSec,
      degraded,
      createdAt: now.toISOString(),
      attempts: 1
    }
    this.log.clearResult()
    if (!this.log.writePending(pending)) return { ok: false, reason: 'pending-write-failed' }
    this._staged = { ...pending, kind: 'win-nsis' }
    this._commitStarted = false
    this._transition('RESTORE_STAGED', { version })
    this.log.append('stage', '重试安装：复用保留的安装包', {
      fields: `pkg=${path.basename(pkgPath)} host=${host} degraded=${degraded}`
    })
    // 立刻退出 → before-quit → prepareForQuit() 启动助手
    app.quit()
    return { ok: true, phase: this.state.phase, version }
  }

  /**
   * 把安装包登记为「留给用户手动运行」。
   * 返回登记后的绝对路径（不存在/登记失败时返回原路径或 null）。
   */
  _keepPackageForManualInstall(pkgPath) {
    if (typeof pkgPath !== 'string' || !pkgPath) return null
    const absolute = path.resolve(pkgPath)
    try {
      if (!fs.existsSync(absolute)) return null
    } catch {
      return null
    }
    if (!this.log.writeKept([absolute])) {
      this.log.append('install', '保留安装包登记失败（下次启动可能被清理）', { fields: absolute })
    }
    return absolute
  }

  /* ------------------------------------------------------------------ *
   * 检查更新
   * ------------------------------------------------------------------ */

  /**
   * 检查更新（入口）。
   *
   * 并发语义：串行队列——运行中的检查不被丢弃，新请求排队（相同 manual 的重复请求合并）。
   * 失败对话框里的「重试」在**队列位内循环**重跑（不是递归调 check，也不是一个会被
   * 并发请求顶掉的实例标志），所以「重试」在任何时序下都不会静默丢失。
   *
   * @param {{ manual?: boolean }} [opts] manual=true 时反馈所有结果（含「已是最新」与失败原因）
   * @returns {Promise<{ hasUpdate: boolean, phase: string, version?: string|null, errorCode?: string|null }>}
   */
  check({ manual = false } = {}) {
    const queued = this._checkQueue.find((item) => item.manual === manual)
    if (queued) return queued.promise
    const item = createCheckItem(manual)
    this._checkQueue.push(item)
    void this._drainChecks()
    return item.promise
  }

  /** 队列消费：一次只跑一个检查位；每个位内用 do/while 跑完它的重试 */
  async _drainChecks() {
    if (this._checkRunning) return
    this._checkRunning = true
    try {
      while (this._checkQueue.length > 0) {
        const item = this._checkQueue.shift()
        let outcome = { hasUpdate: false }
        try {
          do {
            outcome = await this._runCheckOnce(item.manual)
          } while (outcome.retry)
        } catch (err) {
          // 队列不能因为一次意外异常而卡住（否则后续检查的 promise 永不 resolve）
          this.log.append('check', '检查流程异常结束', { fields: String(err?.message || err) })
          outcome = { hasUpdate: false }
        }
        item.resolve({ ...outcome, retry: undefined, phase: this.state.phase })
      }
    } finally {
      this._checkRunning = false
      // 极端时序（while 结束时刚好入队）不漏跑
      if (this._checkQueue.length > 0) void this._drainChecks()
    }
  }

  /** 跑一次完整检查；返回 { ...result, retry }，retry=true 表示用户点了「重试」 */
  async _runCheckOnce(manual) {
    if (this._staged) {
      // 已就绪：再检查一次只会把用户绕晕（且阶段 1 不提供撤销）
      if (manual) {
        await this._info(
          '更新已就绪',
          `v${this._staged.version || ''} 已下载完成，退出小V时会安装。\n\n日志：${this.log.logPath}`
        )
      }
      return { hasUpdate: false, phase: this.state.phase, version: this._staged.version || null }
    }

    if (!manual) {
      const last = Number(this.getUpdateConfig()?.lastCheckAt) || 0
      if (last > 0 && Date.now() - last < AUTO_CHECK_MIN_INTERVAL_MS) {
        this.log.append('check', '自动检查节流中，本次跳过', {
          fields: `lastCheckAt=${new Date(last).toISOString()}`
        })
        return { hasUpdate: false, phase: this.state.phase }
      }
    }

    this._checkInFlight = true
    this._transition('CHECK_START')
    this.log.append('check', manual ? '手动检查更新' : '自动检查更新')

    let result
    let failureInfo = null
    let fetchCtrl = null
    try {
      // 只有「拿版本信息」这一步的错误算检查阶段；下载/暂存有自己的分类
      // 同时把中止句柄挂到 _opAbort 上：cancel() 可以把检查请求一起中止（界面只在下载期给按钮）
      fetchCtrl = new AbortController()
      this._opAbort = fetchCtrl
      let release
      try {
        release = await this._fetchLatest({ signal: fetchCtrl.signal })
      } finally {
        this._opAbort = null
      }
      const current = this.getVersion()
      if (!isNewerVersion(release.version, current)) {
        this._transition('CHECK_NONE')
        this.log.append('check', '已是最新版本', { fields: `version=${current}` })
        if (manual) await this._info('已是最新', `当前版本 v${current} 已是最新版本。`)
        result = { hasUpdate: false }
      } else {
        this._transition('CHECK_FOUND', { version: release.version })
        this.log.append('check', '发现新版本', {
          fields: `current=${current} latest=${release.version}`
        })
        await this._promptAndRun(release, current)
        result = { hasUpdate: true, version: release.version }
      }
    } catch (err) {
      // 用户中止（cancel()）不是失败：不弹框、不切 failed；与 15s 超时严格区分
      const userAborted = fetchCtrl?.signal?.aborted === true
      const info = userAborted
        ? classifyError('check', err, { cancelled: true })
        : classifyError('check', err, err?._ctx || {})
      this.log.append('check', info.title, { code: info.code, fields: info.detail })
      if (info.code === E.CANCELLED) {
        this._transition('RESET')
        result = { hasUpdate: false, errorCode: info.code }
      } else {
        this._lastFailure = this._failureOf(info)
        if (manual) {
          this._transition('FAIL', { errorCode: info.code })
          // 关键：对话框不能在这里 await —— 此时 _checkInFlight 仍为 true，
          // 点「重试」会命中守卫直接 return（用户看到的是一次空操作）。
          failureInfo = info
        } else {
          // 打扰边界：自动检查失败只写日志（不弹窗、不弹气泡、不切失败态）
          this._transition('RESET')
        }
        result = { hasUpdate: false, errorCode: info.code }
      }
    } finally {
      // 守卫必须先释放：后面的失败对话框（含「重试」）要能真正再跑一次检查
      this._checkInFlight = false
      this.markCheckedAt(Date.now())
    }

    if (failureInfo) {
      const action = await this._failureDialog(failureInfo)
      if (action === 'retry') this._retryRequested = true
    }
    // 下载/暂存阶段的失败对话框在守卫内弹出，它们同样把重试请求登记在这里
    const retry = this._retryRequested
    this._retryRequested = false
    return { ...result, retry }
  }

  /** 对话框 + 分发到下载流程（检查阶段之外的部分不该长在 check 里） */
  async _promptAndRun(release, current) {
    // 形态守卫先于选包：便携版/开发模式必须显式拒绝并给引导，不能靠“找不到目标”隐式失败
    const formBlock = this._formGuard()
    const target = formBlock ? null : this._installTarget()
    const asset = target && pickAsset(release.assets, process.platform, process.arch)
    const notes = release.notes.trim().slice(0, 400)
    const detail = `当前版本：v${current}\n最新版本：v${release.version}${notes ? `\n\n${notes}` : ''}`

    if (!target || !asset) {
      // 码的优先级：形态守卫 > 没有匹配资产 > 其他无法自替换的形态（中性码，不拿开发模式当兜底）
      const code = formBlock ? formBlock.code : !target ? E.UNSUPPORTED_INSTALL : E.NO_ASSET
      const info = errorInfo(code)
      this.log.append('select', info.title, {
        code,
        fields: [
          `target=${target ? target.kind : 'none'}`,
          `asset=${asset ? asset.name : 'none'}`,
          formBlock?.detail
        ]
          .filter(Boolean)
          .join(' ')
      })
      this._lastFailure = this._failureOf(info)
      const choice = await this._ask(
        `发现新版本 v${release.version}`,
        `${detail}\n\n${info.title}：${info.hint}`,
        ['前往下载', '稍后提醒'],
        { cancelIndex: 1 }
      )
      if (choice === 0) await shell.openExternal(release.pageUrl)
      this._transition('RESET')
      return
    }

    const choice = await this._ask(
      `发现新版本 v${release.version}`,
      detail,
      ['立即更新', '稍后提醒', '查看发布页'],
      // Esc / 关窗 = 「稍后提醒」：旧实现的 cancelId 落在最后一项（= 直接开浏览器，属误操作）
      { cancelIndex: 1 }
    )
    if (choice === 1 || choice === 2) {
      if (choice === 2) await shell.openExternal(release.pageUrl)
      // Esc / 关窗 = 最后一项 = 「稍后提醒」（旧实现是「查看发布页」= 误开浏览器）
      this._transition('PROMPT_DISMISS')
      return
    }
    await this._downloadAndStage(release, target, asset)
  }

  /**
   * 拉取最新 Release 并解析；失败抛错（由 check 统一分类）。
   * net.fetch 走 Chromium 栈，遵循系统代理。
   * @param {{ signal?: AbortSignal }} [opts] 外部中止信号（cancel() 也能中止检查请求）
   */
  async _fetchLatest({ signal: external } = {}) {
    const api = process.env.VLLM_PET_UPDATE_API || releasesApiUrl(this.repo)
    const ctrl = new AbortController()
    const onExternalAbort = () => ctrl.abort()
    if (external) {
      if (external.aborted) ctrl.abort()
      else external.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => ctrl.abort(), CHECK_TIMEOUT_MS)
    try {
      const res = await net.fetch(api, {
        headers: { 'User-Agent': 'vllm-pet-updater', Accept: 'application/vnd.github+json' },
        signal: ctrl.signal
      })
      if (!res.ok) {
        // HTTP 状态与限流头都带上，由 classifyError 定性（限流要能给恢复时间）
        throw Object.assign(new Error(`HTTP ${res.status}`), {
          _ctx: {
            httpStatus: res.status,
            rateLimitRemaining: toNumberOrNull(res.headers.get('x-ratelimit-remaining')),
            rateLimitReset: toNumberOrNull(res.headers.get('x-ratelimit-reset'))
          }
        })
      }
      let json = null
      try {
        json = await res.json()
      } catch {
        throw Object.assign(new Error('版本信息不是合法 JSON'), { code: E.CHECK_PARSE })
      }
      const release = parseRelease(json)
      if (!release) throw Object.assign(new Error('版本信息缺少可识别的版本号'), { code: E.CHECK_PARSE })
      return release
    } finally {
      clearTimeout(timer)
      external?.removeEventListener?.('abort', onExternalAbort)
    }
  }

  /**
   * 安装形态守卫（方案 §4.6 / §5.3）：在选包与下载之前判定。
   * 便携版运行的是 %TEMP% 里解包的 vllm-pet.exe——映像名与安装版完全相同，靠文件名分辨不了，
   * 所以必须用 electron-builder 注入的环境变量判定；否则会「下载 182 MiB 后静默转成安装版」。
   * 开发模式（未打包）显式拒绝，避免把开发者机器卷进更新流程。
   * @returns {{ code: string, detail: string }|null}
   */
  _formGuard() {
    const portableFile = process.env.PORTABLE_EXECUTABLE_FILE || ''
    const portableDir = process.env.PORTABLE_EXECUTABLE_DIR || ''
    if (portableFile || portableDir) {
      return {
        code: E.UNSUPPORTED_PORTABLE,
        detail: `portableFile=${portableFile || '-'} portableDir=${portableDir || '-'}`
      }
    }
    if (app.isPackaged === false) {
      return { code: E.UNSUPPORTED_DEV, detail: 'app.isPackaged=false' }
    }
    return null
  }

  /**
   * 当前安装形态与可替换目标；不可自更新（开发模式 / Windows 便携版 / 系统包装如 deb）返回 null
   * @returns {{ kind: 'mac-app'|'win-nsis'|'linux-appimage', path: string }|null}
   */
  _installTarget() {
    const exe = app.getPath('exe')
    if (process.platform === 'darwin') {
      const m = /^(.+?\.app)\//.exec(exe + '/')
      // 只替换自己的名字，避免误伤（开发模式下是 Electron.app）
      if (m && /vllm-pet/i.test(path.basename(m[1]))) return { kind: 'mac-app', path: m[1] }
      return null
    }
    if (process.platform === 'win32') {
      // NSIS 默认装在 ...\Programs\vllm-pet\vllm-pet.exe（便携版已由 _formGuard 拦在前一层）
      return /^vllm-pet\.exe$/i.test(path.basename(exe)) ? { kind: 'win-nsis', path: exe } : null
    }
    if (process.platform === 'linux') {
      return exe.endsWith('.AppImage') ? { kind: 'linux-appimage', path: exe } : null
    }
    return null
  }

  /**
   * 取消下载（只覆盖下载阶段）。
   * 返回 { ok, phase }：不可取消时（已就绪/安装中）什么都不断，也不清 pending。
   */
  cancel() {
    const phase = this.state.phase
    if (!this._opAbort) return { ok: false, reason: 'no-request', phase }
    if (this.state.cancelling) return { ok: true, phase, already: true }
    if (!canCancel(this.state)) {
      // 检查阶段的请求也能被中止（方案 §5.2），但界面只在下载期提供按钮
      try {
        this._opAbort.abort('user')
      } catch {
        /* 中止失败不致命 */
      }
      return { ok: false, reason: 'not-downloading', phase, aborted: true }
    }
    this._transition('CANCEL_REQUESTED')
    this.log.append('download', '用户请求取消下载', { code: E.CANCELLED })
    try {
      this._opAbort.abort('user')
    } catch {
      /* 中止失败也不能把界面停住：下载层最终会因超时/完成自行结束 */
    }
    return { ok: true, phase: this.state.phase }
  }

  /** 磁盘余量预检（读不到磁盘信息时不拦，宁可让下载失败也不要误报） */
  _checkDiskSpace(expectedBytes) {
    const required = diskRequiredBytes(expectedBytes)
    try {
      fs.mkdirSync(this.log.updateDir, { recursive: true })
      const st = fs.statfsSync(this.log.updateDir)
      const available = Number(st.bsize) * Number(st.bavail ?? st.bfree)
      if (!Number.isFinite(available) || available <= 0) return { ok: true, available: null, required }
      return { ok: hasEnoughDiskSpace(available, expectedBytes), available, required }
    } catch {
      return { ok: true, available: null, required }
    }
  }

  /**
   * 启动清理（方案 §5.2）：残留 .part、旧 apply-update.cmd、过期助手/探针脚本、无引用的旧安装包。
   * 硬约束：**pending 引用的安装包与脚本、pending/result/助手日志一律保留**
   * （安装失败时保留安装包是用户手动安装的退路）。
   */
  _cleanupStaleUpdateFiles() {
    const dir = this.log.updateDir
    const pending = this.log.readPending()
    // T8：先修剪（文件不存在 / 版本 ≤ 当前版本 的条目剔除），剩下的才纳入 keep 集合
    const keptPaths = this._pruneKept().map((p) => path.resolve(p))
    const keep = new Set(
      [
        this.log.pendingPath,
        this.log.resultPath,
        this.log.helperLogPath,
        this.log.keptPath,
        pending?.pkgPath,
        pending?.scriptPath,
        ...keptPaths
      ]
        .filter((p) => typeof p === 'string' && p)
        .map((p) => path.resolve(p))
    )
    // 安装包只在 Windows 上清：POSIX 侧没有 pending/committedAt 协议，无法区分
    // 「已下载、等待助手脚本搬运」与「垃圾」；误删会让已 spawn 的脚本搬运失败
    // （macOS 会回滚、AppImage 白下）。POSIX 的暂存包由下一次下载覆盖，不会无限堆积。
    const cleanupPackages = process.platform === 'win32'
    const removed = []
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const full = path.resolve(dir, entry.name)
        if (keep.has(full)) continue
        const name = entry.name
        const stale =
          name.endsWith('.part') ||
          /^apply-update.*\.(cmd|vbs)$/i.test(name) || // 旧 cmd 助手 + 过期助手脚本
          /^probe-.*\.(vbs|ok)$/i.test(name) || // 一次性探针
          (cleanupPackages && /^vllm-pet[-._].*\.(exe|zip|AppImage|deb)$/i.test(name)) // 无引用的旧安装包
        if (!stale) continue
        try {
          fs.rmSync(full, { force: true })
          removed.push(name)
        } catch {
          /* 占用中：留给下次启动 */
        }
      }
    } catch {
      /* 目录不存在/不可读：没有可清理的 */
    }
    if (removed.length > 0) {
      this.log.append('recover', '已清理过期的更新残留文件', { fields: `files=${removed.join(',')}` })
    }
    return removed
  }

  /* ------------------------------------------------------------------ *
   * 下载 → 校验 → 暂存（Windows 只写凭据与脚本，不启动助手）
   * ------------------------------------------------------------------ */

  async _downloadAndStage(release, target, asset) {
    try {
      fs.accessSync(target.path, fs.constants.W_OK)
      fs.accessSync(path.dirname(target.path), fs.constants.W_OK)
    } catch {
      const info = errorInfo(E.NO_WRITE_PERM)
      const choice = await this._ask(
        info.title,
        `无法写入 ${target.path}。\n\n${info.hint}`,
        ['前往下载', '取消']
      )
      if (choice === 0) await shell.openExternal(release.pageUrl)
      this._transition('PROMPT_DISMISS')
      return
    }

    // 统一走注入的 UpdateLog（含自定义 userDataDir 的测试场景）：路径不允许在别处重算
    const ext = { 'mac-app': 'zip', 'win-nsis': 'exe', 'linux-appimage': 'AppImage' }[target.kind]
    // AppImage 直接落到目标同目录，保证 mv 不跨文件系统
    const pkgPath =
      target.kind === 'linux-appimage'
        ? `${target.path}.new`
        : path.join(this.log.updateDir, stagedPackageName(release.version, ext))

    // 磁盘余量预检：安装包体积 ×2 + 200 MiB（下载 + 解压/安装期并存）
    const expectedBytes = Number(asset.size) || 0
    const disk = this._checkDiskSpace(expectedBytes)
    if (!disk.ok) {
      const info = errorInfo(E.DISK_LOW)
      this._failure(info, 'precheck')
      this.log.append('precheck', '磁盘余量不足', {
        code: E.DISK_LOW,
        fields: `available=${disk.available} required=${disk.required}`
      })
      await this._failureDialog(info)
      return
    }

    this._transition('DOWNLOAD_START', { version: release.version })
    this.log.append('download', '开始下载安装包', {
      fields: `asset=${asset.name} bytes=${expectedBytes}`
    })
    // 取消：只覆盖下载阶段——中止请求 → 下载层清理 .part → 状态复位
    const ctrl = new AbortController()
    this._opAbort = ctrl
    try {
      // net.fetch 走 Chromium 网络栈：大文件下载同样遵循系统代理（不得换成 Node 原生 fetch）
      const result = await downloadFile(asset.url, pkgPath, {
        onProgress: (received, total, bps) => this._progress(received, total, bps),
        signal: ctrl.signal,
        expectedBytes,
        fetchImpl: net.fetch,
        ...(this.downloadPolicy ? { policy: this.downloadPolicy } : {})
      })
      this.log.append('download', '下载完成', {
        fields: `pkg=${path.basename(pkgPath)} bytes=${result.received} retried=${result.retried} resumed=${result.resumed}`
      })
    } catch (err) {
      const info = classifyError('download', err, {
        expectedBytes,
        httpStatus: toNumberOrNull(err?.status ?? err?.statusCode)
      })
      if (info.code === E.CANCELLED) {
        // 取消不是失败：清理已由下载层完成，这里只负责复位状态与日志
        this._transition('CANCEL')
        this.log.append('download', '已取消下载', { code: E.CANCELLED })
        return
      }
      this._failure(info, 'download')
      const action = await this._failureDialog(info)
      if (action === 'retry') this._retryRequested = true
      return
    } finally {
      this._opAbort = null
    }

    this._transition('DOWNLOAD_DONE')
    this.log.append('download', '下载完成', { fields: `pkg=${path.basename(pkgPath)}` })
    try {
      await this._stage(release, pkgPath, target, asset)
    } catch (err) {
      const info = classifyError('stage', err)
      this._failure(info, 'stage')
      const action = await this._failureDialog(info, { pkgPath })
      if (action === 'retry') this._retryRequested = true
      return
    }

    // Windows：助手尚未启动，真正的动作在 app 退出时（before-quit → prepareForQuit）
    // macOS/Linux：换包脚本已在暂存时启动，行为与改造前一致（平台差异见文件头）
    const isWin = target.kind === 'win-nsis'
    const detail = isWin
      ? [
          '立即重启并安装：退出小V，立刻完成安装并重新启动。',
          '退出时安装：更新已就绪，退出小V 时自动安装并重新启动。',
          '',
          '注意：下载阶段可以取消；更新就绪之后（包括选择「退出时安装」）会在退出应用时安装，此时无法取消。',
          '',
          `日志：${this.log.logPath}`
        ].join('\n')
      : `v${release.version} 已就绪。\n\n立即重启：现在退出并完成更新。\n稍后：下次退出小V时自动完成更新并重新启动。`
    const post = await this._ask(`v${release.version} 已下载完成`, detail, [
      '立即重启并安装',
      '退出时安装'
    ])
    // Esc / 关窗 = 最后一项 = 「退出时安装」：不会因为误触而立刻重启
    if (post === 0) app.quit()
  }

  /**
   * 按平台暂存。Windows 只写凭据与脚本，真正的启动推迟到 prepareForQuit()。
   */
  async _stage(release, pkgPath, target, asset) {
    this._transition('STAGE_START')
    // 每个平台都必须 await：错误要能被 _downloadAndStage 捕获并展示，不能变成未处理的 rejection
    if (target.kind === 'mac-app') await this._stageMac(pkgPath, target.path)
    else if (target.kind === 'win-nsis') await this._stageWindows(release, pkgPath, target.path, asset)
    else this._stageAppImage(pkgPath, target.path)
    this._transition('STAGE_DONE')
  }

  /** macOS：解压 zip → 守护脚本换包（旧包入废纸篓）→ 重启 */
  async _stageMac(zipPath, bundle) {
    const extractDir = path.join(this.log.updateDir, 'extract')
    await extractZip(zipPath, extractDir)
    const newApp = findAppBundle(extractDir)
    if (!newApp || !fs.existsSync(path.join(newApp, 'Contents', 'Info.plist'))) {
      throw new Error('安装包内容不完整')
    }
    const backup = path.join(os.homedir(), '.Trash', `vllm-pet-${this.getVersion()}-${Date.now()}.app`)
    // 解压并校验完毕后 zip 就没用了：留着白占 ~180 MB（阶段 2 审查遗留）
    try {
      fs.rmSync(zipPath, { force: true })
    } catch {
      /* 删不掉不影响换包（脚本只用解压出来的 newApp） */
    }
    const scriptPath = path.join(this.log.updateDir, 'apply-update.sh')
    fs.writeFileSync(scriptPath, buildApplyScript({ relaunch: 'open' }), { mode: 0o755 })
    // 平台差异：macOS/Linux 仍是「暂存即启动」（方案 §3.6，本阶段不动）
    this._spawnHelper('/bin/sh', [scriptPath, String(process.pid), bundle, newApp, backup])
    this.log.append('stage', 'macOS 换包脚本已启动', { fields: `script=${path.basename(scriptPath)}` })
  }

  /**
   * Windows：校验 exe → 生成 VBS 助手脚本 → 探针判定宿主 → 写 pending.json。**不启动助手**。
   * 这样「稍后/退出时安装」不再留下悬挂进程，取消也永远发生在助手存在之前。
   */
  async _stageWindows(release, setupPath, targetExe, asset) {
    this._assertExecutable(setupPath) // MZ 头兜底校验（成本极低）
    // 路径统一从注入的 UpdateLog 取：自定义 userDataDir（测试/便携）时助手日志与合并路径才能一致
    const updateDir = this.log.updateDir
    fs.mkdirSync(updateDir, { recursive: true })

    const now = new Date()
    const scriptPath = path.join(updateDir, helperScriptName(process.pid, now))
    const logPath = this.log.helperLogPath
    const resultPath = this.log.resultPath
    const waitMaxSec = watchdogSec('VLLM_PET_UPDATE_WAIT_WATCHDOG_MS', HELPER_WAIT_MAX_SEC)
    const installMaxSec = watchdogSec('VLLM_PET_UPDATE_INSTALL_WATCHDOG_MS', HELPER_INSTALL_MAX_SEC)

    // 脚本正文纯 ASCII、无路径：所有值走命令行参数（规避中文路径按 OEM 代码页读取的整类故障）
    fs.writeFileSync(scriptPath, buildWindowsHelperScript({ waitMaxSec, installMaxSec }), 'ascii')

    const probeOk = this.probeHost ? await this.probeHost() : await this._probeScriptHost(updateDir, now)
    const { host, degraded } = resolveHelperHost({ platform: process.platform, probeOk })

    const pending = {
      version: release.version,
      assetName: asset?.name || null,
      expectedBytes: Number(asset?.size) || 0,
      pkgPath: setupPath,
      targetExe,
      host,
      scriptPath,
      logPath,
      resultPath,
      waitMaxSec,
      installMaxSec,
      degraded,
      createdAt: now.toISOString(),
      attempts: 1
    }
    this.log.clearResult() // 上一次的回执不能影响这一次的判定
    if (!this.log.writePending(pending)) {
      throw Object.assign(new Error('写入 pending.json 失败'), { code: E.STAGE_FAIL })
    }

    this._staged = { ...pending, kind: 'win-nsis' }
    this._commitStarted = false
    // 新一次暂存后，版本 ≤ 新版本的保留包全部作废
    this._pruneKept(release.version)
    this.log.append('stage', '更新已就绪，等退出时启动助手', {
      fields: `host=${host} degraded=${degraded} script=${path.basename(scriptPath)} pkg=${path.basename(
        setupPath
      )}`
    })
    if (degraded) {
      // 降级路径必须说清代价：安装失败时应用不会自动回来
      await this._info(
        '本机的更新助手不可用',
        '检测到本机无法运行更新脚本（Windows 脚本宿主被策略禁用，或被安全软件拦截）。\n\n' +
          '本次更新仍会继续，但没有「自动恢复」能力：如果更新失败，小V 不会自动回来，请从开始菜单重新打开。'
      )
    }
  }

  /** Linux AppImage：守护脚本同目录换文件（.old 备份）→ 重启 */
  _stageAppImage(stagedPath, targetPath) {
    fs.chmodSync(stagedPath, 0o755)
    const backup = `${targetPath}.old-${Date.now()}`
    const scriptPath = path.join(this.log.updateDir, 'apply-update.sh')
    fs.writeFileSync(scriptPath, buildApplyScript({ relaunch: 'direct' }), { mode: 0o755 })
    // 平台差异：暂存即启动（方案 §3.6）
    this._spawnHelper('/bin/sh', [scriptPath, String(process.pid), targetPath, stagedPath, backup])
  }

  /** MZ 头校验：最后一层兜底，防止把明显不是可执行文件的东西交给安装器 */
  _assertExecutable(file) {
    const fd = fs.openSync(file, 'r')
    try {
      const magic = Buffer.alloc(2)
      fs.readSync(fd, magic, 0, 2, 0)
      if (magic.toString('latin1') !== 'MZ') {
        throw Object.assign(new Error('安装包损坏（文件头不是可执行文件）'), { code: E.VERIFY_MAGIC })
      }
    } finally {
      fs.closeSync(fd)
    }
  }

  /**
   * 宿主可用性探针：真跑一次 wscript 并等 token 文件（而不是猜注册表策略）。
   * @returns {Promise<boolean>}
   */
  async _probeScriptHost(updateDir, now = new Date()) {
    if (process.platform !== 'win32') return false
    const probePath = path.join(updateDir, probeScriptName(now))
    const tokenPath = `${probePath}.ok`
    try {
      fs.writeFileSync(probePath, buildProbeScript(), 'ascii')
      fs.rmSync(tokenPath, { force: true })
      const child = spawn(wscriptPath(this._systemRoot()), ['//B', '//NoLogo', probePath, tokenPath], {
        stdio: 'ignore',
        windowsHide: true
      })
      child.on('error', () => {})
      const ok = await waitForFile(tokenPath, PROBE_TIMEOUT_MS)
      this.log.append('stage', ok ? '脚本宿主探针通过' : '脚本宿主探针失败', {
        fields: `probe=${path.basename(probePath)}`
      })
      return ok
    } catch (err) {
      this.log.append('stage', '脚本宿主探针无法执行', { fields: String(err?.message || err) })
      return false
    } finally {
      // 探针是一次性的，不留垃圾
      fs.rmSync(probePath, { force: true })
      fs.rmSync(tokenPath, { force: true })
    }
  }

  /* ------------------------------------------------------------------ *
   * 退出前提交（before-quit）
   * ------------------------------------------------------------------ */

  /**
   * 应用真正要退出时才启动 Windows 助手。必须有一次性标记：before-quit 可能被多次触发，
   * 也可能有别的处理器取消了退出（此时助手的 60 秒等待看门狗会超时退出、不安装、只记日志）。
   * @returns {boolean} 本次是否真的启动了助手
   */
  prepareForQuit() {
    if (this._commitStarted) return false
    const pending = this._staged
    if (!pending || pending.kind !== 'win-nsis') return false

    // 重试上限：安装连续失败时不能每次退出都把用户拉回来（否则「退不掉应用」）。
    // 到上限就走与 retryBlocked 相同的收尾：清凭据、保留安装包、状态不再显示「退出时安装」，
    // 这样下一次启动既不会自动安装，`check()` 也能重新检查（不会卡在「更新已就绪」）。
    const attempts = Number(pending.attempts) || 1
    if (pending.restored && attempts >= MAX_INSTALL_ATTEMPTS) {
      this._abandonAutoInstall(errorInfo(E.INSTALL_NOT_APPLIED), {
        reason: `已达重试上限 ${MAX_INSTALL_ATTEMPTS} 次`,
        detail: `attempts=${attempts}`,
        pkgPath: pending.pkgPath || null
      })
      return false
    }

    this._commitStarted = true
    // 记一次尝试，便于从日志判断「同一个安装包试了几次」；committedAt 是「已提交」的唯一凭据
    try {
      if (pending.restored) pending.attempts = attempts + 1
      pending.committedAt = new Date().toISOString()
      // 只持久化协议的字段（kind/restored 是进程内的，不写进凭据文件）
      const { kind, restored, ...persisted } = pending
      this.log.writePending(persisted)
    } catch {
      /* 凭据写失败不影响本次启动 */
    }

    try {
      if (pending.host === 'wscript') this._spawnHelperPlan(pending)
      else this._spawnDirectPlan(pending)
      this._transition('COMMIT_START')
      return true
    } catch (err) {
      this._commitStarted = false
      const info = classifyError('stage', err)
      this.log.append('commit', '启动更新助手失败', { code: E.HELPER_SPAWN_FAIL, fields: info.detail })
      this._lastFailure = this._failureOf(errorInfo(E.HELPER_SPAWN_FAIL))
      return false
    }
  }

  _spawnHelperPlan(pending) {
    const plan = spawnPlanFor({
      host: 'wscript',
      systemRoot: this._systemRoot(),
      scriptPath: pending.scriptPath,
      pid: process.pid,
      setupPath: pending.pkgPath,
      targetExe: pending.targetExe,
      logPath: pending.logPath,
      resultPath: pending.resultPath,
      waitMaxSec: pending.waitMaxSec ?? HELPER_WAIT_MAX_SEC,
      installMaxSec: pending.installMaxSec ?? HELPER_INSTALL_MAX_SEC
    })
    const child = spawn(plan.cmd, plan.args, plan.options)
    this._watchHelper(child, plan, pending)
    this.log.append('commit', '已启动更新助手，应用准备退出', {
      fields: `host=${plan.host} script=${path.basename(pending.scriptPath || '')} pid=${child.pid ?? '-'}`
    })
    return plan
  }

  /** 降级：自己拉安装器（无退出码、无看门狗、安装失败时应用不会自动回来） */
  _spawnDirectPlan(pending) {
    const plan = spawnPlanFor({ host: 'direct', setupPath: pending.pkgPath })
    const child = spawn(plan.cmd, plan.args, plan.options)
    this._watchHelper(child, plan, pending)
    this.log.append('commit', '已直接启动安装器（降级路径）', {
      fields: `degraded=script-host-unavailable cmd=${path.basename(plan.cmd)} pid=${child.pid ?? '-'}`
    })
    return plan
  }

  /**
   * 监听助手进程：spawn 失败（ENOENT/权限）会以 error 事件异步到达。
   * 此时应用可能已在退出，仍尽力降级为直接拉安装器，并写清日志。
   */
  _watchHelper(child, plan, pending) {
    child.on('error', (err) => {
      this.log.append('commit', '助手进程启动失败', {
        code: E.HELPER_SPAWN_FAIL,
        fields: `${plan.host}/${plan.cmd} ${String(err?.message || err)}`
      })
      if (plan.host === 'wscript') {
        try {
          const fallback = spawnPlanFor({ host: 'direct', setupPath: pending.pkgPath })
          const c2 = spawn(fallback.cmd, fallback.args, fallback.options)
          c2.on('error', () => {})
          c2.unref()
          this.log.append('commit', '已降级为直接启动安装器', { fields: `cmd=${fallback.cmd}` })
        } catch (e) {
          this.log.append('commit', '降级启动安装器也失败', { fields: String(e?.message || e) })
        }
      }
    })
    child.on('exit', (code, signal) => {
      this.log.append('commit', '助手进程已结束', { fields: `code=${code ?? '-'} signal=${signal ?? '-'}` })
    })
    child.unref?.()
  }

  _systemRoot() {
    return process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows'
  }

  /**
   * 清场：成功安装后删掉安装包、脚本、凭据与回执。
   * 失败时**不**调用：保留的安装包是用户手动安装的退路。
   */
  _cleanupStaged(pending) {
    const files = [pending?.pkgPath, pending?.scriptPath, this.log.resultPath, this.log.pendingPath]
    for (const file of files) {
      if (typeof file !== 'string' || !file) continue
      try {
        fs.rmSync(file, { force: true })
      } catch {
        /* 删不掉就留给用户/下次启动，不影响判定 */
      }
    }
    this._staged = null
    this._commitStarted = false
    if (this.state.phase === PHASE.STAGED || this.state.phase === PHASE.FAILED) this._transition('RESET')
  }

  /* ------------------------------------------------------------------ *
   * 状态与日志辅助
   * ------------------------------------------------------------------ */

  _setState(next) {
    this.state = next
    this.onState(this.getState())
  }

  _transition(event, payload) {
    this._setState(statusAfter(this.state, event, payload))
    return this.state
  }

  /** 进度节流：托盘与面板不该为每一块数据重建一次菜单 */
  _progress(received, total, bps = 0) {
    // 进度高频回调：不直接拼状态对象，一定要走状态机（canCancel/cancelling 是派生字段）
    const next = statusAfter(this.state, 'DOWNLOAD_PROGRESS', { received, total, bps })
    this.state = next
    const now = Date.now()
    const pct = next.total > 0 ? (next.received / next.total) * 100 : 0
    if (
      now - this._lastEmit >= PROGRESS_MIN_INTERVAL_MS ||
      Math.abs(pct - this._lastPct) >= PROGRESS_MIN_STEP_PCT
    ) {
      this._lastEmit = now
      this._lastPct = pct
      this.onState(this.getState())
    }
  }

  _failureOf(info) {
    return {
      code: info.code,
      title: info.title,
      hint: info.hint,
      retryable: info.retryable,
      detail: info.detail || null,
      logPath: this.log.logPath,
      pkgPath: this._staged?.pkgPath || null
    }
  }

  /** 记日志 + 切失败态（自动检查用 silent：只写日志，不弹窗不弹气泡） */
  _failure(info, phase) {
    this.log.append(phase, info.title, { code: info.code, fields: info.detail })
    this._lastFailure = this._failureOf(info)
    this._transition('FAIL', { errorCode: info.code })
    return this.state
  }

  /* ------------------------------------------------------------------ *
   * 对话框 / 进程
   * ------------------------------------------------------------------ */

  /**
   * 失败详情：阶段 + 错误码 + 一句人话 + 建议 + 日志（退出码只作诊断字段）。
   * 不在这里重跑检查：返回用户选了哪个动作，由调用方在守卫释放后再发起重试。
   * @returns {Promise<'retry'|'open-log'|null>}
   */
  async _failureDialog(info, { pkgPath = null } = {}) {
    const errPhase = errorInfo(info.code).phase || '-'
    const lines = [
      `${info.title}（${info.code}）`,
      '',
      `阶段：${errPhase}`,
      ...(info.detail ? [`诊断：${info.detail}`] : []),
      `建议：${info.hint}`,
      ...(pkgPath ? [`保留的安装包：${pkgPath}`] : []),
      `日志：${this.log.logPath}`
    ]
    const buttons = info.retryable
      ? ['重试', '复制诊断信息', '打开日志文件夹', '关闭']
      : ['复制诊断信息', '打开日志文件夹', '关闭']
    const choice = await this._ask('更新失败', lines.join('\n'), buttons)
    const picked = buttons[choice]
    if (picked === '重试') return 'retry'
    if (picked === '复制诊断信息') {
      clipboard.writeText(this._diagnosticsText(info, { pkgPath }))
      return 'copy-diag'
    }
    if (picked === '打开日志文件夹') {
      shell.showItemInFolder(this.log.logPath)
      return 'open-log'
    }
    return null
  }

  _spawnHelper(cmd, args, extra = {}) {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', ...extra })
    child.on('error', (err) => {
      this.log.append('stage', '助手进程启动失败', { fields: String(err?.message || err) })
    })
    child.unref()
    return child
  }

  /**
   * @param {string} message 标题
   * @param {string} detail 正文
   * @param {string[]} buttons 按钮
   * @param {{ cancelIndex?: number }} [opts] Esc/关窗对应的按钮（默认最后一项 = 「取消/退出时安装」）
   */
  _ask(message, detail, buttons, { cancelIndex = buttons.length - 1 } = {}) {
    return dialog
      .showMessageBox(this.parentWindow() || undefined, {
        type: 'info',
        message,
        detail,
        buttons,
        defaultId: 0,
        cancelId: Math.max(0, Math.min(buttons.length - 1, cancelIndex)),
        noLink: true
      })
      .then((r) => r.response)
  }

  /** 诊断文本（码 + 详情 + 版本 + 日志路径），供「复制诊断信息」使用 */
  _diagnosticsText(info, { pkgPath = null } = {}) {
    return [
      'vLLM Pet 更新诊断',
      `版本：v${this.getVersion()}`,
      `平台：${process.platform}-${process.arch}`,
      `错误码：${info.code}（${info.title}）`,
      info.detail ? `诊断：${info.detail}` : null,
      pkgPath ? `保留的安装包：${pkgPath}` : null,
      `日志：${this.log.logPath}`,
      `时间：${new Date().toISOString()}`
    ]
      .filter(Boolean)
      .join('\n')
  }

  _info(message, detail, isError = false) {
    return dialog.showMessageBox(this.parentWindow() || undefined, {
      type: isError ? 'warning' : 'info',
      message,
      detail,
      buttons: ['好'],
      noLink: true
    })
  }
}

/**
 * 重试安装是否无意义（返回原因，否则 null）。
 * 提权被拒 / 安装包不在时，再试一次只会重复失败并把应用拉回来，因此清凭据停止自动重试。
 */
function retryBlockedReason(pending, decision, existsSync) {
  if (decision?.outcome === 'elevation-denied') return '提权被拒'
  if (!pending?.pkgPath) return '安装包路径缺失'
  if (!existsSync(pending.pkgPath)) return '安装包不存在'
  return null
}

/** 检查队列项：promise 交回调用方，resolve 由队列消费方调用 */
function createCheckItem(manual) {
  const item = { manual, promise: null, resolve: null }
  item.promise = new Promise((resolve) => {
    item.resolve = resolve
  })
  return item
}

/** 轮询等一个文件出现（探针 token） */
function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true)
      if (Date.now() >= deadline) return resolve(false)
      setTimeout(tick, 50)
    }
    tick()
  })
}

function toNumberOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export { releasePageUrl, PHASE }

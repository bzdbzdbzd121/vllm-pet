/**
 * update-log.js — 更新日志与跨进程凭据/回执（纯 Node，无 Electron 依赖，便于单测）
 *
 * 为什么要单独一层：
 *   1. 一次失败要在四个地方留痕（对话框、日志、托盘、结果文件），两处跨进程、跨「应用不在场」的时段，
 *      所以需要一份确定了位置与格式的落盘协议，而不是散落在各处的 console.log；
 *   2. 助手是独立进程，它的日志与结果只有下次启动才能读到，必须由这一层负责「并入主日志」。
 *
 * 约定（方案 §3.4 / §7.B）：
 *   <userData>/logs/update.log          主日志，单文件超过 1 MiB 启动时轮转，保留 3 份
 *   <userData>/update/update-helper.log 助手日志（纯 ASCII），启动时并入主日志后删除
 *   <userData>/update/pending.json      应用写、助手只读的凭据
 *   <userData>/update/result.json       助手写的观察结果（不含「成功/失败」这种结论）
 *
 * 所有写操作都是尽力而为：日志失败绝不能拖垮更新流程本身。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_MAX_BYTES = 1024 * 1024
const DEFAULT_KEEP = 3

export class UpdateLog {
  /**
   * @param {{ userDataDir: string, maxBytes?: number, keep?: number, now?: () => Date }} opts
   */
  constructor({ userDataDir, maxBytes = DEFAULT_MAX_BYTES, keep = DEFAULT_KEEP, now = () => new Date() } = {}) {
    if (!userDataDir) throw new Error('UpdateLog: userDataDir 必填')
    this.logsDir = path.join(userDataDir, 'logs')
    this.updateDir = path.join(userDataDir, 'update')
    this.logPath = path.join(this.logsDir, 'update.log')
    this.helperLogPath = path.join(this.updateDir, 'update-helper.log')
    this.pendingPath = path.join(this.updateDir, 'pending.json')
    this.resultPath = path.join(this.updateDir, 'result.json')
    this.keptPath = path.join(this.updateDir, 'kept.json')
    this.maxBytes = maxBytes
    this.keep = Math.max(1, keep)
    this.now = now
  }

  /**
   * 追加一行：`[ISO 时间] [阶段] [错误码] 消息 | 关键字段`
   * @param {string} phase 阶段（check/download/verify/stage/commit/install/recover/...）
   * @param {string} message 一句人话
   * @param {{ code?: string|null, fields?: string|null }} [opts]
   * @returns {string} 写入的那一行（便于测试与调试）
   */
  append(phase, message, { code = null, fields = null } = {}) {
    const line = `[${this.now().toISOString()}] [${phase || '-'}] [${code || '-'}] ${message}${
      fields ? ` | ${fields}` : ''
    }`
    try {
      fs.mkdirSync(this.logsDir, { recursive: true })
      fs.appendFileSync(this.logPath, `${line}\n`, 'utf8')
    } catch {
      /* 日志写不进去也不能影响更新流程 */
    }
    return line
  }

  /**
   * 启动时轮转：超过上限就把 update.log 挪成 .1，旧的依次后移，最多保留 keep 份。
   * @returns {boolean} 是否真的轮转了
   */
  rotate() {
    try {
      if (!fs.existsSync(this.logPath)) return false
      if (fs.statSync(this.logPath).size <= this.maxBytes) return false
      const oldest = `${this.logPath}.${this.keep}`
      if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true })
      for (let i = this.keep - 1; i >= 1; i--) {
        const from = `${this.logPath}.${i}`
        if (fs.existsSync(from)) fs.renameSync(from, `${this.logPath}.${i + 1}`)
      }
      fs.renameSync(this.logPath, `${this.logPath}.1`)
      return true
    } catch {
      return false
    }
  }

  /* ---------------- 凭据 / 回执 ---------------- */

  /** @returns {object|null} pending.json（不存在或损坏都返回 null） */
  readPending() {
    return this._readJson(this.pendingPath)
  }

  /** @returns {boolean} 是否写入成功 */
  writePending(pending) {
    return this._writeJson(this.pendingPath, pending)
  }

  /** @returns {boolean} */
  clearPending() {
    return this._rm(this.pendingPath)
  }

  /** @returns {object|null} result.json（助手写的观察值） */
  readResult() {
    return this._readJson(this.resultPath)
  }

  /**
   * `kept.json`：停止自动安装后**留给用户手动运行**的安装包路径。
   * 为什么用状态文件而不是把包挪到 kept/ 子目录：不移动文件，失败详情里给用户的路径就是
   * 文件真实位置（用户在文件管理器里能直接找到）；而且 Windows 上安装包常被安全软件占用，
   * rename 会失败，写一个小 JSON 不会。
   * @returns {string[]}
   */
  readKept() {
    const data = this._readJson(this.keptPath)
    const list = Array.isArray(data?.packages) ? data.packages : Array.isArray(data) ? data : []
    return list.filter((p) => typeof p === 'string' && p)
  }

  /** 覆盖写入保留列表（只保留最新一份） */
  writeKept(paths) {
    const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p)
    return this._writeJson(this.keptPath, { packages: list })
  }

  /** @returns {boolean} */
  clearResult() {
    return this._rm(this.resultPath)
  }

  /* ---------------- 助手日志 ---------------- */

  /**
   * 把助手日志并入主日志，然后删掉助手日志（避免同一段内容被重复并入）。
   * 助手每行形如 `2026-11-26T08:02:41Z [helper] installer exit=0`，并入时去掉自带时间戳，
   * 由主日志统一打时间戳与阶段列。
   * @returns {number} 并入的行数
   */
  mergeHelperLog() {
    try {
      if (!fs.existsSync(this.helperLogPath)) return 0
      const text = fs.readFileSync(this.helperLogPath, 'utf8')
      const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '')
      for (const raw of lines) {
        const body = raw.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/, '')
        this.append('helper', body || raw)
      }
      fs.rmSync(this.helperLogPath, { force: true })
      return lines.length
    } catch {
      return 0
    }
  }

  /* ---------------- 内部 ---------------- */

  _readJson(file) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      return value && typeof value === 'object' ? value : null
    } catch {
      return null
    }
  }

  _writeJson(file, value) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
      return true
    } catch {
      return false
    }
  }

  _rm(file) {
    try {
      fs.rmSync(file, { force: true })
      return true
    } catch {
      return false
    }
  }
}

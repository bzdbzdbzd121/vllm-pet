/**
 * download.js — 文件下载与 zip 解压（纯 Node，无 Electron 依赖，便于单测）
 *
 * 下载为什么这么长：一个 182 MiB 的安装包在真实网络里会遇到三类完全不同的失败，
 * 用「一个 120 秒总超时」既拦不住挂死的连接，又会误杀慢但健康的链路（阶段 1 之前的实现）。
 * 这里把它拆成三层（方案 §4.4 / §7.D）：
 *   1. 连接/首字节 20s   —— 区分「连不上」与「很慢」
 *   2. 停滞 30s          —— 每收到一块数据就重置；真正卡死的连接 30s 内失败，慢链路永不误杀
 *   3. 总上限 max(10min, 体积/100KiB/s) —— 只防「永远下不完」
 * 另外：先写 `<dest>.part`，校验字节数后才 rename（截断的安装包不会走到安装器）；
 * 可重试错误按退避重试，并在校验器（ETag/Last-Modified）不变时用 Range 断点续传。
 */
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { E, WRITE_ERROR_CODES, httpStatusOf } from '../shared/update-errors.js'

const execFileP = promisify(execFile)

/** 下载策略默认值（测试可整块覆盖；这些数字本身也是验收项） */
export const DOWNLOAD_POLICY = Object.freeze({
  connectMs: 20_000,
  stallMs: 30_000,
  minTotalCapMs: 10 * 60 * 1000,
  /** 计算总上限时假设的最低有效速率 */
  bytesPerSecFloor: 100 * 1024,
  retries: 2,
  backoffMs: [1000, 3000]
})

/** 总上限：按体积给足时间（182.6 MiB ≈ 31 分钟），小文件至少 10 分钟 */
export function totalCapMsFor(expectedBytes, policy = DOWNLOAD_POLICY) {
  const size = Number(expectedBytes) || 0
  if (size <= 0) return policy.minTotalCapMs
  return Math.max(policy.minTotalCapMs, Math.ceil((size / policy.bytesPerSecFloor) * 1000))
}

/**
 * 下载 url 到 dest。
 * @param {string} url
 * @param {string} dest 目标文件（父目录自动创建）
 * @param {{
 *   onProgress?: (received: number, total: number, bps: number) => void,
 *   signal?: AbortSignal,          // 外部中止（用户取消）
 *   expectedBytes?: number,        // GitHub API 的 asset.size；用于校验与总上限估算
 *   policy?: Partial<typeof DOWNLOAD_POLICY>,
 *   resume?: boolean,              // 是否在重试时断点续传
 *   fetchImpl?: typeof fetch,      // 主进程传 Electron net.fetch（走系统代理）
 *   removeOptions?: { delaysMs?: number[], remove?: (p: string) => void, onWarn?: (m: string) => void }
 * }} [opts]
 * @returns {Promise<{ received: number, retried: number, resumed: boolean }>}
 */
export async function downloadFile(url, dest, opts = {}) {
  const policy = { ...DOWNLOAD_POLICY, ...(opts.policy || {}) }
  const fetchImpl = opts.fetchImpl || fetch
  const expectedBytes = Math.max(0, Number(opts.expectedBytes) || 0)
  const wantResume = opts.resume !== false
  const partPath = `${dest}.part`

  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
  } catch (err) {
    throw normalizeError(err, opts.signal)
  }
  // 上次遗留的 .part 没有校验器可用，不能安全续传（要么是失败后没删掉，要么是断电）
  await safeRemovePart(partPath, opts.removeOptions)

  const capMs = Number(policy.totalCapMs) > 0 ? Number(policy.totalCapMs) : totalCapMsFor(expectedBytes, policy)
  const deadline = Date.now() + capMs
  const startedAt = Date.now()
  /** 跨重试保留的续传状态：服务端校验器 + 是否真的续过（字节数一律现读磁盘） */
  const resumeState = { validator: null, appended: false }
  let retried = 0
  let lastError = null

  for (let attempt = 0; attempt <= policy.retries; attempt++) {
    if (opts.signal?.aborted) {
      await safeRemovePart(partPath, opts.removeOptions)
      throw cancelledError(0)
    }
    try {
      const bytes = await runAttempt({
        url,
        partPath,
        fetchImpl,
        policy,
        deadline,
        startedAt,
        onProgress: opts.onProgress,
        signal: opts.signal,
        wantResume,
        resumeState
      })
      // 最终体积校验也用落盘文件，而不是内存计数器（内存数会被外部删除/截断骗到）
      const onDisk = partBytesOnDisk(partPath)
      if (expectedBytes > 0 && onDisk !== expectedBytes) {
        // 截断/超发的包绝不能 rename 成正式文件
        await safeRemovePart(partPath, opts.removeOptions)
        resumeState.validator = null
        throw downloadError(
          E.DL_SIZE_MISMATCH,
          `安装包不完整：收到 ${onDisk} / 期望 ${expectedBytes}`,
          { retryable: true, detail: { received: onDisk, expected: expectedBytes } }
        )
      }
      fs.renameSync(partPath, dest)
      return { received: onDisk === 0 ? bytes : onDisk, retried, resumed: resumeState.appended === true }
    } catch (err) {
      lastError = normalizeError(err, opts.signal)
      if (lastError.code === E.CANCELLED) {
        // 取消必须始终是取消：清理失败也不能把结果换成“写入失败”
        await safeRemovePart(partPath, opts.removeOptions)
        throw lastError
      }
      const canRetry = lastError.retryable === true && attempt < policy.retries
      if (!canRetry) {
        await safeRemovePart(partPath, opts.removeOptions)
        lastError.retried = retried
        throw lastError
      }
      retried += 1
      const wait = Number(policy.backoffMs?.[Math.min(attempt, (policy.backoffMs?.length || 1) - 1)]) || 0
      await sleep(wait, opts.signal)
    }
  }
  // 理论上到不了这里（循环内要么返回要么抛出）
  throw lastError || downloadError(E.UNKNOWN, '下载失败', { retryable: false })
}

/**
 * 单次尝试：建连接 → 收流写 .part。
 * 成功返回本次调用写下的总字节数（含续传前缀）；失败抛已分类错误。
 */
async function runAttempt({
  url,
  partPath,
  fetchImpl,
  policy,
  deadline,
  startedAt,
  onProgress,
  signal,
  wantResume,
  resumeState
}) {
  const ctrl = new AbortController()
  let abortKind = null
  const abortWith = (kind) => {
    if (!abortKind) {
      abortKind = kind
      ctrl.abort()
    }
  }
  const onExternalAbort = () => abortWith('cancelled')
  if (signal) {
    if (signal.aborted) abortWith('cancelled')
    else signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  // 连接/首字节上限：拿到响应头就清掉（之后由停滞与总上限接管）
  const connectTimer = setTimeout(() => abortWith('connect'), policy.connectMs)
  const capTimer = setTimeout(() => abortWith('total'), Math.max(1, deadline - Date.now()))
  let stallTimer = null
  const touchStall = () => {
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => abortWith('stall'), policy.stallMs)
  }
  touchStall()

  try {
    const headers = { 'User-Agent': 'vllm-pet-updater' }
    // 续传起点**现读磁盘**：内存计数会被外部删除/截断骗到
    const offset = wantResume ? partBytesOnDisk(partPath) : 0
    if (offset > 0 && resumeState.validator) {
      headers.Range = `bytes=${offset}-`
      headers['If-Range'] = resumeState.validator
    }

    let res
    try {
      res = await fetchImpl(url, { redirect: 'follow', headers, signal: ctrl.signal })
    } catch (err) {
      throw abortError(abortKind) || normalizeError(err, signal)
    } finally {
      clearTimeout(connectTimer)
    }

    if (!res.ok) {
      try {
        await res.body?.cancel?.()
      } catch {
        /* 释放响应体失败无关紧要 */
      }
      throw httpError(res.status)
    }
    if (!res.body) throw downloadError(E.NET_OFFLINE, '响应没有内容', { retryable: true })

    // 发请求到拿到响应头之间，.part 可能被外部删了/截了（杀软、用户、断电恢复）。
    // 一旦与请求时的 offset 不一致，就丢掉已下载部分重来，绝不拼出一个长度对、内容错的包。
    if (offset > 0 && partBytesOnDisk(partPath) !== offset) {
      try {
        await res.body.cancel?.()
      } catch {
        /* 忽略 */
      }
      resumeState.validator = null
      resumeState.appended = false
      throw downloadError(E.DL_SIZE_MISMATCH, '续传文件已被外部改动，重新下载', {
        retryable: true,
        detail: { requestedOffset: offset, onDisk: partBytesOnDisk(partPath) }
      })
    }

    const etag = res.headers.get?.('etag') || null
    const lastModified = res.headers.get?.('last-modified') || null
    const validator = etag || lastModified || null

    let start = 0
    let appending = false
    if (headers.Range && res.status === 206) {
      const range = parseContentRange(res.headers.get?.('content-range'))
      if (range && Number.isFinite(range.start) && range.start !== offset) {
        // 服务端给的区间与本地 .part 不一致 → 丢掉重下（宁可重来，也不要拼出坏包）
        resumeState.validator = null
      } else {
        start = offset
        appending = true
        resumeState.appended = true
      }
    } else {
      // 200（不支持 Range 或本来就是全量）→ 从头写
      resumeState.validator = null
    }
    if (validator) resumeState.validator = validator

    const contentLength = Number(res.headers.get?.('content-length')) || 0
    const range = parseContentRange(res.headers.get?.('content-range'))
    const total = appending
      ? Number(range?.total) || start + contentLength
      : contentLength || 0

    const out = fs.createWriteStream(partPath, { flags: appending ? 'a' : 'w' })
    const source = Readable.fromWeb(res.body)
    let written = 0
    source.on('data', (chunk) => {
      written += chunk.length
      touchStall()
      if (typeof onProgress === 'function') {
        onProgress(start + written, total, speedOf(start + written, startedAt))
      }
    })

    try {
      // pipeline 传 signal：中止时立刻销毁两端，避免挂死的事件循环
      await pipeline(source, out, { signal: ctrl.signal })
    } catch (err) {
      throw abortError(abortKind) || normalizeStreamError(err, signal)
    }
    // 中止可能发生在最后一块之后（例如总上限恰好到点）
    const aborted = abortError(abortKind)
    if (aborted) throw aborted
    return start + written
  } finally {
    clearTimeout(connectTimer)
    clearTimeout(capTimer)
    if (stallTimer) clearTimeout(stallTimer)
    signal?.removeEventListener?.('abort', onExternalAbort)
  }
}

/* ---------------- 工具 ---------------- */

/** 落盘文件的实际字节数（读不到当作 0）——续传起点与体积校验的唯一事实来源 */
export function partBytesOnDisk(partPath) {
  try {
    return fs.statSync(partPath).size
  } catch {
    return 0
  }
}

const REMOVE_RETRY_DELAYS_MS = [0, 10, 30]
const REMOVABLE_ERRNOS = ['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']

/**
 * 删除 .part（带重试）。
 * Windows 上杀软/索引器可能瞬时占着句柄（EBUSY/EPERM）：这里吞掉错误，
 * 因为「取消」必须始终表现为取消，不能因为清理失败就变成「写入失败」。
 * 删不掉的文件留给启动时清理（recover → _cleanupLeftoverParts）。
 * @param {string} partPath
 * @param {{ delaysMs?: number[], remove?: (p: string) => void, onWarn?: (msg: string) => void }} [opts]
 * @returns {Promise<boolean>} 是否最终删掉/本就不存在
 */
export async function safeRemovePart(partPath, opts = {}) {
  const delays = Array.isArray(opts.delaysMs) ? opts.delaysMs : REMOVE_RETRY_DELAYS_MS
  const remove = typeof opts.remove === 'function' ? opts.remove : (p) => fs.rmSync(p, { force: true })
  let lastCode = null
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await sleep(delays[i], null)
    try {
      remove(partPath)
      return true
    } catch (err) {
      lastCode = String(err?.code || err?.message || 'unknown')
      if (!REMOVABLE_ERRNOS.includes(lastCode)) break
    }
  }
  opts.onWarn?.(`清理下载临时文件失败（${lastCode}），留给启动时清理`)
  return false
}

function downloadError(code, message, { retryable = false, detail = null, status } = {}) {
  const err = new Error(message)
  err.code = code
  err.retryable = retryable
  err.detail = detail
  if (status !== undefined) err.status = status
  return err
}

function cancelledError(received) {
  return downloadError(E.CANCELLED, '下载已取消', { retryable: false, detail: { received } })
}

function httpError(status) {
  return downloadError(`E_DL_HTTP_${status}`, `下载失败：HTTP ${status}`, {
    // 5xx 是服务端临时问题；408/429 也是可重试的；其余 4xx 不重试
    retryable: status >= 500 || status === 408 || status === 429,
    status
  })
}

/** 内部中止原因 → 稳定错误码；未中止返回 null */
function abortError(kind) {
  if (kind === 'cancelled') return cancelledError(0)
  if (kind === 'stall') {
    return downloadError(E.DL_STALL, '下载停滞：长时间没有收到数据', { retryable: true })
  }
  if (kind === 'total') {
    return downloadError(E.DL_TOTAL_TIMEOUT, '下载超过总时长上限', { retryable: true })
  }
  if (kind === 'connect') {
    return downloadError(E.DL_CONNECT_TIMEOUT, '连接下载服务器超时', { retryable: true })
  }
  return null
}

/** 网络/落盘错误归类（错误码来自 Node 的 syscall 错误） */
function normalizeError(err, signal) {
  if (err && typeof err.code === 'string' && err.code.startsWith('E_')) return err
  if (signal?.aborted) return cancelledError(0)
  // 有些 fetch 实现不返回响应而是在错误里带状态码（例如 "HTTP 503"），先把它抠出来
  const status = httpStatusOf(err)
  if (Number.isFinite(status) && status >= 400) return httpError(status)
  const errno = String(err?.cause?.code || err?.code || '')
  if (WRITE_ERROR_CODES.includes(errno)) {
    return downloadError(E.DL_WRITE, `写入下载文件失败：${errno}`, {
      retryable: false,
      detail: { errno }
    })
  }
  return downloadError(E.NET_OFFLINE, `下载中断：${err?.message || errno || 'unknown'}`, {
    retryable: true,
    detail: { errno: errno || null }
  })
}

/** 流阶段错误：先看是不是我们主动中止，其余按落盘/网络归类 */
function normalizeStreamError(err, signal) {
  const errno = String(err?.cause?.code || err?.code || '')
  if (WRITE_ERROR_CODES.includes(errno)) {
    return downloadError(E.DL_WRITE, `写入下载文件失败：${errno}`, {
      retryable: false,
      detail: { errno }
    })
  }
  if (err?.name === 'AbortError' || signal?.aborted) {
    // 走到这里说明中止原因不是我们设置的（否则 abortError 已接手）
    return cancelledError(0)
  }
  return normalizeError(err, signal)
}

function parseContentRange(value) {
  const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(value || ''))
  if (!m) return null
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) }
}

function speedOf(bytes, startedAt) {
  const seconds = Math.max(0.001, (Date.now() - startedAt) / 1000)
  return Math.round(bytes / seconds)
}

function sleep(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * 解压 zip 到 destDir。macOS 优先 ditto（正确保留 .app 内的符号链接与元数据），
 * 其他平台退到 unzip。仅供 macOS 自更新链路使用。
 */
export async function extractZip(zipPath, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true })
  fs.mkdirSync(destDir, { recursive: true })
  if (process.platform === 'darwin') {
    await execFileP('ditto', ['-xk', zipPath, destDir])
  } else {
    await execFileP('unzip', ['-o', '-q', zipPath, '-d', destDir])
  }
  return destDir
}

/** 在目录里找第一个 *.app 包名（macOS 自更新用） */
export function findAppBundle(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.endsWith('.app')) {
      return path.join(dir, entry.name)
    }
  }
  return null
}

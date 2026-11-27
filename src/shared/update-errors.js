/**
 * update-errors.js — 更新错误码与分类（纯函数，不依赖 Electron，可在 Node 里 100% 单测）
 *
 * 约定（方案 §3.4.2 / §7.E）：
 *   1. 码是稳定的 ASCII 标识，界面显示「中文标题 + 码」，不显示英文原文；
 *   2. 分类优先级：用户取消/显式标记 > HTTP 状态 > 系统 errno > 兜底；
 *   3. 安装器退出码永远不是错误码（方案 §3.4.1），只进 detail（诊断字段）。
 */

/** 错误码常量（键名不带 E_ 前缀，值就是稳定标识） */
export const E = Object.freeze({
  NET_OFFLINE: 'E_NET_OFFLINE',
  CHECK_TIMEOUT: 'E_CHECK_TIMEOUT',
  CHECK_RATE_LIMIT: 'E_CHECK_RATE_LIMIT',
  CHECK_PARSE: 'E_CHECK_PARSE',
  NO_ASSET: 'E_NO_ASSET',
  UNSUPPORTED_PORTABLE: 'E_UNSUPPORTED_PORTABLE',
  UNSUPPORTED_DEV: 'E_UNSUPPORTED_DEV',
  // 中性兑底：deb / 系统包装 / 其他无法自替换的形态（不把开发模式当成通用兑底）
  UNSUPPORTED_INSTALL: 'E_UNSUPPORTED_INSTALL',
  NO_WRITE_PERM: 'E_NO_WRITE_PERM',
  DISK_LOW: 'E_DISK_LOW',
  DL_CONNECT_TIMEOUT: 'E_DL_CONNECT_TIMEOUT',
  DL_STALL: 'E_DL_STALL',
  DL_TOTAL_TIMEOUT: 'E_DL_TOTAL_TIMEOUT',
  DL_WRITE: 'E_DL_WRITE',
  DL_SIZE_MISMATCH: 'E_DL_SIZE_MISMATCH',
  VERIFY_MAGIC: 'E_VERIFY_MAGIC',
  STAGE_FAIL: 'E_STAGE_FAIL',
  HELPER_SPAWN_FAIL: 'E_HELPER_SPAWN_FAIL',
  HELPER_APP_STILL_RUNNING: 'E_HELPER_APP_STILL_RUNNING',
  INSTALL_NOT_APPLIED: 'E_INSTALL_NOT_APPLIED',
  INSTALL_TIMEOUT: 'E_INSTALL_TIMEOUT',
  INSTALL_ELEVATION_DENIED: 'E_INSTALL_ELEVATION_DENIED',
  RELAUNCH_FAIL: 'E_RELAUNCH_FAIL',
  HELPER_CRASH: 'E_HELPER_CRASH',
  CANCELLED: 'E_CANCELLED',
  // 兜底码：表里所有码都无法匹配时使用（保证界面永远有标题与建议）
  UNKNOWN: 'E_UNKNOWN'
})

/**
 * 码 → 文案表。phase 只是归类信息，用于日志里标注「这一步出的问题」。
 * retryable = 界面是否给「重试」入口。
 */
const TABLE = {
  [E.NET_OFFLINE]: { phase: 'check', title: '网络不可用', hint: '检查网络或代理后重试', retryable: true },
  [E.CHECK_TIMEOUT]: { phase: 'check', title: '获取版本信息超时', hint: '稍后重试，或去发布页手动下载', retryable: true },
  [E.CHECK_RATE_LIMIT]: { phase: 'check', title: 'GitHub 接口限流', hint: '稍后重试，或直接去发布页下载', retryable: true },
  [E.CHECK_PARSE]: { phase: 'check', title: '版本信息格式无法识别', hint: '去发布页手动下载', retryable: false },
  [E.NO_ASSET]: { phase: 'select', title: '没有可用的安装包', hint: '去发布页手动下载', retryable: false },
  [E.UNSUPPORTED_PORTABLE]: { phase: 'select', title: '便携版不支持自动更新', hint: '去发布页下载新版便携包并替换', retryable: false },
  [E.UNSUPPORTED_DEV]: { phase: 'select', title: '开发模式不支持自动更新', hint: '请用打包后的安装版验证更新流程', retryable: false },
  [E.UNSUPPORTED_INSTALL]: { phase: 'select', title: '当前安装形态不支持自动更新', hint: '去发布页下载对应安装包并手动安装', retryable: false },
  [E.NO_WRITE_PERM]: { phase: 'select', title: '没有写入权限', hint: '手动下载安装，或以管理员身份安装到可写目录', retryable: false },
  [E.DISK_LOW]: { phase: 'precheck', title: '磁盘空间不足', hint: '清理磁盘后重试', retryable: true },
  [E.DL_CONNECT_TIMEOUT]: { phase: 'download', title: '连接下载服务器超时', hint: '重试', retryable: true },
  [E.DL_STALL]: { phase: 'download', title: '下载停滞', hint: '重试（支持时自动续传）', retryable: true },
  [E.DL_TOTAL_TIMEOUT]: { phase: 'download', title: '下载超过总时长上限', hint: '换网络环境后重试', retryable: true },
  [E.DL_WRITE]: { phase: 'download', title: '写入下载文件失败', hint: '检查磁盘与安全软件后重试', retryable: true },
  [E.DL_SIZE_MISMATCH]: { phase: 'verify', title: '安装包不完整', hint: '重试（会重新下载）', retryable: true },
  [E.VERIFY_MAGIC]: { phase: 'verify', title: '安装包损坏', hint: '重试', retryable: true },
  [E.STAGE_FAIL]: { phase: 'staging', title: '更新准备失败', hint: '查看日志；也可手动运行已下载的安装包', retryable: true },
  [E.HELPER_SPAWN_FAIL]: { phase: 'staging', title: '更新助手启动失败', hint: '重试安装；或手动运行安装包', retryable: true },
  [E.HELPER_APP_STILL_RUNNING]: { phase: 'install', title: '应用尚未退出，本次未安装', hint: '退出应用后会再试一次', retryable: true },
  [E.INSTALL_NOT_APPLIED]: { phase: 'install', title: '安装未生效', hint: '重试安装；或用保留的安装包手动安装', retryable: true },
  [E.INSTALL_TIMEOUT]: { phase: 'install', title: '安装超时未完成', hint: '查看日志；用保留的安装包手动安装', retryable: true },
  [E.INSTALL_ELEVATION_DENIED]: { phase: 'install', title: '安装需要管理员权限且被拒绝', hint: '右键安装包以管理员身份运行', retryable: false },
  [E.RELAUNCH_FAIL]: { phase: 'relaunch', title: '更新后无法自动启动', hint: '手动启动小V', retryable: true },
  [E.HELPER_CRASH]: { phase: 'recover', title: '更新助手意外结束', hint: '重试安装', retryable: true },
  [E.CANCELLED]: { phase: 'download', title: '已取消下载', hint: '当前版本不变，可重新开始更新', retryable: false },
  [E.UNKNOWN]: { phase: 'unknown', title: '更新失败', hint: '查看日志后重试，或去发布页手动下载', retryable: true }
}

/** 表里所有静态码（不含 E_CHECK_HTTP_<状态码> / E_DL_HTTP_<状态码> 这类动态码） */
export const ERROR_CODES = Object.freeze(Object.keys(TABLE))

/** 动态码：HTTP 状态码参与拼装 */
const HTTP_CODE_RE = /^E_(CHECK|DL)_HTTP_(\d{3})$/

/** 系统 errno → 码（按阶段区分，因为同一个 ENOSPC 在不同阶段含义不同） */
export const WRITE_ERROR_CODES = Object.freeze([
  'ENOSPC',
  'EACCES',
  'EPERM',
  'EBUSY',
  'EROFS',
  'EMFILE',
  'ENFILE',
  'EEXIST',
  'ENOTDIR',
  'EISDIR'
])
const WRITE_ERRNOS = WRITE_ERROR_CODES
const NET_ERRNOS = [
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_CONNECTION_REFUSED'
]

/**
 * 查码对应的文案。传入未知码时回落到 E_UNKNOWN（界面永远有标题与建议）。
 * @returns {{ code: string, phase: string, title: string, hint: string, retryable: boolean }}
 */
export function errorInfo(code) {
  const known = TABLE[code]
  if (known) return { code, ...known }
  const dynamic = HTTP_CODE_RE.exec(String(code || ''))
  if (dynamic) {
    const status = Number(dynamic[2])
    const isCheck = dynamic[1] === 'CHECK'
    // 5xx 视为服务端临时问题（可重试）；408/429 也是可重试的；其余 4xx 是请求/资源问题（不重试）
    const retryable = status >= 500 || status === 408 || status === 429
    return {
      code,
      phase: isCheck ? 'check' : 'download',
      title: isCheck ? '无法获取版本信息' : '服务器拒绝下载',
      hint: retryable ? '稍后重试；持续失败请去发布页手动下载' : '去发布页手动下载',
      retryable
    }
  }
  return { code: E.UNKNOWN, ...TABLE[E.UNKNOWN] }
}

/** 是不是一个已知的更新错误码（静态或动态） */
export function isUpdateCode(code) {
  if (typeof code !== 'string') return false
  return Boolean(TABLE[code]) || HTTP_CODE_RE.test(code)
}

/** 限流恢复时间：读 x-ratelimit-reset（epoch 秒），换算成「约 N 分钟后恢复」 */
function rateLimitHint(ctx) {
  const reset = Number(ctx.rateLimitReset)
  const now = Number.isFinite(Number(ctx.now)) ? Number(ctx.now) : Date.now()
  if (!Number.isFinite(reset) || reset <= 0) return '稍后重试，或直接去发布页下载'
  const minutes = Math.max(1, Math.ceil((reset * 1000 - now) / 60000))
  return `约 ${minutes} 分钟后恢复，也可直接去发布页下载`
}

/**
 * 把任意错误分类成稳定错误码（纯函数）。
 * @param {'check'|'download'|'verify'|'stage'|'install'|'recover'} phase
 * @param {any} err 原始错误（可能带 code / cause.code / name）
 * @param {{ httpStatus?: number, rateLimitRemaining?: number|null, rateLimitReset?: number|null,
 *           expectedBytes?: number, received?: number, cancelled?: boolean, reason?: string,
 *           now?: number }} [ctx]
 * @returns {{ code: string, title: string, hint: string, retryable: boolean, detail: string|null }}
 */
export function classifyError(phase, err, ctx = {}) {
  const c = ctx || {}
  const code = resolveCode(phase, err, c)
  const info = errorInfo(code)
  return {
    code: info.code,
    title: info.title,
    hint: info.code === E.CHECK_RATE_LIMIT ? rateLimitHint(c) : info.hint,
    retryable: info.retryable,
    detail: buildDetail(err, c)
  }
}

/** 分类优先级：取消 > 显式码 > 体积不符 > 限流/HTTP > errno > 超时 > 兜底 */
function resolveCode(phase, err, ctx) {
  // 1) 用户取消必须与超时区分（方案 §7.E.3）
  if (ctx.cancelled === true || ctx.reason === 'user' || err?.cancelled === true) return E.CANCELLED

  // 2) 显式标记优先（download/verify/stage 抛出的码，含动态 HTTP 码）
  const explicit = typeof err?.code === 'string' ? err.code : ''
  if (isUpdateCode(explicit)) return explicit

  // 3) 体积不符：有官方体积又有实际字节数就能定性，不需要靠错误文本
  const expected = Number(ctx.expectedBytes)
  const received = Number(ctx.received)
  if (Number.isFinite(expected) && expected > 0 && Number.isFinite(received) && received >= 0 && received !== expected) {
    return E.DL_SIZE_MISMATCH
  }

  // 4) HTTP 状态（限流单独成码，400/500 按状态码拼装）
  const status = httpStatusOf(err, ctx)
  if (phase === 'check' || phase === 'download') {
    // 429 本身就是限流信号；403 需要证据（remaining=0，或带了 x-ratelimit-reset）。
    // remaining 缺失/非法值不代表 0，不能据此判限流；但也不能因此把 429 降级成普通错误。
    const rateLimited =
      status === 429 ||
      (status === 403 && (isRateLimitExhausted(ctx.rateLimitRemaining) || hasRateLimitReset(ctx.rateLimitReset)))
    if (rateLimited) return phase === 'check' ? E.CHECK_RATE_LIMIT : `E_DL_HTTP_${status}`
    if (Number.isFinite(status) && status >= 400) {
      return phase === 'check' ? `E_CHECK_HTTP_${status}` : `E_DL_HTTP_${status}`
    }
  }

  // 5) 系统 errno（写盘类 vs 网络类）
  const errno = explicit || (typeof err?.cause?.code === 'string' ? err.cause.code : '')
  if (WRITE_ERRNOS.includes(errno)) return phase === 'download' ? E.DL_WRITE : E.STAGE_FAIL
  if (NET_ERRNOS.includes(errno)) return E.NET_OFFLINE

  // 6) 超时（AbortError 且不是用户取消）
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError' || errno === 'ETIMEDOUT') {
    if (phase === 'check') return E.CHECK_TIMEOUT
    if (phase === 'download') return E.DL_TOTAL_TIMEOUT
    return E.UNKNOWN
  }

  // 7) 兜底：验证/暂存阶段都有专属码，其余才落到未知
  if (phase === 'verify') return E.VERIFY_MAGIC
  if (phase === 'stage' || phase === 'staging') return E.STAGE_FAIL
  return E.UNKNOWN
}

/**
 * 从上下文/错误对象里取出 HTTP 状态码。
 * 下载层（阶段 2）会直接带 `err.status`；现在的 downloadFile 只把状态码写进消息，
 * 所以这里兼容从 `HTTP 404` 这类文本里提取，避免 `E_DL_HTTP_*` 永远不可达。
 */
export function httpStatusOf(err, ctx = {}) {
  const candidates = [ctx?.httpStatus, err?.status, err?.statusCode, err?.response?.status]
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 100 && n <= 599) return n
  }
  const m = /HTTP\s+(\d{3})/i.exec(String(err?.message || ''))
  return m ? Number(m[1]) : NaN
}

/** 只有「该头存在且可解析为 0」才算配额用尽；缺头/非法值一律不算 */
function isRateLimitExhausted(remaining) {
  if (remaining === null || remaining === undefined || remaining === '') return false
  const n = Number(remaining)
  return Number.isFinite(n) && n === 0
}

/** 带了 x-ratelimit-reset（且是个未来/正常时间戳）就是限流响应的直接证据 */
function hasRateLimitReset(reset) {
  if (reset === null || reset === undefined || reset === '') return false
  const n = Number(reset)
  return Number.isFinite(n) && n > 0
}

/** 诊断原文（只在「复制诊断信息」/日志里出现，不进界面正文） */
function buildDetail(err, ctx) {
  const parts = []
  const status = httpStatusOf(err, ctx)
  if (Number.isFinite(status)) parts.push(`HTTP ${status}`)
  if (Number.isFinite(Number(ctx.expectedBytes))) parts.push(`expect=${ctx.expectedBytes}`)
  if (Number.isFinite(Number(ctx.received))) parts.push(`received=${ctx.received}`)
  if (Number.isFinite(Number(ctx.rateLimitReset)) && Number(ctx.rateLimitReset) > 0) {
    parts.push(`ratelimit-reset=${ctx.rateLimitReset}`)
  }
  const raw =
    typeof err === 'string' ? err : err && typeof err.message === 'string' ? err.message : ''
  if (raw) parts.push(raw)
  return parts.length ? parts.join(' | ') : null
}

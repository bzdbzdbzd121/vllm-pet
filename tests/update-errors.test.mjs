import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyError, errorInfo, httpStatusOf, E, ERROR_CODES } from '../src/shared/update-errors.js'

/** 造一个带 code 的错误（模拟 Node syscall 错误） */
function sysError(code, message = `boom ${code}`) {
  return Object.assign(new Error(message), { code })
}

/** 造一个显式带更新码的错误（模拟 download/verify/stage 抛出的错误） */
function updateError(code, message = 'explicit') {
  return Object.assign(new Error(message), { code })
}

test('错误码表：§3.4.2 的码都在表里，且每个码都有标题与建议', () => {
  for (const code of [
    'E_NET_OFFLINE',
    'E_CHECK_TIMEOUT',
    'E_CHECK_RATE_LIMIT',
    'E_CHECK_PARSE',
    'E_NO_ASSET',
    'E_UNSUPPORTED_PORTABLE',
    'E_UNSUPPORTED_DEV',
    'E_UNSUPPORTED_INSTALL',
    'E_NO_WRITE_PERM',
    'E_DISK_LOW',
    'E_DL_CONNECT_TIMEOUT',
    'E_DL_STALL',
    'E_DL_TOTAL_TIMEOUT',
    'E_DL_WRITE',
    'E_DL_SIZE_MISMATCH',
    'E_VERIFY_MAGIC',
    'E_STAGE_FAIL',
    'E_HELPER_SPAWN_FAIL',
    'E_HELPER_APP_STILL_RUNNING',
    'E_INSTALL_NOT_APPLIED',
    'E_INSTALL_TIMEOUT',
    'E_INSTALL_ELEVATION_DENIED',
    'E_RELAUNCH_FAIL',
    'E_HELPER_CRASH',
    'E_CANCELLED'
  ]) {
    assert.ok(ERROR_CODES.includes(code), `缺错误码 ${code}`)
    const info = errorInfo(code)
    assert.equal(info.code, code)
    assert.ok(info.title && info.title !== code, `${code} 的标题应是中文人话，不能只是码本身`)
    assert.ok(info.hint)
    assert.equal(typeof info.retryable, 'boolean')
  }
})

test('classifyError: DNS/连接失败 → E_NET_OFFLINE（可重试）', () => {
  for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ERR_PROXY_CONNECTION_FAILED']) {
    const info = classifyError('check', sysError(code))
    assert.equal(info.code, 'E_NET_OFFLINE', `${code} 应归为网络不可用`)
    assert.equal(info.retryable, true)
    assert.ok(info.detail.includes(code), '原文只进 detail')
  }
})

test('classifyError: 检查请求超时 → E_CHECK_TIMEOUT（与取消区分）', () => {
  const err = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
  const info = classifyError('check', err, {})
  assert.equal(info.code, 'E_CHECK_TIMEOUT')
  assert.equal(info.retryable, true)
})

test('classifyError: 403 + x-ratelimit-remaining: 0 → E_CHECK_RATE_LIMIT，并给出恢复时间', () => {
  const now = 1_800_000_000_000
  const info = classifyError('check', new Error('HTTP 403'), {
    httpStatus: 403,
    rateLimitRemaining: 0,
    rateLimitReset: 1_800_000_000 + 5 * 60, // 5 分钟后恢复
    now
  })
  assert.equal(info.code, 'E_CHECK_RATE_LIMIT')
  assert.equal(info.retryable, true)
  assert.match(info.hint, /5 分钟/)
})

test('classifyError: 403 但仍有配额 → 普通 HTTP 码，不当限流', () => {
  const info = classifyError('check', new Error('HTTP 403'), { httpStatus: 403, rateLimitRemaining: 12 })
  assert.equal(info.code, 'E_CHECK_HTTP_403')
  assert.equal(info.retryable, false)
})

test('classifyError: 缺 x-ratelimit-remaining 的 403 不得当成限流（null 不能当 0）', () => {
  for (const remaining of [null, undefined, '', 'unknown', NaN]) {
    const info = classifyError('check', new Error('HTTP 403'), { httpStatus: 403, rateLimitRemaining: remaining })
    assert.equal(info.code, 'E_CHECK_HTTP_403', `remaining=${String(remaining)} 不应被当成 0`)
  }
  // HTTP 头本来就是字符串：'0' 仍要识别为限流
  assert.equal(
    classifyError('check', new Error('x'), { httpStatus: 403, rateLimitRemaining: '0' }).code,
    'E_CHECK_RATE_LIMIT'
  )
})

test('classifyError: 429 恒为限流；403 带 x-ratelimit-reset 也算限流（可重试）', () => {
  // 429 本身即限流信号，不需要任何头部
  const info429 = classifyError('check', new Error('HTTP 429'), { httpStatus: 429 })
  assert.equal(info429.code, 'E_CHECK_RATE_LIMIT')
  assert.equal(info429.retryable, true)

  // 403 + reset 头（remaining 缺失）仍判限流，并给出恢复时间
  const info403 = classifyError('check', new Error('HTTP 403'), {
    httpStatus: 403,
    rateLimitReset: 1_800_000_000,
    now: 1_800_000_000_000 - 3 * 60 * 1000
  })
  assert.equal(info403.code, 'E_CHECK_RATE_LIMIT')
  assert.equal(info403.retryable, true)
  assert.match(info403.hint, /3 分钟/)

  // 下载阶段的 429 也要可重试（不能被当成不可重试的普通 4xx）
  const dl429 = errorInfo('E_DL_HTTP_429')
  assert.equal(dl429.retryable, true)
  assert.equal(classifyError('download', new Error('HTTP 429'), { httpStatus: 429 }).code, 'E_DL_HTTP_429')
})

test('classifyError: stage 阶段兜底为 E_STAGE_FAIL（E_STAGE_FAIL 必须打得出）', () => {
  assert.equal(classifyError('stage', new Error('写入 pending.json 失败')).code, 'E_STAGE_FAIL')
  assert.equal(classifyError('stage', null).code, 'E_STAGE_FAIL')
  // 其他阶段的兜底不能被顺手改掉
  assert.equal(classifyError('download', new Error('???')).code, 'E_UNKNOWN')
  assert.equal(classifyError('verify', new Error('???')).code, 'E_VERIFY_MAGIC')
})

test('classifyError: 从错误对象/文本取 HTTP 状态，E_DL_HTTP_* 可达', () => {
  assert.equal(classifyError('download', new Error('下载失败：HTTP 503')).code, 'E_DL_HTTP_503')
  assert.equal(classifyError('download', new Error('下载失败：HTTP 404')).code, 'E_DL_HTTP_404')
  assert.equal(classifyError('check', new Error('HTTP 500')).code, 'E_CHECK_HTTP_500')
  // 显式 status 优先于文本
  assert.equal(
    classifyError('download', Object.assign(new Error('HTTP 404'), { status: 502 })).code,
    'E_DL_HTTP_502'
  )
  assert.equal(httpStatusOf(new Error('HTTP 418')), 418)
  assert.ok(Number.isNaN(httpStatusOf(new Error('no status'))))
  assert.ok(Number.isNaN(httpStatusOf(null)))
})

test('classifyError: 404 → E_CHECK_HTTP_404 不可重试；503 → E_CHECK_HTTP_503 可重试', () => {
  assert.deepEqual(
    [classifyError('check', new Error('HTTP 404'), { httpStatus: 404 }).code, classifyError('check', new Error('HTTP 404'), { httpStatus: 404 }).retryable],
    ['E_CHECK_HTTP_404', false]
  )
  assert.deepEqual(
    [classifyError('check', new Error('HTTP 503'), { httpStatus: 503 }).code, classifyError('check', new Error('HTTP 503'), { httpStatus: 503 }).retryable],
    ['E_CHECK_HTTP_503', true]
  )
  // 动态码也要能查回文案
  assert.equal(errorInfo('E_CHECK_HTTP_404').code, 'E_CHECK_HTTP_404')
  assert.ok(errorInfo('E_DL_HTTP_502').title)
})

test('classifyError: 落盘 ENOSPC → E_DL_WRITE（下载阶段）/ E_STAGE_FAIL（暂存阶段）', () => {
  assert.equal(classifyError('download', sysError('ENOSPC')).code, 'E_DL_WRITE')
  assert.equal(classifyError('download', sysError('EACCES')).code, 'E_DL_WRITE')
  // 阶段 2 补充：路径类错误（父路径是文件、目标不是目录）也算落盘失败，不应归为网络
  for (const code of ['EEXIST', 'ENOTDIR', 'EISDIR', 'EROFS']) {
    assert.equal(classifyError('download', sysError(code)).code, 'E_DL_WRITE', code)
  }
  assert.equal(classifyError('stage', sysError('EACCES')).code, 'E_STAGE_FAIL')
})

test('classifyError: 体积不符 → E_DL_SIZE_MISMATCH（可重试）', () => {
  const info = classifyError('verify', new Error('size mismatch'), { expectedBytes: 1000, received: 999 })
  assert.equal(info.code, 'E_DL_SIZE_MISMATCH')
  assert.equal(info.retryable, true)
  assert.match(info.detail, /1000/)
  assert.match(info.detail, /999/)
})

test('classifyError: 用户取消 → E_CANCELLED（绝不与超时混淆，也不重试）', () => {
  const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
  const info = classifyError('download', abort, { cancelled: true })
  assert.equal(info.code, 'E_CANCELLED')
  assert.equal(info.retryable, false)
  assert.notEqual(info.code, 'E_DL_TOTAL_TIMEOUT')
})

test('classifyError: 显式 E_ 码优先于 HTTP/errno 推断', () => {
  const info = classifyError('verify', updateError('E_VERIFY_MAGIC'), { httpStatus: 500 })
  assert.equal(info.code, 'E_VERIFY_MAGIC')
  assert.equal(classifyError('download', updateError('E_DL_STALL')).title, errorInfo('E_DL_STALL').title)
})

test('classifyError: 未知错误落兜底码，不抛异常', () => {
  const info = classifyError('check', new Error('something odd'))
  assert.ok(ERROR_CODES.includes(info.code))
  assert.ok(info.title && info.hint)
  assert.ok(classifyError('check', null).code)
  assert.ok(classifyError('check', undefined, undefined).code)
})

test('errorInfo: 未知码回落到兜底，不返回 undefined', () => {
  const info = errorInfo('E_NOT_A_REAL_CODE')
  assert.ok(info.title && info.hint)
  assert.equal(typeof info.retryable, 'boolean')
  assert.equal(errorInfo(null).code, E.UNKNOWN)
})

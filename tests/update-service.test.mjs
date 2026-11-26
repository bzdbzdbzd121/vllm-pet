import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register } from 'node:module'

/**
 * 行为测试：用 electron 桩把 src/main/updater.js 真跑起来。
 *
 * 为什么需要它（审查意见 1/3/4/7/8/10）：这些缺陷都藏在**跨 await 的控制流**里
 * （守卫何时释放、对话框何时弹出、重试有没有真的跑、退出时提交什么），
 * 纯函数单测与源码文本断言都抓不住。桩只替换 electron 的四个接口，其余全是真实代码。
 */

const stub = {
  app: { getVersion: () => '0.3.4', getPath: () => process.cwd() },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  shell: { openExternal: async () => {}, showItemInFolder: () => {} },
  net: {
    fetch: async () => {
      throw new Error('net.fetch 未注入')
    }
  }
}

// 必须在 import 被测模块之前装桩
globalThis.__electronStub = stub
register(new URL('./helpers/electron-loader.mjs', import.meta.url))
const { UpdateService } = await import('../src/main/updater.js')

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'updsvc-'))

/** 当前测试用到的对话框应答队列（index 对应按钮位置） */
let dialogResponses = []
let dialogs = []
stub.dialog.showMessageBox = async (_win, opts) => {
  dialogs.push(opts)
  const response = dialogResponses.length ? dialogResponses.shift() : opts.buttons.length - 1
  return { response }
}

/** 造一个真实 UpdateService（userDataDir 隔离到临时目录） */
function makeService({ userDataDir = tmpDir(), version = '0.3.4' } = {}) {
  dialogs = []
  dialogResponses = []
  const checked = []
  const svc = new UpdateService({
    userDataDir,
    getVersion: () => version,
    getUpdateConfig: () => ({ autoCheck: true, lastCheckAt: 0 }),
    markCheckedAt: (ts) => checked.push(ts),
    onState: () => {},
    parentWindow: () => null
  })
  return { svc, dir: userDataDir, checked }
}

function writeJson(dir, name, value) {
  fs.mkdirSync(path.join(dir, 'update'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'update', name), JSON.stringify(value, null, 2))
}

function readPending(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'update', 'pending.json'), 'utf8'))
}

function failWith(message, code) {
  return async () => {
    throw Object.assign(new Error(message), code ? { code } : {})
  }
}

/** 造一个 GitHub Release 的 fetch 响应（只需要 updater 用到的四个字段） */
function jsonResponse({ version = '0.3.4', assets = [], body = '', htmlUrl = 'https://example.com/r' } = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      tag_name: `v${version}`,
      body,
      html_url: htmlUrl,
      assets: assets.map((a) => ({ name: a.name, browser_download_url: a.url, size: a.size || 1 }))
    })
  }
}

/* ------------------------------------------------------------------ *
 * 阻塞 1：失败对话框期间守卫必须先释放，点「重试」要真的再检查一次
 * ------------------------------------------------------------------ */

test('失败后点「重试」会真的再发一次检查请求（不是空操作）', async () => {
  const { svc } = makeService()
  let fetchCalls = 0
  stub.net.fetch = async () => {
    fetchCalls += 1
    throw Object.assign(new Error('boom'), { code: 'ENOTFOUND' })
  }
  // 第一次失败：点「重试」(0)；重试后仍失败：点「关闭」(2)
  dialogResponses = [0, 2]

  const result = await svc.check({ manual: true })

  assert.equal(fetchCalls, 2, '点重试后必须真的再检查一次（旧实现是空操作）')
  assert.equal(dialogs.length, 2, '两次失败各弹一次对话框')
  assert.equal(result.hasUpdate, false)
  assert.equal(svc.getState().phase, 'failed')
  assert.equal(svc.getState().errorCode, 'E_NET_OFFLINE')
})

test('失败对话框点「关闭」不再重试（只发一次请求）', async () => {
  const { svc } = makeService()
  let fetchCalls = 0
  stub.net.fetch = async () => {
    fetchCalls += 1
    throw Object.assign(new Error('boom'), { code: 'ENOTFOUND' })
  }
  dialogResponses = [2]
  await svc.check({ manual: true })
  assert.equal(fetchCalls, 1)
})

test('D：对话框期间有并发检查时，「重试」也不会被顶掉（串行队列跑满 3 次）', async () => {
  const { svc } = makeService()
  let fetchCalls = 0
  stub.net.fetch = async () => {
    fetchCalls += 1
    if (fetchCalls === 1) throw Object.assign(new Error('boom'), { code: 'ENOTFOUND' })
    return jsonResponse({ version: '0.3.4' }) // 无新版 → 平静结束
  }

  let concurrent = null
  let firstDialog = true
  const original = stub.dialog.showMessageBox
  stub.dialog.showMessageBox = async (_win, opts) => {
    dialogs.push(opts)
    if (firstDialog) {
      firstDialog = false
      // 失败对话框还开着的时候来一次并发检查（旧实现会让它跟随后的重试互相顶掉）
      concurrent = svc.check({ manual: true })
      return { response: 0 } // 「重试」
    }
    return { response: opts.buttons.length - 1 }
  }
  try {
    await svc.check({ manual: true })
    await concurrent
  } finally {
    stub.dialog.showMessageBox = original
  }

  assert.equal(fetchCalls, 3, '初始 + 重试 + 并发检查，三次都不能丢')
})

/* ------------------------------------------------------------------ *
 * 建议 8（假绿）：自动检查失败的行为断言
 * ------------------------------------------------------------------ */

test('自动检查失败：不弹窗、不进入失败态、仍记录检查时间，只写日志', async () => {
  const { svc, checked } = makeService()
  stub.net.fetch = failWith('boom', 'ENOTFOUND')

  const result = await svc.check({ manual: false })

  assert.equal(dialogs.length, 0, '自动检查失败不打扰用户')
  assert.equal(svc.getState().phase, 'idle', '不应进入 failed（否则托盘会报错并弹气泡）')
  assert.equal(result.errorCode, 'E_NET_OFFLINE')
  assert.equal(checked.length, 1)
  const log = fs.readFileSync(svc.log.logPath, 'utf8')
  assert.match(log, /E_NET_OFFLINE/)
  assert.match(log, /网络不可用/)
})

/* ------------------------------------------------------------------ *
 * 建议 4：路径必须统一走注入的 UpdateLog（自定义 userDataDir 也要一致）
 * ------------------------------------------------------------------ */

test('Windows 暂存：脚本与凭据落在注入的 userDataDir，且不写 committedAt（未提交）', async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir })
  const setup = path.join(dir, 'download', 'vllm-pet-9.9.9.exe')
  fs.mkdirSync(path.dirname(setup), { recursive: true })
  fs.writeFileSync(setup, 'MZ' + 'x'.repeat(16))
  const target = path.join(dir, 'app', 'vllm-pet.exe')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, 'existing')

  await svc._stage({ version: '9.9.9' }, setup, { kind: 'win-nsis', path: target }, {
    name: 'vllm-pet.Setup.9.9.9.exe',
    size: 18
  })

  const pending = readPending(dir)
  assert.equal(pending.logPath, path.join(dir, 'update', 'update-helper.log'))
  assert.equal(pending.resultPath, path.join(dir, 'update', 'result.json'))
  assert.equal(pending.scriptPath.startsWith(path.join(dir, 'update') + path.sep), true)
  assert.match(path.basename(pending.scriptPath), /^apply-update-\d+-.+\.vbs$/)
  assert.equal(pending.host, 'direct', '非 Windows 上探针必失败 → 降级宿主')
  assert.equal(pending.committedAt, undefined, '暂存不算提交')
  assert.equal(svc.getState().phase, 'staged')
  // 脚本正文就绪，且暂存不启动任何进程（此处只校验文件存在与内容）
  assert.match(fs.readFileSync(pending.scriptPath, 'utf8'), /relaunch ok/)
})

test('合并助手日志读的是同一个目录（暂存路径与合并路径一致）', async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir })
  fs.mkdirSync(path.join(dir, 'update'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'update', 'update-helper.log'), '2026-11-26T08:00:00Z [helper] installer exit=0\r\n')
  svc.recover()
  const log = fs.readFileSync(path.join(dir, 'logs', 'update.log'), 'utf8')
  assert.match(log, /installer exit=0/)
})

/* ------------------------------------------------------------------ *
 * 建议 7：下载阶段的 HTTP 状态要能定性（E_DL_HTTP_*）+ 重试请求被登记
 * ------------------------------------------------------------------ */

test('下载失败 503 → E_DL_HTTP_503，且点「重试」会登记重试请求（推迟到守卫释放后执行）', async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir })
  stub.net.fetch = failWith('下载失败：HTTP 503')
  dialogResponses = [0] // 「重试」
  const target = path.join(dir, 'app', 'vllm-pet.exe')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, 'existing')

  await svc._downloadAndStage(
    { version: '9.9.9', pageUrl: 'https://example.com/r' },
    { kind: 'win-nsis', path: target },
    { name: 'vllm-pet.Setup.9.9.9.exe', url: 'https://example.com/pkg.exe', size: 18 }
  )

  const log = fs.readFileSync(svc.log.logPath, 'utf8')
  assert.match(log, /E_DL_HTTP_503/)
  assert.equal(svc._retryRequested, true, '重试请求必须被登记，由 check() 在守卫释放后执行')
})

/* ------------------------------------------------------------------ *
 * 重要 3 + 建议 10：安装重试策略
 * ------------------------------------------------------------------ */

test('建议 10 / F：有凭据但未提交 → 状态进 staged（不是 idle），退出时才提交', async () => {
  const dir = tmpDir()
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: '/bin/true',
    host: 'direct',
    attempts: 1
  })
  const { svc } = makeService({ userDataDir: dir })

  const decision = svc.recover()
  assert.equal(decision.outcome, 'staged')
  // F：已就绪必须体现在状态上，否则托盘/面板会显示「空闲」而磁盘上明明有待安装的更新
  assert.equal(svc.getState().phase, 'staged')
  assert.equal(svc.getState().version, '9.9.9')
  assert.equal(svc.getState().errorCode, null)
  assert.match(svc.trayItem().label, /退出时安装/)

  assert.equal(svc.prepareForQuit(), true, '下次退出才真正提交')
  const pending = readPending(dir)
  assert.ok(pending.committedAt, '提交时必须写 committedAt')
  assert.equal(pending.attempts, 2)
})

test('重要 3：安装未生效（退出码 0）保留凭据，下次退出再试一次', async () => {
  const dir = tmpDir()
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: '/bin/true',
    host: 'direct',
    committedAt: '2026-11-26T08:00:00Z',
    attempts: 1
  })
  writeJson(dir, 'result.json', { helper: 'ok', installerExit: 0, relaunch: 'ok' })
  const { svc } = makeService({ userDataDir: dir })

  const decision = svc.recover()
  assert.equal(decision.code, 'E_INSTALL_NOT_APPLIED')
  assert.equal(svc.getState().phase, 'failed')
  assert.ok(fs.existsSync(path.join(dir, 'update', 'pending.json')), '保留凭据')
  assert.equal(svc.prepareForQuit(), true, '还有重试余量 → 下次退出再试')
})

test('重要 3 / A：达到重试上限 → 清凭据并停止自动安装，下次启动能重新检查', async () => {
  const dir = tmpDir()
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: '/bin/true',
    host: 'direct',
    committedAt: '2026-11-26T08:00:00Z',
    attempts: 3
  })
  writeJson(dir, 'result.json', { helper: 'ok', installerExit: 0, relaunch: 'ok' })
  const { svc } = makeService({ userDataDir: dir })

  const decision = svc.recover()
  assert.equal(decision.code, 'E_INSTALL_NOT_APPLIED')
  assert.equal(decision.retryable, false, '已停止自动安装 → 不再提供重试')
  assert.match(decision.detail, /自动重试已停止/)
  assert.match(decision.detail, /已达重试上限/)

  // A 的收尾：清凭据/回执，保留安装包（供手动安装）
  assert.equal(fs.existsSync(path.join(dir, 'update', 'pending.json')), false)
  assert.equal(fs.existsSync(path.join(dir, 'update', 'result.json')), false)
  assert.equal(decision.pkgPath, '/bin/true')

  // 界面不再说「退出时会安装」：state 是 failed，不是 staged
  assert.equal(svc.getState().phase, 'failed')
  assert.doesNotMatch(svc.trayItem().label, /退出时安装/)
  assert.equal(svc.prepareForQuit(), false, '退出时不再提交安装')

  // check() 不再被 _staged 早退：真的又发了一次请求（且不弹「更新已就绪」）
  let fetchCalls = 0
  stub.net.fetch = async () => {
    fetchCalls += 1
    return jsonResponse({ version: '0.3.4' })
  }
  const result = await svc.check({ manual: true })
  assert.equal(fetchCalls, 1, '必须真的去检查更新，而不是早退')
  assert.equal(result.hasUpdate, false)
  assert.equal(
    dialogs.some((d) => /更新已就绪/.test(String(d.message))),
    false,
    '停止自动安装后不得再提示「更新已就绪」'
  )
})

test('A：进程内到上限时 prepareForQuit 也要收尾（清凭据 + 状态不再是 staged）', async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir })
  // 让 _staged 指向一个真实的包，再把 attempts 顶到上限
  svc._staged = {
    kind: 'win-nsis',
    restored: true,
    host: 'direct',
    version: '9.9.9',
    pkgPath: '/bin/true',
    attempts: 3
  }
  svc._transition('RESTORE_STAGED', { version: '9.9.9' })
  writeJson(dir, 'pending.json', { version: '9.9.9', pkgPath: '/bin/true', host: 'direct', attempts: 3 })

  assert.equal(svc.prepareForQuit(), false)
  assert.equal(svc._staged, null)
  assert.equal(fs.existsSync(path.join(dir, 'update', 'pending.json')), false)
  assert.equal(svc.getState().phase, 'failed')
  assert.match(svc.getLastFailure().detail, /自动重试已停止/)
})

test('重要 3：提权被拒 → 清凭据停止自动重试，安装包保留', async () => {
  const dir = tmpDir()
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: '/bin/true',
    host: 'direct',
    committedAt: '2026-11-26T08:00:00Z',
    attempts: 1
  })
  writeJson(dir, 'result.json', { helper: 'ok', installerExit: 0x666666, relaunch: 'ok' })
  const { svc } = makeService({ userDataDir: dir })

  const decision = svc.recover()
  assert.equal(decision.code, 'E_INSTALL_ELEVATION_DENIED')
  assert.equal(fs.existsSync(path.join(dir, 'update', 'pending.json')), false, '清凭据')
  assert.equal(svc.prepareForQuit(), false, '不再自动重试')
  const failure = svc.getLastFailure()
  assert.equal(failure.retryable, false)
  assert.match(failure.detail, /自动重试已停止/)
  assert.ok(failure.pkgPath, '安装包路径仍要提供给用户手动安装')
})

test('重要 3：安装包已不存在 → 清凭据停止自动重试', async () => {
  const dir = tmpDir()
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: path.join(dir, 'update', '已经不存在.exe'),
    host: 'wscript',
    committedAt: '2026-11-26T08:00:00Z',
    attempts: 1
  })
  writeJson(dir, 'result.json', { helper: 'ok', installerExit: 2, relaunch: 'ok' })
  const { svc } = makeService({ userDataDir: dir })

  svc.recover()
  assert.equal(fs.existsSync(path.join(dir, 'update', 'pending.json')), false)
  assert.equal(svc.prepareForQuit(), false)
})

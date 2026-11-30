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

const stubPaths = { exe: path.join(process.cwd(), 'vllm-pet'), userData: null }
const stubCalls = { quit: 0 }
const stub = {
  app: {
    getVersion: () => '0.3.4',
    isPackaged: true,
    quit: () => {
      stubCalls.quit += 1
    },
    getPath: (key) => (key === 'exe' ? stubPaths.exe : stubPaths.userData || tmpDir())
  },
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

/**
 * 造一个**真实存在**的暂存安装包，供 pending.pkgPath 用。
 * 为什么不用 '/bin/true'：那类路径只在 POSIX 上存在，Windows / macOS runner 上
 * 会让「安装包不存在」分支抢先命中（释放凭据），断言"保留凭据"就会失败。
 */
function stagedPkg(dir, version = '9.9.9') {
  const file = path.join(dir, 'update', `vllm-pet-${version}.exe`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // 必须是「真能 spawn 的可执行文件」：prepareForQuit() 会 spawn 这个路径，
  // 而 Windows 上 spawn 一个假的 .exe 会立刻失败（CreateProcess 报 BAD_EXE_FORMAT），
  // POSIX 上同样的失败是异步上报的 —— 用假文件会让 prepareForQuit() 的返回值随平台变化。
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    // whoami.exe：合法 PE、对未知开关立刻报错退出，且不会像 where.exe /S 那样递归扫 PATH
    fs.copyFileSync(path.join(systemRoot, 'System32', 'whoami.exe'), file)
  } else {
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  }
  return file
}

/** 当前测试用到的对话框应答队列（index 对应按钮位置） */
let dialogResponses = []
let dialogs = []
stub.dialog.showMessageBox = async (_win, opts) => {
  dialogs.push(opts)
  const response = dialogResponses.length ? dialogResponses.shift() : opts.buttons.length - 1
  return { response }
}

/** 造一个真实 UpdateService（userDataDir 隔离到临时目录） */
function makeService({
  userDataDir = tmpDir(),
  version = '0.3.4',
  downloadPolicy = null,
  onState = null,
  exe = null,
  probeHost = null,
  isPackaged = null
} = {}) {
  dialogs = []
  dialogResponses = []
  stubCalls.quit = 0
  if (exe) stubPaths.exe = exe
  stub.app.isPackaged = isPackaged === null ? true : isPackaged
  const checked = []
  const states = []
  const svc = new UpdateService({
    userDataDir,
    downloadPolicy,
    probeHost,
    getVersion: () => version,
    getUpdateConfig: () => ({ autoCheck: true, lastCheckAt: 0 }),
    markCheckedAt: (ts) => checked.push(ts),
    onState: (state) => {
      states.push(state)
      onState?.(state)
    },
    parentWindow: () => null
  })
  return { svc, dir: userDataDir, checked, states }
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

test('失败后点「重试」会真的再发一次检查请求（不是空操作）', { timeout: 5000 }, async () => {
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

test('失败对话框点「关闭」不再重试（只发一次请求）', { timeout: 5000 }, async () => {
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

test('D：对话框期间有并发检查时，「重试」也不会被顶掉（串行队列跑满 3 次）', { timeout: 5000 }, async () => {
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

test('自动检查失败：不弹窗、不进入失败态、仍记录检查时间，只写日志', { timeout: 5000 }, async () => {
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

test('Windows 暂存：脚本与凭据落在注入的 userDataDir，且不写 committedAt（未提交）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  // 显式注入「探针失败」：真机上探针会成功（host=wscript），本用例要验的是降级分支的文件落盘
  const { svc } = makeService({ userDataDir: dir, probeHost: async () => false })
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
  assert.equal(pending.host, 'direct', '注入 probeHost=false → 固定走降级宿主（跨平台一致）')
  assert.equal(pending.committedAt, undefined, '暂存不算提交')
  assert.equal(svc.getState().phase, 'staged')
  // 脚本正文就绪，且暂存不启动任何进程（此处只校验文件存在与内容）
  assert.match(fs.readFileSync(pending.scriptPath, 'utf8'), /relaunch ok/)
})

test('合并助手日志读的是同一个目录（暂存路径与合并路径一致）', { timeout: 5000 }, async () => {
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

test('下载失败 503 → E_DL_HTTP_503，且点「重试」会登记重试请求（推迟到守卫释放后执行）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  // retries:0 → 让用例快、只验证分类与 UI 接线（重试行为本身在 download.test.mjs 里单独验）
  const { svc } = makeService({
    userDataDir: dir,
    downloadPolicy: { retries: 0, backoffMs: [1], stallMs: 5000, connectMs: 1000 }
  })
  stub.net.fetch = async () => ({ ok: false, status: 503, headers: { get: () => null }, body: null })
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
  // T3：失败详情要能「复制诊断信息」
  assert.ok(dialogs[0].buttons.includes('复制诊断信息'), '失败详情缺“复制诊断信息”按钮')
})

/* ------------------------------------------------------------------ *
 * 重要 3 + 建议 10：安装重试策略
 * ------------------------------------------------------------------ */

test('建议 10 / F：有凭据但未提交 → 状态进 staged（不是 idle），退出时才提交', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const pkg = stagedPkg(dir)
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: pkg,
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

test('重要 3：安装未生效（退出码 0）保留凭据，下次退出再试一次', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const pkg = stagedPkg(dir)
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: pkg,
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

test('重要 3 / A：达到重试上限 → 清凭据并停止自动安装，下次启动能重新检查', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const pkg = stagedPkg(dir)
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: pkg,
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
  assert.equal(decision.pkgPath, pkg)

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

test('A：进程内到上限时 prepareForQuit 也要收尾（清凭据 + 状态不再是 staged）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const pkg = stagedPkg(dir)
  const { svc } = makeService({ userDataDir: dir })
  // 让 _staged 指向一个真实的包，再把 attempts 顶到上限
  svc._staged = {
    kind: 'win-nsis',
    restored: true,
    host: 'direct',
    version: '9.9.9',
    pkgPath: pkg,
    attempts: 3
  }
  svc._transition('RESTORE_STAGED', { version: '9.9.9' })
  writeJson(dir, 'pending.json', { version: '9.9.9', pkgPath: pkg, host: 'direct', attempts: 3 })

  assert.equal(svc.prepareForQuit(), false)
  assert.equal(svc._staged, null)
  assert.equal(fs.existsSync(path.join(dir, 'update', 'pending.json')), false)
  assert.equal(svc.getState().phase, 'failed')
  assert.match(svc.getLastFailure().detail, /自动重试已停止/)
})

test('重要 3：提权被拒 → 清凭据停止自动重试，安装包保留', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const pkg = stagedPkg(dir)
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: pkg,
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
  // T1：停止自动安装后，建议必须改成“手动运行保留的安装包”
  assert.match(failure.hint, /手动运行保留下来的安装包/)
  assert.doesNotMatch(failure.hint, /重试安装/)
})

test('重要 3：安装包已不存在 → 清凭据停止自动重试', { timeout: 5000 }, async () => {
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

/* ------------------------------------------------------------------ *
 * 阶段 2：下载链路 + 取消下载
 *
 * 测试纪律（上一轮卡死 14.5h 的教训）：
 *   1) 假响应一律由消费者的 pull 驱动，**不用 setInterval**（定时器会成为活句柄，进程不退出）；
 *   2) 不用 sleep/轮询等待，只等事件（onState / 已发生的 promise）；
 *   3) 每个用例显式 5s 上限。
 * ------------------------------------------------------------------ */

/** 无限供流的桩响应：pull 驱动、无定时器、无真实等待 */
function endlessStream({ chunkSize = 1024, total = 8 * 1024 * 1024 } = {}) {
  const body = new ReadableStream(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(chunkSize))
      }
    },
    { highWaterMark: 1 }
  )
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => (String(name).toLowerCase() === 'content-length' ? String(total) : null)
    },
    body
  }
}

/** 直接驱动下载阶段（跳过检查/对话框），用于取消与预检测试 */
function startDownload(svc, dir, { version = '9.9.9', size = 8 * 1024 * 1024 } = {}) {
  const target = path.join(dir, 'app', 'vllm-pet.exe')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, 'existing')
  return svc._downloadAndStage(
    { version, pageUrl: 'https://example.com/r' },
    { kind: 'win-nsis', path: target },
    { name: `vllm-pet.Setup.${version}.exe`, url: 'https://example.com/pkg.exe', size }
  )
}

test('阶段 2：下载中可取消 → 中止请求、清 .part、状态 cancelled（不是 failed）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  let cancelResult = null
  // 第一个进度事件（第一个 chunk）就取消：完全事件驱动，不睡不轮询
  const { svc } = makeService({
    userDataDir: dir,
    onState: (state) => {
      if (state.phase === 'downloading' && state.received > 0 && !cancelResult) cancelResult = svc.cancel()
    }
  })
  stub.net.fetch = async () => endlessStream()

  await startDownload(svc, dir)

  assert.ok(cancelResult, '第一块数据到达时应已请求取消')
  assert.equal(cancelResult.ok, true)
  const state = svc.getState()
  assert.equal(state.phase, 'cancelled', '取消不是失败')
  assert.equal(state.errorCode, null)
  assert.equal(state.cancelling, false)
  assert.match(svc.trayItem().label, /已取消/)
  const updateDir = path.join(dir, 'update')
  assert.deepEqual(
    fs.readdirSync(updateDir).filter((f) => f.endsWith('.part')),
    [],
    '取消后不得留下 .part'
  )
  assert.equal(fs.existsSync(path.join(updateDir, 'vllm-pet-9.9.9.exe')), false)
  assert.equal(dialogs.length, 0, '取消不弹失败对话框')
  assert.match(fs.readFileSync(svc.log.logPath, 'utf8'), /E_CANCELLED/)
})

test('阶段 2：取消只在下载期生效——staged/已就绪不可取消，凭据不被清', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir })
  const pkg = path.join(dir, 'update', 'vllm-pet-9.9.9.exe')
  fs.mkdirSync(path.dirname(pkg), { recursive: true })
  fs.writeFileSync(pkg, 'MZ')
  writeJson(dir, 'pending.json', { version: '9.9.9', pkgPath: pkg, host: 'direct', attempts: 1 })
  svc.recover()
  assert.equal(svc.getState().phase, 'staged')

  const res = svc.cancel()
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'no-request')
  assert.equal(svc.getState().phase, 'staged', '状态不得变成 cancelled')
  assert.equal(svc.getState().cancelling, false)
  assert.ok(fs.existsSync(path.join(dir, 'update', 'pending.json')), '凭据不能被取消流程清掉')
  const item = svc.trayItem()
  assert.equal(item.enabled, false)
  assert.equal(item.action, 'none')
  assert.match(item.label, /退出时安装/)
})

test('阶段 2：取消也能中止检查请求（界面不在检查期给按钮）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir })
  let started = null
  const startedPromise = new Promise((resolve) => {
    started = resolve
  })
  let seenSignal = null
  stub.net.fetch = async (_url, init) => {
    seenSignal = init?.signal
    started() // 请求已发出 → 立刻让出控制权，不 sleep
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      )
    })
  }
  const checking = svc.check({ manual: true })
  await startedPromise
  const res = svc.cancel()
  assert.equal(res.ok, false, '检查期界面不提供取消')
  assert.equal(res.aborted, true, '请求仍应被中止')
  const result = await checking
  assert.equal(seenSignal?.aborted, true)
  // D：中止要归为取消，不能定性成「获取版本信息超时」并弹失败框
  assert.equal(result.errorCode, 'E_CANCELLED')
  assert.notEqual(result.errorCode, 'E_CHECK_TIMEOUT')
  assert.equal(dialogs.length, 0, '中止不弹失败对话框')
  assert.notEqual(svc.getState().phase, 'failed', '中止不是失败')
  assert.match(fs.readFileSync(svc.log.logPath, 'utf8'), /E_CANCELLED/)
})

test('阶段 2：进度节流（≥250ms 或 ≥1% 才推送）与速率字段', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { svc, states } = makeService({ userDataDir: dir })
  svc._transition('DOWNLOAD_START', { version: '9.9.9' })
  const before = states.length
  // 同一百分比下狂推 50 次：不能每次都广播（当前毫秒内不会过 250ms 门槛）
  for (let i = 1; i <= 50; i++) svc._progress(i, 100_000, 1024)
  const emitted = states.length - before
  assert.ok(emitted >= 1, '第一次必须推')
  assert.ok(emitted <= 3, `节流后不应每个 chunk 都推送（实际 ${emitted} 次）`)
  assert.equal(svc.getState().received, 50, '状态本身要跟到最新')
  assert.equal(svc.getState().bps, 1024, '速率要进状态对象（供 update:state 广播）')
  const beforeJump = states.length
  svc._progress(50_000, 100_000, 2048) // 百分比跳 50% → 立刻推
  assert.ok(states.length > beforeJump, '百分比变化 ≥1% 必须推送')
  assert.equal(states.at(-1).bps, 2048)
})

test('阶段 2：磁盘余量不足 → E_DISK_LOW，且不发下载请求', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir })
  let fetchCalls = 0
  stub.net.fetch = async () => {
    fetchCalls += 1
    return endlessStream()
  }
  const original = fs.statfsSync
  fs.statfsSync = () => ({ bsize: 4096, bavail: 1 }) // 约 4 KiB 可用
  try {
    await startDownload(svc, dir, { size: 191_447_026 })
  } finally {
    fs.statfsSync = original
  }
  assert.equal(fetchCalls, 0, '余量不足不应开始下载')
  assert.equal(svc.getState().phase, 'failed')
  assert.equal(svc.getState().errorCode, 'E_DISK_LOW')
  assert.match(fs.readFileSync(svc.log.logPath, 'utf8'), /E_DISK_LOW/)
})

test('阶段 2：启动时清理残留的 .part（取消/断电没删干净）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const leftover = path.join(dir, 'update', 'vllm-pet-9.9.9.exe.part')
  fs.mkdirSync(path.dirname(leftover), { recursive: true })
  fs.writeFileSync(leftover, 'partial-bytes')
  const { svc } = makeService({ userDataDir: dir })
  svc.recover()
  assert.equal(fs.existsSync(leftover), false)
})

/* ------------------------------------------------------------------ *
 * 返工 C：启动清理规则（方案 §5.2）——pending 引用的必须保留
 * ------------------------------------------------------------------ */

function seedUpdateDir(dir, { withPending = true } = {}) {
  const updateDir = path.join(dir, 'update')
  fs.mkdirSync(updateDir, { recursive: true })
  const mk = (name, body = 'x') => {
    const p = path.join(updateDir, name)
    fs.writeFileSync(p, body)
    return p
  }
  const files = {
    refPkg: mk('vllm-pet-9.9.9.exe'),
    refScript: mk('apply-update-4242-20261126T000000.vbs'),
    stalePkg: mk('vllm-pet-9.9.8.exe'),
    legacyCmd: mk('apply-update.cmd'),
    staleVbs: mk('apply-update-1-20260101T000000.vbs'),
    probe: mk('probe-20260101T000000.vbs'),
    probeOk: mk('probe-20260101T000000.vbs.ok'),
    part: mk('vllm-pet-9.9.9.exe.part'),
    unrelated: mk('notes.txt', 'keep me')
  }
  if (withPending) {
    writeJson(dir, 'pending.json', {
      version: '9.9.9',
      pkgPath: files.refPkg,
      scriptPath: files.refScript,
      host: 'direct',
      attempts: 1
    })
  }
  return { updateDir, files }
}

/** 临时切换 platform 并 await 整个异步体（async 用例里必须用这个，否则第一个 await 后就还原了） */
async function withPlatformAsync(platform, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await fn()
  } finally {
    Object.defineProperty(process, 'platform', desc)
  }
}

/** 临时切换 platform（清理规则按平台分支）；仅同步体可用 */
function withPlatform(platform, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return fn()
  } finally {
    Object.defineProperty(process, 'platform', desc)
  }
}

test('C：win32 启动清理——pending 引用保留，旧包/旧 cmd/过期脚本/探针/残留 .part 被删', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { updateDir, files } = seedUpdateDir(dir, { withPending: true })

  const { svc } = makeService({ userDataDir: dir })
  withPlatform('win32', () => svc.recover())

  for (const name of ['refPkg', 'refScript', 'unrelated']) {
    assert.ok(fs.existsSync(files[name]), `必须保留 ${path.basename(files[name])}`)
  }
  for (const name of ['stalePkg', 'legacyCmd', 'staleVbs', 'probe', 'probeOk', 'part']) {
    assert.equal(fs.existsSync(files[name]), false, `应清理 ${path.basename(files[name])}`)
  }
  assert.ok(fs.existsSync(path.join(updateDir, 'pending.json')))
  assert.match(fs.readFileSync(svc.log.logPath, 'utf8'), /已清理过期的更新残留文件/)
})

test('C：win32 无 pending 时旧安装包与脚本全部清理（不碰无关文件）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { files } = seedUpdateDir(dir, { withPending: false })

  const { svc } = makeService({ userDataDir: dir })
  withPlatform('win32', () => svc.recover())

  for (const name of ['refPkg', 'refScript', 'stalePkg', 'legacyCmd', 'staleVbs', 'probe', 'probeOk', 'part']) {
    assert.equal(fs.existsSync(files[name]), false, `应清理 ${path.basename(files[name])}`)
  }
  assert.ok(fs.existsSync(files.unrelated), '不认识的文件不能删')
})

test('C：POSIX 不清安装包（没有 pending 协议保护“已下载等脚本搬运”的包）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { files } = seedUpdateDir(dir, { withPending: false })

  const { svc } = makeService({ userDataDir: dir })
  withPlatform(process.platform === 'win32' ? 'darwin' : process.platform, () => svc.recover())

  // 安装包一律保留：宁可多占一个文件，也不能让已 spawn 的助手脚本搬运失败
  for (const name of ['refPkg', 'stalePkg']) {
    assert.ok(fs.existsSync(files[name]), `POSIX 必须保留 ${path.basename(files[name])}`)
  }
  // .cmd/.vbs/探针/.part 是 Windows 侧残留物，与平台无关，照旧清掉
  for (const name of ['refScript', 'legacyCmd', 'staleVbs', 'probe', 'probeOk', 'part']) {
    assert.equal(fs.existsSync(files[name]), false, `应清理 ${path.basename(files[name])}`)
  }
  // POSIX 自己用的换包脚本是 apply-update.sh，绝不能删
  assert.ok(fs.existsSync(path.join(path.dirname(files.refScript), 'notes.txt')), '无关文件不动')
})

/* ------------------------------------------------------------------ *
 * 重要：停止自动安装后保留的安装包，必须活过下一次启动
 * ------------------------------------------------------------------ */

test('重要：abandon 保留的安装包在下次启动仍在（kept.json 保护），且可直接手动运行', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const updateDir = path.join(dir, 'update')
  fs.mkdirSync(updateDir, { recursive: true })
  const pkg = path.join(updateDir, 'vllm-pet-9.9.9.exe')
  const payload = Buffer.from('MZ' + 'k'.repeat(120))
  fs.writeFileSync(pkg, payload)
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: pkg,
    host: 'direct',
    committedAt: '2026-11-26T08:00:00Z',
    attempts: 1
  })
  writeJson(dir, 'result.json', { helper: 'ok', installerExit: 0x666666, relaunch: 'ok' })

  // 第一次启动：提权被拒 → 停止自动安装，但保留安装包供手动运行
  const first = makeService({ userDataDir: dir })
  const decision = withPlatform('win32', () => first.svc.recover())
  assert.equal(decision.code, 'E_INSTALL_ELEVATION_DENIED')
  assert.equal(decision.pkgPath, pkg)
  assert.ok(fs.existsSync(pkg), 'abandon 当场不能删包')
  assert.deepEqual(first.svc.log.readKept(), [pkg], 'kept.json 要登记保留的包')

  // 第二次启动（模拟重启）：清理不得把它当“无引用的旧包”删掉
  const second = makeService({ userDataDir: dir })
  withPlatform('win32', () => second.svc.recover())
  assert.ok(fs.existsSync(pkg), '重启后保留的安装包必须还在（界面还让用户手动运行它）')
  assert.deepEqual(fs.readFileSync(pkg), payload, '内容完整，可直接双击安装')
  assert.deepEqual(second.svc.log.readKept(), [pkg], 'kept.json 仍然有效')

  // 用户自己删掉后，条目会在下次启动被顺手剪掉
  fs.rmSync(pkg, { force: true })
  const third = makeService({ userDataDir: dir })
  withPlatform('win32', () => third.svc.recover())
  assert.deepEqual(third.svc.log.readKept(), [], '不存在的保留条目要清理')
})

test('C：POSIX 的换包脚本 apply-update.sh 不在清理范围', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const updateDir = path.join(dir, 'update')
  fs.mkdirSync(updateDir, { recursive: true })
  const posixScript = path.join(updateDir, 'apply-update.sh')
  fs.writeFileSync(posixScript, '#!/bin/sh\n')

  const { svc } = makeService({ userDataDir: dir })
  withPlatform(process.platform === 'win32' ? 'linux' : process.platform, () => svc.recover())
  assert.ok(fs.existsSync(posixScript), '已 spawn 的 POSIX 换包脚本不能被启动清理删掉')
})

/* ------------------------------------------------------------------ *
 * 阶段 3：安装形态守卫 + 重试安装 + 托盘不回落
 * ------------------------------------------------------------------ */

const RELEASE = {
  version: '9.9.9',
  notes: '',
  pageUrl: 'https://example.com/releases/latest',
  assets: [{ name: 'vllm-pet.Setup.9.9.9.exe', url: 'https://example.com/p.exe', size: 4096 }]
}

test('阶段 3：便携版 → E_UNSUPPORTED_PORTABLE，不下载，只给发布页引导', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir })
  let fetchCalls = 0
  stub.net.fetch = async () => {
    fetchCalls += 1
    return endlessStream()
  }
  const prev = process.env.PORTABLE_EXECUTABLE_FILE
  process.env.PORTABLE_EXECUTABLE_FILE = '/tmp/portable/vllm-pet.exe'
  try {
    await svc._promptAndRun(RELEASE, '0.3.4')
  } finally {
    if (prev === undefined) delete process.env.PORTABLE_EXECUTABLE_FILE
    else process.env.PORTABLE_EXECUTABLE_FILE = prev
  }

  assert.equal(fetchCalls, 0, '便携版不得开始下载')
  assert.equal(svc.getLastFailure().code, 'E_UNSUPPORTED_PORTABLE')
  assert.match(dialogs[0].detail, /便携版不支持自动更新/)
  assert.match(dialogs[0].detail, /发布页|下载新版便携包/)
  assert.match(fs.readFileSync(svc.log.logPath, 'utf8'), /E_UNSUPPORTED_PORTABLE/)
})

test('阶段 3：开发模式（未打包）→ E_UNSUPPORTED_DEV，不下载', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir, isPackaged: false })
  let fetchCalls = 0
  stub.net.fetch = async () => {
    fetchCalls += 1
    return endlessStream()
  }
  await svc._promptAndRun(RELEASE, '0.3.4')
  assert.equal(fetchCalls, 0)
  assert.equal(svc.getLastFailure().code, 'E_UNSUPPORTED_DEV')
  assert.match(dialogs[0].detail, /开发模式不支持自动更新/)
})

test('阶段 3：无法自替换的形态 → E_UNSUPPORTED_INSTALL（不再拿开发模式当兜底）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const { svc } = makeService({ userDataDir: dir, exe: '/usr/bin/vllm-pet' })
  await svc._promptAndRun(RELEASE, '0.3.4')
  assert.equal(svc.getLastFailure().code, 'E_UNSUPPORTED_INSTALL')
  assert.match(dialogs[0].detail, /当前安装形态不支持自动更新/)
})

test('阶段 3：有匹配资产但目标不可替换 → E_NO_ASSET 之外的情况要分开报', { timeout: 5000 }, async () => {
  // 本用例的场景是「Linux 的 AppImage 形态」：必须固定 platform=linux，
  // 否则在 macOS / Windows 上 _installTarget() 会先判成别的形态（E_UNSUPPORTED_INSTALL）
  await withPlatformAsync('linux', async () => {
    const dir = tmpDir()
    // AppImage 形态，但资产里没有 AppImage（只有 .exe）→ 无匹配资产
    const { svc } = makeService({ userDataDir: dir, exe: '/opt/vllm-pet.AppImage' })
    await svc._promptAndRun(RELEASE, '0.3.4')
    assert.equal(svc.getLastFailure().code, 'E_NO_ASSET')
    assert.match(dialogs[0].detail, /没有可用的安装包/)
  })
})

test('阶段 3：重试安装——用保留的包重新暂存并请求退出（不依赖 pending）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const updateDir = path.join(dir, 'update')
  fs.mkdirSync(updateDir, { recursive: true })
  const pkg = path.join(updateDir, 'vllm-pet-9.9.9.exe')
  fs.writeFileSync(pkg, 'MZ' + 'x'.repeat(64))
  fs.mkdirSync(path.dirname(path.join(dir, 'app', 'vllm-pet.exe')), { recursive: true })
  const { svc } = makeService({
    userDataDir: dir,
    exe: path.join(dir, 'app', 'vllm-pet.exe'),
    probeHost: async () => true
  })
  // pending 已清（停止自动安装后的状态），只有 kept.json 里记着包；状态是 failed
  svc.log.writeKept([pkg])
  svc._transition('FAIL', { errorCode: 'E_INSTALL_NOT_APPLIED' })
  assert.equal(svc.canRetryInstall(), true)

  const result = await withPlatformAsync('win32', () => svc.retryInstall())
  assert.equal(result.ok, true)
  assert.equal(result.version, '9.9.9')
  assert.equal(svc.getState().phase, 'staged')
  assert.equal(stubCalls.quit, 1, '重试安装要立刻退出，由 before-quit 启动助手')

  const pending = readPending(dir)
  assert.equal(pending.version, '9.9.9')
  assert.equal(pending.pkgPath, pkg)
  assert.equal(pending.host, 'wscript', '探针通过 → 走 wscript 主路')
  assert.ok(pending.scriptPath.startsWith(updateDir))
  assert.equal(pending.committedAt, undefined, '等 prepareForQuit 才算提交')
  assert.equal(svc.prepareForQuit(), true, '退出时能正常提交')
})

test('阶段 3：重试安装的前置条件不满足时给出明确 reason（不崩、不误退）', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  // 没有保留包
  const a = makeService({ userDataDir: dir, probeHost: async () => true })
  assert.equal(a.svc.canRetryInstall(), false)
  assert.deepEqual(await a.svc.retryInstall(), { ok: false, reason: 'pkg-missing' })
  assert.equal(stubCalls.quit, 0)

  // 有包但名字解不出版本
  const updateDir = path.join(dir, 'update')
  fs.mkdirSync(updateDir, { recursive: true })
  const bad = path.join(updateDir, 'weird-package.exe')
  fs.writeFileSync(bad, 'MZ')
  a.svc.log.writeKept([bad])
  withPlatform('win32', () => {
    stubPaths.exe = path.join(dir, 'app', 'vllm-pet.exe')
  })
  const r2 = await withPlatformAsync('win32', () => a.svc.retryInstall())
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, 'bad-name')
  assert.equal(stubCalls.quit, 0)
})

test('阶段 3：忙碌期托盘项永远不会变回可点的「检查更新」', { timeout: 5000 }, async () => {
  const { svc } = makeService()
  const busy = [
    ['CHECK_START', {}],
    ['CHECK_FOUND', { version: '9.9.9' }],
    ['DOWNLOAD_START', {}],
    ['DOWNLOAD_PROGRESS', { received: 1, total: 10, bps: 1 }],
    ['DOWNLOAD_DONE', {}],
    ['STAGE_START', {}],
    ['STAGE_DONE', {}],
    ['COMMIT_START', {}]
  ]
  for (const [event, payload] of busy) {
    svc._transition(event, payload)
    const item = svc.trayItem()
    assert.notEqual(item.action, 'check', `phase=${svc.getState().phase} 不该出现可点的检查更新`)
  }
})

/* ------------------------------------------------------------------ *
 * 阶段 3 返工：T8（保留包版本修剪）+ 重试安装门禁
 * ------------------------------------------------------------------ */

/** 造一个保留包文件（文件名带版本）+ 写 kept.json */
function seedKept(dir, versions) {
  const updateDir = path.join(dir, 'update')
  fs.mkdirSync(updateDir, { recursive: true })
  return versions.map((v) => {
    const p = path.join(updateDir, `vllm-pet-${v}.exe`)
    fs.writeFileSync(p, 'MZ' + 'k'.repeat(16))
    return p
  })
}

test('T8：启动修剪——版本 ≤ 当前版本的保留包条目被剔除，更高的保留', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const [older, same, newer] = seedKept(dir, ['9.9.8', '9.9.9', '9.9.10'])
  const { svc } = makeService({ userDataDir: dir, version: '9.9.9' })
  svc.log.writeKept([older, same, newer])

  withPlatform('win32', () => svc.recover())

  assert.deepEqual(svc.log.readKept(), [newer], '只保留版本更高的包')
  // win32：作废的包在同一次启动就被清理掉
  assert.equal(fs.existsSync(older), false)
  assert.equal(fs.existsSync(same), false)
  assert.ok(fs.existsSync(newer))
})

test('T8：安装成功后修剪——刚好装上的那个版本不再算「可重试」', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const [pkg] = seedKept(dir, ['9.9.9'])
  writeJson(dir, 'pending.json', {
    version: '9.9.9',
    pkgPath: pkg,
    host: 'direct',
    committedAt: '2026-11-26T08:00:00Z',
    attempts: 1
  })
  writeJson(dir, 'result.json', { helper: 'ok', installerExit: 0, relaunch: 'ok' })
  const { svc } = makeService({ userDataDir: dir, version: '9.9.9' })
  svc.log.writeKept([pkg])

  const decision = svc.recover()
  assert.equal(decision.outcome, 'ok')
  assert.deepEqual(svc.log.readKept(), [], '安装成功的版本不能留在保留列表里')
})

test('T8：新一次暂存时修剪——低于新版本的保留包作废，更高的保留', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const [oldLow, high] = seedKept(dir, ['9.9.8', '9.9.10'])
  const { svc } = makeService({ userDataDir: dir, version: '9.9.8', probeHost: async () => true })
  svc.log.writeKept([oldLow, high])
  const setup = path.join(dir, 'download', 'vllm-pet-9.9.9.exe')
  fs.mkdirSync(path.dirname(setup), { recursive: true })
  fs.writeFileSync(setup, 'MZ' + 'x'.repeat(16))

  await withPlatformAsync('win32', () =>
    svc._stageWindows({ version: '9.9.9' }, setup, path.join(dir, 'app', 'vllm-pet.exe'), {
      name: 'vllm-pet.Setup.9.9.9.exe',
      size: 18
    })
  )

  assert.deepEqual(svc.log.readKept(), [high], '只留版本高于新暂存版本的包')
})

test('返工：重试安装的三道门禁——忙碌期不出现、不退出；版本不高于当前版本则拒绝', { timeout: 5000 }, async () => {
  const dir = tmpDir()
  const [kept] = seedKept(dir, ['9.9.9'])
  const { svc } = makeService({
    userDataDir: dir,
    version: '9.9.8',
    exe: path.join(dir, 'app', 'vllm-pet.exe'),
    probeHost: async () => true
  })
  svc.log.writeKept([kept])

  // 1) 下载中：即便有保留包，也不提供重试入口（点它会 app.quit() 丢掉下载）
  svc._transition('CHECK_START')
  svc._transition('CHECK_FOUND', { version: '9.9.9' })
  svc._transition('DOWNLOAD_START', { version: '9.9.9' })
  assert.equal(svc.canRetryInstall(), false, '下载中不得出现重试安装')
  assert.equal((await svc.retryInstall()).reason, 'busy')
  assert.equal(stubCalls.quit, 0, '忙碌期绝不能退出应用')

  // 2) 失败态：允许
  svc._transition('FAIL', { errorCode: 'E_INSTALL_NOT_APPLIED' })
  assert.equal(svc.canRetryInstall(), true)

  // 3) 保留包版本 ≤ 当前版本 → 拒绝并修剪
  svc._transition('RESET')
  svc._setState({ ...svc.getState(), phase: 'failed' })
  const lower = path.join(dir, 'update', 'vllm-pet-9.9.7.exe')
  fs.writeFileSync(lower, 'MZ')
  svc.log.writeKept([lower])
  const res = await withPlatformAsync('win32', () => svc.retryInstall())
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'not-newer')
  assert.equal(stubCalls.quit, 0)
  assert.deepEqual(svc.log.readKept(), [], '作废条目被修剪')
})

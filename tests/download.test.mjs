import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  downloadFile,
  extractZip,
  findAppBundle,
  safeRemovePart,
  partBytesOnDisk,
  DOWNLOAD_POLICY,
  totalCapMsFor
} from '../src/main/download.js'

/**
 * 下载层测试：全部用本地 HTTP 服务，不依赖外网。
 * 默认策略是「20s 连接 / 30s 停滞 / ≥10min 总上限」，测试里用 policy 覆盖成毫秒级，
 * 同时单独断言默认策略常量本身（否则「30 秒停滞」这条验收就只是空话）。
 */

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'))
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    // keep-alive 连接会让 close() 一直等；先硬断所有连接，再关服务器（不留活句柄）
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

/** 一次性返回固定内容（ignoreAbort 保证测试进程不被悬挂的 socket 拖住） */
function serveOnce(body, { status = 200, headers = {} } = {}) {
  return listen((req, res) => {
    res.writeHead(status, headers)
    res.end(body)
  })
}

/* ------------------------------------------------------------------ *
 * 基线：完整下载、进度、自定义 fetch
 * ------------------------------------------------------------------ */

test('默认策略常量：20s 连接 / 30s 停滞 / 总上限按体积（≥10 分钟）', () => {
  assert.equal(DOWNLOAD_POLICY.connectMs, 20_000)
  assert.equal(DOWNLOAD_POLICY.stallMs, 30_000)
  assert.equal(DOWNLOAD_POLICY.retries, 2)
  assert.equal(DOWNLOAD_POLICY.minTotalCapMs, 10 * 60 * 1000)
  // 182.6 MiB @ 100 KiB/s ≈ 31 分钟 > 10 分钟；小文件走 10 分钟下限
  assert.ok(totalCapMsFor(191_447_026) > 30 * 60 * 1000)
  assert.equal(totalCapMsFor(1024), 10 * 60 * 1000)
  assert.equal(totalCapMsFor(0), 10 * 60 * 1000)
})

test('downloadFile: 下载完整、进度递增、字节数一致', { timeout: 5000 }, async (t) => {
  const payload = crypto.randomBytes(256 * 1024)
  const { server, url } = await serveOnce(payload, {
    headers: { 'content-length': String(payload.length) }
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'f.bin')
  const progress = []
  const result = await downloadFile(url, dest, {
    onProgress: (received, total, bps) => progress.push([received, total, bps]),
    expectedBytes: payload.length
  })

  assert.deepEqual(result, { received: payload.length, retried: 0, resumed: false })
  assert.deepEqual(fs.readFileSync(dest), payload)
  assert.equal(fs.existsSync(`${dest}.part`), false, '成功后不得留下 .part')
  assert.ok(progress.length > 1)
  assert.equal(progress.at(-1)[0], payload.length)
  assert.equal(progress.at(-1)[1], payload.length)
  assert.ok(progress.at(-1)[2] > 0, '进度回调要带速率')
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i][0] >= progress[i - 1][0])
})

test('downloadFile: 支持注入自定义 fetch（主进程传 Electron net.fetch 走系统代理）', { timeout: 5000 }, async () => {
  const dest = path.join(tmpDir(), 'f.bin')
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push([url, init?.headers?.['User-Agent'], init?.signal instanceof AbortSignal])
    return new Response('proxied-bytes', { status: 200, headers: { 'content-length': '13' } })
  }
  const result = await downloadFile('https://example.com/pkg.zip', dest, { fetchImpl: fakeFetch })
  assert.equal(fs.readFileSync(dest, 'utf8'), 'proxied-bytes')
  assert.equal(result.received, 13)
  assert.deepEqual(calls, [['https://example.com/pkg.zip', 'vllm-pet-updater', true]])
})

/* ------------------------------------------------------------------ *
 * 验收 1：持续慢速不超时（分段慢供流也能装完）
 * ------------------------------------------------------------------ */

test('downloadFile: 持续慢速供流不触发停滞也不超时（300 KiB/s 量级的仿真）', { timeout: 5000 }, async (t) => {
  const chunks = 20
  const chunk = Buffer.alloc(1024, 7)
  const intervalMs = 5
  let sent = 0
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { 'content-length': String(chunks * chunk.length) })
    const timer = setInterval(() => {
      if (sent >= chunks) {
        clearInterval(timer)
        res.end()
        return
      }
      res.write(chunk)
      sent += 1
    }, intervalMs)
    res.on('close', () => clearInterval(timer))
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'slow.bin')
  const result = await downloadFile(url, dest, {
    // 停滞阈值远大于分块间隔（20 倍）→ 慢但健康不能误杀
    policy: { stallMs: 20 * intervalMs, connectMs: 1000, totalCapMs: 30_000 },
    expectedBytes: chunks * chunk.length
  })
  assert.equal(result.received, chunks * chunk.length)
  assert.equal(result.retried, 0, '慢但健康的下载不该重试')
  assert.equal(fs.statSync(dest).size, chunks * chunk.length)
})

/* ------------------------------------------------------------------ *
 * 验收 2：停滞看门狗（默认 30s，测试注入小值触发同一代码路径）
 * ------------------------------------------------------------------ */

test('downloadFile: 长时间没有数据 → E_DL_STALL（可重试，重试 2 次后失败）', { timeout: 5000 }, async (t) => {
  let hits = 0
  const { server, url } = await listen((req, res) => {
    hits += 1
    res.writeHead(200, { 'content-length': '1000' })
    res.write('partial') // 之后保持沉默 → 停滞看门狗触发
    req.on('close', () => res.destroy())
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'stall.bin')
  await assert.rejects(
    () =>
      downloadFile(url, dest, {
        policy: { stallMs: 120, connectMs: 1000, totalCapMs: 30_000, backoffMs: [10, 10] },
        expectedBytes: 1000
      }),
    (err) => {
      assert.equal(err.code, 'E_DL_STALL')
      assert.equal(err.retryable, true)
      return true
    }
  )
  assert.equal(hits, 3, '首次 + 重试 2 次')
  assert.equal(fs.existsSync(dest), false)
  assert.equal(fs.existsSync(`${dest}.part`), false, '最终失败要清理 .part')
})

/* ------------------------------------------------------------------ *
 * 验收 3：外部中止 → E_CANCELLED + .part 清理
 * ------------------------------------------------------------------ */

test('downloadFile: 外部中止 → E_CANCELLED（不重试）且 .part 被清理', { timeout: 5000 }, async (t) => {
  const ctrl = new AbortController()
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { 'content-length': String(1024 * 1024) })
    res.write(Buffer.alloc(2048))
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer)
      res.write(Buffer.alloc(2048))
    }, 20)
    res.on('close', () => clearInterval(timer))
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'cancel.bin')
  const promise = downloadFile(url, dest, {
    signal: ctrl.signal,
    policy: { stallMs: 5000, connectMs: 1000, totalCapMs: 30_000 },
    expectedBytes: 1024 * 1024,
    onProgress: (received) => {
      if (received >= 2048) ctrl.abort('user')
    }
  })
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 'E_CANCELLED')
    assert.equal(err.retryable, false)
    return true
  })
  assert.equal(fs.existsSync(dest), false)
  assert.equal(fs.existsSync(`${dest}.part`), false, '取消必须清理临时文件')
})

/* ------------------------------------------------------------------ *
 * 验收 4：字节数不符 → E_DL_SIZE_MISMATCH
 * ------------------------------------------------------------------ */

test('downloadFile: 收到字节数 ≠ 官方体积 → E_DL_SIZE_MISMATCH，且不留假完整文件', { timeout: 5000 }, async (t) => {
  const payload = Buffer.alloc(500, 1) // 服务端只给 500，官方体积 1000
  const { server, url } = await serveOnce(payload, {
    headers: { 'content-length': String(payload.length) }
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'size.bin')
  await assert.rejects(
    () =>
      downloadFile(url, dest, {
        expectedBytes: 1000,
        policy: { retries: 2, backoffMs: [10, 10], stallMs: 1000, connectMs: 1000 }
      }),
    (err) => {
      assert.equal(err.code, 'E_DL_SIZE_MISMATCH')
      assert.equal(err.retryable, true)
      return true
    }
  )
  assert.equal(fs.existsSync(dest), false)
  assert.equal(fs.existsSync(`${dest}.part`), false)
})

/* ------------------------------------------------------------------ *
 * 验收 5：5xx 重试 2 次后失败；4xx 不重试
 * ------------------------------------------------------------------ */

test('downloadFile: 5xx 重试 2 次后失败（共 3 次请求）', { timeout: 5000 }, async (t) => {
  let hits = 0
  const { server, url } = await listen((req, res) => {
    hits += 1
    res.writeHead(502)
    res.end('bad gateway')
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'http.bin')
  await assert.rejects(
    () => downloadFile(url, dest, { policy: { retries: 2, backoffMs: [10, 10] } }),
    (err) => {
      assert.equal(err.code, 'E_DL_HTTP_502')
      assert.equal(err.retryable, true)
      assert.equal(err.status, 502)
      return true
    }
  )
  assert.equal(hits, 3)
  assert.equal(fs.existsSync(dest), false)
})

test('downloadFile: 4xx 不重试（只发一次请求）', { timeout: 5000 }, async (t) => {
  let hits = 0
  const { server, url } = await listen((req, res) => {
    hits += 1
    res.writeHead(404)
    res.end('nope')
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'notfound.bin')
  await assert.rejects(() => downloadFile(url, dest, { policy: { retries: 2, backoffMs: [10, 10] } }), (err) => {
    assert.equal(err.code, 'E_DL_HTTP_404')
    assert.equal(err.retryable, false)
    return true
  })
  assert.equal(hits, 1)
})

/* ------------------------------------------------------------------ *
 * 续传：停滞重试时从 .part 断点续（If-Range 校验）；服务端回 200 则整包重下
 * ------------------------------------------------------------------ */

test('downloadFile: 停滞重试从 .part 续传（Range + If-Range → 206）', { timeout: 5000 }, async (t) => {
  const total = 600
  const payload = crypto.randomBytes(total)
  const etag = '"etag-1"'
  let hits = 0
  const { server, url } = await listen((req, res) => {
    hits += 1
    if (hits === 1) {
      // 第一次：给 200 字节后沉默 → 停滞
      res.writeHead(200, { 'content-length': String(total), etag })
      res.write(payload.subarray(0, 200))
      return
    }
    // 第二次：必须带 Range + If-Range
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''))
    assert.ok(m, '续传必须带 Range')
    assert.equal(req.headers['if-range'], etag)
    const start = Number(m[1])
    res.writeHead(206, {
      'content-length': String(total - start),
      'content-range': `bytes ${start}-${total - 1}/${total}`,
      etag
    })
    res.end(payload.subarray(start))
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'resume.bin')
  const result = await downloadFile(url, dest, {
    expectedBytes: total,
    policy: { stallMs: 120, connectMs: 1000, totalCapMs: 30_000, retries: 2, backoffMs: [10, 10] }
  })
  assert.equal(result.resumed, true)
  assert.equal(result.retried, 1)
  assert.equal(result.received, total)
  assert.deepEqual(fs.readFileSync(dest), payload, '续传后的文件必须与原文一致')
})

test('downloadFile: 续传时服务端回 200（不支持 Range）→ 丢弃 .part 整包重下', { timeout: 5000 }, async (t) => {
  const total = 400
  const payload = crypto.randomBytes(total)
  let hits = 0
  const { server, url } = await listen((req, res) => {
    hits += 1
    if (hits === 1) {
      res.writeHead(200, { 'content-length': String(total), etag: '"e1"' })
      res.write(payload.subarray(0, 100))
      return
    }
    // 忽略 Range，回 200 全量
    res.writeHead(200, { 'content-length': String(total), etag: '"e1"' })
    res.end(payload)
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'fallback.bin')
  const result = await downloadFile(url, dest, {
    expectedBytes: total,
    policy: { stallMs: 120, connectMs: 1000, totalCapMs: 30_000, retries: 2, backoffMs: [10, 10] }
  })
  assert.equal(result.resumed, false, '服务端不支持续传时按整包重下算')
  assert.deepEqual(fs.readFileSync(dest), payload)
})

/* ------------------------------------------------------------------ *
 * 连接超时与总上限
 * ------------------------------------------------------------------ */

test('downloadFile: 连接阶段无响应 → E_DL_CONNECT_TIMEOUT', { timeout: 5000 }, async (t) => {
  const { server, url } = await listen(() => {
    /* 永不响应 */
  })
  t.after(() => closeServer(server))
  const dest = path.join(tmpDir(), 'connect.bin')
  await assert.rejects(
    () =>
      downloadFile(url, dest, {
        policy: { connectMs: 100, stallMs: 5000, retries: 0, backoffMs: [10] }
      }),
    (err) => {
      assert.equal(err.code, 'E_DL_CONNECT_TIMEOUT')
      assert.equal(err.retryable, true)
      return true
    }
  )
})

test('downloadFile: 超过总上限 → E_DL_TOTAL_TIMEOUT', { timeout: 5000 }, async (t) => {
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { 'content-length': '100000' })
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer)
      res.write(Buffer.alloc(16))
    }, 20)
    res.on('close', () => clearInterval(timer))
  })
  t.after(() => closeServer(server))
  const dest = path.join(tmpDir(), 'total.bin')
  await assert.rejects(
    () =>
      downloadFile(url, dest, {
        policy: { connectMs: 1000, stallMs: 2000, totalCapMs: 150, retries: 0, backoffMs: [10] }
      }),
    (err) => {
      assert.equal(err.code, 'E_DL_TOTAL_TIMEOUT')
      assert.equal(err.retryable, true)
      return true
    }
  )
})

test('downloadFile: 落盘失败 → E_DL_WRITE（不重试）', { timeout: 5000 }, async (t) => {
  const { server, url } = await serveOnce('payload', { headers: { 'content-length': '7' } })
  t.after(() => closeServer(server))
  const dir = tmpDir()
  const blocker = path.join(dir, 'blocked')
  fs.writeFileSync(blocker, 'not a directory')
  const dest = path.join(blocker, 'f.bin') // 父路径是文件 → 建目录/写文件都失败
  await assert.rejects(
    () => downloadFile(url, dest, { policy: { retries: 2, backoffMs: [10, 10] } }),
    (err) => {
      assert.equal(err.code, 'E_DL_WRITE')
      assert.equal(err.retryable, false, '落盘类失败不重试')
      return true
    }
  )
})

const HAS_DITTO = process.platform === 'darwin'

test('extractZip + findAppBundle: 解压并定位 .app', { skip: !HAS_DITTO && '仅 macOS（ditto）验证', timeout: 5000 }, async () => {
  // 造一个最小 .app 结构打成 zip
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-'))
  const appDir = path.join(tmp, 'vllm-pet.app', 'Contents')
  fs.mkdirSync(appDir, { recursive: true })
  fs.writeFileSync(path.join(appDir, 'Info.plist'), '<plist/>')
  const zipPath = path.join(tmp, 'app.zip')
  const { execFileSync } = await import('node:child_process')
  execFileSync('ditto', ['-ck', '--keepParent', `${tmp}/vllm-pet.app`, zipPath])

  const extractDir = path.join(tmp, 'out')
  await extractZip(zipPath, extractDir)
  const bundle = findAppBundle(extractDir)
  assert.ok(bundle?.endsWith('vllm-pet.app'))
  assert.ok(fs.existsSync(path.join(bundle, 'Contents', 'Info.plist')))
})

/* ------------------------------------------------------------------ *
 * 返工 A：体积校验与续传起点都必须来自落盘文件（不是内存计数器）
 * ------------------------------------------------------------------ */

/** 只发一次「200 头 + 前半段」，之后保持沉默（由停滞看门狗中止） */
function servePartialThenStall(payload, total, etag) {
  return listen((req, res) => {
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''))
    const start = m ? Number(m[1]) : 0
    res.writeHead(m ? 206 : 200, {
      'content-length': String(total - start),
      ...(m ? { 'content-range': `bytes ${start}-${total - 1}/${total}` } : {}),
      etag
    })
    if (start === 0) {
      res.write(payload.subarray(0, 200)) // 只给 200 字节，然后沉默
      return
    }
    res.end(payload.subarray(start))
  })
}

test('A：.part 被外部删除后重试 → 按落盘 0 字节整包重下（不能拼出短包）', { timeout: 5000 }, async (t) => {
  const total = 600
  const payload = crypto.randomBytes(total)
  const { server, url } = await servePartialThenStall(payload, total, '"e-del"')
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'deleted.bin')
  const partPath = `${dest}.part`
  let removed = false
  const result = await downloadFile(url, dest, {
    expectedBytes: total,
    policy: { stallMs: 60, connectMs: 1000, totalCapMs: 30_000, retries: 2, backoffMs: [0, 0] },
    onProgress: (received) => {
      // 第一次推进到 200 字节后，模拟「外部把 .part 删了」
      if (!removed && received >= 200) {
        removed = true
        fs.rmSync(partPath, { force: true })
      }
    }
  })
  assert.equal(removed, true)
  assert.equal(result.received, total, '返回的字节数必须等于落盘文件大小')
  assert.equal(fs.statSync(dest).size, total)
  assert.deepEqual(fs.readFileSync(dest), payload, '内容必须是完整原文')
})

test('A：.part 在重试期间被外部截断 → 续传起点按落盘大小，不拼坏包', { timeout: 5000 }, async (t) => {
  const total = 600
  const payload = crypto.randomBytes(total)
  const dest = path.join(tmpDir(), 'truncated.bin')
  let hits = 0
  const { server, url } = await listen((req, res) => {
    hits += 1
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''))
    const start = m ? Number(m[1]) : 0
    if (hits === 1) {
      res.writeHead(200, { 'content-length': String(total), etag: '"e-trunc"' })
      res.write(payload.subarray(0, 200))
      return // 停滞
    }
    if (hits === 2) {
      // 第二次请求到达前把 .part 截断 → 客户端必须发现「请求的 offset 与磁盘不一致」
      fs.truncateSync(`${dest}.part`, 50)
      res.writeHead(200, { 'content-length': String(total), etag: '"e-trunc"' })
      res.write(payload.subarray(0, 50))
      return // 再次停滞，逼出下一轮重试
    }
    res.writeHead(m ? 206 : 200, {
      'content-length': String(total - start),
      ...(m ? { 'content-range': `bytes ${start}-${total - 1}/${total}` } : {}),
      etag: '"e-trunc"'
    })
    res.end(payload.subarray(start))
  })
  t.after(() => closeServer(server))

  const result = await downloadFile(url, dest, {
    expectedBytes: total,
    policy: { stallMs: 60, connectMs: 1000, totalCapMs: 30_000, retries: 3, backoffMs: [0, 0, 0] }
  })
  assert.equal(hits, 3, '第一轮停滞、第二轮发现不一致、第三轮完成')
  assert.equal(result.retried, 2)
  assert.equal(result.received, total)
  assert.equal(fs.statSync(dest).size, total)
  assert.deepEqual(fs.readFileSync(dest), payload, '截断后续传也必须得到完整原文')
})

test('A：partBytesOnDisk 是唯一事实来源（删/截都能读对）', { timeout: 5000 }, async () => {
  const p = path.join(tmpDir(), 'x.part')
  assert.equal(partBytesOnDisk(p), 0, '不存在 = 0')
  fs.writeFileSync(p, Buffer.alloc(120))
  assert.equal(partBytesOnDisk(p), 120)
  fs.truncateSync(p, 40)
  assert.equal(partBytesOnDisk(p), 40, '外部截断要反映真实大小')
})

/* ------------------------------------------------------------------ *
 * 返工 B：.part 删除失败不能改变“取消/失败”的定性
 * ------------------------------------------------------------------ */

test('B：safeRemovePart 遇 EBUSY 重试后成功；始终失败也不抛异常', { timeout: 5000 }, async () => {
  const p = path.join(tmpDir(), 'busy.part')
  fs.writeFileSync(p, 'x')
  let calls = 0
  const remove = (target) => {
    calls += 1
    if (calls <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    fs.rmSync(target, { force: true })
  }
  assert.equal(await safeRemovePart(p, { delaysMs: [0, 0, 0], remove }), true)
  assert.equal(calls, 3)
  assert.equal(fs.existsSync(p), false)

  const warnings = []
  const always = () => {
    throw Object.assign(new Error('denied'), { code: 'EPERM' })
  }
  assert.equal(
    await safeRemovePart(p, { delaysMs: [0, 0], remove: always, onWarn: (m) => warnings.push(m) }),
    false
  )
  assert.equal(warnings.length, 1, '失败只记日志')
  // 非占用类错误（例如路径不存在）不重试
  let once = 0
  const enoent = () => {
    once += 1
    throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  }
  assert.equal(await safeRemovePart(p, { delaysMs: [0, 0, 0], remove: enoent }), false)
  assert.equal(once, 1)
})

test('B：取消时 .part 删不掉（EBUSY）也必须返回 E_CANCELLED', { timeout: 5000 }, async (t) => {
  const ctrl = new AbortController()
  const { server, url } = await listen((req, res) => {
    res.writeHead(200, { 'content-length': '4096' })
    res.write(Buffer.alloc(64))
    req.on('close', () => res.destroy())
  })
  t.after(() => closeServer(server))

  const dest = path.join(tmpDir(), 'busy-cancel.bin')
  const promise = downloadFile(url, dest, {
    signal: ctrl.signal,
    expectedBytes: 4096,
    policy: { stallMs: 5000, connectMs: 1000, totalCapMs: 30_000 },
    removeOptions: {
      delaysMs: [0, 0],
      remove: () => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
    },
    onProgress: (received) => {
      if (received >= 64) ctrl.abort('user')
    }
  })
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 'E_CANCELLED', '清理失败不能把取消变成“写入失败”')
    assert.equal(err.retryable, false)
    return true
  })
})

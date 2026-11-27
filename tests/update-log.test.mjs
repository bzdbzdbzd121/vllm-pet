import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UpdateLog } from '../src/main/update-log.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'updlog-'))
}

const FIXED = new Date('2026-11-26T07:58:12.345Z')

function makeLog(over = {}) {
  const dir = over.userDataDir || tmpDir()
  return new UpdateLog({ userDataDir: dir, now: () => FIXED, ...over })
}

test('UpdateLog: 路径都在用户数据目录下', () => {
  const dir = tmpDir()
  const log = new UpdateLog({ userDataDir: dir })
  assert.equal(log.logPath, path.join(dir, 'logs', 'update.log'))
  assert.equal(log.helperLogPath, path.join(dir, 'update', 'update-helper.log'))
  assert.equal(log.pendingPath, path.join(dir, 'update', 'pending.json'))
  assert.equal(log.resultPath, path.join(dir, 'update', 'result.json'))
})

test('UpdateLog.append: 单行格式 [时间] [阶段] [错误码] 消息 | 字段', () => {
  const log = makeLog()
  const line = log.append('install', 'installer exit=0', { code: 'E_DL_STALL', fields: 'relaunch=ok' })
  assert.equal(line, '[2026-11-26T07:58:12.345Z] [install] [E_DL_STALL] installer exit=0 | relaunch=ok')
  assert.equal(fs.readFileSync(log.logPath, 'utf8'), `${line}\n`)
  // 无错误码时用 '-' 占位，保持列数固定
  const plain = log.append('check', 'no update')
  assert.equal(plain, '[2026-11-26T07:58:12.345Z] [check] [-] no update')
})

test('UpdateLog.append: 目录不存在也能自动创建', () => {
  const dir = path.join(tmpDir(), 'nested', 'userData')
  const log = new UpdateLog({ userDataDir: dir })
  assert.match(log.append('idle', 'hello'), /hello/)
  assert.ok(fs.existsSync(log.logPath))
})

test('UpdateLog.append: 写日志失败不抛异常（日志不能拖垮主流程）', () => {
  const dir = tmpDir()
  const blocker = path.join(dir, 'blocked')
  fs.writeFileSync(blocker, 'not a directory')
  const log = new UpdateLog({ userDataDir: blocker })
  assert.doesNotThrow(() => log.append('idle', 'still fine'))
})

test('UpdateLog.rotate: 超过阈值轮转，最多保留 3 份备份', () => {
  const log = makeLog({ maxBytes: 20, keep: 3 })
  assert.equal(log.rotate(), false) // 文件还不存在 → 不需要轮转
  log.append('idle', 'first line long enough')
  assert.equal(log.rotate(), true)
  assert.ok(fs.existsSync(`${log.logPath}.1`))
  assert.equal(fs.existsSync(log.logPath), false)
  assert.match(fs.readFileSync(`${log.logPath}.1`, 'utf8'), /first line/)

  for (let i = 0; i < 5; i++) {
    log.append('idle', `line ${i} long enough`)
    log.rotate()
  }
  const backups = fs
    .readdirSync(path.dirname(log.logPath))
    .filter((f) => /^update\.log\.\d+$/.test(f))
    .sort()
  assert.deepEqual(backups, ['update.log.1', 'update.log.2', 'update.log.3'])
  // 最新的一份在 .1，最老的被删掉（.3 = line 2）
  assert.match(fs.readFileSync(`${log.logPath}.1`, 'utf8'), /line 4/)
  assert.match(fs.readFileSync(`${log.logPath}.3`, 'utf8'), /line 2/)
})

test('UpdateLog.rotate: 未超过阈值不轮转', () => {
  const log = makeLog({ maxBytes: 1024 })
  log.append('idle', 'tiny')
  assert.equal(log.rotate(), false)
  assert.ok(fs.existsSync(log.logPath))
})

test('UpdateLog: pending.json 读写与清除', () => {
  const log = makeLog()
  assert.equal(log.readPending(), null)
  const pending = { version: '0.3.5', host: 'wscript', pkgPath: 'C:\\x.exe', attempts: 1 }
  assert.equal(log.writePending(pending), true)
  assert.deepEqual(log.readPending(), pending)
  assert.equal(log.clearPending(), true)
  assert.equal(log.readPending(), null)
})

test('UpdateLog: result.json 读取与清除（损坏内容按缺失处理）', () => {
  const log = makeLog()
  assert.equal(log.readResult(), null)
  fs.mkdirSync(path.dirname(log.resultPath), { recursive: true })
  fs.writeFileSync(log.resultPath, '{"helper":"ok","installerExit":0,"relaunch":"ok"}')
  assert.deepEqual(log.readResult(), { helper: 'ok', installerExit: 0, relaunch: 'ok' })
  fs.writeFileSync(log.resultPath, 'not json')
  assert.equal(log.readResult(), null)
  assert.equal(log.clearResult(), true)
  assert.equal(fs.existsSync(log.resultPath), false)
})

test('UpdateLog.mergeHelperLog: 并入主日志后删除助手日志', () => {
  const log = makeLog()
  fs.mkdirSync(path.dirname(log.helperLogPath), { recursive: true })
  fs.writeFileSync(
    log.helperLogPath,
    '2026-11-26T08:00:00Z [helper] start pid=1234\r\n2026-11-26T08:02:41Z [helper] installer exit=0\r\n'
  )
  assert.equal(log.mergeHelperLog(), 2)
  const main = fs.readFileSync(log.logPath, 'utf8')
  assert.match(main, /\[helper\] start pid=1234/)
  assert.match(main, /\[helper\] installer exit=0/)
  // 不再重复保留原始时间戳前缀
  assert.equal(main.match(/2026-11-26T08:00:00Z/g), null)
  assert.equal(fs.existsSync(log.helperLogPath), false)
  // 幂等：没有助手日志时返回 0
  assert.equal(log.mergeHelperLog(), 0)
})

test('UpdateLog: kept.json 读写（只保留最新一条，坏内容按空处理）', () => {
  const log = makeLog()
  assert.equal(log.keptPath, path.join(log.updateDir, 'kept.json'))
  assert.deepEqual(log.readKept(), [], '没有文件 = 空列表')

  assert.equal(log.writeKept(['C:\\a\\vllm-pet-0.3.5.exe']), true)
  assert.deepEqual(log.readKept(), ['C:\\a\\vllm-pet-0.3.5.exe'])

  // 覆盖写：只保留最新一份
  log.writeKept(['/tmp/b/vllm-pet-0.3.6.exe'])
  assert.deepEqual(log.readKept(), ['/tmp/b/vllm-pet-0.3.6.exe'])

  // 损坏内容不能把启动恢复弄崩
  fs.writeFileSync(log.keptPath, 'not json')
  assert.deepEqual(log.readKept(), [])
  fs.writeFileSync(log.keptPath, '[1, 2, "x/y.exe"]')
  assert.deepEqual(log.readKept(), ['x/y.exe'], '容忍裸数组并过滤非法项')
})

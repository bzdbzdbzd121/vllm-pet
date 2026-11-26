import test from 'node:test'
import assert from 'node:assert/strict'
import { decideRecovery, ELEVATION_DENIED_EXIT } from '../src/shared/update-recovery.js'

const PENDING = {
  version: '0.3.5',
  assetName: 'vllm-pet.Setup.0.3.5.exe',
  expectedBytes: 191447026,
  pkgPath: 'C:\\Users\\a\\AppData\\Roaming\\vllm-pet\\update\\vllm-pet-0.3.5.exe',
  targetExe: 'C:\\Users\\a\\AppData\\Local\\Programs\\vllm-pet\\vllm-pet.exe',
  host: 'wscript',
  scriptPath: 'C:\\Users\\a\\AppData\\Roaming\\vllm-pet\\update\\apply-update-1234-20261126T075812.vbs',
  createdAt: '2026-11-26T07:58:12.345Z',
  // prepareForQuit 写入：没有它就不算「已提交安装」（见建议 10）
  committedAt: '2026-11-26T07:59:00.000Z',
  attempts: 1
}

const INSTALL_TIMEOUT = { helper: 'install-timeout', installerExit: null, relaunch: 'ok', at: '2026-11-26T08:12:41Z' }
const APP_STILL_RUNNING = { helper: 'app-still-running', installerExit: null, relaunch: 'skipped', at: '2026-11-26T08:00:41Z' }
const ELEVATION_DENIED = { helper: 'ok', installerExit: ELEVATION_DENIED_EXIT, relaunch: 'ok', at: '2026-11-26T08:02:41Z' }
const EXIT_ZERO = { helper: 'ok', installerExit: 0, relaunch: 'ok', at: '2026-11-26T08:02:41Z' }

test('decideRecovery: 没有 pending → 无动作', () => {
  const d = decideRecovery({ pending: null, actualVersion: '0.3.4', result: null })
  assert.equal(d.outcome, 'none')
  assert.equal(d.code, null)
})

test('decideRecovery: 有凭据但未提交（committedAt 缺失）→ staged，不判失败', () => {
  for (const committedAt of [undefined, null, '']) {
    const d = decideRecovery({
      pending: { ...PENDING, committedAt },
      actualVersion: '0.3.4',
      result: null
    })
    assert.equal(d.outcome, 'staged', `committedAt=${String(committedAt)}`)
    assert.equal(d.code, null)
    assert.match(d.detail, /committedAt=missing/)
  }
  // 版本已到位（用户手动装了新版）仍优先判成功，不因缺 committedAt 报 staged
  assert.equal(
    decideRecovery({ pending: { ...PENDING, committedAt: undefined }, actualVersion: '0.3.5' }).outcome,
    'ok'
  )
})

test('decideRecovery: 版本相等 → ok（清场）', () => {
  const d = decideRecovery({ pending: PENDING, actualVersion: '0.3.5', result: EXIT_ZERO })
  assert.equal(d.outcome, 'ok')
  assert.equal(d.code, null)
})

test('decideRecovery: 版本更高 → ok', () => {
  const d = decideRecovery({ pending: PENDING, actualVersion: '0.4.0', result: null })
  assert.equal(d.outcome, 'ok')
  assert.equal(d.code, null)
})

test('decideRecovery: 版本更低 + 没有结果文件 → helper-crash', () => {
  const d = decideRecovery({ pending: PENDING, actualVersion: '0.3.4', result: null })
  assert.equal(d.outcome, 'helper-crash')
  assert.equal(d.code, 'E_HELPER_CRASH')
})

test('decideRecovery: 版本更低 + install-timeout → timeout', () => {
  const d = decideRecovery({ pending: PENDING, actualVersion: '0.3.4', result: INSTALL_TIMEOUT })
  assert.equal(d.outcome, 'timeout')
  assert.equal(d.code, 'E_INSTALL_TIMEOUT')
})

test('decideRecovery: 版本更低 + app-still-running → not-applied', () => {
  const d = decideRecovery({ pending: PENDING, actualVersion: '0.3.4', result: APP_STILL_RUNNING })
  assert.equal(d.outcome, 'not-applied')
  assert.equal(d.code, 'E_INSTALL_NOT_APPLIED')
  assert.match(d.detail, /仍在运行/)
})

test('decideRecovery: 版本更低 + 退出码 0x666666 → elevation-denied', () => {
  const d = decideRecovery({ pending: PENDING, actualVersion: '0.3.4', result: ELEVATION_DENIED })
  assert.equal(d.outcome, 'elevation-denied')
  assert.equal(d.code, 'E_INSTALL_ELEVATION_DENIED')
  assert.match(d.detail, new RegExp(String(ELEVATION_DENIED_EXIT)))
})

test('decideRecovery: 版本更低 + 退出码 0 → not-applied（关键：退出码 0 不等于成功）', () => {
  const d = decideRecovery({ pending: PENDING, actualVersion: '0.3.4', result: EXIT_ZERO })
  assert.equal(d.outcome, 'not-applied')
  assert.equal(d.code, 'E_INSTALL_NOT_APPLIED')
  assert.notEqual(d.outcome, 'ok')
  assert.match(d.detail, /0/) // 退出码只作诊断字段
  assert.match(d.detail, /仅诊断/)
})

test('decideRecovery: 版本更低 + 非 0 退出码 → not-applied（退出码不决定成败）', () => {
  for (const exit of [2, 1, 1223, -1]) {
    const d = decideRecovery({
      pending: PENDING,
      actualVersion: '0.3.4',
      result: { helper: 'ok', installerExit: exit, relaunch: 'fail' }
    })
    assert.equal(d.outcome, 'not-applied')
    assert.equal(d.code, 'E_INSTALL_NOT_APPLIED')
    assert.match(d.detail, /relaunch=fail/)
  }
})

test('decideRecovery: 结果文件损坏（非对象/空）按没有结果处理', () => {
  for (const result of ['garbage', 42, [], {}]) {
    const d = decideRecovery({ pending: PENDING, actualVersion: '0.3.4', result })
    assert.ok(['helper-crash', 'not-applied'].includes(d.outcome))
    assert.ok(d.code === 'E_HELPER_CRASH' || d.code === 'E_INSTALL_NOT_APPLIED')
  }
})

test('decideRecovery: 版本号无法解析时不判成功（宁可报未生效）', () => {
  const d = decideRecovery({ pending: PENDING, actualVersion: 'not-a-version', result: EXIT_ZERO })
  assert.notEqual(d.outcome, 'ok')
  assert.ok(d.code)
})

test('decideRecovery: 安装器退出码 6710886 常量与 0x666666 一致', () => {
  assert.equal(ELEVATION_DENIED_EXIT, 0x666666)
  assert.equal(ELEVATION_DENIED_EXIT, 6710886)
})

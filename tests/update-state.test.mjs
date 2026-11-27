import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PHASE,
  createUpdateState,
  statusAfter,
  canCancel,
  trayItemFor,
  phaseText
} from '../src/shared/update-state.js'

/** 沿着事件链推进状态，返回最终状态 */
function run(events, start = createUpdateState()) {
  return events.reduce((st, [ev, payload]) => statusAfter(st, ev, payload), start)
}

test('createUpdateState: 初始为 idle、不可取消', () => {
  const st = createUpdateState()
  assert.equal(st.phase, PHASE.IDLE)
  assert.equal(st.canCancel, false)
  assert.equal(st.version, null)
  assert.equal(st.errorCode, null)
})

test('状态迁移: checking → prompting → downloading → verifying → staging → staged → committing', () => {
  const chain = [
    ['CHECK_START', {}],
    ['CHECK_FOUND', { version: '0.3.5' }],
    ['DOWNLOAD_START', { version: '0.3.5' }],
    ['DOWNLOAD_DONE', {}],
    ['STAGE_START', {}],
    ['STAGE_DONE', {}],
    ['COMMIT_START', {}]
  ]
  const expected = ['checking', 'prompting', 'downloading', 'verifying', 'staging', 'staged', 'committing']
  let st = createUpdateState()
  chain.forEach(([ev, payload], i) => {
    st = statusAfter(st, ev, payload)
    assert.equal(st.phase, expected[i], `${ev} 后应为 ${expected[i]}`)
  })
  assert.equal(st.version, '0.3.5')
})

test('状态迁移: 无新版/稍后 回到 idle；失败与取消有独立结束态', () => {
  assert.equal(run([['CHECK_START'], ['CHECK_NONE']]).phase, PHASE.IDLE)
  assert.equal(run([['CHECK_START'], ['CHECK_FOUND', { version: '1.0.0' }], ['PROMPT_DISMISS']]).phase, PHASE.IDLE)

  const failed = run([['CHECK_START'], ['FAIL', { errorCode: 'E_CHECK_TIMEOUT' }]])
  assert.equal(failed.phase, PHASE.FAILED)
  assert.equal(failed.errorCode, 'E_CHECK_TIMEOUT')
  assert.equal(statusAfter(failed, 'RESET').phase, PHASE.IDLE)

  const cancelled = run([
    ['CHECK_START'],
    ['CHECK_FOUND', { version: '1.0.0' }],
    ['DOWNLOAD_START', { version: '1.0.0' }],
    ['CANCEL']
  ])
  assert.equal(cancelled.phase, PHASE.CANCELLED)
  assert.equal(cancelled.errorCode, null)
})

test('RESTORE_STAGED: 启动恢复出的「已就绪」要进 staged（不能停在 idle）', () => {
  const st = statusAfter(createUpdateState(), 'RESTORE_STAGED', { version: '0.3.5' })
  assert.equal(st.phase, PHASE.STAGED)
  assert.equal(st.version, '0.3.5')
  assert.equal(st.canCancel, false)
  assert.equal(trayItemFor(st).enabled, false)
  assert.match(trayItemFor(st).label, /退出时安装/)
  // 已有失败状态时也能恢复到 staged（errorCode 要清掉）
  const failed = statusAfter(createUpdateState(), 'FAIL', { errorCode: 'E_DL_STALL' })
  assert.equal(statusAfter(failed, 'RESTORE_STAGED', {}).errorCode, null)
})

test('canCancel: 只有 downloading 为 true', () => {
  assert.equal(canCancel(createUpdateState()), false)
  const downloading = run([['CHECK_START'], ['CHECK_FOUND', { version: '1.0.0' }], ['DOWNLOAD_START', {}]])
  assert.equal(canCancel(downloading), true)
  assert.equal(downloading.canCancel, true) // 状态对象自带派生字段

  const verifying = statusAfter(downloading, 'DOWNLOAD_DONE')
  assert.equal(canCancel(verifying), false)
  const staged = run([['STAGE_START'], ['STAGE_DONE']], verifying)
  assert.equal(canCancel(staged), false)
  const committing = statusAfter(staged, 'COMMIT_START')
  assert.equal(canCancel(committing), false)
})

test('取消链路：请求 → 正在取消 → 已取消（派生 canCancel/cancelling）', () => {
  let st = run([['CHECK_START'], ['CHECK_FOUND', { version: '1.0.0' }], ['DOWNLOAD_START', {}]])
  assert.equal(st.cancelling, false)

  st = statusAfter(st, 'CANCEL_REQUESTED')
  assert.equal(st.phase, PHASE.DOWNLOADING, '还没停下就不算取消完')
  assert.equal(st.cancelling, true)
  assert.equal(st.canCancel, false, '不能重复点取消')

  // 取消期间的进度回调不能把「可取消」又打开
  st = statusAfter(st, 'DOWNLOAD_PROGRESS', { received: 10, total: 100, bps: 2048 })
  assert.equal(st.cancelling, true)
  assert.equal(st.canCancel, false)
  assert.equal(st.bps, 2048)

  st = statusAfter(st, 'CANCEL')
  assert.equal(st.phase, PHASE.CANCELLED)
  assert.equal(st.cancelling, false)
  assert.equal(st.errorCode, null, '取消不是失败')
  assert.equal(st.received, 0)
  assert.equal(st.bps, 0)
})

test('取消请求在不可取消的阶段被忽略（staged/committing 不会被取消）', () => {
  const staged = run([
    ['CHECK_START'],
    ['CHECK_FOUND', { version: '1.0.0' }],
    ['DOWNLOAD_START', {}],
    ['DOWNLOAD_DONE'],
    ['STAGE_START'],
    ['STAGE_DONE']
  ])
  assert.equal(statusAfter(staged, 'CANCEL').phase, PHASE.STAGED)
  assert.equal(statusAfter(statusAfter(staged, 'COMMIT_START'), 'CANCEL').phase, PHASE.COMMITTING)
})

test('下载进度: 只接受非负数字，且只更新 received/total', () => {
  const downloading = run([['CHECK_START'], ['CHECK_FOUND', { version: '1.0.0' }], ['DOWNLOAD_START', {}]])
  const st = statusAfter(downloading, 'DOWNLOAD_PROGRESS', { received: 45, total: 100 })
  assert.equal(st.received, 45)
  assert.equal(st.total, 100)
  assert.equal(st.phase, PHASE.DOWNLOADING)
  const dirty = statusAfter(st, 'DOWNLOAD_PROGRESS', { received: -5, total: 'x' })
  assert.equal(dirty.received, 0)
  assert.equal(dirty.total, 0)
})

test('trayItemFor: 各阶段菜单文案与可点状态', () => {
  const idle = trayItemFor(createUpdateState())
  assert.match(idle.label, /检查更新/)
  assert.equal(idle.enabled, true)
  assert.equal(idle.action, 'check')

  const checking = run([['CHECK_START']])
  assert.equal(trayItemFor(checking).enabled, false)
  assert.match(trayItemFor(checking).label, /检查更新/)

  const downloading = run([
    ['CHECK_START'],
    ['CHECK_FOUND', { version: '0.3.5' }],
    ['DOWNLOAD_START', {}],
    ['DOWNLOAD_PROGRESS', { received: 45, total: 100, bps: 1024 }]
  ])
  const dlItem = trayItemFor(downloading)
  assert.match(dlItem.label, /45%/) // 进度在托盘上
  assert.match(dlItem.label, /取消更新/) // 阶段 2：下载期可取消
  assert.equal(dlItem.enabled, true)
  assert.equal(dlItem.action, 'cancel')
  assert.equal(downloading.bps, 1024)

  // 已点取消、请求尚未停下：不可再点，文案是「正在取消…」
  const cancelling = statusAfter(downloading, 'CANCEL_REQUESTED')
  assert.equal(cancelling.cancelling, true)
  assert.equal(cancelling.canCancel, false)
  assert.equal(trayItemFor(cancelling).enabled, false)
  assert.match(trayItemFor(cancelling).label, /正在取消/)

  const staged = run([['DOWNLOAD_DONE'], ['STAGE_START'], ['STAGE_DONE']], downloading)
  const stagedItem = trayItemFor(staged)
  assert.match(stagedItem.label, /退出时安装/)
  assert.equal(stagedItem.enabled, false, '就绪之后不提供取消')

  const committing = statusAfter(staged, 'COMMIT_START')
  assert.equal(trayItemFor(committing).enabled, false)
  assert.match(trayItemFor(committing).label, /安装/)

  const failed = run([['FAIL', { errorCode: 'E_DL_STALL' }]])
  const failedItem = trayItemFor(failed, (code) => (code === 'E_DL_STALL' ? { title: '下载停滞' } : null))
  assert.match(failedItem.label, /下载停滞/)
  assert.match(failedItem.label, /E_DL_STALL|下载停滞/)
  assert.equal(failedItem.enabled, true)
  assert.equal(failedItem.action, 'details')

  const cancelled = run([
    ['CHECK_START'],
    ['CHECK_FOUND', { version: '1.0.0' }],
    ['DOWNLOAD_START', {}],
    ['CANCEL']
  ])
  assert.match(trayItemFor(cancelled).label, /取消/)
  assert.equal(trayItemFor(cancelled).enabled, true)
})

test('phaseText: 每个阶段都有中文说明（面板/日志共用）', () => {
  for (const phase of Object.values(PHASE)) {
    const text = phaseText(phase)
    assert.ok(text && typeof text === 'string', `${phase} 缺少说明`)
    assert.notEqual(text, phase)
  }
  assert.equal(phaseText('不存在'), phaseText(PHASE.IDLE))
})

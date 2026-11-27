import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseVersion,
  isNewerVersion,
  parseRelease,
  pickAsset,
  isPortableAssetName,
  isWindowsInstallerName,
  versionFromPackageName,
  buildApplyScript,
  buildWindowsHelperScript,
  buildProbeScript,
  spawnPlanFor,
  resolveHelperHost,
  stagedPackageName,
  helperScriptName,
  diskRequiredBytes,
  hasEnoughDiskSpace,
  DISK_HEADROOM_BYTES,
  releasesApiUrl,
  releasePageUrl
} from '../src/shared/update-core.js'

// 取自 v0.1.2 真实 Release 资产列表
const ASSETS = [
  'vllm-pet-0.1.2-arm64-mac.zip',
  'vllm-pet-0.1.2-arm64.AppImage',
  'vllm-pet-0.1.2-arm64.dmg',
  'vllm-pet-0.1.2-mac.zip',
  'vllm-pet-0.1.2.AppImage',
  'vllm-pet-0.1.2.dmg',
  'vllm-pet.0.1.2.exe',
  'vllm-pet.Setup.0.1.2.exe',
  'vllm-pet_0.1.2_amd64.deb',
  'vllm-pet_0.1.2_arm64.deb'
].map((name) => ({ name, browser_download_url: `https://example.com/${name}`, size: 1000 }))

test('parseVersion: 常规与前导 v', () => {
  assert.deepEqual(parseVersion('0.1.2'), [0, 1, 2])
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3])
  assert.deepEqual(parseVersion('v0.1.10-beta'), [0, 1, 10])
  assert.equal(parseVersion('abc'), null)
  assert.equal(parseVersion('1.2'), null)
  assert.equal(parseVersion(null), null)
})

test('isNewerVersion: 比较规则', () => {
  assert.equal(isNewerVersion('v0.1.3', '0.1.2'), true)
  assert.equal(isNewerVersion('0.1.2', 'v0.1.2'), false)
  assert.equal(isNewerVersion('0.1.10', '0.1.9'), true) // 数字比较而非字符串比较
  assert.equal(isNewerVersion('0.1.2', '0.2.0'), false)
  assert.equal(isNewerVersion('1.0.0', '0.99.99'), true)
  assert.equal(isNewerVersion('bad', '0.1.2'), false)
})

test('parseRelease: 提取版本/说明/资产', () => {
  const r = parseRelease({
    tag_name: 'v0.1.2',
    body: '一些更新说明',
    html_url: 'https://github.com/x/releases/tag/v0.1.2',
    assets: ASSETS.map((a) => ({ name: a.name, browser_download_url: a.browser_download_url, size: 1000 }))
  })
  assert.equal(r.version, '0.1.2')
  assert.equal(r.tag, 'v0.1.2')
  assert.equal(r.notes, '一些更新说明')
  assert.equal(r.assets.length, 10)
  assert.equal(parseRelease({}), null)
  assert.equal(parseRelease({ tag_name: 'not-a-version' }), null)
})

test('pickAsset: macOS 按架构选 zip', () => {
  assert.equal(pickAsset(ASSETS, 'darwin', 'arm64')?.name, 'vllm-pet-0.1.2-arm64-mac.zip')
  assert.equal(pickAsset(ASSETS, 'darwin', 'x64')?.name, 'vllm-pet-0.1.2-mac.zip')
})

test('pickAsset: Windows 选 NSIS 安装包，Linux 按架构选 AppImage', () => {
  assert.equal(pickAsset(ASSETS, 'win32', 'x64')?.name, 'vllm-pet.Setup.0.1.2.exe')
  assert.equal(pickAsset(ASSETS, 'linux', 'x64')?.name, 'vllm-pet-0.1.2.AppImage')
  assert.equal(pickAsset(ASSETS, 'linux', 'arm64')?.name, 'vllm-pet-0.1.2-arm64.AppImage')
  assert.equal(pickAsset([], 'darwin', 'arm64'), null)
  assert.equal(pickAsset(null, 'darwin', 'arm64'), null)
})

test('pickAsset: 只有便携版/无匹配资产 → null（不得回退到任意 .exe）', () => {
  const portableOnly = [
    'vllm-pet-0.3.5.exe',
    'vllm-pet.0.3.5.exe',
    'vllm-pet-portable-0.3.5.exe',
    'vllm-pet-0.3.5-arm64.exe'
  ].map((name) => ({ name, browser_download_url: 'https://example.com/x', size: 1 }))
  assert.equal(pickAsset(portableOnly, 'win32', 'x64'), null)
  assert.equal(pickAsset([], 'win32', 'x64'), null)
  assert.equal(pickAsset(null, 'win32', 'x64'), null)
  // 只有 dmg/deb 之类也拿不到 Windows 包
  assert.equal(
    pickAsset([{ name: 'vllm-pet_0.3.5_amd64.deb' }, { name: 'vllm-pet-0.3.5.dmg' }], 'win32', 'x64'),
    null
  )
})

test('pickAsset: 通用安装器（无架构标记）x64/arm64 都能选', () => {
  const assets = ['vllm-pet.Setup.0.3.5.exe', 'vllm-pet-0.3.5.exe'].map((name) => ({ name }))
  assert.equal(pickAsset(assets, 'win32', 'x64')?.name, 'vllm-pet.Setup.0.3.5.exe')
  assert.equal(pickAsset(assets, 'win32', 'arm64')?.name, 'vllm-pet.Setup.0.3.5.exe')
})

test('pickAsset: 资产带架构标记时按本机架构过滤（防御性，为拆架构预留）', () => {
  const assets = [
    'vllm-pet.Setup.0.3.5-arm64.exe',
    'vllm-pet.Setup.0.3.5-x64.exe',
    'vllm-pet-0.3.5-arm64.exe' // 便携版，永远不选
  ].map((name) => ({ name }))
  assert.equal(pickAsset(assets, 'win32', 'x64')?.name, 'vllm-pet.Setup.0.3.5-x64.exe')
  assert.equal(pickAsset(assets, 'win32', 'arm64')?.name, 'vllm-pet.Setup.0.3.5-arm64.exe')
  // 只有对侧架构的包 → null（宁可让用户去发布页，也不装错架构）
  assert.equal(pickAsset([{ name: 'vllm-pet.Setup.0.3.5-arm64.exe' }], 'win32', 'x64'), null)
})

test('pickAsset: 「版本在前 + Setup」命名不能被误判成便携版', () => {
  for (const name of ['vllm-pet-0.3.5-setup.exe', 'vllm-pet.0.3.5-Setup.exe', 'vllm-pet-0.3.5-installer.exe']) {
    assert.equal(isPortableAssetName(name), false, name)
    assert.equal(isWindowsInstallerName(name), true, name)
    assert.equal(pickAsset([{ name }], 'win32', 'x64')?.name, name, name)
  }
})

test('isPortableAssetName / isWindowsInstallerName: 命名判定', () => {
  assert.equal(isPortableAssetName('vllm-pet-0.3.5.exe'), true)
  assert.equal(isPortableAssetName('vllm-pet-0.3.5-arm64.exe'), true)
  assert.equal(isPortableAssetName('vllm-pet-portable.exe'), true)
  assert.equal(isPortableAssetName('vllm-pet.Setup.0.3.5.exe'), false)
  assert.equal(isWindowsInstallerName('vllm-pet.Setup.0.3.5.exe'), true)
  assert.equal(isWindowsInstallerName('vllm-pet-installer-0.3.5.exe'), true)
  assert.equal(isWindowsInstallerName('vllm-pet-0.3.5.exe'), false, '便携版不是安装器')
  assert.equal(isWindowsInstallerName('vllm-pet_0.3.5_amd64.deb'), false)
})

test('buildApplyScript: 回滚分支要删掉半残的新包', () => {
  for (const relaunch of ['open', 'direct']) {
    const sh = buildApplyScript({ relaunch })
    assert.match(sh, /rm -f "\$NEW_APP"/, `${relaunch} 回滚后必须清掉 NEW_APP`)
    // 顺序：先回滚备份，再删新包（不能反过来，否则回滚丢失现场）
    assert.ok(sh.indexOf('mv "$BACKUP" "$BUNDLE"') < sh.indexOf('rm -f "$NEW_APP"'))
  }
})

test('buildApplyScript: 守护脚本包含关键步骤', () => {
  const sh = buildApplyScript()
  assert.match(sh, /kill -0 "\$PID"/) // 等旧进程退出
  assert.match(sh, /mv "\$BUNDLE" "\$BACKUP"/) // 备份旧包
  assert.match(sh, /mv "\$NEW_APP" "\$BUNDLE"/) // 换入新包
  assert.match(sh, /xattr -dr com\.apple\.quarantine/) // 兜底去隔离
  assert.match(sh, /open -n "\$BUNDLE"/) // 重启
})

test('buildApplyScript(direct): AppImage 模式直接执行且不去隔离', () => {
  const sh = buildApplyScript({ relaunch: 'direct' })
  assert.match(sh, /chmod \+x "\$BUNDLE"/)
  assert.match(sh, /"\$BUNDLE" &/) // 后台直接启动
  assert.doesNotMatch(sh, /xattr/)
  assert.match(sh, /mv "\$BACKUP" "\$BUNDLE"/) // 回滚仍在
})

/* ------------------------------------------------------------------ *
 * Windows 助手：从 cmd 换成 VBS（消窗 + 无条件拉起 + 结果回执）
 * ------------------------------------------------------------------ */

const VBS = buildWindowsHelperScript({ waitMaxSec: 60, installMaxSec: 600 })

test('buildWindowsHelperScript: 顺序为「等退出 → 跑安装器 → 无条件拉起 → 写结果」', () => {
  const wait = VBS.indexOf('waitState = WaitProcessExit(appPid, waitMaxSec)')
  const install = VBS.indexOf('RunInstaller argSetup, installMaxSec, rc, timedOut')
  const relaunch = VBS.indexOf('If RunTarget(gTargetPath) Then')
  const write = VBS.indexOf('WriteResult helperState, rc, relaunched')
  for (const [name, idx] of [['等待', wait], ['安装', install], ['拉起', relaunch], ['写结果', write]]) {
    assert.ok(idx > 0, `缺少「${name}」这一步`)
  }
  assert.ok(wait < install && install < relaunch && relaunch < write, '四步顺序必须固定')
})

test('buildWindowsHelperScript: 无条件拉起（不看退出码、不看看门狗）', () => {
  // 拉起只受「目标 exe 是否存在」约束
  assert.match(VBS, /If gFso\.FileExists\(gTargetPath\) Then/)
  assert.match(VBS, /If RunTarget\(gTargetPath\) Then/)
  // 不得出现「按退出码分支」的写法
  assert.doesNotMatch(VBS, /\bIf\s+rc\b/i)
  assert.doesNotMatch(VBS, /\brc\s*(<>|<=|>=|<|>)/i)
  assert.doesNotMatch(VBS, /\brc\s*=\s*\d/i)
  assert.doesNotMatch(VBS, /Select Case rc/i)
  // "installer exit=" 只允许出现在日志行里
  const exitLines = VBS.split('\r\n').filter((l) => l.includes('installer exit='))
  assert.equal(exitLines.length, 1, 'installer exit= 只应出现在一处')
  assert.match(exitLines[0].trim(), /^LogLine "installer exit="/)
})

test('buildWindowsHelperScript: 等旧进程用 WMI 且按进程号 + 映像名双判', () => {
  assert.match(VBS, /Win32_Process WHERE ProcessId=/)
  assert.match(VBS, /LCase\(p\.Name\) = LCase\(gImageName\)/) // 防进程号复用
  assert.match(VBS, /WScript\.Sleep 500/) // 500 ms 一次，无忙等
  assert.match(VBS, /E_HELPER_APP_STILL_RUNNING/) // 超时记码
})

test('buildWindowsHelperScript: 只有「观测到已退出」才安装；三态语义齐备', () => {
  const block = /Function WaitProcessExit[\s\S]*?\nEnd Function/.exec(VBS)[0]
  assert.ok(block, '找不到 WaitProcessExit')

  // 1) 初值必须是 unknown（绝不默认“已退出”），且出现在 WMI 调用之前
  const initIdx = block.indexOf('WaitProcessExit = "unknown"')
  const wmiIdx = block.indexOf('Set wmi = GetObject')
  assert.ok(initIdx >= 0 && initIdx < wmiIdx, '初值必须是 unknown')

  // 2) 只有“查询成功 + 进程不在”那一处返回 gone
  assert.equal((block.match(/WaitProcessExit = "gone"/g) || []).length, 1)
  assert.match(block, /observed = observed \+ 1[\s\S]{0,220}If Not alive Then[\s\S]{0,80}WaitProcessExit = "gone"/)

  // 3) WMI 不可用：只记日志 + 退出，保持 unknown
  const unavailable = /If Err\.Number <> 0 Then[\s\S]*?End If/.exec(block)[0]
  assert.match(unavailable, /E_HELPER_WMI_UNAVAILABLE/)
  assert.match(unavailable, /Exit Function/)
  assert.doesNotMatch(unavailable, /WaitProcessExit = "gone"/)

  // 4) 查询抛错：计入 failed、继续等；全失败时记 QUERY_FAIL 并保持 unknown；
  //    有成功查询且进程一直在 → running（而不是 unknown）
  assert.match(block, /failed = failed \+ 1/)
  assert.match(block, /E_HELPER_WMI_QUERY_FAIL/)
  assert.match(block, /If observed > 0 Then[\s\S]{0,80}WaitProcessExit = "running"/)
  assert.doesNotMatch(block, /WaitProcessExit = (True|False)/, '不再是布尔返回')
})

test('buildWindowsHelperScript: 「确认仍在运行」不安装；「无法确认」继续安装并照常拉起', () => {
  // 分支 1：确认仍在运行 → 记 E_HELPER_APP_STILL_RUNNING + 写 app-still-running + 退出，不装
  const runningBranch = /If waitState = "running" Then[\s\S]*?\nEnd If/.exec(VBS)[0]
  assert.match(runningBranch, /E_HELPER_APP_STILL_RUNNING/)
  assert.match(runningBranch, /WriteResult "app-still-running", "null", "skipped"/)
  assert.match(runningBranch, /WScript\.Quit 2/)

  // 分支 2：无法确认（WMI 不可用）→ 只记日志，不退出、不写 app-still-running，继续跑安装器
  const unknownBranch = /If waitState = "unknown" Then[\s\S]*?\nEnd If/.exec(VBS)[0]
  assert.match(unknownBranch, /E_HELPER_WMI_UNAVAILABLE/)
  assert.doesNotMatch(unknownBranch, /WScript\.Quit/)
  assert.doesNotMatch(unknownBranch, /WriteResult/)

  // app-still-running 只能由「确认仍在运行」产生（旧的 WMI 坏掉也会误报）
  assert.equal((VBS.match(/WriteResult "app-still-running"/g) || []).length, 1)

  // 「无法确认」仍要走到安装器与拉起（单实例锁兜底重复）
  const unknownIdx = VBS.indexOf('If waitState = "unknown" Then')
  const installIdx = VBS.indexOf('RunInstaller argSetup, installMaxSec, rc, timedOut')
  const relaunchIdx = VBS.indexOf('If RunTarget(gTargetPath) Then')
  assert.ok(unknownIdx < installIdx && installIdx < relaunchIdx)
})

test('buildWindowsHelperScript: 助手日志不写绝对路径（中文用户名下不乱码）', () => {
  const logLines = VBS.split('\r\n').filter((l) => /LogLine\s+"/.test(l))
  assert.ok(logLines.length > 0)
  for (const line of logLines) {
    // 助手日志是纯 ASCII；路径一律走命令行参数，不能拼进日志内容
    assert.doesNotMatch(line, /gTargetPath|gLogPath|gResultPath|argSetup|argTarget|argLog|argResult/)
  }
  assert.doesNotMatch(VBS, /E_RELAUNCH_FAIL target=/, '失败标记不得附带路径')
})

test('buildWindowsHelperScript: 安装器参数与结果文件契约', () => {
  assert.match(VBS, /\/S --updated --force-run/)
  assert.match(VBS, /"helper"/) // 写结果文件（键名在内层引号里）
  assert.match(VBS, /"installerExit"/)
  assert.match(VBS, /"relaunch"/)
  assert.match(VBS, /install-timeout/) // 超时只影响结果的 helper 字段
  assert.match(VBS, /E_RELAUNCH_FAIL/)
  assert.match(VBS, /\r\n/) // Windows 脚本用 CRLF
  assert.ok(!VBS.split('\r\n').join('').includes('\n'), '不允许裸 LF')
})

test('buildWindowsHelperScript: 纯 ASCII、无中文字符、不依赖 cmd 工具链', () => {
  assert.doesNotMatch(VBS, /[\u4e00-\u9fff]/, '脚本正文不得含中文')
  assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(VBS), '正文只允许可打印 ASCII')
  assert.doesNotMatch(VBS, /tasklist/i)
  assert.doesNotMatch(VBS, /\bfind\b/i)
  // 只禁止 cmd 的 `timeout /t` 轮询；字符串 "install-timeout" 是结果文件的规定取值（方案 §7.B）
  assert.doesNotMatch(VBS, /\btimeout\s+\/t\b/i)
  assert.doesNotMatch(VBS, /cmd\.exe/i)
  assert.doesNotMatch(VBS, /MsgBox/i) // //B 下 MsgBox 会被吞，失败只靠日志与结果
})

test('buildWindowsHelperScript: 纯函数 + 看门狗上限可注入（常量关）', () => {
  assert.match(VBS, /waitMaxSec = CLng\(argWait\)/)
  // 纯函数：同参数两次生成结果逐字节相同
  assert.equal(buildWindowsHelperScript({ waitMaxSec: 60, installMaxSec: 600 }), VBS)
  // 脚本正文里没有硬编码的上限（上限一律走命令行参数）
  assert.doesNotMatch(VBS, /\b600\b/)
  assert.doesNotMatch(VBS, /\b60\b/)
})

test('buildProbeScript: 写 token 文件、纯 ASCII', () => {
  const probe = buildProbeScript()
  assert.match(probe, /WScript\.Arguments\(0\)/)
  assert.match(probe, /CreateTextFile/)
  assert.match(probe, /WScript\.Quit 0/)
  assert.doesNotMatch(probe, /[\u4e00-\u9fff]/)
  assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(probe))
})

const HELPER_INPUT = {
  host: 'wscript',
  systemRoot: 'C:\\Windows',
  scriptPath: 'C:\\d\\update\\apply-update-1234-20261126T075812.vbs',
  pid: 1234,
  setupPath: 'C:\\d\\update\\vllm-pet-0.3.5.exe',
  targetExe: 'C:\\p\\vllm-pet\\vllm-pet.exe',
  logPath: 'C:\\d\\update\\update-helper.log',
  resultPath: 'C:\\d\\update\\result.json',
  waitMaxSec: 60,
  installMaxSec: 600
}

test('spawnPlanFor(wscript): 宿主、参数顺序与数量、结果路径', () => {
  const plan = spawnPlanFor(HELPER_INPUT)
  assert.equal(plan.host, 'wscript')
  assert.equal(plan.cmd, 'C:\\Windows\\System32\\wscript.exe')
  assert.deepEqual(plan.args, [
    '//B',
    '//NoLogo',
    HELPER_INPUT.scriptPath,
    '1234',
    HELPER_INPUT.setupPath,
    HELPER_INPUT.targetExe,
    HELPER_INPUT.logPath,
    HELPER_INPUT.resultPath,
    '60',
    '600'
  ])
  assert.equal(plan.args.length, 10)
  assert.equal(plan.options.detached, true)
  assert.equal(plan.options.stdio, 'ignore')
  assert.equal(plan.options.windowsHide, true)
  assert.equal(plan.expectResultPath, HELPER_INPUT.resultPath)
})

test('spawnPlanFor(direct): 直接拉安装器且必须带 /S --updated --force-run', () => {
  const plan = spawnPlanFor({ ...HELPER_INPUT, host: 'direct' })
  assert.equal(plan.host, 'direct')
  assert.equal(plan.cmd, HELPER_INPUT.setupPath)
  assert.deepEqual(plan.args, ['/S', '--updated', '--force-run'])
  assert.equal(plan.expectResultPath, null) // 降级路径没有助手回执
  assert.equal(plan.options.detached, true)
  assert.equal(plan.options.windowsHide, true)
})

test('spawnPlanFor: 缺参数直接报错（不允许静默生成半成品命令）', () => {
  assert.throws(() => spawnPlanFor({ host: 'wscript', setupPath: 'C:\\x.exe' }), /scriptPath/)
  assert.throws(() => spawnPlanFor({ host: 'direct' }), /setupPath/)
})

test('resolveHelperHost: 探针通过走 wscript，否则降级为 direct', () => {
  assert.deepEqual(resolveHelperHost({ platform: 'win32', probeOk: true }), {
    host: 'wscript',
    degraded: false,
    reason: null
  })
  const fallback = resolveHelperHost({ platform: 'win32', probeOk: false })
  assert.equal(fallback.host, 'direct')
  assert.equal(fallback.degraded, true)
  assert.equal(fallback.reason, 'script-host-unavailable')
})

test('stagedPackageName: 形如 vllm-pet-<版本>.exe，且不得等于 vllm-pet.exe', () => {
  assert.equal(stagedPackageName('0.3.5', 'exe'), 'vllm-pet-0.3.5.exe')
  assert.equal(stagedPackageName('v0.3.5', 'exe'), 'vllm-pet-0.3.5.exe')
  assert.notEqual(stagedPackageName('0.3.5', 'exe').toLowerCase(), 'vllm-pet.exe')
  assert.equal(stagedPackageName('0.3.5', 'zip'), 'vllm-pet-0.3.5.zip')
})

test('versionFromPackageName: 从暂存文件名反解版本（重试安装用）', () => {
  assert.equal(versionFromPackageName('vllm-pet-0.3.5.exe'), '0.3.5')
  assert.equal(versionFromPackageName('vllm-pet.0.3.5.exe'), '0.3.5')
  assert.equal(versionFromPackageName('C:\\x\\vllm-pet-0.3.5.exe'), '0.3.5')
  assert.equal(versionFromPackageName('vllm-pet-0.3.5.zip'), '0.3.5')
  assert.equal(versionFromPackageName('weird-package.exe'), null)
  assert.equal(versionFromPackageName('vllm-pet.exe'), null)
  assert.equal(versionFromPackageName(null), null)
})

test('helperScriptName: 带进程号与时间戳，避免同名脚本被覆盖', () => {
  const name = helperScriptName(1234, new Date('2026-11-26T07:58:12.345Z'))
  assert.equal(name, 'apply-update-1234-20261126T075812.vbs')
  assert.notEqual(helperScriptName(1234, new Date('2026-11-26T07:58:13.000Z')), name)
})

test('URL 常量', () => {
  assert.match(releasesApiUrl(), /^https:\/\/api\.github\.com\/repos\/.+\/releases\/latest$/)
  assert.match(releasePageUrl(), /^https:\/\/github\.com\/.+\/releases\/latest$/)
})

test('磁盘预检：需要的余量 = 体积 ×2 + 200 MiB，未知用量不拦', () => {
  assert.equal(DISK_HEADROOM_BYTES, 200 * 1024 * 1024)
  const size = 191_447_026 // 线上 v0.3.4 Windows 安装包体积
  assert.equal(diskRequiredBytes(size), size * 2 + DISK_HEADROOM_BYTES)
  assert.equal(diskRequiredBytes(0), DISK_HEADROOM_BYTES)
  assert.equal(diskRequiredBytes(-1), DISK_HEADROOM_BYTES)

  assert.equal(hasEnoughDiskSpace(diskRequiredBytes(size), size), true)
  assert.equal(hasEnoughDiskSpace(diskRequiredBytes(size) - 1, size), false)
  assert.equal(hasEnoughDiskSpace(0, size), false)
  // 读不到磁盘信息（NaN/负数）时不能误拦
  assert.equal(hasEnoughDiskSpace(NaN, size), true)
  assert.equal(hasEnoughDiskSpace(-1, size), true)
})

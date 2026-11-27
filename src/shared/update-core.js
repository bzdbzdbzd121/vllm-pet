/**
 * update-core.js — 自我更新的纯逻辑（零依赖，浏览器/Node 通用，便于单测）
 *
 * 发布物命名约定（见 .github/workflows/release.yml）：
 *   vllm-pet-<ver>-arm64-mac.zip / vllm-pet-<ver>-mac.zip
 *   vllm-pet.Setup.<ver>.exe
 *   vllm-pet-<ver>[.arm64].AppImage / vllm-pet_<ver>_<arch>.deb
 */

export const UPDATE_REPO = 'bzdbzdbzd121/vllm-pet'

/** GitHub API：最新 Release（可用 VLLM_PET_UPDATE_API 覆盖做联调） */
export function releasesApiUrl(repo = UPDATE_REPO) {
  return `https://api.github.com/repos/${repo}/releases/latest`
}

/** Release 网页地址（手动下载兜底） */
export function releasePageUrl(repo = UPDATE_REPO) {
  return `https://github.com/${repo}/releases/latest`
}

/**
 * 解析版本号为 [major, minor, patch]。允许前导 v 与后缀（如 0.1.2-beta 只取前三段）。
 * @returns {[number, number, number]|null}
 */
export function parseVersion(v) {
  if (typeof v !== 'string') return null
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** latest 是否比 current 新（任一解析失败 → false） */
export function isNewerVersion(latest, current) {
  const a = parseVersion(latest)
  const b = parseVersion(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

/**
 * 从 GitHub Release JSON 提取更新信息。
 * @returns {{ version: string, tag: string, notes: string, pageUrl: string,
 *             assets: Array<{ name: string, url: string, size: number }> }|null}
 */
export function parseRelease(json) {
  if (!json || typeof json !== 'object') return null
  const tag = typeof json.tag_name === 'string' ? json.tag_name : ''
  const version = parseVersion(tag)?.join('.')
  if (!version) return null
  const assets = Array.isArray(json.assets)
    ? json.assets
        .filter((a) => a && typeof a.name === 'string' && typeof a.browser_download_url === 'string')
        .map((a) => ({ name: a.name, url: a.browser_download_url, size: Number(a.size) || 0 }))
    : []
  return {
    version,
    tag,
    notes: typeof json.body === 'string' ? json.body : '',
    pageUrl: typeof json.html_url === 'string' ? json.html_url : releasePageUrl(),
    assets
  }
}

/**
 * 按平台/架构从资产列表挑选下载包。
 * macOS 选自更新用的 zip；Windows 选 NSIS 安装包；Linux 选 AppImage。
 *
 * Windows 侧的三条约束（阶段 3 收紧）：
 *   1. **不得**回退到「任意 `.exe`」：便携版也是 `.exe`，兜底会把便携用户静默转成安装版；
 *   2. 显式排除便携版命名（`vllm-pet-<ver>.exe`、文件名含 portable）；
 *   3. 防御性架构过滤：名字里带架构标记时必须与本机架构一致（无标记 = 通用安装器，双方都能用）。
 *      当前发布形态是一个通用安装器，所以这条现在是 no-op，为将来拆架构做准备。
 * @returns {{ name: string, url: string, size: number }|null}
 */
export function pickAsset(assets, platform, arch) {
  if (!Array.isArray(assets)) return null
  const find = (pred) => assets.find((a) => a && typeof a.name === 'string' && pred(a.name)) || null
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? find((n) => n.endsWith('-arm64-mac.zip'))
      : find((n) => n.endsWith('-mac.zip') && !n.includes('arm64'))
  }
  if (platform === 'win32') {
    return find((n) => isWindowsInstallerName(n) && assetMatchesArch(n, arch))
  }
  if (platform === 'linux') {
    return arch === 'arm64'
      ? find((n) => n.endsWith('.AppImage') && n.includes('arm64'))
      : find((n) => n.endsWith('.AppImage') && !n.includes('arm64'))
  }
  return null
}

/**
 * 便携版文件名：`vllm-pet-0.3.5.exe` / `vllm-pet.0.3.5.exe`（无 Setup 字样）与含 portable 的名字。
 * 带 setup/install 字样的一律先当安装器（否则 `vllm-pet-0.3.5-setup.exe` 会被误判成便携版）。
 */
export function isPortableAssetName(name) {
  const n = String(name || '')
  if (/setup|install/i.test(n)) return false
  return /portable/i.test(n) || /^vllm-pet[-.]\d+\.\d+\.\d+.*\.exe$/i.test(n)
}

/** NSIS 安装器：`.exe` + Setup/Install 字样，且不是便携版命名 */
export function isWindowsInstallerName(name) {
  const n = String(name || '')
  return n.toLowerCase().endsWith('.exe') && /setup|install/i.test(n) && !isPortableAssetName(n)
}

/** 名字里明确写了架构时必须匹配（无标记视为通用包） */
function assetMatchesArch(name, arch) {
  const n = String(name || '').toLowerCase()
  const isArm64 = n.includes('arm64') || n.includes('aarch64')
  const isX64 = /(^|[^a-z])x64([^a-z]|$)/.test(n) || n.includes('amd64') || n.includes('x86_64')
  if (isArm64 && isX64) return false // 名字同时出现两种架构：当作无法判定，不选
  if (arch === 'arm64') return !isX64
  return !isArm64
}

/**
 * 生成"等旧进程退出 → 备份旧包 → 换入新包 → 去隔离 → 重启"的 POSIX sh 脚本。
 * 参数：$1=旧进程 PID  $2=目标路径  $3=新文件路径  $4=备份路径
 * 任何一步失败都保持现场可恢复（备份仍在）。
 * @param {{ relaunch?: 'open'|'direct' }} [opts]
 *   open   — macOS：xattr 去隔离 + open -n（用于 .app 包）
 *   direct — Linux：chmod +x 后直接执行（用于 AppImage）
 */
export function buildApplyScript({ relaunch = 'open' } = {}) {
  const relaunchLines =
    relaunch === 'direct'
      ? ['  chmod +x "$BUNDLE" 2>/dev/null', '  "$BUNDLE" &']
      : ['  xattr -dr com.apple.quarantine "$BUNDLE" 2>/dev/null', '  open -n "$BUNDLE"']
  return [
    '#!/bin/sh',
    'PID="$1"; BUNDLE="$2"; NEW_APP="$3"; BACKUP="$4"',
    '# 等旧进程完全退出',
    'while kill -0 "$PID" 2>/dev/null; do sleep 0.2; done',
    'sleep 1',
    'mv "$BUNDLE" "$BACKUP" || exit 1',
    'if mv "$NEW_APP" "$BUNDLE"; then',
    ...relaunchLines,
    'else',
    '  mv "$BACKUP" "$BUNDLE" # 换入失败则回滚',
    '  rm -f "$NEW_APP" # 半残的新包不能留着，否则下次会被当可用更新',
    'fi',
    'exit 0',
    ''
  ].join('\n')
}

/**
 * 暂存安装包的固定命名：vllm-pet-<版本>.<ext>。
 * 硬约束：绝不能等于 `vllm-pet.exe` —— 安装器的进程检查在「安装器自身映像名
 * 等于 APP_EXECUTABLE_FILENAME」时整段跳过，会让「等旧进程退出」失效。
 */
export function stagedPackageName(version, ext) {
  const v = parseVersion(version)?.join('.') || String(version || '').replace(/^v/i, '')
  return `vllm-pet-${v}.${ext}`
}

/** 从暂存文件名反解版本号（`vllm-pet-0.3.5.exe` → `0.3.5`），供「重试安装」不依赖 pending */
export function versionFromPackageName(name) {
  // 不锚定行首：容忍传入完整路径（dev/日志里更常见）
  const m = /vllm-pet[-.](\d+\.\d+\.\d+)/i.exec(String(name || ''))
  return m ? m[1] : null
}

/** `20261126T075812` —— 便于人读、排序、无非法文件名字符 */
export function timestampTag(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '')
}

/** 助手脚本文件名：带进程号与时间戳，避免「旧脚本还在跑、新一次更新覆盖同名文件」 */
export function helperScriptName(pid, date = new Date()) {
  return `apply-update-${pid}-${timestampTag(date)}.vbs`
}

/** 探针脚本文件名（每次更新一个新的，便于对照日志） */
export function probeScriptName(date = new Date()) {
  return `probe-${timestampTag(date)}.vbs`
}

/** 系统 wscript.exe 路径（图形界面子系统程序，结构上不产生命令窗口） */
export function wscriptPath(systemRoot = 'C:\\Windows') {
  return `${String(systemRoot).replace(/[\\/]+$/, '')}\\System32\\wscript.exe`
}

/** 安装包所需磁盘余量：下载体积 ×2 + 200 MiB（下载期与安装期并存） */
export const DISK_HEADROOM_BYTES = 200 * 1024 * 1024

export function diskRequiredBytes(expectedBytes) {
  const size = Math.max(0, Number(expectedBytes) || 0)
  return Math.ceil(size * 2 + DISK_HEADROOM_BYTES)
}

/** 可用空间是否够装下这次更新（纯函数，便于单测） */
export function hasEnoughDiskSpace(availableBytes, expectedBytes) {
  const available = Number(availableBytes)
  if (!Number.isFinite(available) || available < 0) return true // 读不到就当够，不误拦
  return available >= diskRequiredBytes(expectedBytes)
}

/** WMI 拼委字串（用 String.raw，避免反斜杠被当成转义符） */
const WMI_MONIKER = String.raw`winmgmts:\\.\root\cimv2`

/**
 * Windows 更新助手（VBS）：等旧进程退出 → 跑安装器 → **无条件拉起** → 写结果。
 *
 * 设计约束（每条都可被单测逐字断言）：
 *   1. 正文纯 ASCII，脚本长度固定；进程号/路径/上限全部走命令行参数（规避中文路径按 OEM 代码页读取的乱码问题）；
 *   2. 等退出用 WMI 查进程号 + 映像名双判（进程号被复用时不会永久卡住），500 ms 一次，无忙等；
 *   3. 安装器退出码只写日志与结果文件，**不参与任何判断**；
 *   4. 安装器结束后无论成功/非 0/超时，只要目标 exe 存在就尝试拉起一次 —— 这是「装完一定回得来」的唯一保证；
 *   5. 任何分支都要么写结果、要么写日志，不允许静默退出。
 *
 * @param {{ waitMaxSec?: number, installMaxSec?: number }} [opts] 只影响默认常量，正文不含上限数值
 * @returns {string} CRLF 换行的 VBScript 源码
 */
export function buildWindowsHelperScript({ waitMaxSec = 60, installMaxSec = 600 } = {}) {
  // 两个上限通过命令行参数（最后一个/倒数第二个）传给脚本，正文因此与取值无关；
  // 这里保留形参只为固定生成器契约（调用方与测试都不需要关心取值）。
  const limits = [waitMaxSec, installMaxSec]
  if (!limits.every((n) => Number.isFinite(Number(n)) && Number(n) >= 1)) {
    throw new Error('buildWindowsHelperScript: 看门狗上限必须是正数（单位秒）')
  }
  return [
    "' vllm-pet update helper (generated; do not edit)",
    "' Waits for the old process, runs the installer, then ALWAYS tries to start the app again.",
    "' Every path and number comes from the command line; this body is ASCII constant text.",
    'Option Explicit',
    'On Error Resume Next',
    '',
    'Dim argPid, argSetup, argTarget, argLog, argResult, argWait, argInstall',
    'argPid = WScript.Arguments(0)',
    'argSetup = WScript.Arguments(1)',
    'argTarget = WScript.Arguments(2)',
    'argLog = WScript.Arguments(3)',
    'argResult = WScript.Arguments(4)',
    'argWait = WScript.Arguments(5)',
    'argInstall = WScript.Arguments(6)',
    '',
    'Dim gLogPath, gResultPath, gTargetPath, gImageName, gFso, gShell',
    'gLogPath = argLog',
    'gResultPath = argResult',
    'gTargetPath = argTarget',
    'Set gFso = CreateObject("Scripting.FileSystemObject")',
    'Set gShell = CreateObject("WScript.Shell")',
    'gImageName = gFso.GetFileName(gTargetPath)',
    '',
    'LogLine "start pid=" & argPid',
    '',
    'Dim appPid, waitState, waitMaxSec, installMaxSec',
    'appPid = CLng(argPid)',
    'waitMaxSec = CLng(argWait)',
    'installMaxSec = CLng(argInstall)',
    'If waitMaxSec < 1 Then waitMaxSec = 1',
    'If installMaxSec < 1 Then installMaxSec = 1',
    '',
    "' Step 1: wait for the old app to exit (process id AND image name).",
    "' waitState: 'gone' = observed absent; 'running' = confirmed still running;",
    "'            'unknown' = could not observe (WMI missing / every query failed).",
    'waitState = WaitProcessExit(appPid, waitMaxSec)',
    'LogLine "wait done state=" & waitState',
    'If waitState = "running" Then',
    '  LogLine "E_HELPER_APP_STILL_RUNNING waitedSec=" & waitMaxSec',
    '  WriteResult "app-still-running", "null", "skipped"',
    '  WScript.Quit 2',
    'End If',
    'If waitState = "unknown" Then',
    "  ' Cannot confirm the old process is gone: let the installer handle it (it kills/waits)",
    "  ' and still try to start the app again afterwards; the single-instance lock dedupes.",
    '  LogLine "E_HELPER_WMI_UNAVAILABLE proceeding=install"',
    'End If',
    'LogLine "app exited"',
    '',
    "' Step 2: run the installer and record what happened (no branching on the code).",
    'Dim rc, timedOut',
    'rc = "null"',
    'timedOut = False',
    'RunInstaller argSetup, installMaxSec, rc, timedOut',
    'If timedOut Then',
    '  LogLine "E_INSTALL_TIMEOUT limitSec=" & installMaxSec',
    'Else',
    '  LogLine "installer exit=" & rc',
    'End If',
    '',
    "' Step 3: relaunch regardless of the installer exit code and regardless of the watchdog.",
    "' This is the only guarantee that the user gets the app back after a failed install.",
    'Dim relaunched',
    'relaunched = "skipped"',
    'If gFso.FileExists(gTargetPath) Then',
    '  If RunTarget(gTargetPath) Then',
    '    relaunched = "ok"',
    '    LogLine "relaunch ok"',
    '  Else',
    '    relaunched = "fail"',
    '    LogLine "E_RELAUNCH_FAIL"',
    '  End If',
    'Else',
    '  LogLine "relaunch skipped (target missing)"',
    'End If',
    '',
    "' Step 4: write the observation-only result file, then leave.",
    'Dim helperState',
    'helperState = "ok"',
    'If timedOut Then helperState = "install-timeout"',
    'WriteResult helperState, rc, relaunched',
    'LogLine "done helper=" & helperState & " relaunch=" & relaunched',
    'WScript.Quit 0',
    '',
    "' ---------- helpers ----------",
    '',
    'Sub LogLine(msg)',
    '  On Error Resume Next',
    '  Dim f',
    '  Set f = gFso.OpenTextFile(gLogPath, 8, True, 0)',
    '  If Err.Number <> 0 Then',
    '    Err.Clear',
    '    Exit Sub',
    '  End If',
    '  f.WriteLine IsoUtc() & " [helper] " & msg',
    '  f.Close',
    '  Err.Clear',
    'End Sub',
    '',
    "' Write the observation-only result file (ASCII JSON, no success/failure verdict).",
    'Sub WriteResult(stateName, installerExit, relaunchState)',
    '  On Error Resume Next',
    '  Dim f, line',
    '  line = "{""helper"":""" & stateName & """,""installerExit"":" & installerExit & ",""relaunch"":""" & relaunchState & """,""at"":""" & IsoUtc() & """}"',
    '  Set f = gFso.CreateTextFile(gResultPath, True, False)',
    '  If Err.Number <> 0 Then',
    '    LogLine "E_RESULT_WRITE"',
    '    Err.Clear',
    '    Exit Sub',
    '  End If',
    '  f.WriteLine line',
    '  f.Close',
    '  If Err.Number <> 0 Then',
    '    LogLine "E_RESULT_WRITE"',
    '    Err.Clear',
    '  End If',
    'End Sub',
    '',
    "' Wait for the old process. Returns one of:",
    "'   \"gone\"    - it was observed absent (safe to install)",
    "'   \"running\" - a query succeeded and it is still there at the end of the watchdog",
    "'   \"unknown\" - it could never be observed (WMI missing / every query failed)",
    "' Safety rule: only \"gone\" means 'exited'. 'unknown' must not be reported as running.",
    "' WMI object properties only: no localized text parsing, no shell tools.",
    'Function WaitProcessExit(procId, maxSec)',
    '  On Error Resume Next',
    '  Dim wmi, col, p, i, alive, tries, queryOk, observed, failed',
    '  WaitProcessExit = "unknown"',
    `  Set wmi = GetObject("${WMI_MONIKER}")`,
    '  If Err.Number <> 0 Then',
    "    Err.Clear",
    '    LogLine "E_HELPER_WMI_UNAVAILABLE"',
    '    Exit Function',
    '  End If',
    '  If wmi Is Nothing Then',
    '    LogLine "E_HELPER_WMI_UNAVAILABLE"',
    '    Exit Function',
    '  End If',
    '  Err.Clear',
    '  tries = maxSec * 2',
    '  If tries < 1 Then tries = 1',
    '  observed = 0',
    '  failed = 0',
    '  For i = 1 To tries',
    '    alive = False',
    '    queryOk = True',
    '    Set col = Nothing',
    '    Err.Clear',
    '    Set col = wmi.ExecQuery("SELECT Name FROM Win32_Process WHERE ProcessId=" & procId)',
    '    If Err.Number <> 0 Then',
    '      Err.Clear',
    '      queryOk = False',
    '    ElseIf col Is Nothing Then',
    '      queryOk = False',
    '    End If',
    '    If queryOk Then',
    '      observed = observed + 1',
    '      For Each p In col',
    '        If LCase(p.Name) = LCase(gImageName) Then alive = True',
    '      Next',
    '      Err.Clear',
    '      If Not alive Then',
    '        WaitProcessExit = "gone"',
    '        Exit Function',
    '      End If',
    '    Else',
    '      failed = failed + 1',
    '    End If',
    '    Err.Clear',
    '    WScript.Sleep 500',
    '  Next',
    '  If observed > 0 Then',
    '    WaitProcessExit = "running"',
    '  Else',
    '    LogLine "E_HELPER_WMI_QUERY_FAIL count=" & failed',
    '    WaitProcessExit = "unknown"',
    '  End If',
    'End Function',
    '',
    "' Run the silent installer and wait for it, bounded by the install watchdog.",
    "' The exit code is returned by reference for logging only.",
    'Sub RunInstaller(setupPath, maxSec, ByRef rcOut, ByRef timedOutOut)',
    '  On Error Resume Next',
    '  Dim exeCmd, ex, elapsed, junk',
    '  timedOutOut = False',
    '  rcOut = "null"',
    '  exeCmd = """" & setupPath & """ /S --updated --force-run"',
    '  Set ex = gShell.Exec(exeCmd)',
    '  If Err.Number <> 0 Then',
    '    Err.Clear',
    '    LogLine "E_INSTALLER_START_FAIL"',
    '    Exit Sub',
    '  End If',
    '  If ex Is Nothing Then',
    '    LogLine "E_INSTALLER_START_FAIL"',
    '    Exit Sub',
    '  End If',
    '  elapsed = 0',
    '  Do While ex.Status = 0',
    '    If elapsed >= maxSec * 1000 Then',
    '      timedOutOut = True',
    '      ex.Terminate',
    '      Err.Clear',
    '      Exit Do',
    '    End If',
    '    WScript.Sleep 500',
    '    elapsed = elapsed + 500',
    '  Loop',
    '  If Not timedOutOut Then',
    '    rcOut = CStr(ex.ExitCode)',
    "    ' Drain the pipes so a chatty installer can never block on a full buffer.",
    '    junk = ex.StdOut.ReadAll()',
    '    junk = ex.StdErr.ReadAll()',
    '  End If',
    '  Err.Clear',
    'End Sub',
    '',
    "' Start the app again (hidden host, no wait). Returns True when the call succeeded.",
    'Function RunTarget(targetPath)',
    '  On Error Resume Next',
    '  RunTarget = False',
    '  gShell.Run """" & targetPath & """", 1, False',
    '  If Err.Number <> 0 Then',
    '    Err.Clear',
    '    Exit Function',
    '  End If',
    '  RunTarget = True',
    'End Function',
    '',
    "' UTC timestamp for the log and the result file (ASCII only).",
    'Function IsoUtc()',
    '  On Error Resume Next',
    '  Dim d, swdtm, u',
    '  d = Now',
    '  IsoUtc = FmtDateTime(d)',
    '  Set swdtm = CreateObject("WbemScripting.SWbemDateTime")',
    '  If Err.Number = 0 Then',
    '    If Not (swdtm Is Nothing) Then',
    '      swdtm.SetVarDate d, True',
    '      If Err.Number = 0 Then',
    '        u = swdtm.GetVarDate(False)',
    '        If Err.Number = 0 Then IsoUtc = FmtDateTime(u)',
    '      End If',
    '    End If',
    '  End If',
    '  Err.Clear',
    'End Function',
    '',
    'Function FmtDateTime(v)',
    '  FmtDateTime = Year(v) & "-" & Pad2(Month(v)) & "-" & Pad2(Day(v)) & "T" & Pad2(Hour(v)) & ":" & Pad2(Minute(v)) & ":" & Pad2(Second(v)) & "Z"',
    'End Function',
    '',
    'Function Pad2(v)',
    '  If v < 10 Then',
    '    Pad2 = "0" & v',
    '  Else',
    '    Pad2 = CStr(v)',
    '  End If',
    'End Function',
    ''
  ].join('\r\n')
}

/**
 * 宿主可用性探针（2 秒内写一个 token 文件即算通过）。
 * 为什么不用「查注册表策略键」：企业策略、安全软件拦截、脚本关联被改
 * 都不会稳定体现在单一注册表值上，只有「真的跑一次并留下痕迹」才算数。
 * @returns {string}
 */
export function buildProbeScript() {
  return [
    "' vllm-pet script host probe (generated; do not edit)",
    "' Writes a token file when the script host can actually run.",
    'Option Explicit',
    'On Error Resume Next',
    'Dim argToken, gFso, f',
    'argToken = WScript.Arguments(0)',
    'Set gFso = CreateObject("Scripting.FileSystemObject")',
    'Set f = gFso.CreateTextFile(argToken, True, False)',
    'If Err.Number <> 0 Then WScript.Quit 1',
    'f.WriteLine "ok"',
    'f.Close',
    'If Err.Number <> 0 Then WScript.Quit 1',
    'WScript.Quit 0',
    ''
  ].join('\r\n')
}

/**
 * 宿主选择（纯函数）：探针通过走 wscript 主路，否则降级为「退出前直接拉安装器」。
 * 降级路径的代价见方案 §3.2.7：拿不到退出码、没有安装看门狗、安装失败时应用不会自动回来。
 * @param {{ platform?: string, probeOk?: boolean }} [opts]
 * @returns {{ host: 'wscript'|'direct', degraded: boolean, reason: string|null }}
 */
export function resolveHelperHost({ platform = 'win32', probeOk = false } = {}) {
  if (platform !== 'win32') return { host: 'direct', degraded: true, reason: 'not-windows' }
  return probeOk
    ? { host: 'wscript', degraded: false, reason: null }
    : { host: 'direct', degraded: true, reason: 'script-host-unavailable' }
}

/**
 * 启动计划（纯函数，不 spawn）：算出「用哪个宿主、按什么顺序传哪些参数」，便于单测。
 * 参数由 spawn 直接传数组，绕开 shell 引号问题；路径含空格/中文交给 libuv 转义。
 *
 * @param {{ host?: 'wscript'|'direct', systemRoot?: string, scriptPath?: string|null,
 *           pid?: number, setupPath?: string, targetExe?: string, logPath?: string|null,
 *           resultPath?: string|null, waitMaxSec?: number, installMaxSec?: number }} [opts]
 * @returns {{ host: string, cmd: string, args: string[], options: object, expectResultPath: string|null }}
 */
export function spawnPlanFor({
  host = 'wscript',
  systemRoot = 'C:\\Windows',
  scriptPath = null,
  pid = 0,
  setupPath,
  targetExe = '',
  logPath = null,
  resultPath = null,
  waitMaxSec = 60,
  installMaxSec = 600
} = {}) {
  if (!setupPath) throw new Error('spawnPlanFor: setupPath 必填')
  const options = { detached: true, stdio: 'ignore', windowsHide: true }
  if (host === 'wscript') {
    if (!scriptPath) throw new Error('spawnPlanFor: wscript 计划需要 scriptPath')
    return {
      host,
      cmd: wscriptPath(systemRoot),
      args: [
        '//B',
        '//NoLogo',
        scriptPath,
        String(pid),
        setupPath,
        String(targetExe ?? ''),
        String(logPath ?? ''),
        String(resultPath ?? ''),
        String(waitMaxSec),
        String(installMaxSec)
      ],
      options,
      expectResultPath: resultPath
    }
  }
  // 降级：退出前自己拉安装器，由安装器负责等待/结束旧进程并在成功时拉起新版本
  return {
    host: 'direct',
    cmd: setupPath,
    args: ['/S', '--updated', '--force-run'],
    options,
    expectResultPath: null
  }
}

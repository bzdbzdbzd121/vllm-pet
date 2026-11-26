/**
 * update-recovery.js — 安装阶段的判定纯函数（方案 §3.4.1，唯一权威）
 *
 * 为什么成败只看版本：这个辅助式安装器在成功路径上不把退出码置 0，
 * 失败/取消路径是裸 Quit（不赋码）。所以「退出码 0 = 成功、非 0 = 失败」两种写法都会误判。
 * 唯一可信事实是「跑起来的进程自己报的版本」（app.getVersion()）与 pending.json 的期望版本比对。
 *
 * 退出码只用于回答「为什么不生效」（例如 0x666666 = 提权被拒），永远不参与成败判定。
 */
import { parseVersion } from './update-core.js'
import { E } from './update-errors.js'

/** NSIS 辅助式安装器在用户拒绝提权时写入的专属退出码（0x666666） */
export const ELEVATION_DENIED_EXIT = 0x666666

/**
 * @typedef {{ outcome: 'none'|'staged'|'ok'|'not-applied'|'timeout'|'elevation-denied'|'helper-crash',
 *             code: string|null, detail: string|null }} RecoveryDecision
 */

/**
 * @param {{ pending?: object|null, actualVersion?: string|null, result?: object|null }} input
 *   pending       update/pending.json 的内容（应用写，助手只读）
 *   actualVersion 本次启动的 app.getVersion()
 *   result        update/result.json 的内容（助手写的观察值，可能不存在）
 * @returns {RecoveryDecision}
 */
export function decideRecovery({ pending = null, actualVersion = null, result = null } = {}) {
  // 没有凭据 = 上次没有暂存过更新，什么都不用做
  if (!pending || typeof pending !== 'object' || !pending.version) {
    return { outcome: 'none', code: null, detail: null }
  }

  const cmp = compareVersions(actualVersion, pending.version)
  // 版本相等或更高 = 安装已生效（更高还覆盖了「用户手动装了更新的版本」）
  if (cmp !== null && cmp >= 0) {
    return { outcome: 'ok', code: null, detail: `version=${actualVersion} expected=${pending.version}` }
  }

  const expected = pending.version
  const versionText = `actual=${fmt(actualVersion)} expected=${expected}`

  // 有凭据但从未提交（用户选了「退出时安装」却一直没退出、或被强制结束）→
  // 这不是失败：助手根本没跑过，下次退出时照常安装
  if (!pending.committedAt) {
    return {
      outcome: 'staged',
      code: null,
      detail: `${versionText} committedAt=missing（本次尚未提交安装）`
    }
  }

  // 结果文件缺失/损坏：助手没跑到写结果这一步（被强杀、被杀软拦、脚本宿主被禁）
  if (!result || typeof result !== 'object') {
    return {
      outcome: 'helper-crash',
      code: E.HELPER_CRASH,
      detail: `${versionText} result=missing`
    }
  }

  // 安装看门狗超时（助手记录的观察值）
  if (result.helper === 'install-timeout') {
    return {
      outcome: 'timeout',
      code: E.INSTALL_TIMEOUT,
      detail: `${versionText} helper=install-timeout`
    }
  }

  // 助手退出时应用还在跑 → 它按约定没有尝试安装，用户没有失去应用
  if (result.helper === 'app-still-running') {
    return {
      outcome: 'not-applied',
      code: E.INSTALL_NOT_APPLIED,
      detail: `${versionText} 助手退出时应用仍在运行（本次未安装）`
    }
  }

  const exit = result.installerExit
  // 提权被拒：退出码只在这里用来「解释原因」，不代表失败模式之外的任何判断
  if (Number(exit) === ELEVATION_DENIED_EXIT) {
    return {
      outcome: 'elevation-denied',
      code: E.INSTALL_ELEVATION_DENIED,
      detail: `${versionText} 安装器退出码 ${ELEVATION_DENIED_EXIT}（0x666666，仅诊断）`
    }
  }

  // 其余一律「安装未生效」：包括退出码 0 —— 这正是最容易误判成成功的那种情况
  return {
    outcome: 'not-applied',
    code: E.INSTALL_NOT_APPLIED,
    detail: `${versionText} 安装器退出码 ${fmt(exit)}（仅诊断） relaunch=${fmt(result.relaunch)}`
  }
}

/** 比较两个版本号：>0 表示 a 更高，0 相等，<0 更低；无法解析返回 null */
function compareVersions(a, b) {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va || !vb) return null
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i]
  }
  return 0
}

function fmt(v) {
  return v === null || v === undefined || v === '' ? 'unknown' : String(v)
}

/**
 * update-state.js — 更新流程的显式状态机（纯函数，不依赖 Electron）
 *
 * 目的（方案 §3.1）：界面、托盘、日志、取消判定共用同一个状态源。
 * 现在托盘与设置面板各说各话，本身就是「看不懂在干什么」的来源之一。
 *
 * 状态图（── 事件 ──>）：
 *   idle ──CHECK_START──> checking ──CHECK_FOUND──> prompting ──DOWNLOAD_START──> downloading
 *        ──DOWNLOAD_DONE──> verifying ──STAGE_START──> staging ──STAGE_DONE──> staged
 *        ──COMMIT_START──> committing（助手已启动、应用退出中）
 *   任意进行中 ──FAIL──> failed；downloading ──CANCEL──> cancelled；failed/cancelled ──RESET──> idle
 */

export const PHASE = Object.freeze({
  IDLE: 'idle',
  CHECKING: 'checking',
  PROMPTING: 'prompting',
  DOWNLOADING: 'downloading',
  VERIFYING: 'verifying',
  STAGING: 'staging',
  STAGED: 'staged',
  COMMITTING: 'committing',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
})

/** 阶段 → 一句中文说明（托盘/面板/日志共用，避免三处各写一套文案） */
const PHASE_TEXT = {
  [PHASE.IDLE]: '空闲',
  [PHASE.CHECKING]: '正在检查更新',
  [PHASE.PROMPTING]: '等待确认',
  [PHASE.DOWNLOADING]: '正在下载',
  [PHASE.VERIFYING]: '正在校验安装包',
  [PHASE.STAGING]: '正在准备更新',
  [PHASE.STAGED]: '更新已就绪',
  [PHASE.COMMITTING]: '正在退出并安装',
  [PHASE.FAILED]: '更新失败',
  [PHASE.CANCELLED]: '已取消下载'
}

export function phaseText(phase) {
  return PHASE_TEXT[phase] || PHASE_TEXT[PHASE.IDLE]
}

/**
 * 单一状态源的结构（方案 §7.B）。
 * received/total 只在 downloading 有意义；canCancel 由状态派生，不允许外部手写。
 */
export function createUpdateState(patch = {}) {
  return {
    phase: PHASE.IDLE,
    version: null,
    received: 0,
    total: 0,
    bps: 0,
    errorCode: null,
    canCancel: false,
    /** 已点「取消」但请求尚未真正停下来（界面显示「正在取消…」） */
    cancelling: false,
    logPath: null,
    ...patch
  }
}

/** 能否取消：本方案只覆盖下载阶段（安装阶段杀安装器有把应用弄坏的真实风险） */
export function canCancel(state) {
  return state?.phase === PHASE.DOWNLOADING
}

/**
 * 状态迁移（纯函数）。
 * 未定义的迁移一律原样返回：宁可不动，也不让状态跳到未描述的形态。
 */
export function statusAfter(state, event, payload = {}) {
  const cur = state || createUpdateState()
  const next = apply(cur, event, payload || {})
  // canCancel 是派生字段：每次迁移后重算；已点取消（cancelling）时不能再点第二次
  return { ...next, canCancel: canCancel(next) && !next.cancelling }
}

function apply(cur, event, p) {
  switch (event) {
    case 'CHECK_START':
      return { ...cur, phase: PHASE.CHECKING, version: null, errorCode: null, received: 0, total: 0 }
    case 'CHECK_FOUND':
      return { ...cur, phase: PHASE.PROMPTING, version: p.version ?? cur.version, errorCode: null }
    case 'CHECK_NONE':
      return { ...cur, phase: PHASE.IDLE, version: null, errorCode: null, received: 0, total: 0 }
    case 'PROMPT_DISMISS':
      return cur.phase === PHASE.PROMPTING ? { ...cur, phase: PHASE.IDLE } : cur
    case 'DOWNLOAD_START':
      return {
        ...cur,
        phase: PHASE.DOWNLOADING,
        version: p.version ?? cur.version,
        received: 0,
        total: 0,
        bps: 0,
        cancelling: false,
        errorCode: null
      }
    case 'DOWNLOAD_PROGRESS':
      return cur.phase === PHASE.DOWNLOADING
        ? {
            ...cur,
            received: Math.max(0, toNumber(p.received)),
            total: Math.max(0, toNumber(p.total)),
            bps: Math.max(0, toNumber(p.bps))
          }
        : cur
    case 'CANCEL_REQUESTED':
      // 只登记「正在取消」，真正的复位在请求被中止后（CANCEL）
      return canCancel(cur) ? { ...cur, cancelling: true, canCancel: false } : cur
    case 'DOWNLOAD_DONE':
      return cur.phase === PHASE.DOWNLOADING ? { ...cur, phase: PHASE.VERIFYING, cancelling: false } : cur
    case 'STAGE_START':
      return { ...cur, phase: PHASE.STAGING }
    case 'STAGE_DONE':
      return cur.phase === PHASE.STAGING ? { ...cur, phase: PHASE.STAGED } : cur
    case 'RESTORE_STAGED':
      // 启动恢复：磁盘上已有就绪的更新（pending 未提交）→ 状态直接进 STAGED，托盘/面板才能说真话
      return {
        ...cur,
        phase: PHASE.STAGED,
        version: p.version ?? cur.version,
        received: 0,
        total: 0,
        errorCode: null
      }
    case 'COMMIT_START':
      return cur.phase === PHASE.STAGED ? { ...cur, phase: PHASE.COMMITTING } : cur
    case 'FAIL':
      return {
        ...cur,
        phase: PHASE.FAILED,
        errorCode: p.errorCode ?? null,
        version: p.version ?? cur.version,
        received: 0,
        total: 0,
        bps: 0,
        cancelling: false
      }
    case 'CANCEL':
      // 只有下载阶段能取消；就绪/安装阶段的取消请求必须被忽略（§1.4 边界）
      return canCancel(cur) || cur.cancelling
        ? { ...cur, phase: PHASE.CANCELLED, received: 0, total: 0, bps: 0, cancelling: false }
        : cur
    case 'RESET':
      return {
        ...cur,
        phase: PHASE.IDLE,
        version: null,
        errorCode: null,
        received: 0,
        total: 0,
        bps: 0,
        cancelling: false
      }
    default:
      return cur
  }
}

function toNumber(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * 托盘菜单项（状态驱动，取代旧的 progressText 旁路）。
 * @param {object} state
 * @param {(code: string) => { title?: string }|null} [describeError] 错误码 → 文案（避免本模块依赖错误表）
 * @returns {{ label: string, enabled: boolean, action: 'check'|'cancel'|'details'|'none' }}
 */
export function trayItemFor(state, describeError) {
  const st = state || createUpdateState()
  const v = st.version ? `v${st.version}` : ''
  switch (st.phase) {
    case PHASE.CHECKING:
      return { label: '正在检查更新…', enabled: false, action: 'none' }
    case PHASE.PROMPTING:
      return { label: `发现新版本 ${v}，请在弹窗中选择`, enabled: false, action: 'none' }
    case PHASE.DOWNLOADING: {
      const pct =
        st.total > 0 ? `（${Math.min(99, Math.round((st.received / st.total) * 100))}%）` : ''
      if (st.cancelling) return { label: '正在取消…', enabled: false, action: 'none' }
      // 阶段 2：下载期可点，点了就中止请求并清理临时文件
      return { label: `✖ 取消更新${pct}`, enabled: true, action: 'cancel' }
    }
    case PHASE.VERIFYING:
      return { label: '正在校验安装包…', enabled: false, action: 'none' }
    case PHASE.STAGING:
      return { label: '正在准备更新…', enabled: false, action: 'none' }
    case PHASE.STAGED:
      return { label: `⏳ 更新已就绪 ${v} · 退出时安装`, enabled: false, action: 'none' }
    case PHASE.COMMITTING:
      return { label: '正在退出并安装…', enabled: false, action: 'none' }
    case PHASE.CANCELLED:
      return { label: '已取消下载', enabled: true, action: 'check' }
    case PHASE.FAILED: {
      const title = describeError ? describeError(st.errorCode)?.title : null
      const reason = title || st.errorCode || '未知原因'
      return { label: `⚠ 更新失败：${reason} · 查看详情`, enabled: true, action: 'details' }
    }
    default:
      return { label: '🔄 检查更新', enabled: true, action: 'check' }
  }
}

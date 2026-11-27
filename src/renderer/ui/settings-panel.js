/**
 * settings-panel.js — 设置面板（独立设置窗口 / 预览页内嵌 共用）
 *
 * 可配置：服务连接、状态切换条件（各档并发/KV 阈值）、动画映射（每档用哪个动画）、
 * 皮肤、体型缩放、状态文本（显隐 / 字号 / KV cache 百分比）、窗口置顶/穿透、
 * 悬停淡化（开关 + 悬停时不透明度）。
 */
import { listAvailableSkins } from '../skins/skin-loader.js'
import { normalizeHoverFade } from '../../shared/hover-fade.js'
import { PHASE, phaseText } from '../../shared/update-state.js'

/** 面板回填：把 hoverFade 归一化成表单初值（勾选状态 + 0–100 整数百分比） */
export function hoverFadeFormState(config) {
  const { enabled, opacity } = normalizeHoverFade(config?.hoverFade)
  return { enabled, pct: Math.round(opacity * 100) }
}

/**
 * 面板保存：把表单值解析回配置。
 * 为什么不用面板里的 num()：它把 ≤0 一律当非法回退，会把「0% = 悬停时完全透明」静默改成默认值。
 * 这里的回退基准是**当前配置**归一化后的不透明度，空白/非法输入不会把用户已调好的值改回 40%。
 * @param {{ enabled: unknown, opacityRaw: unknown }} form
 * @param {object} config 当前配置（仅用作回退基准）
 */
export function hoverFadeFromForm({ enabled, opacityRaw }, config) {
  const raw = typeof opacityRaw === 'string' ? opacityRaw.trim() : opacityRaw
  const pct = raw === '' || raw === null || raw === undefined ? NaN : Number(raw)
  const fallback = normalizeHoverFade(config?.hoverFade).opacity
  const opacity = Number.isFinite(pct) ? Math.min(1, Math.max(0, pct / 100)) : fallback
  return { enabled: enabled === true, opacity }
}

const ANIMATION_OPTIONS = [
  { value: 'busy-1', label: '💨 轻快（天线脉冲）' },
  { value: 'busy-2', label: '💦 中速（汗滴 + 蒸汽）' },
  { value: 'busy-3', label: '🔥 狂热（抖动 + 全特效）' }
]

const BACKEND_OPTIONS = [
  { value: 'auto', label: '自动识别（vLLM / SGLang 指标名自动区分）' },
  { value: 'vllm', label: 'vLLM（vllm:* 指标）' },
  { value: 'sglang', label: 'SGLang（sglang:* 指标 + /v1/loads 兜底）' }
]

export class SettingsPanel {
  /**
   * @param {{
   *   provider: { getConfig(): Promise<object>, saveConfig(p: object): Promise<object> },
   *   bridge?: object|null,        // window.vllmPet（浏览器预览时为 null）
   *   pageMode?: boolean,          // true = 独立设置窗口/内嵌页（保存后走 onClose 关闭）
   *   onSaved?: (config: object) => void,
   *   onClose?: () => void
   * }} opts
   */
  constructor({ provider, bridge = null, pageMode = false, onSaved, onClose }) {
    this.provider = provider
    this.bridge = bridge
    this.pageMode = pageMode
    this.onSaved = onSaved || (() => {})
    this.onClose = onClose || (() => {})
    this.el = null
    /** 更新状态订阅的解绑函数（面板关闭时调用） */
    this._offUpdate = null
  }

  get isOpen() {
    return !!this.el
  }

  async open(anchorEl) {
    if (this.el) return
    const config = await this.provider.getConfig()
    const skins = await listAvailableSkins(this.bridge)
    const t = config.thresholds || {}
    const sm = config.stateMap || {}

    const animSelect = (name, current) => `
      <select name="${name}">
        ${ANIMATION_OPTIONS.map((o) => `<option value="${o.value}" ${o.value === current ? 'selected' : ''}>${o.label}</option>`).join('')}
      </select>`

    const hf = hoverFadeFormState(config)

    const el = document.createElement('div')
    el.className = 'pet-settings'
    el.innerHTML = `
      <h3>⚙️ 小V 设置</h3>

      <div class="section">🔌 服务连接</div>
      <label>推理服务地址</label>
      <input type="text" name="apiBase" placeholder="http://127.0.0.1:8000（vLLM）/ :30000（SGLang）" value="${esc(config.apiBase)}">
      <label>推理引擎<span class="section-note">指标名带 vllm:/sglang: 前缀，本来就是自动识别的</span></label>
      <select name="backend">
        ${BACKEND_OPTIONS.map((o) => `<option value="${o.value}" ${(config.backend || 'auto') === o.value ? 'selected' : ''}>${o.label}</option>`).join('')}
      </select>
      <label>API Key（可选）</label>
      <input type="password" name="apiKey" placeholder="留空则不携带鉴权头" value="${esc(config.apiKey)}">
      <label>轮询间隔 (ms)</label>
      <input type="number" name="pollIntervalMs" min="500" max="60000" step="100" value="${config.pollIntervalMs}">

      <div class="section">📊 状态切换条件<span class="section-note">并发 = 推理中 + 排队请求数</span></div>
      <div class="row">
        <div><label>轻载：并发 ≥</label><input type="number" name="tLight" min="1" value="${t.light ?? 1}"></div>
        <div><label>中载：并发 ≥</label><input type="number" name="tMedium" min="1" value="${t.medium ?? 4}"></div>
      </div>
      <div class="row">
        <div><label>重载：并发 ≥</label><input type="number" name="tHeavy" min="1" value="${t.heavy ?? 16}"></div>
        <div><label>或 KV cache ≥</label><input type="number" name="tCache" min="0.1" max="1" step="0.05" value="${t.cacheHeavy ?? 0.85}"></div>
      </div>

      <div class="section">🎬 动画映射<span class="section-note">每个负载档位播放哪种动画</span></div>
      <label>轻载时</label>
      ${animSelect('animLight', sm.light ?? 'busy-1')}
      <label>中载时</label>
      ${animSelect('animMedium', sm.medium ?? 'busy-2')}
      <label>重载时</label>
      ${animSelect('animHeavy', sm.heavy ?? 'busy-3')}

      <div class="section">🎨 外观与窗口</div>
      <div class="row">
        <div>
          <label>皮肤</label>
          <select name="skin">
            ${skins.map((s) => `<option value="${esc(s.name)}" ${s.name === config.skin ? 'selected' : ''}>${esc(s.displayName)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label>体型缩放</label>
          <input type="number" name="scale" min="0.6" max="2" step="0.1" value="${config.window?.scale ?? 1}">
        </div>
      </div>
      <div class="check"><input type="checkbox" name="showStatus" ${config.showStatus !== false ? 'checked' : ''}><span>显示状态文本（宠物下方的气泡）</span></div>
      <div class="check"><input type="checkbox" name="showKvCache" ${config.showKvCache !== false ? 'checked' : ''}><span>显示 KV cache 百分比（状态文本里的“KV 73%”）</span></div>
      <div class="row">
        <div><label>状态文字大小 (px)<span class="section-note">不随体型缩放变化</span></label><input type="number" name="statusFontSize" min="9" max="24" step="1" value="${config.statusFontSize ?? 11}"></div>
      </div>
      <div class="check"><input type="checkbox" name="alwaysOnTop" ${config.window?.alwaysOnTop !== false ? 'checked' : ''}><span>窗口置顶</span></div>
      <div class="check"><input type="checkbox" name="allWorkspaces" ${config.window?.allWorkspaces !== false ? 'checked' : ''}><span>在所有桌面显示（macOS 切换桌面空间时宠物不消失）</span></div>
      <div class="check"><input type="checkbox" name="clickThrough" ${config.window?.clickThrough ? 'checked' : ''}><span>鼠标穿透（托盘菜单可恢复）</span></div>
      <div class="check"><input type="checkbox" name="hoverFadeEnabled" ${hf.enabled ? 'checked' : ''}><span>鼠标悬停在宠物上时变透明</span></div>
      <div class="row">
        <div>
          <label>悬停时不透明度<span class="section-note" id="hoverFadePct">${hf.pct}%</span></label>
          <input type="range" name="hoverFadeOpacity" min="0" max="100" step="5" value="${hf.pct}">
        </div>
      </div>
      <div class="hint">数值越小越透明；0% = 悬停时完全看不见，移开鼠标即恢复。命中区 = 宠物窗口内的矩形（浏览器预览页为宠物卡片）：宠物、地面阴影与下方状态文字一起淡化；矩形外的空白不触发。悬停判定：未开穿透时用窗口自身的指针事件；Windows/macOS 开穿透后走转发事件优先 + 主进程轮询兜底（尚未实机验收）；Linux 开穿透后不生效（X11 穿透有上游缺陷、Wayland 无全局光标）。</div>

      <div class="section">⬆️ 更新</div>
      <div class="check"><input type="checkbox" name="autoUpdate" ${config.update?.autoCheck !== false ? 'checked' : ''}><span>启动时自动检查更新</span></div>
      <button class="btn-update" type="button" ${this.bridge ? '' : 'disabled'}>检查更新</button>
      <div class="update-row" style="display:flex;gap:8px;margin-top:6px">
        <button class="btn-retry-install" type="button" hidden ${this.bridge ? '' : 'disabled'}>🔁 重试安装</button>
        <button class="btn-open-log" type="button" ${this.bridge ? '' : 'disabled'}>打开日志文件夹</button>
        <button class="btn-copy-diag" type="button" ${this.bridge ? '' : 'disabled'}>复制诊断信息</button>
      </div>
      <div class="update-feedback" data-update-feedback hidden style="margin-top:8px;color:#ffd479;font-size:12px;line-height:1.5;white-space:pre-line"></div>
      <div class="update-status" data-update-status hidden style="margin-top:8px;color:#9fc0c9;font-size:12px;line-height:1.5;white-space:pre-line"></div>
      ${this.bridge ? '' : '<div class="hint">浏览器预览模式不支持检查更新</div>'}

      <div class="actions">
        <button class="btn-close" type="button">关闭</button>
        <button class="btn-save" type="button">保存并连接</button>
      </div>
      <div class="hint">读取 /health 与 /metrics：vLLM 认 vllm:* 指标（含新旧 KV cache 名），SGLang 认 sglang:* 指标。SGLang 默认不暴露 /metrics，需启动加 --enable-metrics；没开时自动回退读 /v1/loads（SGLang ≥ 0.5.8），都读不到就只判断在线/离线。右键宠物可随时打开本面板。</div>
    `
    anchorEl.append(el)
    this.el = el

    el.querySelector('.btn-update')?.addEventListener('click', () => {
      const btn = el.querySelector('.btn-update')
      // 下载期这个按钮变成「取消更新」（唯一可取消的阶段）
      if (btn.dataset.mode === 'cancel') {
        btn.textContent = '正在取消…'
        btn.disabled = true
        Promise.resolve(this.bridge?.cancelUpdate?.()).finally(() => {
          btn.disabled = false
        })
        return
      }
      btn.textContent = '检查中…'
      btn.disabled = true
      Promise.resolve(this.bridge?.checkUpdate?.())
        .then((result) => {
          // check 的返回值至少带阶段；后续进度由 update:state 推送
          if (result && result.phase) this.renderUpdateState(result)
        })
        .finally(() => {
          btn.textContent = '检查更新'
          btn.disabled = false
        })
    })
    el.querySelector('.btn-open-log')?.addEventListener('click', () => {
      Promise.resolve(this.bridge?.openUpdateLog?.()).catch(() => {})
    })
    el.querySelector('.btn-copy-diag')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget
      const failure = await Promise.resolve(this.bridge?.getUpdateFailure?.()).catch(() => null)
      const text = failure?.diagnostics || this._diagFallback()
      const ok = await copyText(text)
      const label = btn.textContent
      btn.textContent = ok ? '已复制 ✓' : '复制失败'
      setTimeout(() => {
        btn.textContent = label
      }, 1200)
    })
    el.querySelector('.btn-retry-install')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget
      btn.disabled = true
      let res = null
      try {
        res = await Promise.resolve(this.bridge?.retryInstall?.())
      } catch {
        res = { ok: false, reason: 'ipc-failed' }
      }
      if (res?.ok) return // 成功时主进程会立刻退出安装，不需要再更新界面
      // 所有 reason 都有可见文案；不伪造错误码（错误码只由主进程给）
      this.showUpdateFeedback(retryReasonText(res?.reason))
      btn.disabled = false
    })
    // 更新状态订阅：本阶段只用于显示阶段与失败详情（含错误码与日志路径）
    this._offUpdate = this.bridge?.onUpdateState?.((state) => this.renderUpdateState(state))
    el.querySelector('.btn-close').addEventListener('click', () => this.close())
    // 拖动滑块时实时显示百分比（保存前就能看到数值）
    el.querySelector('[name="hoverFadeOpacity"]')?.addEventListener('input', (e) => {
      el.querySelector('#hoverFadePct').textContent = `${e.target.value}%`
    })
    el.querySelector('.btn-save').addEventListener('click', async () => {
      const get = (n) => el.querySelector(`[name="${n}"]`)
      const num = (n, fallback) => {
        const v = Number(get(n).value)
        return Number.isFinite(v) && v > 0 ? v : fallback
      }
      const patch = {
        apiBase: get('apiBase').value.trim(),
        apiKey: get('apiKey').value.trim(),
        backend: get('backend').value,
        pollIntervalMs: num('pollIntervalMs', 2000),
        skin: get('skin').value,
        showStatus: get('showStatus').checked,
        showKvCache: get('showKvCache').checked,
        statusFontSize: num('statusFontSize', 11),
        thresholds: {
          light: num('tLight', 1),
          medium: num('tMedium', 4),
          heavy: num('tHeavy', 16),
          cacheHeavy: num('tCache', 0.85)
        },
        stateMap: {
          light: get('animLight').value,
          medium: get('animMedium').value,
          heavy: get('animHeavy').value
        },
        window: {
          alwaysOnTop: get('alwaysOnTop').checked,
          allWorkspaces: get('allWorkspaces').checked,
          clickThrough: get('clickThrough').checked,
          scale: num('scale', 1)
        },
        hoverFade: hoverFadeFromForm({ enabled: get('hoverFadeEnabled').checked, opacityRaw: get('hoverFadeOpacity').value }, config),
        update: { autoCheck: get('autoUpdate').checked }
      }
      const saved = await this.provider.saveConfig(patch)
      this.onSaved(saved)
      const btn = el.querySelector('.btn-save')
      btn.textContent = '已保存 ✓'
      btn.disabled = true
      if (this.pageMode) {
        setTimeout(() => this.close(), 500)
      } else {
        this.close()
      }
    })
  }

  /**
   * 更新区：状态行（阶段/进度/错误码/日志）+ 按钮形态（检查 ↔ 取消）。
   * 数据只来自主进程的状态对象，面板自己不猜当前在干什么。
   */
  renderUpdateState(state) {
    if (!state || !state.phase) return
    this._lastState = state
    const el = this.el?.querySelector('[data-update-status]')
    const btn = this.el?.querySelector('.btn-update')
    // 「重试安装」：失败态才候选，是否真的显示**由主进程的 canRetryInstall() 决定**
    // （包在不在、版本够不够、有没有在忙碌——渲染层不重复实现这些判断）
    const retryBtn = this.el?.querySelector('.btn-retry-install')
    if (retryBtn) {
      retryBtn.hidden = true
      if (state.phase === PHASE.FAILED) {
        Promise.resolve(this.bridge?.getUpdateFailure?.())
          .then((failure) => {
            if (this._lastState !== state) return // 状态已变，丢弃过期结果
            retryBtn.hidden = failure?.canRetryInstall !== true
          })
          .catch(() => {})
      }
    }
    this._clearFeedback()
    const downloading = state.phase === PHASE.DOWNLOADING
    if (btn) {
      const pct =
        state.total > 0 ? `（${Math.min(99, Math.round((state.received / state.total) * 100))}%）` : ''
      btn.dataset.mode = downloading ? 'cancel' : 'check'
      btn.textContent = downloading ? '取消更新' + pct : '检查更新'
      btn.disabled = downloading && !!state.cancelling
    }
    if (!el) return
    const parts = [`阶段：${phaseText(state.phase)}`]
    if (state.version) parts.push(`版本：v${state.version}`)
    if (downloading && state.total > 0) {
      const pct = Math.min(99, Math.round((state.received / state.total) * 100))
      parts.push(`进度：${pct}%${state.bps > 0 ? ` · ${formatBps(state.bps)}` : ''}`)
    }
    if (state.phase === PHASE.CANCELLED) parts.push('已清理下载的临时文件，当前版本不变')
    if (state.phase === PHASE.STAGED) parts.push('更新已就绪：退出小V 时会安装，此阶段不能取消')
    if (state.phase === PHASE.FAILED) {
      if (state.errorCode) parts.push(`错误码：${state.errorCode}`)
    }
    if (state.logPath) parts.push(`日志：${state.logPath}`)
    el.hidden = false
    el.textContent = parts.join('\n')
  }

  /** 显示一条更新区反馈（重试安装的失败原因等），不写进错误码 */
  showUpdateFeedback(text) {
    const el = this.el?.querySelector('[data-update-feedback]')
    if (!el || !text) return
    el.textContent = text
    el.hidden = false
  }

  _clearFeedback() {
    const el = this.el?.querySelector('[data-update-feedback]')
    if (el) {
      el.hidden = true
      el.textContent = ''
    }
  }

  /** 主进程拿不到失败详情时的兜底诊断（只有状态对象里的字段） */
  _diagFallback() {
    const st = this._lastState || {}
    return [
      'vLLM Pet 更新诊断',
      `阶段：${phaseText(st.phase)}`,
      st.version ? `版本：v${st.version}` : null,
      st.errorCode ? `错误码：${st.errorCode}` : null,
      st.logPath ? `日志：${st.logPath}` : null
    ]
      .filter(Boolean)
      .join('\n')
  }

  close() {
    // 解订阅，避免面板关闭后回调往已移除的节点上写
    this._offUpdate?.()
    this._offUpdate = null
    this.el?.remove()
    this.el = null
    this.onClose()
  }

  toggle(anchorEl) {
    if (this.el) this.close()
    else this.open(anchorEl)
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]))
}



/**
 * 「重试安装」返回的 reason → 一句可见文案。
 * 为什么不用错误码：这些 reason 是操作前置条件，不是错误；硬塞一个码会让人以为出了故障。
 * @param {string|undefined} reason
 * @returns {string}
 */
export function retryReasonText(reason) {
  const key = typeof reason === 'string' ? reason : ''
  return RETRY_REASON_TEXT[key] || RETRY_REASON_TEXT.default
}

const RETRY_REASON_TEXT = Object.freeze({
  'already-staged': '更新已就绪：退出小V 时就会安装，不需要重试',
  'pkg-missing': '保留的安装包已不在了，请重新点「检查更新」',
  busy: '正在检查或下载更新，等这次结束再试',
  'not-newer': '保留的安装包不比当前版本新，已作废，请重新检查更新',
  'unsupported-platform': '当前系统不支持用更新助手重试安装，请手动运行保留的安装包',
  'unsupported-form': '便携版/开发模式不支持自动更新，请去发布页手动下载',
  'no-target': '找不到可替换的安装位置，请手动运行保留的安装包',
  'bad-name': '保留的安装包文件名无法识别版本，请手动运行它',
  'bad-package': '保留的安装包已损坏，请重新检查更新或去发布页下载',
  'pending-write-failed': '写入更新凭据失败，请查看日志后重试',
  'ipc-failed': '重试安装的请求没送达主进程，请再点一次',
  'no-updater': '更新模块未就绪，请重启小V',
  default: '重试安装失败，请查看日志或手动运行保留的安装包'
})

/** 复制文本：优先 navigator.clipboard，失败时用隐藏 textarea + execCommand 兜底 */
async function copyText(text) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 落到下面的兜底 */
  }
  try {
    if (typeof document === 'undefined') return false
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand?.('copy') === true
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/** 速率显示：1.2 MB/s / 340 KB/s */
function formatBps(bps) {
  const n = Number(bps)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB/s`
  return `${Math.max(1, Math.round(n / 1024))} KB/s`
}

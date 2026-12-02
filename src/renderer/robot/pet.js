/**
 * pet.js — PetView：把机器人 SVG 挂载到 DOM，按视觉状态切换动画，管理粒子特效。
 *
 * 视觉状态（visual state）：
 *   'idle' | 'sleeping' | 'connecting' | 'busy-1' | 'busy-2' | 'busy-3' | 'offline'
 */
import { applySkinToStage, bobDurationFor } from '../skins/skin-loader.js'
import { normalizeHoverFade } from '../../shared/hover-fade.js'
import { computeHoverRect, containsPoint } from '../../shared/hover-region.js'

const VISUAL_STATES = ['idle', 'sleeping', 'connecting', 'busy-1', 'busy-2', 'busy-3', 'offline']
const CELEBRATE_MS = 950
/**
 * 穿透会话里「离开确认」的合并窗（ms）：Windows 在忽略鼠标事件的窗口上会「一停就补发 leave」
 * （leave 风暴），逐条发起确认会把 IPC 与主进程采样放大成每秒几十次。同一窗内的多个 leave
 * 合并成一次确认；窗内若收到有效 move，pending 的结果直接作废（见 _setHovering 的代次递增）。
 */
const LEAVE_VERIFY_COALESCE_MS = 100
/**
 * 窗尾补发在「确认一直在飞」时的最大顺延次数（每个 100ms 窗一次）：
 * 确认正常 1~2ms 就结算，这个上限只为防止 IPC 悬挂时定时器链无限循环。
 */
const LEAVE_VERIFY_MAX_RETRIES = 5

/** 阶段 3（D4）：事件饥饿复核的阈值与上限 */
const HOVER_RECHECK_MS = 400 // 淡化中且这么久没有指针证据 → 问一次物理光标
const HOVER_RECHECK_MAX = 2 // 每次悬停最多问 2 次（读到决定性答复即停，不退化成轮询）

/* ---------------- 阶段 0 取证用的日志格式化（只在 VLLM_PET_DEBUG_HOVER=1 时被调用） ---------------- */
/** 事件时间戳（DOMHighResTimeStamp）→ 一位小数的毫秒文本；缺失/非法给 '-' */
const fmtTs = (ts) => (Number.isFinite(Number(ts)) ? Number(ts).toFixed(1) : '-')
/** 命中矩形 → [left,top,right,bottom]（一位小数）；没有矩形给 '-' */
const fmtRect = (r) => (r
  ? `[${Number(r.left).toFixed(1)},${Number(r.top).toFixed(1)},${Number(r.right).toFixed(1)},${Number(r.bottom).toFixed(1)}]`
  : '-')

/**
 * 把地面阴影（.r-shadow）从皮肤 SVG 中剥离成独立 SVG：
 * 整体浮动动画在 HTML 包装层（GPU 合成）上进行，阴影必须留在地面不能跟着飘。
 * 皮肤没有 .r-shadow 或解析失败时原样返回（阴影随身体浮动，属可接受降级）。
 */
function splitShadow(svgText) {
  try {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml')
    const svg = doc.documentElement
    if (!svg || svg.tagName.toLowerCase() !== 'svg') return { body: svgText, shadow: '' }
    const shadowEl = svg.querySelector('.r-shadow')
    if (!shadowEl) return { body: svgText, shadow: '' }
    const shadowSvg = svg.cloneNode(false) // 浅拷贝根节点，保留 class/viewBox
    shadowEl.remove()
    shadowSvg.append(shadowEl)
    const ser = new XMLSerializer()
    return { body: ser.serializeToString(svg), shadow: ser.serializeToString(shadowSvg) }
  } catch {
    return { body: svgText, shadow: '' }
  }
}

export class PetView {
  /**
   * @param {HTMLElement} container 挂载点
   * @param {{ skin: object, scale?: number, now?: () => number,
   *           setTimeout?: (fn: Function, ms: number) => unknown, clearTimeout?: (h: unknown) => void }} opts
   *   `now`/`setTimeout`/`clearTimeout` 可注入：测试用假时钟推进 100ms 合并窗与窗尾补发。
   *   生产默认用单调时钟 `performance.now()`（`Date.now()` 在系统时间跳变时会把窗算错）。
   */
  constructor(container, { skin, scale = 1, now, setTimeout: setTimer, clearTimeout: clearTimer } = {}) {
    if (!skin) throw new Error('PetView 需要 skin')
    this.skin = skin
    this.container = container
    // 时钟/定时器：注入优先，否则用全局。只比较**差值**，所以单调时钟即可。
    this._now = typeof now === 'function' ? now : () => (globalThis.performance?.now?.() ?? Date.now())
    this._setTimeout = typeof setTimer === 'function' ? setTimer : (fn, ms) => setTimeout(fn, ms)
    this._clearTimeout = typeof clearTimer === 'function' ? clearTimer : (h) => clearTimeout(h)
    this.state = 'idle'
    this._celebrateTimer = 0
    this._scale = 1
    this._hovering = false
    this._hoverBound = false
    this._hoverRect = null
    this._hoverRectDirty = true
    // 穿透悬停会话（主进程告知）：来源从「本地指针」变成「转发事件 + 主进程光标」
    this._clickThroughHover = false
    this._systemEventReported = false
    this.onSystemEvent = null // 由入口注入：事件源存活证明（每个会话只上报一次）
    // 穿透会话里 pointerleave 不可靠（窗口忽略鼠标事件时命中测试会抖动），改为向主进程确认
    this.onVerifyLeave = null // 由入口注入：() => Promise<{clickThrough, cursor}>
    // 阶段 3：单发复核（只清不亮）。onPeekHoverCursor 由入口注入，返回 { readable, cursor } 的 Promise
    this.onPeekHoverCursor = null
    this._recheckTimer = 0
    this._recheckUsed = 0
    this._recheckAdopted = false // 本轮悬停是否已拿到过被采纳的答复（决定作废回包能否退还预算）
    this._recheckEpoch = 0 // 在飞复核的代次：任何新证据/清理都会 ++，迟到的回包据此作废
    this.onDebug = null // 由入口注入：诊断日志通道（VLLM_PET_DEBUG_HOVER=1 才有）
    this._debugHover = false
    this._leaveSeq = 0
    // 合并窗状态（懒创建，单例可变对象）：{ at, count, dropped, dirty, inFlight, retries, timer, epoch }
    // at = 上次发起时刻（窗基准）；dirty = 有被吞掉的 leave 待窗尾补发；epoch = 新一轮代次。
    this._leaveFlush = null

    this.stage = document.createElement('div')
    this.stage.className = 'pet-stage st-idle'

    // 地面阴影剥离到独立层：bob 动画在 HTML 层走合成器，阴影不随机器人浮动
    const { body, shadow } = splitShadow(skin.robotSvg)
    this.shadowWrap = document.createElement('div')
    this.shadowWrap.className = 'pet-shadow'
    this.shadowWrap.innerHTML = shadow

    this.scaleWrap = document.createElement('div')
    this.scaleWrap.className = 'pet-scale'
    this.scaleWrap.innerHTML = body

    this.statusEl = document.createElement('div')
    this.statusEl.className = 'pet-status'

    // 状态气泡外面再加一层：外层只管「悬停淡化」，内层保留 0/1 显隐与 0.25s 过渡，
    // 两个 opacity 相乘、互不干扰（直接把淡化写到气泡上会把隐藏的文字重新拉出来）。
    this.statusWrap = document.createElement('div')
    this.statusWrap.className = 'pet-status-wrap'
    this.statusWrap.append(this.statusEl)

    this.stage.append(this.shadowWrap, this.scaleWrap, this.statusWrap)
    container.append(this.stage)

    applySkinToStage(this.stage, skin)
    this.setScale(scale)
    this._applyBobDuration()
    this._bindHoverFade()
  }

  /** @param {'idle'|'sleeping'|'connecting'|'busy-1'|'busy-2'|'busy-3'|'offline'} visualState */
  setState(visualState) {
    if (!VISUAL_STATES.includes(visualState) || visualState === this.state) return
    this.stage.classList.remove(`st-${this.state}`)
    this.state = visualState
    this.stage.classList.add(`st-${visualState}`)
    this._applyBobDuration()
    this.markHoverRectDirty()
  }

  getState() {
    return this.state
  }

  /** 一次性"完成"庆祝动画（弹跳 + 开心眼 + 闪光），随后自动回到原状态 */
  celebrate() {
    clearTimeout(this._celebrateTimer)
    this.stage.classList.remove('is-celebrating')
    // 强制 reflow，保证连续触发时动画能重新播放
    void this.stage.offsetWidth
    this.stage.classList.add('is-celebrating')
    this._burstSparkles()
    this.markHoverRectDirty()
    this._celebrateTimer = setTimeout(() => {
      this.stage.classList.remove('is-celebrating')
      this.markHoverRectDirty()
    }, CELEBRATE_MS)
  }

  /** 底部状态文本；传空字符串隐藏 */
  setStatusLine(text) {
    this.statusEl.textContent = text || ''
    this.stage.classList.toggle('show-status', Boolean(text))
    this._fitStatusWidth()
    this.markHoverRectDirty()
  }

  /** 整体缩放：以顶部为原点向下放大（状态文本在舞台下方，窗口底部有留白） */
  setScale(scale) {
    const s = Number(scale) > 0 ? Number(scale) : 1
    this._scale = s
    this.stage.style.transform = `scale(${s})`
    this.stage.style.transformOrigin = '50% 0'
    // 状态文本反向缩放：字号不随体型缩放而变小
    this.statusEl.style.transform = `translate(-50%, -100%) scale(${1 / s})`
    this._fitStatusWidth()
    this.markHoverRectDirty()
  }

  /** 状态文本字号（px，与体型缩放解耦） */
  setStatusFontSize(px) {
    const v = Number(px)
    this._statusFontSize = Math.min(24, Math.max(9, v || 11))
    this.statusEl.style.fontSize = `${this._statusFontSize}px`
    this._fitStatusWidth()
    this.markHoverRectDirty()
  }

  /**
   * 气泡宽度贴合文本：用隐藏 span 按真实排版实测字宽（视觉 px）。
   * 注意：气泡在 scale(s) 的舞台内、自身反向 scale(1/s)，净变换 = 1，
   * 因此样式宽度直接等于视觉宽度（content-box，border = 宽 + 20px padding）。
   * 上限按**容器**宽度的 72% 算（桌面是窗口，预览页是卡片）：
   * - 不用舞台宽：缩放 < 1 时舞台会被压窄，会提前掉行；
   * - 不用整页宽：预览页会把气泡撑出卡片；
   * - 不用「容器宽 − 10」：那会让长状态文字的气泡几乎占满窗口，命中矩形随之退化成整窗
   *   （本轮缺陷：从文字上移开也不恢复），两侧必须留出可退出的空白。
   */
  _fitStatusWidth() {
    const doc = this.stage.ownerDocument
    // 用布局宽度（clientWidth）而非 getBoundingClientRect().width：后者含祖先 CSS transform
    //（预览页 #pet-holder 是 scale(1.15)），拿它跟未缩放的字宽比较会让气泡按 1.15 倍溢出卡片。
    const cw = this._containerSize().w || 240
    // 上限 = 72% 容器宽（下界 96）：留出两侧空白，命中矩形才不会退化成整窗
    //（旧值 cw-10 在 1 档允许 230px 气泡，加上文字外扩后矩形直接打满窗口）
    const maxBorder = Math.max(96, Math.round(cw * 0.72))
    const text = this.statusEl.textContent
    let content = 16
    if (text && doc) {
      const span = (this._measureSpan ||= (() => {
        const el = doc.createElement('span')
        el.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;'
        ;(doc.body || doc.documentElement).append(el)
        return el
      })())
      span.style.font = `${this._statusFontSize || 11}px "PingFang SC", "Microsoft YaHei", sans-serif`
      span.textContent = text
      content = Math.ceil(span.getBoundingClientRect().width)
    }
    // content-box 宽度 = 文本宽 + 余量；上限扣除 20px padding 使 border 不超窗
    this.statusEl.style.width = `${Math.max(16, Math.min(content + 4, maxBorder - 20))}px`
  }

  /** 运行时换肤 */
  applySkin(skin) {
    this.skin = skin
    applySkinToStage(this.stage, skin)
    if (skin.robotSvg) {
      const { body, shadow } = splitShadow(skin.robotSvg)
      this.scaleWrap.innerHTML = body
      this.shadowWrap.innerHTML = shadow
    }
    this._applyBobDuration()
    // 命中区是矩形：换肤只影响几何 → 标脏重算，状态保留（不再清锁存、不再检查 .r-hover）
    this.markHoverRectDirty()
  }

  /**
   * 悬停淡化：开关挂 class，不透明度写 CSS 变量，命中状态由指针事件锁存。
   * 为什么不用 CSS `:hover`（曾经的做法）：伪类由渲染引擎跟随命中测试逐帧重算，
   * 而桌子自己一直在 bob/sway/celebrate，静止指针的状态就会跟着几何来回翻，
   * 表现为 opacity 在设定值与 1 之间呼吸式抖动（实测最坏连续失效 2.4–3.9s）。
   * class 只由 enabled 决定：把滑块改成 100% 不需要增删 class，行为可预测。
   * @param {unknown} input config.hoverFade（畸形值由 normalizeHoverFade 收口）
   */
  setHoverFade(input) {
    const { enabled, opacity } = normalizeHoverFade(input)
    this.stage.style.setProperty('--hover-opacity', String(opacity))
    this.stage.classList.toggle('hover-fade-enabled', enabled)
    // 关闭时一并清掉锁存，否则「关→开」会把关闭前的悬停状态带回来
    if (!enabled) this.clearHoverState('fade-disabled')
  }

  /**
   * 绑定悬停判定所需的事件。监听挂在**容器**上（桌面 #app、预览 #pet-holder）：
   * 命中区是矩形，容器是天然的事件边界；这样状态文字溢出舞台时也能收到事件。
   *
   * - `pointermove`：主路径（矩形判定）
   * - `pointerover`：**只吃一次**：加载/窗口重新获得焦点时指针可能已经停在本体上，
   *   此时不会有 pointermove。为什么要限量：Chromium 在「指针没动、元素随动画变化」时
   *   也会派发 pointerover，每次都采信就等于把抖动引回来（实测 idle 3–5 次/3.3s）。
   * - 离开/取消：pointerleave、pointercancel（触摸被打断）→ 复位。
   * - 窗口级：blur、页面隐藏 → 复位并重新武装一次 pointerover。
   */
  _bindHoverFade() {
    if (this._hoverBound) return
    this._hoverBound = true
    this._hoverOverArmed = true
    const settle = (e) => this.evaluateHover(e)
    this.container.addEventListener('pointermove', settle, { passive: true })
    this.container.addEventListener('pointerover', (e) => {
      if (!this._hoverOverArmed) return
      this._hoverOverArmed = false
      settle(e)
    })
    // 指针离开容器（含快速移出窗口）、触摸被系统打断（pointercancel）→ 复位。
    // 穿透会话里这两个事件不可信（窗口 setIgnoreMouseEvents 时命中测试不认这扇窗，
    // Windows 上可能「手一停就补发一个 leave」）→ 交给 _onPointerLeave 向主进程确认真实光标。
    // 事件对象只用于诊断日志（timeStamp），不参与判定。
    this.container.addEventListener('pointerleave', (e) => this._onPointerLeave('pointerleave', e))
    this.container.addEventListener('pointercancel', (e) => this._onPointerLeave('pointercancel', e))
    // 失焦 / 页面隐藏（最小化、切桌面、锁屏）→ 复位，并允许下个 pointerover 重新建立。
    // 穿透会话里**不清**：穿透窗口几乎不会获得焦点，靠 blur 会误清且不会自愈；
    // 「离开窗口/隐藏/最小化/锁屏」由主进程推送 null 或停轮询负责（阶段 0 裁决 §2.3 规则 5）。
    window.addEventListener('blur', () => {
      if (this._clickThroughHover) return
      this.clearHoverFade('blur')
      this._hoverOverArmed = true
    })
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) return
      if (this._clickThroughHover) return
      this.clearHoverFade('hidden')
      this._hoverOverArmed = true
    })
    this._watchContainerResize()
    this._watchContainerScroll()
  }

  /**
   * 滚动也会让命中矩形作废：矩形存的是**客户端坐标**，页面/容器一滚，宠物在屏幕上的位置全变，
   * 但尺寸没变 → ResizeObserver 不会回调。预览页（卡片在可滚动的页面里）必需；桌面版窗口
   * 是 overflow:hidden，这条路径不会触发。
   * scroll 不冒泡，所以用 window 上的捕获监听（能盖住页面滚动与内部滚动容器）。
   * 与 resize 一致：只重算矩形，不重排气泡、不翻转 `.is-hovering`。
   */
  _watchContainerScroll() {
    if (this._scrollWatch) return
    this._scrollWatch = (e) => {
      // 滚动目标与本宠物无关时不必重算（减少无关滚动带来的布局读取）
      const t = e?.target
      if (t && t !== document && t !== window && !(t.contains?.(this.container))) return
      if (!this._hoverRect) return // 还没算过矩形（无人悬停过）→ 下次判定自然是新的
      this.markHoverRectDirty()
      this.getHoverRect()
    }
    window.addEventListener('scroll', this._scrollWatch, { capture: true, passive: true })
  }

  /** 容器尺寸：优先布局尺寸（clientWidth/Height，不含祖先 transform），拿不到时退回渲染尺寸 */
  _containerSize() {
    const el = this.container
    if (!el) return { w: 0, h: 0 }
    const layoutW = Number(el.clientWidth) || 0
    if (layoutW > 0) return { w: layoutW, h: Number(el.clientHeight) || 0 }
    const r = el.getBoundingClientRect?.()
    return { w: r?.width || 0, h: r?.height || 0 }
  }

  /**
   * 容器几何失效路径。
   * 为什么必须有：命中矩形是懒计算 + 脏标记，只在「几何代码主动改」时置脏；
   * 而窗口/预览卡片 resize、页面滚动都是外部布局变化，不改任何几何字段，脏标记一直是干净的 →
   * 矩形停在旧位置，命中区与实际内容错位。
   * 只重算矩形（并让气泡按新宽度重排），**不碰 is-hovering**：
   * 「悬停状态只随指针输入变化」是不抖动的根基（resize 时指针没动，状态就不该翻）。
   */
  _watchContainerResize() {
    if (this._resizeWatch !== undefined) return
    const apply = () => this._invalidateHoverGeometry()
    // 用 ResizeObserver：容器尺寸可能因布局变化（预览页卡片自适应、父元素变化）而变，
    // 这种变化不伴随 window.resize。没有 RO 的环境退回 window.resize。
    const RO = typeof ResizeObserver !== 'undefined' ? ResizeObserver : null
    if (RO) {
      this._resizeWatch = new RO(apply)
      this._resizeWatch.observe(this.container)
    } else {
      this._resizeWatch = null
      window.addEventListener('resize', apply, { passive: true })
    }
    const { w, h } = this._containerSize()
    this._geomW = w
    this._geomH = h
  }

  /** 几何失效：同尺寸回调（RO 首次回调）不做事；尺寸真变了才重排气泡 + 重算矩形 */
  _invalidateHoverGeometry() {
    const { w, h } = this._containerSize()
    if (w === this._geomW && h === this._geomH) return
    this._geomW = w
    this._geomH = h
    this._fitStatusWidth()
    this.markHoverRectDirty()
    // 立即重算（下一条指针事件直接用新矩形）；重算本身不判定悬停，状态保持原样
    this.getHoverRect()
  }

  /** 标脏：下一次判定前重算命中矩形（只在几何可能变化时调用，不逐帧重算） */
  markHoverRectDirty() {
    this._hoverRectDirty = true
    // 几何变了 → 「矩形内/外」的旧结论失效 → 重新武装一次复核。
    // 这里只由真实事件触发（resize/滚动/状态文字变化/换肤/缩放），不会形成轮询。
    this._renewHoverRecheck()
  }

  /**
   * 算命中矩形（懒计算 + 脏标记）：union(本体, 阴影, 当前可见文字) → 外扩 12×缩放 → 裁剪到容器。
   * `.r-hover` 只是「本体」的首选来源；缺失时退回 `.pet-scale`，再退回容器（不告警、不失效）。
   */
  getHoverRect() {
    if (this._hoverRect && !this._hoverRectDirty) return this._hoverRect
    const rectOf = (el) => {
      const r = el?.getBoundingClientRect?.()
      return r && (r.width > 0 || r.height > 0) ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null
    }
    const art = rectOf(this.stage.querySelector('.r-hover')) || rectOf(this.scaleWrap) || null
    // 阴影必须取绘制图形（.pet-shadow 是 inset:0 的满舞台层，取它会撑满整窗）
    const shadow = rectOf(this.stage.querySelector('.pet-shadow .r-shadow'))
    const statusShown = this.stage.classList.contains('show-status') && Boolean(this.statusEl.textContent)
    const status = statusShown ? rectOf(this.statusEl) : null
    this._hoverRect = computeHoverRect({ art, shadow, status }, rectOf(this.container), this._scale)
    this._hoverRectDirty = false
    return this._hoverRect
  }

  /**
   * 穿透悬停会话开关（主进程 `hover:mode` 推送的 clickThrough）。
   * 会话内：状态源 = 转发事件（仍走本地指针事件）+ 主进程光标；**不做** blur/visibilitychange 复位。
   * - 进入会话**不**清状态：主进程紧接着会推一次「当前光标」做播种，先清会闪一下。
   * - 退出会话清一次并重新武装 pointerover（否则指针静止在宠物上时回不到淡化的确定性行为）。
   */
  setClickThroughHover(on) {
    const next = !!on
    if (next === this._clickThroughHover) return
    this._clickThroughHover = next
    this._leaveSeq += 1 // 会话切换后，旧的「离开确认」结果作废
    this._clearLeaveFlush() // 在飞结果作废 + 取消补发 + 丢 dirty（单一清理出口）
    this._clearHoverRecheck() // 阶段 3：会话切换后不得再发起复核（避免两套机制叠加）
    this._dbg(`mode: clickThroughHover=${next} seq=${this._leaveSeq}`)
    if (next) {
      this._systemEventReported = false // 新会话：事件源可以再上报一次存活证明
      return
    }
    this.clearHoverFade('session-end')
    this._hoverOverArmed = true
  }

  /** 是否处于穿透悬停会话（调试/测试用） */
  isClickThroughHover() {
    return this._clickThroughHover
  }

  /**
   * 外部光标入口（主进程轮询兜底来源）：`{nx, ny}` 是相对窗口内容区（0..1）的归一化坐标，
   * 与 DIP/物理像素/页面缩放无关；`null` = 不在窗口内/未知 → 清状态。
   * 非穿透会话里直接忽略，避免两套来源互相打架。
   */
  setExternalCursor(payload) {
    if (!this._clickThroughHover) return false
    // 跨来源仲裁：主进程的光标采样比「离开确认」更新 —— 它一到，在飞的裁决必须作废，
    // 否则会出现双向竞态：external 已判「窗外」清掉淡化，旧裁决（矩形内）回来又点亮；
    // 或 external 已判「矩形内」，旧裁决（窗外）回来把它清掉。
    //
    // ⚠️ 这里**只能作废在飞裁决，不能动合并窗**（at/count/dirty）：
    // 真实接线里每次确认都会伴随一次 external 推送（`hover:cursor:get` → `sync()` → `emit(payload, true, 'sync')`），
    // 若在推送里重置窗基准，下一条 leave 会被当成「窗外的第一条」立刻再发一次 IPC，
    // 风暴期反而膨胀到 ~200 次/秒（实测 5ms 风暴 200 次）。
    this._invalidateLeaveVerify()
    const nx = Number(payload?.nx)
    const ny = Number(payload?.ny)
    if (!payload || !Number.isFinite(nx) || !Number.isFinite(ny)) {
      this._dbg('external: null（主进程报「不在窗口内/未知」）')
      // external 已给出「不在窗口内」这个**结论**：撤掉待补发与 dirty（窗基准保留，不影响后续合并）
      this._cancelLeaveTimer()
      this._leaveState().dirty = false
      this.clearHoverFade('external-null')
      return false
    }
    const box = this.container?.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 }
    const x = box.left + nx * box.width
    const y = box.top + ny * box.height
    const over = containsPoint(this.getHoverRect(), x, y)
    this._dbg(`external: nx=${nx.toFixed(3)} ny=${ny.toFixed(3)} → over=${over}`)
    this._setHovering(over, 'external')
    return true
  }

  /** 单次悬停判定：在矩形内，且不落在内嵌设置面板上 */
  evaluateHover(e) {
    const rect = this.getHoverRect()
    const onPanel = Boolean(e?.target?.closest?.('.pet-settings'))
    this._noteSystemEvent(e)
    const over = !onPanel && containsPoint(rect, e?.clientX, e?.clientY)
    this._setHovering(over, 'pointer')
    // 阶段 3：任何指针证据都给复核续期（状态没变也要续，否则会被误判成「事件饥饿」）
    this._renewHoverRecheck()
    // 阶段 0 取证字段：事件时间戳 + 矩形四边 + 代次（惰性构造，关闭诊断时零开销）。
    // seq 取本次事件处理**之后**的代次：现场要用它判断「这条 move 是否已把在飞确认作废」。
    this._dbgLazy(() => `pointer: (${e?.clientX},${e?.clientY}) onPanel=${onPanel} → over=${over}`
      + ` ts=${fmtTs(e?.timeStamp)} rect=${fmtRect(rect)} seq=${this._leaveSeq}`)
  }

  /**
   * 事件源存活证明：穿透会话内，收到**带坐标**的指针事件即证明转发事件这条链路活着，
   * 主进程据此停掉轮询（稳态零轮询）。每会话只上报一次，避免 IPC 洪泛。
   * 没有坐标的事件（pointerleave 之类）不算证据。
   */
  _noteSystemEvent(e) {
    if (!this._clickThroughHover || this._systemEventReported) return
    if (!Number.isFinite(e?.clientX) || !Number.isFinite(e?.clientY)) return
    this._systemEventReported = true
    try {
      this.onSystemEvent?.()
    } catch { /* 上报失败不影响本地判定 */ }
  }

  /** 锁存悬停状态：只在指针事件里调用；状态未变时不重复写 DOM */
  _setHovering(over, why = '') {
    const next = !!over
    // 有效指针 move 确认「现在就悬停」→ 让任何在飞的离开确认结果作废（否则迟到的「窗外」会清掉刚建立的悬停）。
    // 放在状态不变也会执行的早退之前：move→leave→move→迟到 null 这种序列里，第二次 move 不做状态翻转也必须续期。
    if (next && why === 'pointer') this._leaveSeq += 1
    if (next === this._hovering) return
    this._hovering = next
    this.stage.classList.toggle('is-hovering', next)
    this._dbgLazy(() => `latch: hovering=${next}${why ? ` by=${why}` : ''} seq=${this._leaveSeq}`)
    if (next) {
      // 新的一轮悬停：复核次数清零并武装计时（之后的指针证据会继续续期）
      this._recheckUsed = 0
      this._recheckAdopted = false
      this._renewHoverRecheck()
    } else {
      this._clearHoverRecheck()
    }
  }

  /** 清除悬停锁存（失焦/锁屏/页面隐藏/关闭开关/确认离开时调用） */
  clearHoverFade(reason = '') {
    // 每次清状态都必须能追到原因（附录 B4）；seq/rect 是阶段 0 为对齐时间线追加的字段。
    if (this._hovering) {
      this._dbgLazy(() => `clear${reason ? ` reason=${reason}` : ''} seq=${this._leaveSeq} rect=${fmtRect(this._hoverRect)}${this._clearStack()}`)
    }
    this._setHovering(false, reason ? `clear:${reason}` : 'clear')
    this._clearHoverRecheck()
  }

  /** 诊断用：清状态的调用栈（只有 VLLM_PET_DEBUG_HOVER=1 时采集） */
  _clearStack() {
    if (!this._debugHover) return ''
    const lines = String(new Error('clear').stack || '').split('\n').slice(1, 5)
    return lines.length ? ` | 调用栈${lines.join('')}` : ''
  }

  /** 诊断日志：默认关闭，零开销 */
  _dbg(msg) {
    if (!this._debugHover) return
    try {
      this.onDebug?.(msg)
    } catch { /* 日志失败不影响状态机 */ }
  }

  /** 诊断日志（惰性）：只有打开时才构造消息，热路径（每条 pointermove）不产生字符串垃圾 */
  _dbgLazy(build) {
    if (!this._debugHover) return
    try {
      this.onDebug?.(build())
    } catch { /* 日志失败不影响状态机 */ }
  }

  /** 打开诊断日志（入口按 VLLM_PET_DEBUG_HOVER 决定；默认关闭） */
  setDebugHover(on) {
    this._debugHover = !!on
  }

  /**
   * 离开容器：非穿透会话直接复位（窗口可命中，leave 可信）；
   * 穿透会话里先向主进程确认「此刻光标是否真在窗口外」——只有确认离开才复位。
   * 为什么：窗口 `setIgnoreMouseEvents(true, {forward:true})` 时命中测试不认这扇窗，
   * Windows 上「手一停就补发 pointerleave」会让淡化在停顿后自己消失（v0.3.2 用户症状）。
   * 确认失败/超时也复位（fail-closed，宁可多恢复一次不透明）。
   */
  _onPointerLeave(kind, e) {
    if (!this._clickThroughHover) {
      this._dbgLazy(() => `leave(${kind}) ts=${fmtTs(e?.timeStamp)} seq=${this._leaveSeq} → 指针模式直接清`)
      this.clearHoverFade(kind)
      return
    }
    this._verifyLeave(kind, e)
  }

  /**
   * 穿透会话的离开确认（阶段 2 / D2）：
   * - **前沿立即**：合并窗外（或首条）leave 立刻发起确认 —— 干净的离开零附加延迟；
   * - **窗尾补发**：合并窗内被丢弃的 leave 记成 dirty，等窗尾（或在飞结算后）补发一次，
   *   保证「最后一次离开必有裁决」（I2），而不是像改前那样被永久吞掉；
   * - 补发把 at 重置为当前时刻 → 稳态风暴仍是 ≤1 次确认/100ms，IPC 与改前持平。
   */
  _verifyLeave(kind, e) {
    const nowMs = this._now()
    const st = this._leaveState()
    if (nowMs - st.at < LEAVE_VERIFY_COALESCE_MS) {
      st.count += 1
      st.dropped += 1
      st.dirty = true // 这条 leave 必须被某次确认覆盖（前沿已错过它，由补发负责）
      this._dbgLazy(() => `leave-verify(${kind}) 合并（${Math.round(nowMs - st.at)}ms 内第 ${st.count} 次）`
        + ` ts=${fmtTs(e?.timeStamp)} seq=${this._leaveSeq} epoch=${st.epoch} count=${st.count}`
        + ` dropped=${st.dropped} dirty=${st.dirty} inFlight=${st.inFlight}`)
      this._scheduleLeaveFlush(st.at + LEAVE_VERIFY_COALESCE_MS - nowMs)
      return
    }
    this._fireLeaveVerify(kind, e)
  }

  /** 真正发一次确认（会重置窗基准 at）；fail-closed 分支与代次检查原样保留 */
  _fireLeaveVerify(kind, e) {
    const st = this._leaveState()
    const epoch = ++st.epoch // 新一轮：上一轮的在飞结果从此不再碰状态
    st.at = this._now()
    st.count = 1
    st.dropped = 0
    st.dirty = false
    st.retries = 0
    st.inFlight = true
    const seq = ++this._leaveSeq
    let pending
    try {
      pending = this.onVerifyLeave?.()
    } catch {
      st.inFlight = false
      if (seq === this._leaveSeq) this.clearHoverFade(`${kind}-verify-error`)
      return
    }
    if (!pending || typeof pending.then !== 'function') {
      st.inFlight = false
      if (seq === this._leaveSeq) this.clearHoverFade(`${kind}-unverifiable`)
      return
    }
    this._dbgLazy(() => `leave-verify(${kind}) → 询问主进程 ts=${fmtTs(e?.timeStamp)} seq=${seq} epoch=${epoch}`
      + ` count=1 dropped=0 dirty=false inFlight=true`)
    pending.then(
      (state) => {
        if (st.epoch !== epoch) return // 已被新一轮/会话切换替代：一律不碰状态
        st.inFlight = false
        const dirty = st.dirty
        // 先按本轮裁决结算（代次未变才生效：期间有有效 move 时这条结果作废），
        // **再**处理被吞掉的 leave —— 顺序不能反：补发会自增代次，先发会把本轮有效裁决作废。
        if (seq === this._leaveSeq) {
          this._dbgLazy(() => `leave-verify(${kind}) 结算 seq=${this._leaveSeq} epoch=${epoch}`
            + ` count=${st.count} dropped=${st.dropped} dirty=${st.dirty} inFlight=false`)
          this._applyLeaveVerdict(kind, state)
        }
        if (dirty) this._flushLeaveNow() // 窗内还有没被覆盖的离开 → 立刻补发（取消窗尾定时器）
      },
      () => {
        if (st.epoch !== epoch) return
        st.inFlight = false
        // fail-closed 已经清状态：不再补发，也不留 residue（后续 leave 照常能确认）
        st.dirty = false
        this._cancelLeaveTimer()
        if (seq === this._leaveSeq) this.clearHoverFade(`${kind}-verify-failed`)
      }
    )
  }

  /**
   * 窗尾补发：幂等地挂一个定时器，到期时若还有 dirty 就再发一次确认。
   * 在飞时按窗长顺延（最多 LEAVE_VERIFY_MAX_RETRIES 次，避免确认一直不结算时定时器链无限循环）。
   * 单一出口 `_clearLeaveFlush()` 负责清掉它（会话切换/关功能/锁屏）。
   */
  _scheduleLeaveFlush(delayMs) {
    const st = this._leaveState()
    if (st.timer) return // 幂等：同一时刻只挂一个
    st.timer = this._setTimeout(() => {
      st.timer = 0
      if (!this._clickThroughHover) return // 会话已退出：不再确认
      if (st.inFlight) {
        if (st.retries >= LEAVE_VERIFY_MAX_RETRIES) {
          this._dbgLazy(() => `leave-verify 补发放弃：在飞确认连续 ${st.retries} 次未结算 epoch=${st.epoch}`)
          return
        }
        st.retries += 1
        this._scheduleLeaveFlush(LEAVE_VERIFY_COALESCE_MS)
        return
      }
      if (!st.dirty) return
      this._fireLeaveVerify('pointerleave')
    }, Math.max(0, delayMs))
  }

  /**
   * 结算后的补发。**必须受 100ms 窗下限约束**：IPC 慢于窗长时（结算时窗内已经有新 leave），
   * 若在这里无条件立刻再发，风暴期就退化成「按 leave 频率发 IPC」（实测 5ms 风暴 ≈100~180 次/秒，
   * 与「≤1 次/100ms」的承诺相反）。
   * - 窗还没过完 → 交给窗尾定时器（已挂则幂等返回），终态最多晚一个窗；
   * - 窗已经过完（在飞确认跨过了窗尾）→ 取消顺延的定时器，立刻补发，把尾巴切掉。
   */
  _flushLeaveNow() {
    const st = this._leaveState()
    if (st.inFlight || !st.dirty) return
    const wait = st.at + LEAVE_VERIFY_COALESCE_MS - this._now()
    if (wait > 0) {
      this._scheduleLeaveFlush(wait)
      return
    }
    this._cancelLeaveTimer()
    this._fireLeaveVerify('pointerleave')
  }

  _cancelLeaveTimer() {
    const st = this._leaveState()
    if (st.timer) {
      this._clearTimeout(st.timer)
      st.timer = 0
    }
  }

  /**
   * 只作废**在飞的**离开裁决（epoch++ / inFlight=false），**不动合并窗基准**（at/count/dirty/timer）。
   * 给「有更新的同源/异构证据到达」的入口用（目前是 external 光标推送）。
   * 不重置 at 的原因见 setExternalCursor：重置会让合并窗失效、IPC 反向膨胀。
   */
  _invalidateLeaveVerify() {
    const st = this._leaveState()
    st.epoch += 1
    st.inFlight = false
  }

  /**
   * 清掉离开确认的一切待办（在飞结果作废 + 取消补发 + 丢 dirty + 重置窗基准）。
   * 只给「整体失效」的入口用：会话切换、关功能、锁屏/休眠。
   * 普通指针离开只走 clearHoverFade —— 补发可能正是那个漏掉的离开所依赖的。
   */
  _clearLeaveFlush() {
    const st = this._leaveState()
    this._invalidateLeaveVerify()
    st.dirty = false
    st.count = 0
    st.dropped = 0
    st.retries = 0
    // 新会话不得继承旧合并窗：否则重入后的第一条 leave 可能被上一会话的窗吞掉
    st.at = -Infinity
    this._cancelLeaveTimer()
  }

  /** 清状态 + 清掉离开确认的待办（供会话结束/关功能/锁屏这类整体失效入口调用） */
  clearHoverState(reason = '') {
    this._clearLeaveFlush()
    this.clearHoverFade(reason)
  }

  /**
   * 裁决按**矩形**和解（D3）：主进程只回答「光标在不在窗口内」，在不在命中矩形内必须本地判。
   * 归一化坐标与 DIP/页面缩放无关，正好避开换算问题；判定复用 containsPoint，不新造几何。
   */
  _applyLeaveVerdict(kind, state) {
    if (!state || !state.clickThrough) {
      this.clearHoverFade(`${kind}-session-ended`)
      return
    }
    if (!state.cursor) {
      this.clearHoverFade(`${kind}-outside`)
      return
    }
    const nx = Number(state.cursor.nx)
    const ny = Number(state.cursor.ny)
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
      // 坐标非法（主进程/字段异常）：与「明确在窗外」区分开，便于现场判读
      this.clearHoverFade(`${kind}-outside-invalid`)
      return
    }
    const box = this.container?.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 }
    const x = box.left + nx * box.width
    const y = box.top + ny * box.height
    if (!containsPoint(this.getHoverRect(), x, y)) {
      this.clearHoverFade(`${kind}-in-window-outside-rect`)
      return
    }
    // 明确仍在矩形内 → 保持（幂等；不改代次，避免把后续裁决作废）
    this._setHovering(true, 'verify')
  }

  /**
   * 阶段 3（D4）：事件饥饿单发复核。
   * 目的：给锁存一条**不依赖离开事件**的收敛通道 —— 指针模式下离开信号丢了也能有界收敛
   * （≤400ms + 一次 IPC），而不是无上限挂住。
   *
   * 三条红线（对应方案 I3 / B6）：
   * - **只清不亮**：读到「矩形内」什么都不做（绝不把淡化点亮，不复活 v0.3.2「手停住自己变亮」）；
   * - **读不到就不动**：`readable:false` / 抛错 → 保持原状（fail-safe）；
   * - **穿透会话一次都不问**：那条路已有离开确认 + 主进程兜底，两套机制叠加只会互相打架。
   *
   * 说明：方案的续期点还列了 `setExternalCursor`，但那个入口只在穿透会话里生效，
   * 而穿透会话的复核是被禁用的 → 该续期点是死代码，这里不加（改动见报告）。
   */
  _renewHoverRecheck() {
    this._clearHoverRecheck()
    if (!this._hovering || this._clickThroughHover) return
    if (typeof this.onPeekHoverCursor !== 'function') return
    this._recheckTimer = this._setTimeout(() => {
      this._recheckTimer = 0
      this._runHoverRecheck()
    }, HOVER_RECHECK_MS)
  }

  /** 清掉复核定时器并让在飞回包作废（新证据到达 / 状态清除 / 会话切换都走这里） */
  _clearHoverRecheck() {
    this._recheckEpoch += 1
    if (this._recheckTimer) {
      this._clearTimeout(this._recheckTimer)
      this._recheckTimer = 0
    }
  }

  _runHoverRecheck() {
    if (!this._hovering || this._clickThroughHover) return
    if (this._recheckUsed >= HOVER_RECHECK_MAX) return
    this._recheckUsed += 1
    const epoch = this._recheckEpoch
    let pending
    try {
      pending = this.onPeekHoverCursor?.()
    } catch {
      this._refundRecheck() // 同步抛错：没有拿到答复
      this._dbgLazy(() => 'recheck: 发起复核同步抛错 → 当没问过（不动状态）')
      return
    }
    Promise.resolve(pending).then(
      (res) => {
        if (epoch !== this._recheckEpoch) {
          // 期间有新证据/清理：这条回包作废，**退还预算**（它没产生任何答复）。
          // 只在「本轮悬停还没有被采纳的答复」时退，避免把预算退成无限轮询。
          this._refundRecheck()
          this._dbgLazy(() => 'recheck: 回包迟到（已有新证据/已清理）→ 作废并退还预算')
          return
        }
        if (!this._hovering || this._clickThroughHover) return
        if (!res || res.readable !== true) {
          // 读数不可用是**答复**（不是没答）→ 不动状态，也不退预算
          this._dbgLazy(() => `recheck: 读数不可用（readable=${res?.readable ?? 'null'}）→ 不动状态`)
          return
        }
        this._dbgLazy(() => `recheck: ${res.cursor ? `nx=${Number(res.cursor.nx).toFixed(3)} ny=${Number(res.cursor.ny).toFixed(3)}` : 'null（窗外/未知）'}（第 ${this._recheckUsed} 次）`)
        this._recheckAdopted = true
        this.applyCursorVerdictOutsideOnly(res.cursor)
      },
      () => {
        if (epoch !== this._recheckEpoch) this._refundRecheck()
        this._dbgLazy(() => 'recheck: 回包失败（reject）→ 不动状态（本轮预算照常消耗，避免反复追问）')
      }
    )
  }

  /** 退还一次复核预算（仅当本轮悬停还没有被采纳的答复时；防止把预算退成轮询） */
  _refundRecheck() {
    if (this._recheckAdopted) return
    this._recheckUsed = Math.max(0, this._recheckUsed - 1)
  }

  /**
   * **只清不亮**的裁决：cursor=null（窗外）或落在命中矩形外 → 清；落在矩形内 → 返回 false 不动。
   * 不写锁存为 true —— 这就是与 `_applyLeaveVerdict` 的唯一区别（后者在矩形内会保持/点亮）。
   * @returns {boolean} 是否清掉了状态
   */
  applyCursorVerdictOutsideOnly(cursor) {
    if (!cursor) {
      this.clearHoverFade('recheck-outside')
      return true
    }
    const nx = Number(cursor.nx)
    const ny = Number(cursor.ny)
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false // 非法坐标：不动（fail-safe）
    const box = this.container?.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 }
    const x = box.left + nx * box.width
    const y = box.top + ny * box.height
    if (containsPoint(this.getHoverRect(), x, y)) return false
    this.clearHoverFade('recheck-outside-rect')
    return true
  }

  /** 离开确认的合并窗状态：**单例可变对象**（不重新赋值，避免在飞回调持有旧对象造成双补发） */
  _leaveState() {
    if (!this._leaveFlush) {
      this._leaveFlush = {
        at: -Infinity, // 上次**发起**时刻（合并窗基准）
        count: 0, // 本窗内 leave 条数（含被吞的）
        dropped: 0, // 本窗内被合并的 leave 条数（由补发覆盖，现场日志字段）
        dirty: false, // 有被吞掉的 leave 待补发
        inFlight: false,
        retries: 0,
        timer: 0,
        epoch: 0
      }
    }
    return this._leaveFlush
  }

  _applyBobDuration() {
    const ms = bobDurationFor(this.skin, this.state)
    this.stage.style.setProperty('--bob-dur', `${ms}ms`)
  }

  _burstSparkles() {
    const layer = this.scaleWrap.querySelector('.r-sparkles')
    if (!layer) return
    const spots = [
      [52, 60], [178, 54], [36, 130], [196, 128], [112, 26], [160, 220]
    ]
    for (const [x, y] of spots) {
      const el = document.createElementNS('http://www.w3.org/2000/svg', 'text')
      el.setAttribute('class', 'fx-sparkle')
      el.setAttribute('x', String(x))
      el.setAttribute('y', String(y))
      el.style.animationDelay = `${Math.random() * 0.25}s`
      el.textContent = '✦'
      layer.append(el)
      setTimeout(() => el.remove(), 1200)
    }
  }
}

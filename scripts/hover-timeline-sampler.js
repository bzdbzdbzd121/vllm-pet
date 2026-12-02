/**
 * hover-timeline-sampler.js — 时间线探针的渲染层采样器（阶段 0 取证用）
 *
 * 由 src/main/hover-timeline-probe.js 通过 webContents.executeJavaScript 注入，
 * 只在 VLLM_PET_PROBE_TIMELINE=1 的专用会话里存在；正常运行路径不会加载本文件。
 *
 * 职责只有一个：**如实采集**，不做任何判定。
 *   - 每 16ms 采一次 `.pet-scale` 的 computed opacity（transition 过程中拿到的是插值）
 *   - 把容器上的指针事件按渲染层时钟打点，用来和透明度时间线对齐
 *   - 时间轴统一用 performance.now() 相对 start() 的毫秒数
 *
 * 为什么只观察、不写状态：探针必须能测「未修改的 HEAD」（改前基线），
 * 任何顺手改 DOM/class 的行为都会改变被测对象。
 */
;(() => {
  const SAMPLE_MS = 16
  const MARK_EVENTS = ['pointermove', 'pointerleave', 'pointerover', 'pointercancel']
  const state = { t0: 0, samples: [], marks: [], timer: 0, bound: false }

  const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now())
  const rel = (t) => Math.round(t - state.t0)
  const stageEl = () => document.querySelector('.pet-stage')
  const isHovering = () => Boolean(stageEl()?.classList?.contains('is-hovering'))
  const readOpacity = () => {
    const el = document.querySelector('.pet-scale')
    if (!el || typeof getComputedStyle !== 'function') return null
    const v = Number(getComputedStyle(el).opacity)
    return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null
  }
  const record = () => {
    const opacity = readOpacity()
    if (opacity === null) return
    state.samples.push([rel(now()), opacity, isHovering() ? 1 : 0])
  }

  /** 事件打点：passive 监听、不阻止默认行为、不改任何状态 */
  const bind = () => {
    if (state.bound) return
    const el = document.getElementById('app')
    if (!el) return
    state.bound = true
    for (const type of MARK_EVENTS) {
      el.addEventListener(type, () => state.marks.push([rel(now()), type]), { passive: true })
    }
  }

  window.__hoverTimeline = {
    /** 清空并开始采样（立刻先采一条，作为 t=0 的基线） */
    start() {
      bind()
      state.samples = []
      state.marks = []
      state.t0 = now()
      record()
      state.timer = setInterval(record, SAMPLE_MS)
      return true
    },

    /** 显式锚点（驱动器在「发出移出」前后打点，用于对齐主进程与渲染层的时间轴） */
    mark(label) {
      state.marks.push([rel(now()), String(label).slice(0, 40)])
      return true
    },

    /** 停止采样并一次性交回原始时间线 */
    stop() {
      if (state.timer) {
        clearInterval(state.timer)
        state.timer = 0
      }
      record()
      return { samples: state.samples.slice(), marks: state.marks.slice(), sampleMs: SAMPLE_MS }
    },

    /** 几何/状态快照：驱动器用它选目标点、确认进入有效，并在进入失败时把矩形带进报错 */
    probe() {
      const box = (el) => {
        const r = el?.getBoundingClientRect?.()
        return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null
      }
      const appEl = document.getElementById('app')
      const appRect = appEl?.getBoundingClientRect?.()
      const st = stageEl()
      return {
        w: Math.round(appRect?.width || 0),
        h: Math.round(appRect?.height || 0),
        hovering: isHovering(),
        fadeEnabled: Boolean(st?.classList?.contains('hover-fade-enabled')),
        opacity: readOpacity(),
        appRect: box(appEl),
        scaleRect: box(document.querySelector('.pet-scale'))
      }
    }
  }
})()

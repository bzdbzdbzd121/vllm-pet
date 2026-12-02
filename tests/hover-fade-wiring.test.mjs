import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { normalizeHoverFade } from '../src/shared/hover-fade.js'
import { computeHoverRect, containsPoint } from '../src/shared/hover-region.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

/* ------------------------------------------------------------------
 * 极简 DOM 替身：足以实例化真实的 PetView 并驱动它的指针事件。
 * 断言的是**真实方法体**的行为（矩形判定/设置面板排除/脏标记/包装层），不是源码字符串。
 * ------------------------------------------------------------------ */
const rect = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top })
// 当前假 document：makeEl 造出来的元素靠它回答 ownerDocument（pet.js 用它测量文本宽度）
let activeDoc = null

function makeEl({ rect: r = rect(0, 0, 0, 0), textContent = '' } = {}) {
  const classes = new Set()
  const props = new Map()
  const children = []
  const el = {
    textContent,
    children,
    style: {
      cssText: '',
      setProperty: (k, v) => props.set(k, String(v)),
      getPropertyValue: (k) => props.get(k) || ''
    },
    classList: {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, on) => (on === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : on ? classes.add(c) : classes.delete(c))
    },
    className: '',
    get ownerDocument() { return activeDoc },
    set rect(v) { r = v },
    getBoundingClientRect: () => r,
    append: (...kids) => kids.forEach((k) => children.push(k)),
    appendChild: (k) => children.push(k),
    querySelector: () => null,
    addEventListener: () => {},
    offsetWidth: 1,
    _classes: classes,
    _props: props
  }
  return el
}

function loadPet({ boxes: sharedBoxes = {}, showStatus = true, statusText = '空闲中', warn = () => {}, clock = null } = {}) {
  // 浅拷贝：用例会平移几何（模拟滚动），不能污染共享的 BOXES
  const boxes = { ...sharedBoxes }
  const handlers = new Map()
  const doc = {
    hidden: false,
    addEventListener: (t, fn) => { handlers.set(`doc:${t}`, [fn]) },
    // 假排版：字宽 7px/字（含 CJK），让「气泡宽度上限」这条路径真正生效
    // （否则文本测到 0 宽，上限永远不生效，用例会空转成「两种实现都算出同一个数」）
    createElement: () => {
      const el = makeEl()
      Object.defineProperty(el, 'getBoundingClientRect', {
        value: () => rect(0, 0, [...String(el.textContent || '')].length * 7, 16)
      })
      return el
    },
    head: { append: () => {} },
    body: { append: () => {} },
    documentElement: { append: () => {} },
    dispatch: (t) => (handlers.get(`doc:${t}`) || []).forEach((fn) => fn({}))
  }
  activeDoc = doc
  const container = makeEl({ rect: boxes.container || rect(0, 0, 240, 280) })
  container.addEventListener = (type, fn) => {
    if (!handlers.has(type)) handlers.set(type, [])
    handlers.get(type).push(fn)
  }
  container.dispatch = (type, event) => (handlers.get(type) || []).forEach((fn) => fn(event))

  const win = { addEventListener: (t, fn) => { handlers.set(`win:${t}`, [...(handlers.get(`win:${t}`) || []), fn]) } }
  const resizeObservers = []
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; this.targets = []; resizeObservers.push(this) }
    observe(el) { this.targets.push(el) }
    unobserve(el) { this.targets = this.targets.filter((t) => t !== el) }
    disconnect() { this.targets = [] }
    fire() { this.cb([], this) }
  }
  const sandbox = {
    applySkinToStage: () => {},
    ResizeObserver: FakeResizeObserver,
    bobDurationFor: () => 1000,
    normalizeHoverFade,
    queueMicrotask,
    console: { warn: (...a) => warn(a.join(' ')) },
    document: doc,
    window: win,
    DOMParser: class { parseFromString() { throw new Error('no dom parser in test') } },
    XMLSerializer: class { serializeToString() { return '' } },
    setTimeout, clearTimeout
  }
  const src = read('src/renderer/robot/pet.js')
    .replace(/^import \{[^}]*\} from '\.\.\/skins\/skin-loader\.js'$/m, '')
    .replace(/^import \{[^}]*\} from '\.\.\/\.\.\/shared\/hover-fade\.js'$/m, '')
    .replace(/^import \{[^}]*\} from '\.\.\/\.\.\/shared\/hover-region\.js'$/m, '')
    .replace(/^export /gm, '')
  // hover-region 是纯函数，直接注入沙箱（等价于模块导入）
  sandbox.computeHoverRect = computeHoverRect
  sandbox.containsPoint = containsPoint
  const PetView = vm.runInNewContext(`${src}\n;PetView`, sandbox)

  const pet = new PetView(container, {
    skin: { robotSvg: '<svg/>' },
    scale: boxes.scale || 1,
    // 假时钟（可选）：合并窗与窗尾补发都靠它推进，用例不断真实等待
    ...(clock ? { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout } : {})
  })
  // 用可配置的几何替换构造函数里创建的元素（构造函数只负责结构，几何由测试给）
  pet.scaleWrap.getBoundingClientRect = () => boxes.scaleBox || boxes.container || rect(0, 0, 240, 280)
  const baseQuery = pet.stage.querySelector.bind(pet.stage)
  pet.stage.querySelector = (sel) => {
    if (sel === '.r-hover') return boxes.art ? makeEl({ rect: boxes.art }) : null
    if (sel === '.pet-shadow .r-shadow') return boxes.shadow ? makeEl({ rect: boxes.shadow }) : null
    if (sel === '.pet-status') return pet.statusEl
    return baseQuery(sel)
  }
  pet.statusEl.getBoundingClientRect = () => boxes.status || rect(92, 248, 149, 272)
  if (showStatus) pet.stage.classList.add('show-status')
  pet.setStatusLine(statusText)
  const fireResize = () => resizeObservers.filter((o) => o.targets.includes(container)).forEach((o) => o.fire())
  // 把世界整体上移 dy（等价于页面向下滚动 dy）：所有客户端矩形同步平移，尺寸不变
  const scrollBy = (dy) => {
    const shift = (r) => (r ? rect(r.left, r.top - dy, r.right, r.bottom - dy) : r)
    container.rect = shift(container.getBoundingClientRect())
    for (const k of ['container', 'scaleBox', 'art', 'shadow', 'status']) if (boxes[k]) boxes[k] = shift(boxes[k])
  }
  const fireScroll = (target = doc) => (handlers.get('win:scroll') || []).forEach((fn) => fn({ type: 'scroll', target }))
  return { pet, container, doc, win, boxes, resizeObservers, fireResize, scrollBy, fireScroll }
}

const pointer = (x, y, target = { closest: () => null }) => ({ clientX: x, clientY: y, target })
const onPanel = (x, y) => ({ clientX: x, clientY: y, target: { closest: (sel) => (sel === '.pet-settings' ? {} : null) } })

/**
 * 假时钟 + 假定时器：`advance(ms)` 按到期顺序执行回调（同刻按登记顺序）。
 * 用来在不真实等待的情况下推进 100ms 合并窗、窗尾补发与复核定时间隔。
 */
function makeClock(start = 1000) {
  let now = start
  let nextId = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      nextId += 1
      timers.set(nextId, { fn, at: now + Math.max(0, Number(ms) || 0) })
      return nextId
    },
    clearTimeout: (handle) => { timers.delete(handle) },
    advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
        if (!due) break
        const [id, t] = due
        timers.delete(id)
        now = t.at
        t.fn()
      }
      now = target
    },
    pending: () => timers.size
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

const BOXES = {
  container: rect(0, 0, 240, 280),
  art: rect(48, 17, 192, 225),
  shadow: rect(76, 223, 164, 241),
  status: rect(92, 248, 149, 272)
}

/* ---------------- 命中判定（矩形语义） ---------------- */

test('命中：矩形内（本体 / 阴影 / 文字 / 矩形里的空隙）都淡化', () => {
  const { pet } = loadPet({ boxes: BOXES })
  for (const [x, y, label] of [[120, 114, '本体内部'], [120, 36, '天线灯球'], [81, 195, '臂身空隙'], [120, 166, '头身缝隙'], [132, 36, '光晕环'], [120, 232, '地面阴影'], [120, 260, '状态文字']]) {
    pet.container.dispatch('pointermove', pointer(x, y))
    assert.ok(pet.stage.classList.contains('is-hovering'), `${label} (${x},${y}) 应命中`)
  }
})

test('命中：矩形外（左右空白 / 四角 / 容器外）不淡化', () => {
  const { pet } = loadPet({ boxes: BOXES })
  for (const [x, y, label] of [[20, 140, '左侧空白'], [225, 140, '右侧空白'], [5, 5, '左上角'], [-10, 140, '容器左侧外'], [120, -10, '容器上方外']]) {
    pet.container.dispatch('pointermove', pointer(x, y))
    assert.ok(!pet.stage.classList.contains('is-hovering'), `${label} (${x},${y}) 不应命中`)
  }
})

test('命中：闭区间边界（矩形左右上下边算命中，外面 0.1px 不算）', () => {
  const { pet } = loadPet({ boxes: BOXES })
  const rectNow = pet.getHoverRect()
  for (const [x, y] of [[rectNow.left, rectNow.top], [rectNow.right, rectNow.bottom]]) {
    pet.container.dispatch('pointermove', pointer(x, y))
    assert.ok(pet.stage.classList.contains('is-hovering'), `边界点 (${x},${y}) 应命中`)
  }
  pet.container.dispatch('pointermove', pointer(rectNow.left - 0.1, 100))
  assert.ok(!pet.stage.classList.contains('is-hovering'))
})

test('矩形算法：本体/阴影四周外扩 + 文字只纵向扩 → 裁剪到容器', () => {
  const { pet } = loadPet({ boxes: BOXES })
  // 本体/阴影并集 (48,17,192,241) 外扩 12 → (36,5,204,253)
  // 文字 (92,248,149,272) 纵向扩 12 → (92,236,149,284)，横向不扩（左右仍 92/149）
  // union → (36,5,204,284) → 裁剪到容器 → 底边 280（= v0.3.0 的可停区，v0.3.1 曾缩到 272）
  assert.deepEqual(pet.getHoverRect(), { left: 36, top: 5, right: 204, bottom: 280 })
})

test('命中：设置面板上不淡化（即使落在矩形内）', () => {
  const { pet } = loadPet({ boxes: BOXES })
  pet.container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))
  pet.container.dispatch('pointermove', onPanel(120, 114))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '面板上必须不淡化')
})

test('缺 .r-hover：用 .pet-scale 兜底，功能照常（不告警、不失效）', () => {
  const warns = []
  const { pet } = loadPet({ boxes: { ...BOXES, art: null }, warn: (m) => warns.push(m) })
  pet.setHoverFade({ enabled: true })
  pet.container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'), '缺分组也必须命中（用 .pet-scale 的包围盒）')
  return new Promise((r) => setTimeout(r, 0)).then(() => assert.deepEqual(warns, [], '不得再告警 .r-hover 缺失'))
})

/* ---------------- 状态文字显隐 ---------------- */

test('状态文字隐藏：文字行不再命中；本体/阴影仍命中', () => {
  const { pet } = loadPet({ boxes: BOXES, statusText: '' })
  assert.ok(!pet.stage.classList.contains('show-status'))
  pet.container.dispatch('pointermove', pointer(120, 260))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '文字隐藏后原文字位置不应命中')
  pet.container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))
})

test('状态文字出现后命中区随之变大（脏标记生效）', () => {
  const { pet } = loadPet({ boxes: BOXES, statusText: '' })
  const before = pet.getHoverRect()
  pet.setStatusLine('推理中 ×3 · KV cache 87% · 12.3 tok/s')
  pet.statusEl.getBoundingClientRect = () => rect(10, 248, 230, 272)
  const after = pet.getHoverRect()
  assert.ok(after.left < before.left, '文字变宽后命中矩形应变宽')
  pet.container.dispatch('pointermove', pointer(30, 250))
  assert.ok(pet.stage.classList.contains('is-hovering'), '新矩形内的点应命中')
})

/* ---------------- 脏标记：懒计算，不逐帧重算 ---------------- */

test('脏标记：几何变化才重算，正常判定不重算', () => {
  const { pet } = loadPet({ boxes: BOXES })
  pet.getHoverRect()
  let calls = 0
  const orig = pet.stage.querySelector
  pet.stage.querySelector = (sel) => { if (sel === '.r-hover') calls++; return orig(sel) }
  pet.container.dispatch('pointermove', pointer(120, 114))
  pet.container.dispatch('pointermove', pointer(121, 115))
  assert.equal(calls, 0, '状态未变时不应重算矩形')
  pet.setStatusLine('新文字')
  pet.container.dispatch('pointermove', pointer(120, 114))
  assert.ok(calls > 0, '文字变化后必须重算一次')
})

test('脏标记：setScale / setStatusFontSize / setState / celebrate / applySkin 都置脏', () => {
  const { pet } = loadPet({ boxes: BOXES })
  for (const [name, act] of [
    ['setScale', () => pet.setScale(2)],
    ['setStatusFontSize', () => pet.setStatusFontSize(14)],
    ['setState', () => pet.setState('busy-3')],
    ['applySkin', () => pet.applySkin({})]
  ]) {
    pet.getHoverRect()
    assert.equal(pet._hoverRectDirty, false, `${name} 之前应为干净`)
    act()
    assert.equal(pet._hoverRectDirty, true, `${name} 必须置脏`)
  }
  pet.getHoverRect()
  pet.celebrate()
  assert.equal(pet._hoverRectDirty, true, 'celebrate 必须置脏')
})

/* ---------------- 事件绑定 / 复位 ---------------- */

test('绑定：事件挂容器（不是舞台），且不绑 pointerout/mouse*', () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  for (const type of ['pointermove', 'pointerover', 'pointerleave', 'pointercancel']) {
    assert.ok((container._handlers?.get?.(type)?.length ?? 0) >= 0)
  }
  const src = read('src/renderer/robot/pet.js')
  assert.match(src, /this\.container\.addEventListener\('pointermove'/)
  assert.match(src, /this\.container\.addEventListener\('pointerover'/)
  assert.match(src, /this\.container\.addEventListener\('pointerleave'/)
  assert.match(src, /this\.container\.addEventListener\('pointercancel'/)
  assert.doesNotMatch(src, /this\.stage\.addEventListener\('pointer/)
  assert.doesNotMatch(src, /addEventListener\(\s*['"](pointerout|mouseover|mouseout|mouseenter|mouseleave)/)
  assert.doesNotMatch(src, /elementFromPoint/, '不得用 elementFromPoint 轮询')
})

test('复位：pointerleave / pointercancel / blur / 页面隐藏 都清状态', () => {
  const { pet, container, doc } = loadPet({ boxes: BOXES })
  for (const trigger of ['pointerleave', 'pointercancel', 'blur', 'visibility']) {
    container.dispatch('pointermove', pointer(120, 114))
    assert.ok(pet.stage.classList.contains('is-hovering'), `${trigger}: 前置应悬停`)
    if (trigger === 'blur') container.dispatch('win:blur', {})
    else if (trigger === 'visibility') { doc.hidden = true; doc.dispatch('visibilitychange') }
    else container.dispatch(trigger, {})
    assert.ok(!pet.stage.classList.contains('is-hovering'), `${trigger} 后必须复位`)
  }
})

test('复位：关闭开关清状态，重新开启不带回旧状态', () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  pet.setHoverFade({ enabled: true })
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))
  pet.setHoverFade({ enabled: false })
  assert.ok(!pet.stage.classList.contains('is-hovering'))
  pet.setHoverFade({ enabled: true })
  assert.ok(!pet.stage.classList.contains('is-hovering'), '重开需等下一条指针事件')
})

test('换肤：状态保留（不再清锁存），只重算矩形', () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))
  pet.applySkin({})
  assert.ok(pet.stage.classList.contains('is-hovering'), '换肤不应清掉悬停状态')
  assert.equal(pet._hoverRectDirty, true, '换肤后必须重算矩形')
})

/* ---------------- 穿透会话（阶段 2）：状态源切换 / 播种 / 失焦忽略 / 降级 ---------------- */

test('穿透会话：进入时保留状态（不闪），外部光标接管判定', () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'), '前提：指针模式下已淡化')

  pet.setClickThroughHover(true)
  assert.ok(pet.stage.classList.contains('is-hovering'), '进入穿透会话不得先清状态（否则会闪一下）')
  assert.equal(pet.isClickThroughHover(), true)

  // 主进程兜底光标（归一化 0..1，相对窗口内容区 240×280）
  pet.setExternalCursor({ nx: 0.5, ny: 0.4 }) // (120, 112) 在矩形内
  assert.ok(pet.stage.classList.contains('is-hovering'), '外部光标落在矩形内 → 保持淡化')
  pet.setExternalCursor({ nx: 0.02, ny: 0.98 }) // (4.8, 274) 在矩形外（左边界 36）
  assert.ok(!pet.stage.classList.contains('is-hovering'), '外部光标落在矩形外 → 取消淡化')
  pet.setExternalCursor({ nx: 0.5, ny: 0.4 })
  assert.ok(pet.stage.classList.contains('is-hovering'))
  pet.setExternalCursor(null)
  assert.ok(!pet.stage.classList.contains('is-hovering'), 'null（不在窗口内/未知）→ 清状态')
})

test('穿透会话：非会话状态下的外部光标一律忽略（不打架）', () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  assert.equal(pet.setExternalCursor({ nx: 0.5, ny: 0.4 }), false, '指针模式不接外部来源')
  assert.ok(!pet.stage.classList.contains('is-hovering'))
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'), '指针模式仍由本地事件驱动')
})

test('穿透会话：blur / 页面隐藏不再误清（普通模式保持 v0.2.0 行为）', () => {
  const { pet, container, doc } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)

  container.dispatch('win:blur', {})
  assert.ok(pet.stage.classList.contains('is-hovering'), '穿透会话内失焦不得清状态（窗口几乎不会获得焦点）')
  doc.hidden = true
  doc.dispatch('visibilitychange')
  assert.ok(pet.stage.classList.contains('is-hovering'), '穿透会话内页面隐藏不清（由主进程推 null 负责）')

  // pointerleave 仍然会问一次主进程再决定（没接线时默认按离开处理，fail-closed）
  container.dispatch('pointerleave', {})
  assert.ok(!pet.stage.classList.contains('is-hovering'), '未接确认通道时 pointerleave 仍复位（fail-closed）')

  // 退出会话 → 失焦复位恢复
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))
  pet.setClickThroughHover(false)
  assert.ok(!pet.stage.classList.contains('is-hovering'), '退出会话要清一次状态')
  container.dispatch('pointermove', pointer(120, 114))
  container.dispatch('win:blur', {})
  assert.ok(!pet.stage.classList.contains('is-hovering'), '回到指针模式后 blur 复位照旧')
  assert.equal(pet.isClickThroughHover(), false)
})

test('穿透会话的 pointerleave 必须经主进程确认：确认仍在窗口内 → 保持淡化（v0.3.2 Windows 缺陷）', async () => {
  // 用户症状：只有开穿透时，手停在宠物上「淡一下就恢复」。窗口 setIgnoreMouseEvents(true,{forward:true})
  // 时命中测试不认这扇窗，Windows 上可能手一停就补发一个 pointerleave —— 直接采信就会清掉锁存。
  const { pet, container } = loadPet({ boxes: BOXES })
  const asks = []
  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)
  assert.ok(pet.stage.classList.contains('is-hovering'), '前提：穿透会话内已淡化')

  pet.onVerifyLeave = () => { asks.push(1); return Promise.resolve({ clickThrough: true, cursor: { nx: 0.5, ny: 0.4 } }) }
  container.dispatch('pointerleave', {})
  assert.equal(asks.length, 1, '穿透会话里必须问主进程')
  assert.ok(pet.stage.classList.contains('is-hovering'), 'confirmed: 主进程说光标仍在窗口内 → 不得清状态')
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(pet.stage.classList.contains('is-hovering'), '微任务结束后仍然保持淡化')
})

test('穿透会话的 pointerleave：主进程确认「不在窗口内」→ 复位（明确的离开）', async () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)
  pet.onVerifyLeave = () => Promise.resolve({ clickThrough: true, cursor: null })
  container.dispatch('pointerleave', {})
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '主进程报 null（窗口外/未知）→ 必须复位')
})

test('穿透会话的 pointerleave：确认失败/抛错 → 复位（fail-closed）', async () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)
  pet.onVerifyLeave = () => Promise.reject(new Error('ipc down'))
  container.dispatch('pointerleave', {})
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '确认失败也必须复位')

  await new Promise((r) => setTimeout(r, 130)) // 越过 100ms 合并窗，让第二次 leave 真的发起确认
  container.dispatch('pointermove', pointer(120, 114))
  pet.onVerifyLeave = () => { throw new Error('boom') }
  container.dispatch('pointercancel', {})
  assert.ok(!pet.stage.classList.contains('is-hovering'), '同步抛错也要复位')
})

test('非穿透会话：pointerleave 直接复位，不调用确认通道（保持 v0.2.0 时序）', () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  let asked = 0
  pet.onVerifyLeave = () => { asked += 1; return Promise.resolve({ clickThrough: false, cursor: null }) }
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))
  container.dispatch('pointerleave', {})
  assert.equal(asked, 0, '指针模式不需要确认（窗口可命中，leave 可信）')
  assert.ok(!pet.stage.classList.contains('is-hovering'), '必须同步复位')
})

test('竞态：迟到的「窗外」确认不得清掉期间由有效 move 新建的悬停', async () => {
  // 序列：pointerleave（发起确认）→ 有效 pointermove（重新确认悬停）→ 确认迟到并返回 null
  // 若只在「发起/会话切换」时递增代次，这一步会把刚建立的悬停清掉（审查用 harness 复现过）。
  const { pet, container } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)
  let release
  pet.onVerifyLeave = () => new Promise((r) => { release = r })
  container.dispatch('pointerleave', {})          // 确认在飞
  container.dispatch('pointermove', pointer(120, 114)) // 期间又真的悬停了（状态不翻转，也必须续期）
  assert.ok(pet.stage.classList.contains('is-hovering'), '前提：move 之后是悬停态')
  release({ clickThrough: true, cursor: null })   // 迟到的「窗外」
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(pet.stage.classList.contains('is-hovering'), '迟到的「窗外」必须作废（不得清掉新建的悬停）')
})

test('反向：没有新的有效 move 时，代次相同的「窗外」确认仍必须复位', async () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)
  let release
  pet.onVerifyLeave = () => new Promise((r) => { release = r })
  container.dispatch('pointerleave', {})
  release({ clickThrough: true, cursor: null })
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '没有新 move → 确认有效 → 必须复位')
})

/* ------------------------------------------------------------------
 * 阶段 2（D2 + D3）：合并窗「前沿立即 + 窗尾补发」，裁决按矩形和解。
 * 用例用假时钟推进 100ms 窗 —— 不断真实等待，也不会让补发定时器漏到别的用例里。
 * ------------------------------------------------------------------ */

/** 建一个已进入穿透会话、已悬停的 PetView；verdicts 按顺序喂给每次确认 */
function clickThroughPet({ clock = null, boxes = BOXES, verdicts = [] } = {}) {
  const loaded = loadPet({ boxes, clock })
  loaded.container.dispatch('pointermove', pointer(120, 114))
  loaded.pet.setClickThroughHover(true)
  const calls = []
  loaded.pet.onVerifyLeave = () => {
    const v = verdicts.length ? verdicts.shift() : { clickThrough: true, cursor: null }
    calls.push(v)
    return v && typeof v.then === 'function' ? v : Promise.resolve(v)
  }
  return { ...loaded, calls }
}

const INSIDE_RECT = { clickThrough: true, cursor: { nx: 0.5, ny: 0.4 } } // 120,112 → 矩形内
const isHovering = (pet) => pet.stage.classList.contains('is-hovering')

test('U3 穿透：3 连 leave（中间零 move）→ 确认 ≤2 次，最后一次 leave 之后仍有一次确认，终态按该裁决', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  container.dispatch('pointerleave', {})
  container.dispatch('pointercancel', {})
  container.dispatch('pointerleave', {})
  assert.equal(calls.length, 1, '前沿立即：第一条 leave 立刻发起确认（不引入 100ms 恢复延迟）')
  assert.equal(pet._leaveState().dropped, 2, '窗内被丢弃的 leave 要记账')
  assert.equal(pet._leaveState().dirty, true, '被丢弃的 leave 必须标记待补发')
  await flush() // 前沿确认结算（真实环境里 IPC 1~2ms 就回来了）
  clock.advance(100)
  assert.ok(calls.length <= 2, `确认次数必须 ≤2（IPC 不放大），实际 ${calls.length}`)
  assert.equal(calls.length, 2, '最后一次 leave 之后必须存在一次确认（I2）')
  assert.equal(isHovering(pet), false, '终态 = 该确认的裁决（窗外 → 复位）')
})

test('U1 穿透：leave → move(内) → leave（<100ms），裁决窗外 → 确认 2 次且终态复位', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  container.dispatch('pointerleave', {})
  container.dispatch('pointermove', pointer(120, 114)) // 代次递增：在飞结果作废
  container.dispatch('pointerleave', {}) // 被合并窗吞掉 → 必须补发
  assert.equal(calls.length, 1)
  await flush()
  clock.advance(100)
  assert.equal(calls.length, 2, `最后一次 leave 必须补发确认，实际 ${calls.length}`)
  await flush() // 补发确认结算
  assert.equal(isHovering(pet), false, '补发裁决为窗外 → 必须复位（改前这里是挂住）')
  assert.equal(clock.pending(), 0, '结算后不得残留定时器')
})

test('U2 穿透：同上但裁决在矩形内 → 仍淡化、确认 2 次（不得误清）', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock, verdicts: [{ ...INSIDE_RECT }, { ...INSIDE_RECT }] })
  container.dispatch('pointerleave', {})
  container.dispatch('pointermove', pointer(120, 114))
  container.dispatch('pointerleave', {})
  await flush()
  clock.advance(100)
  assert.equal(calls.length, 2)
  assert.equal(isHovering(pet), true, '裁决在矩形内 → 保持淡化')
})

test('U3b 穿透：在飞时又来一条 leave（dirty）→ 结算后不早于窗尾补发（IPC 下限）', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  const pending = []
  pet.onVerifyLeave = () => { calls.push('ok'); return new Promise((r) => { pending.push(r) }) }
  container.dispatch('pointerleave', {}) // 前沿确认（在飞）
  container.dispatch('pointerleave', {}) // 合并 → dirty → 挂窗尾定时器
  assert.equal(calls.length, 1)
  assert.equal(pet._leaveState().dirty, true)
  assert.equal(clock.pending(), 1, '窗尾定时器已挂')
  pending.shift()({ clickThrough: true, cursor: null }) // 结算（窗还没过完）
  await flush()
  assert.equal(calls.length, 1, '结算不得立刻再发：否则风暴期等于按 leave 频率发 IPC')
  assert.equal(isHovering(pet), false, '本轮裁决为窗外 → 已复位（终态最多晚一个窗）')
  clock.advance(100)
  assert.equal(calls.length, 2, '窗尾必须补发（被吞的 leave 仍有人负责）')
  assert.equal(clock.pending(), 0)
  assert.equal(isHovering(pet), false)
})

test('补发下限的另一面：在飞确认跨过窗尾仍未结算 → 结算后立刻补发（不再多等一个窗）', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  const pending = []
  pet.onVerifyLeave = () => { calls.push('ok'); return new Promise((r) => { pending.push(r) }) }
  container.dispatch('pointerleave', {}) // 前沿确认（在飞）
  container.dispatch('pointerleave', {}) // 合并 → dirty
  clock.advance(100) // 窗尾：在飞 → 顺延
  assert.equal(calls.length, 1, '在飞未结算：窗尾不得发确认')
  assert.equal(clock.pending(), 1, '必须顺延一个窗')
  clock.advance(20)
  pending.shift()({ clickThrough: true, cursor: null }) // 已过窗尾才结算
  await flush()
  assert.equal(calls.length, 2, '过了窗尾后结算 → 必须立刻补发（把顺延的尾巴切掉）')
  assert.equal(clock.pending(), 0, '顺延的定时器必须被取消')
})

test('U4 穿透：已结算的窗仍可能吞下一条 leave → 必须重新确认（终态按新裁决）', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock, verdicts: [{ ...INSIDE_RECT }, { clickThrough: true, cursor: null }] })
  container.dispatch('pointerleave', {})
  assert.equal(calls.length, 1)
  await flush()
  assert.equal(isHovering(pet), true, '第一条裁决在矩形内 → 保持')
  clock.advance(60)
  container.dispatch('pointerleave', {}) // 距上次发起 60ms → 合并：不立刻发
  assert.equal(calls.length, 1, '窗内不立刻发（保持 IPC 不放大）')
  await flush()
  clock.advance(40) // 窗尾
  assert.equal(calls.length, 2, '已结算的窗也不能继续吞（必须补发）')
  await flush()
  assert.equal(isHovering(pet), false, '终态按新裁决（窗外）')
})

test('U7 穿透：裁决 clickThrough:false（会话已结束）→ 必须复位', async () => {
  const { pet, container } = clickThroughPet({ verdicts: [{ clickThrough: false, cursor: null }] })
  container.dispatch('pointerleave', {})
  await flush()
  assert.equal(isHovering(pet), false)
})

test('U8 穿透：确认 reject / 同步抛错 → 复位且不残留（后续 leave 仍能确认）', async () => {
  const clock = makeClock()
  const rejected = Promise.reject(new Error('boom'))
  const a = clickThroughPet({ clock, verdicts: [rejected, { clickThrough: true, cursor: null }] })
  a.container.dispatch('pointerleave', {})
  await flush()
  assert.equal(isHovering(a.pet), false, 'reject 必须 fail-closed（复位）')
  const st = a.pet._leaveState()
  assert.equal(st.inFlight, false, 'inFlight 不得残留')
  assert.equal(st.dirty, false, 'dirty 不得残留')
  assert.equal(st.timer, 0, '定时器不得残留')
  clock.advance(500)
  a.container.dispatch('pointerleave', {})
  await flush()
  assert.equal(a.calls.length, 2, `后续 leave 必须能正常确认，实际 ${a.calls.length}`)

  const b = clickThroughPet()
  b.pet.onVerifyLeave = () => { throw new Error('sync') }
  b.container.dispatch('pointerleave', {})
  assert.equal(isHovering(b.pet), false, '同步抛错必须 fail-closed')
  assert.equal(b.pet._leaveState().inFlight, false)
  assert.equal(b.pet._leaveState().timer, 0)
})

test('U9 穿透：裁决坐标在窗内但矩形外 → 必须复位（D3 不依赖 sync 的顺带推送）', async () => {
  const { pet, container } = clickThroughPet({ verdicts: [{ clickThrough: true, cursor: { nx: 0.02, ny: 0.4 } }] })
  container.dispatch('pointerleave', {})
  await flush()
  assert.equal(isHovering(pet), false, 'x=4.8 在矩形左边界 36 之外 → 必须清')
})

test('U9b 穿透：裁决坐标在矩形内 → 保持淡化（矩形和解的正面）', async () => {
  const { pet, container } = clickThroughPet({ verdicts: [{ clickThrough: true, cursor: { nx: 0.5, ny: 0.5 } }] })
  container.dispatch('pointerleave', {})
  await flush()
  assert.equal(isHovering(pet), true, 'x=120 y=140 在矩形 [36,5,204,280] 内 → 保持')
})

test('跨来源竞态：external-null 清掉后，旧的在飞裁决不得把淡化重新点亮', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  let release
  pet.onVerifyLeave = () => { calls.push('ok'); return new Promise((r) => { release = r }) }
  container.dispatch('pointerleave', {}) // 在飞确认
  pet.setExternalCursor(null) // 主进程推「不在窗口内」→ 清
  assert.equal(isHovering(pet), false, 'external-null 必须立刻清')
  release({ clickThrough: true, cursor: { nx: 0.5, ny: 0.5 } }) // 旧裁决：矩形内
  await flush()
  assert.equal(isHovering(pet), false, '旧的在飞裁决不得把 external-null 清掉的状态点亮')
  clock.advance(500)
  assert.equal(calls.length, 1, 'external 已经给出结论，不得再补发')
})

test('跨来源竞态（反向）：external 判为矩形内之后，旧的在飞裁决不得把它清掉', async () => {
  const clock = makeClock()
  const { pet, container } = clickThroughPet({ clock })
  let release
  pet.onVerifyLeave = () => new Promise((r) => { release = r })
  container.dispatch('pointerleave', {}) // 在飞确认（结果将是「窗外」）
  pet.setExternalCursor({ nx: 0.5, ny: 0.5 }) // 主进程推「在矩形内」→ 保持/点亮
  assert.equal(isHovering(pet), true)
  release({ clickThrough: true, cursor: null }) // 旧裁决：窗外
  await flush()
  assert.equal(isHovering(pet), true, '旧裁决不得清掉更新的 external 判定')
})

test('反馈边（确认 → external 推送）：5ms 与 16ms 风暴 1s 内均 ≤11 次确认', async () => {
  for (const stepMs of [5, 16]) {
    const clock = makeClock()
    const { pet, container, calls } = clickThroughPet({ clock })
    // 真实接线：hover:cursor:get 会走 sync() → emit(payload, true, 'sync')，即每次确认都伴随一次推送
    pet.onVerifyLeave = () => {
      calls.push('ok')
      pet.setExternalCursor({ nx: 0.5, ny: 0.5 })
      return Promise.resolve({ clickThrough: true, cursor: { nx: 0.5, ny: 0.5 } })
    }
    for (let t = 0; t < 1000; t += stepMs) {
      container.dispatch('pointerleave', {})
      clock.advance(stepMs)
      await flush()
    }
    assert.ok(calls.length <= 11, `${stepMs}ms 风暴下确认次数必须 ≤11（≤1 次/100ms），实际 ${calls.length}`)
    assert.ok(calls.length >= 9, `${stepMs}ms 风暴下不得停止确认，实际 ${calls.length}`)
  }
})

test('跨来源仲裁只作废在飞裁决，不得重置合并窗（窗口平滑性）', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  container.dispatch('pointerleave', {})
  assert.equal(calls.length, 1)
  pet.setExternalCursor({ nx: 0.5, ny: 0.5 }) // 推送（真实接线里紧跟确认而来）
  clock.advance(10)
  container.dispatch('pointerleave', {}) // 距上次发起 10ms → 必须被合并
  assert.equal(calls.length, 1, 'external 推送不得重置窗基准（否则这条 leave 会立刻再发一次 IPC）')
  assert.equal(pet._leaveState().dirty, true, '被合并的 leave 仍要记 dirty')
  clock.advance(90)
  assert.equal(calls.length, 2, '窗尾照常补发（被吞的 leave 仍有人负责）')
})

test('external-null 是结论不是待办：撤销待补发，之后不得再发确认', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  container.dispatch('pointerleave', {}) // 前沿确认
  container.dispatch('pointerleave', {}) // 合并 → dirty → 窗尾定时器
  assert.equal(pet._leaveState().dirty, true)
  pet.setExternalCursor(null) // 主进程明说「不在窗口内」→ 已有结论
  assert.equal(isHovering(pet), false, 'external-null 必须立刻复位')
  assert.equal(pet._leaveState().dirty, false, 'dirty 必须撤销（否则窗尾还会再发一次 IPC）')
  clock.advance(500)
  await flush()
  assert.equal(calls.length, 1, 'external-null 已给结论，不得再补发')
  assert.equal(clock.pending(), 0)
})

test('U9c 穿透：裁决坐标非有限值 → 复位，reason 用 -outside-invalid', async () => {
  const { pet, container } = clickThroughPet({ verdicts: [{ clickThrough: true, cursor: { nx: 'x', ny: 0 } }] })
  const lines = []
  pet.onDebug = (m) => lines.push(m)
  pet.setDebugHover(true)
  container.dispatch('pointerleave', {})
  await flush()
  assert.equal(isHovering(pet), false, '非法坐标必须 fail-closed')
  assert.ok(
    lines.some((l) => /reason=pointerleave-outside-invalid/.test(l)),
    `reason 必须区分非法坐标系，实际 ${lines.filter((l) => l.startsWith('clear')).join(' | ')}`
  )
})

test('补发放弃：确认一直不结算 → 窗尾顺延最多 LEAVE_VERIFY_MAX_RETRIES 次后停止，不留定时器链', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  pet.onVerifyLeave = () => { calls.push('ok'); return new Promise(() => {}) } // 永不结算
  container.dispatch('pointerleave', {}) // 前沿确认（永久在飞）
  container.dispatch('pointerleave', {}) // 合并 → dirty → 窗尾定时器
  await flush()
  assert.equal(calls.length, 1, '在飞未结算时不得发第二次确认')
  clock.advance(5000)
  assert.equal(calls.length, 1, '顺延到上限后必须放弃，不得再发')
  assert.equal(clock.pending(), 0, '放弃后不得残留定时器（否则定时器链永久跑）')
})

test('U10 穿透：确认在飞时会话结束 → 旧结果作废，推进时钟不再发确认、不残留定时器', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  let release
  pet.onVerifyLeave = () => { calls.push('inflight'); return new Promise((r) => { release = r }) }
  container.dispatch('pointerleave', {})
  pet.setClickThroughHover(false) // 退出会话
  clock.advance(1000)
  await flush()
  assert.equal(calls.length, 1, '退出会话后不得再发确认')
  assert.equal(clock.pending(), 0, '不得残留定时器')
  release({ clickThrough: true, cursor: null }) // 迟到的旧结果
  await flush()
  assert.equal(isHovering(pet), false, '退出会话已清；旧结果不得把状态带回来')
})

test('U11 穿透：关功能 / power:pause 后推进时钟 → 不得发确认、不得残留定时器', async () => {
  for (const [label, stop] of [
    ['setHoverFade(false)', (pet) => pet.setHoverFade({ enabled: false })],
    ['power-pause', (pet) => pet.clearHoverState('power-pause')]
  ]) {
    const clock = makeClock()
    const { pet, container, calls } = clickThroughPet({ clock })
    container.dispatch('pointerleave', {}) // 前沿确认
    container.dispatch('pointerleave', {}) // 合并 → dirty → 挂窗尾补发
    await flush()
    const before = calls.length
    stop(pet)
    clock.advance(1000)
    await flush()
    assert.equal(calls.length, before, `${label} 之后不得再发确认`)
    assert.equal(clock.pending(), 0, `${label} 之后不得残留定时器`)
    assert.equal(pet._leaveState().dirty, false, `${label} 之后 dirty 必须清`)
  }
})

test('U12 指针模式：pointerleave 同步复位、确认 0 次', () => {
  const { pet, container, calls } = clickThroughPet()
  pet.setClickThroughHover(false)
  pet.clearHoverState('test')
  container.dispatch('pointermove', pointer(120, 114))
  assert.equal(isHovering(pet), true)
  container.dispatch('pointerleave', {})
  assert.equal(isHovering(pet), false, '指针模式 leave 必须同步复位')
  assert.equal(calls.length, 0, '指针模式不得发起确认')
})

test('移出后无后续事件：单次 leave 一次确认即复位，干净离开零附加延迟、零残留', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  container.dispatch('pointerleave', {})
  await flush()
  assert.equal(calls.length, 1, '单次干净离开只发一次确认')
  assert.equal(isHovering(pet), false, '无需后续事件即可复位')
  clock.advance(500)
  await flush()
  assert.equal(calls.length, 1, '干净离开不得补发')
  assert.equal(clock.pending(), 0)
})

test('IPC 上界（慢 IPC）：5ms 一条 leave、确认 10ms 才结算（结算时必有新 leave）→ 1s 内 ≤11 次', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  let inflight = []
  pet.onVerifyLeave = () => {
    calls.push('ok')
    // 慢 IPC：10ms 才回来 → 结算时窗内已经有新的 leave（dirty=true）
    return new Promise((r) => { inflight.push({ release: r, dueAt: clock.now() + 10 }) })
  }
  for (let i = 0; i < 200; i += 1) {
    container.dispatch('pointerleave', {})
    clock.advance(5)
    for (const item of inflight.filter((x) => x.dueAt <= clock.now())) item.release({ clickThrough: true, cursor: null })
    inflight = inflight.filter((x) => x.dueAt > clock.now())
    await flush()
  }
  assert.ok(calls.length <= 11, `慢 IPC 下确认次数必须 ≤11（≤1 次/100ms），实际 ${calls.length}`)
  assert.ok(calls.length >= 9, `风暴期不得停止确认，实际 ${calls.length}`)
})

test('抖动：边界上来回 200ms（各 10ms）后停手 → 终态随最后一次裁决，确认次数受 100ms 窗约束', async () => {
  const clock = makeClock()
  const { pet, container, calls } = clickThroughPet({ clock })
  for (let i = 0; i < 10; i += 1) {
    container.dispatch('pointermove', pointer(120, 114))
    clock.advance(10)
    await flush()
    container.dispatch('pointerleave', {}) // 默认裁决：窗外
    clock.advance(10)
    await flush()
  }
  clock.advance(200)
  await flush()
  assert.equal(isHovering(pet), false, '停手后 200ms 内必须按最后一次裁决复位')
  assert.ok(calls.length <= 6, `确认次数必须有界（≤1 次/100ms），实际 ${calls.length}`)
  assert.ok(calls.length >= 2, `抖动期间必须真的在确认（否则断言空转），实际 ${calls.length}`)
  assert.equal(clock.pending(), 0)
})

test('IPC 上界：5ms 一条 leave 持续 1s → 确认 ≤11 次（≤1 次/100ms，与改前持平）', async () => {
  const clock = makeClock()
  const { container, calls } = clickThroughPet({ clock, verdicts: [] })
  for (let i = 0; i < 200; i += 1) {
    container.dispatch('pointerleave', {})
    clock.advance(5)
    await flush()
  }
  assert.ok(calls.length <= 11, `风暴期确认次数必须 ≤11，实际 ${calls.length}`)
  assert.ok(calls.length >= 9, `风暴期不得停止确认，实际 ${calls.length}`)
})

test('离开确认期间会话结束 → 复位（结果不跨会话复用）', async () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)
  let resolve
  pet.onVerifyLeave = () => new Promise((r) => { resolve = r })
  container.dispatch('pointerleave', {})
  pet.setClickThroughHover(false) // 期间退出会话 → 已经清过一次
  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)
  // 旧确认此刻才回来，而且内容是「窗口外」（若被采信就会清掉新会话的状态）
  resolve({ clickThrough: true, cursor: null })
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(pet.stage.classList.contains('is-hovering'), '旧的确认结果必须作废（不得清掉新会话的状态）')
})

test('诊断日志：VLLM_PET_DEBUG_HOVER 打开时输出状态源与清状态调用栈，默认关闭零输出', () => {
  const off = loadPet({ boxes: BOXES })
  let offLines = 0
  off.pet.onDebug = () => { offLines += 1 }
  off.container.dispatch('pointermove', pointer(120, 114))
  off.pet.clearHoverFade('test')
  assert.equal(offLines, 0, '默认关闭：一条日志都不发')

  const on = loadPet({ boxes: BOXES })
  const lines = []
  on.pet.onDebug = (m) => lines.push(m)
  on.pet.setDebugHover(true)
  on.container.dispatch('pointermove', pointer(120, 114)) // 本地指针来源
  on.pet.setClickThroughHover(true)
  on.pet.setExternalCursor({ nx: 0.5, ny: 0.4 }) // 主进程来源
  on.pet.clearHoverFade('unit-test') // 清状态
  const all = lines.join('\n')
  assert.match(all, /pointer: \(120,114\)/, '必须记录指针来源的判定')
  assert.match(all, /external: nx=0\.500/, '必须记录主进程光标来源')
  assert.match(all, /mode: clickThroughHover=true/, '必须记录模式切换')
  assert.match(all, /clear reason=unit-test/, '清状态必须带原因')
  assert.match(all, /调用栈/, '清状态必须带调用栈')
})

test('阶段 0 诊断字段：时间戳 / 矩形四边 / 代次 / 合并窗 count,dropped,inFlight / 清状态原因', async () => {
  const { pet, container, doc } = loadPet({ boxes: BOXES })
  const lines = []
  pet.onDebug = (m) => lines.push(m)
  pet.setDebugHover(true)

  // 指针判定：事件时间戳 + 矩形四边 + 代次（现场只能靠这些字段对齐时间线）
  const cleared = (reason) => lines.some((l) => l.startsWith(`clear reason=${reason}`))
  container.dispatch('pointermove', { clientX: 120, clientY: 114, timeStamp: 1234.5, target: { closest: () => null } })
  const moveLine = lines.find((l) => l.startsWith('pointer: (120,114)'))
  assert.ok(moveLine, '指针判定行必存在')
  assert.match(moveLine, /ts=1234\.5/)
  assert.match(moveLine, /rect=\[36\.0,5\.0,204\.0,280\.0\]/)
  assert.match(moveLine, /seq=1/)
  assert.match(lines.find((l) => l.startsWith('latch: hovering=true')), /seq=1/)

  // 穿透会话：第一次确认“光标仍在窗内”→ 结算为 inFlight=false；
  // 同窗内第二条 leave 被合并丢弃 → 日志里必须能读出 count=2 dirty=true inFlight=false
  pet.setClickThroughHover(true)
  let release
  pet.onVerifyLeave = () => new Promise((r) => { release = r })
  container.dispatch('pointerleave', { timeStamp: 2000 })
  release({ clickThrough: true, cursor: { nx: 0.5, ny: 0.4 } })
  await new Promise((r) => setTimeout(r, 0))
  container.dispatch('pointercancel', { timeStamp: 2050 })
  const mergeLine = lines.find((l) => /leave-verify\(pointercancel\) 合并/.test(l))
  assert.ok(mergeLine, '合并事件必须出现在日志里')
  assert.match(mergeLine, /count=2/)
  assert.match(mergeLine, /dropped=1/, 'dropped 实读：窗内被合并、由补发覆盖的 leave 只有 1 条')
  assert.match(mergeLine, /dirty=true/, 'dirty 实读：这条被吞的 leave 一定会被窗尾补发覆盖')
  assert.match(mergeLine, /inFlight=false/, '前一条确认已结算，此时无在飞确认')
  assert.match(mergeLine, /ts=2050/)

  // 清状态原因（附录 B4）：每一条清除路径都必须自报原因。
  // 退出会话清一次（此刻仍是悬停态；穿透会话内 blur/hidden 不复位，先退会话才能测）
  pet.setClickThroughHover(false)
  assert.ok(cleared('session-end'), '退出穿透会话必须带原因')

  container.dispatch('pointermove', { clientX: 120, clientY: 114, timeStamp: 3000, target: { closest: () => null } })
  pet.setHoverFade({ enabled: false })
  assert.ok(cleared('fade-disabled'), '关闭悬停淡化必须带原因')

  pet.setHoverFade({ enabled: true })
  container.dispatch('pointermove', { clientX: 120, clientY: 114, timeStamp: 4000, target: { closest: () => null } })
  doc.hidden = true
  doc.dispatch('visibilitychange')
  assert.ok(cleared('hidden'), '页面隐藏必须带原因')
  doc.hidden = false
})

/* ------------------------------------------------------------------
 * 阶段 3（D4）：事件饥饿单发复核（hover:cursor:peek）
 * 只覆盖指针模式：淡化中 + 400ms 无指针事件时问一次物理光标，**只清不亮**。
 * ------------------------------------------------------------------ */

/** 指针模式、已淡化（已武装复核）的 PetView；peek 桩默认返回「窗外」 */
function dimmedPet({ clock = null, boxes = BOXES, peek = null } = {}) {
  const loaded = loadPet({ boxes, clock })
  const asks = []
  loaded.pet.onPeekHoverCursor = () => {
    asks.push(1)
    return peek ? peek() : Promise.resolve({ readable: true, cursor: null })
  }
  loaded.container.dispatch('pointermove', pointer(120, 114)) // 进入淡化 → 武装复核
  return { ...loaded, asks }
}

const INSIDE = { readable: true, cursor: { nx: 0.5, ny: 0.5 } } // 120,140 → 矩形内

test('U13 复核：淡化中且 399ms 无事件 → 一次都不问', async () => {
  const clock = makeClock()
  const { pet, asks } = dimmedPet({ clock })
  clock.advance(399)
  await flush()
  assert.equal(asks.length, 0, `399ms 内不得发复核，实际 ${asks.length}`)
  assert.equal(isHovering(pet), true)
})

test('U14 复核只清不亮：回包在矩形内 → 不清；之后无新事件到 1200ms 仍只问 1 次', async () => {
  const clock = makeClock()
  const { pet, asks } = dimmedPet({ clock, peek: () => Promise.resolve(INSIDE) })
  clock.advance(400)
  await flush()
  assert.equal(asks.length, 1, '400ms 无事件必须问一次')
  assert.equal(isHovering(pet), true, '读到矩形内不得清（手停在宠物上必须保持淡化）')
  clock.advance(1200)
  await flush()
  assert.equal(asks.length, 1, '读到决定性答复即停（不得退化成轮询）')
  assert.equal(clock.pending(), 0, '不得留定时器')
})

test('U15 复核：回包「窗外」→ 清 1 次，reason=recheck-outside', async () => {
  const clock = makeClock()
  const { pet, asks } = dimmedPet({ clock, peek: () => Promise.resolve({ readable: true, cursor: null }) })
  const lines = []
  pet.onDebug = (m) => lines.push(m)
  pet.setDebugHover(true)
  clock.advance(400)
  await flush()
  assert.equal(asks.length, 1)
  assert.equal(isHovering(pet), false, '窗外必须收敛')
  assert.ok(lines.some((l) => /clear reason=recheck-outside/.test(l)), `reason 必须是 recheck-outside，实际 ${lines.filter((l) => l.startsWith('clear')).join(' | ')}`)
})

test('U16 复核 fail-safe：回包 readable=false → 不清（读数不可用不得动状态）', async () => {
  const clock = makeClock()
  const { pet, asks } = dimmedPet({ clock, peek: () => Promise.resolve({ readable: false, cursor: null }) })
  clock.advance(400)
  await flush()
  assert.equal(asks.length, 1)
  assert.equal(isHovering(pet), true, 'readable=false 必须保持原状')
})

test('U17 复核：回包「窗内但矩形外」→ 清 1 次，reason=recheck-outside-rect', async () => {
  const clock = makeClock()
  const { pet, asks } = dimmedPet({ clock, peek: () => Promise.resolve({ readable: true, cursor: { nx: 0.02, ny: 0.4 } }) })
  const lines = []
  pet.onDebug = (m) => lines.push(m)
  pet.setDebugHover(true)
  clock.advance(400)
  await flush()
  assert.equal(asks.length, 1)
  assert.equal(isHovering(pet), false, '窗内矩形外必须清')
  assert.ok(lines.some((l) => /clear reason=recheck-outside-rect/.test(l)), `reason 必须是 recheck-outside-rect，实际 ${lines.filter((l) => l.startsWith('clear')).join(' | ')}`)
})

test('U18 复核不触发：穿透会话 / 未淡化 / 已清 → 一次都不问', async () => {
  // 穿透会话
  const clockA = makeClock()
  const a = dimmedPet({ clock: clockA })
  a.pet.setClickThroughHover(true)
  // 穿透会话里仍会收到转发指针事件：它们也不得把复核武装起来（否则两套机制叠加）
  a.container.dispatch('pointermove', pointer(120, 114))
  clockA.advance(2000)
  await flush()
  assert.equal(a.asks.length, 0, '穿透会话不得发复核（避免两套机制叠加）')
  assert.equal(clockA.pending(), 0, '切会话必须取消定时器')

  // 未淡化
  const clockB = makeClock()
  const b = loadPet({ boxes: BOXES, clock: clockB })
  const asksB = []
  b.pet.onPeekHoverCursor = () => { asksB.push(1); return Promise.resolve(null) }
  clockB.advance(1000)
  await flush()
  assert.equal(asksB.length, 0, '没淡化不得问')

  // 已清
  const clockC = makeClock()
  const c = dimmedPet({ clock: clockC })
  c.pet.clearHoverFade('test')
  clockC.advance(2000)
  await flush()
  assert.equal(c.asks.length, 0, '已清状态后不得再问')
  assert.equal(clockC.pending(), 0)
})

test('复核单发：指针事件续期，只在停手 400ms 后问一次', async () => {
  const clock = makeClock()
  const { asks, container } = dimmedPet({ clock, peek: () => Promise.resolve(INSIDE) })
  for (let i = 0; i < 4; i += 1) {
    clock.advance(100)
    container.dispatch('pointermove', pointer(120, 114))
  }
  clock.advance(399)
  await flush()
  assert.equal(asks.length, 0, '有指针事件就续期，不得发复核')
  clock.advance(1)
  await flush()
  assert.equal(asks.length, 1, '停手满 400ms 才问一次')
})

test('复核在飞作废：回包前又有指针事件 → 迟到的「窗外」不得清掉', async () => {
  const clock = makeClock()
  const { pet, asks, container } = dimmedPet({ clock })
  let release
  pet.onPeekHoverCursor = () => { asks.push(1); return new Promise((r) => { release = r }) }
  clock.advance(400) // 发起复核（在飞）
  assert.equal(asks.length, 1)
  container.dispatch('pointermove', pointer(120, 114)) // 新证据：续期并作废在飞结果
  release({ readable: true, cursor: null })
  await flush()
  assert.equal(isHovering(pet), true, '迟到的复核结果必须作废')
})

test('复核只清不亮：在飞复核回包「矩形内」不得点亮已清掉的状态', async () => {
  const clock = makeClock()
  const { pet, asks } = dimmedPet({ clock })
  let release
  pet.onPeekHoverCursor = () => { asks.push(1); return new Promise((r) => { release = r }) }
  clock.advance(400)
  assert.equal(asks.length, 1)
  pet.clearHoverFade('test-inflight')
  release(INSIDE) // 迟到的「矩形内」
  await flush()
  assert.equal(isHovering(pet), false, '复核只能清，不能点亮')
})

test('只清不亮（直测）：hovering=false 时回包落在矩形内 → 返回 false、不点亮、无 clear 日志', async () => {
  const clock = makeClock()
  const { pet, asks } = dimmedPet({ clock, peek: () => Promise.resolve(INSIDE) })
  pet.clearHoverFade('test-pre') // 先把状态清掉（悬停已结束）
  assert.equal(isHovering(pet), false)

  const lines = []
  pet.onDebug = (m) => lines.push(m)
  pet.setDebugHover(true)

  const cleared = pet.applyCursorVerdictOutsideOnly({ nx: 0.5, ny: 0.5 }) // 120,140 在矩形内
  assert.equal(cleared, false, '矩形内必须返回 false（没清任何东西）')
  assert.equal(isHovering(pet), false, '复核绝不允许点亮（只清不亮）')
  assert.deepEqual(lines.filter((l) => l.startsWith('clear')), [], '不得产生任何 clear 日志')
  clock.advance(2000)
  await flush()
  assert.equal(asks.length, 0, '已清状态后不得再问')
})

test('复核预算退款：被新证据作废的回包不消耗预算（6 轮抖动后停手仍能取得有效裁决）', async () => {
  const clock = makeClock()
  const { pet, container, asks } = dimmedPet({ clock })
  const pending = []
  pet.onPeekHoverCursor = () => { asks.push(1); return new Promise((r) => { pending.push(r) }) }
  assert.equal(asks.length, 0)

  for (let i = 0; i < 6; i += 1) {
    clock.advance(400) // 武装到期 → 发起复核
    assert.equal(asks.length, i + 1, `第 ${i + 1} 轮必须发起复核（预算不得被作废回包吃掉）`)
    container.dispatch('pointermove', pointer(120, 114)) // 新证据：作废这次回包
    pending.shift()({ readable: true, cursor: { nx: 0.5, ny: 0.5 } })
    await flush()
    assert.equal(isHovering(pet), true)
  }

  // 停手：仍必须有一次能拿到有效答复的机会
  clock.advance(400)
  assert.equal(asks.length, 7, '停手后必须还能问一次（否则预算被作废回包耗尽）')
  pending.shift()({ readable: true, cursor: null })
  await flush()
  assert.equal(isHovering(pet), false, '有效裁决必须生效（窗外 → 清）')
})

test('几何变更重新武装复核（事件驱动，不构成轮询）', async () => {
  const clock = makeClock()
  const { pet, asks } = dimmedPet({ clock, peek: () => Promise.resolve(INSIDE) })
  clock.advance(300)
  assert.equal(asks.length, 0)
  pet.markHoverRectDirty() // 容器 resize / 状态文字变化 / 换肤等几何变更
  clock.advance(399)
  await flush()
  assert.equal(asks.length, 0, '几何变更必须续期（不得按旧时限提前问）')
  clock.advance(1)
  await flush()
  assert.equal(asks.length, 1, '续期后满 400ms 才问一次')
  assert.equal(isHovering(pet), true, '回包在矩形内 → 保持')
})

test('复核上限：每次悬停最多问 2 次（不得退化成轮询）', async () => {
  const clock = makeClock()
  const { asks, container } = dimmedPet({ clock, peek: () => Promise.resolve(INSIDE) })
  for (let i = 0; i < 5; i += 1) {
    clock.advance(400)
    await flush()
    container.dispatch('pointermove', pointer(120, 114)) // 续期
  }
  assert.equal(asks.length, 2, `每次悬停最多问 2 次，实际 ${asks.length}`)
})

test('复核清理：关功能 / power-pause 后推进时钟 → 零复核、零残留定时器', async () => {
  for (const [label, stop] of [
    ['setHoverFade(false)', (pet) => pet.setHoverFade({ enabled: false })],
    ['power-pause', (pet) => pet.clearHoverState('power-pause')]
  ]) {
    const clock = makeClock()
    const { pet, asks } = dimmedPet({ clock })
    stop(pet)
    clock.advance(2000)
    await flush()
    assert.equal(asks.length, 0, `${label} 后不得发复核`)
    assert.equal(clock.pending(), 0, `${label} 后不得残留定时器`)
  }
})

test('阶段 3 接线：main 注册 hover:cursor:peek（纯采样，不调 sync）/ preload / pet-main', () => {
  const main = read('src/main/main.js')
  assert.match(main, /ipcMain\.handle\('hover:cursor:peek'/, '主进程必须提供 peek 通道')
  const peekAt = main.indexOf("ipcMain.handle('hover:cursor:peek'")
  const peekChunk = main.slice(peekAt, peekAt + 400) // 处理函数就在声明后紧随的一段里
  assert.doesNotMatch(peekChunk, /hoverMonitor\.sync\(/, 'peek 必须是纯采样，不得顺带 sync()（会强制推送）')
  assert.match(peekChunk, /sampleCursorOnce\(/, 'peek 必须走可单测的纯采样函数')

  const preload = read('src/main/preload.cjs')
  assert.match(preload, /peekHoverCursor: \(\) => ipcRenderer\.invoke\('hover:cursor:peek'\)/, 'preload 必须暴露 peekHoverCursor')

  const petMain = read('src/renderer/pet-main.js')
  assert.match(petMain, /pet\.onPeekHoverCursor = /, 'pet-main 必须接线 onPeekHoverCursor')
  assert.match(petMain, /bridge\?\.peekHoverCursor\?\.\(\)/, 'pet-main 必须调用 bridge.peekHoverCursor')
  // 时间线探针会话禁用复核：否则 400ms 后用真实物理光标把合成时间线清掉（E3 必红）
  assert.match(petMain, /if \(bridge\?\.probeTimeline !== true\)/, '探针会话必须跳过复核接线')
  assert.match(preload, /probeTimeline: process\.env\.VLLM_PET_PROBE_TIMELINE === '1'/, 'preload 必须暴露探针模式标志')
})

test('穿透会话：退出后重新武装 pointerover（指针静止也能恢复判定）', () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  // 先把一次性的 pointerover 吃掉（模拟「加载时已经用过一次」）
  container.dispatch('pointerover', pointer(120, 114))
  container.dispatch('pointerleave', {})
  assert.ok(!pet.stage.classList.contains('is-hovering'))
  container.dispatch('pointerover', pointer(120, 114))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '前提：pointerover 已被消费，再来一次不生效')

  container.dispatch('pointermove', pointer(120, 114))
  pet.setClickThroughHover(true)
  pet.setClickThroughHover(false)
  assert.ok(!pet.stage.classList.contains('is-hovering'), '退出会话要清状态')
  container.dispatch('pointerover', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'), '退出会话后必须重新武装 pointerover，否则指针静止时永远回不来')
})

test('穿透会话：只有「带坐标的指针事件」才算事件源存活证明，且每会话只上报一次', () => {
  let reports = 0
  const { pet, container, doc } = loadPet({ boxes: BOXES })
  pet.onSystemEvent = () => { reports += 1 }

  // 指针模式：不上报
  container.dispatch('pointermove', pointer(120, 114))
  assert.equal(reports, 0, '非穿透会话不该上报')

  pet.setClickThroughHover(true)
  container.dispatch('pointermove', pointer(120, 114))
  assert.equal(reports, 1, '第一个带坐标的事件上报一次')
  container.dispatch('pointermove', pointer(130, 114))
  assert.equal(reports, 1, '同一会话不重复上报（避免 IPC 洪泛）')

  // 无坐标事件（pointerleave）不算证据
  pet.setClickThroughHover(false)
  pet.setClickThroughHover(true)
  container.dispatch('pointerleave', {})
  assert.equal(reports, 1, 'pointerleave 无坐标 → 不算存活证据')

  // 走判定路径但没有坐标的事件（某些合成/转发异常）同样不算
  container.dispatch('pointermove', { target: { closest: () => null } })
  assert.equal(reports, 1, '没有 clientX/clientY 的 pointermove 不算存活证据')

  // 新会话可以再上报一次
  container.dispatch('pointermove', pointer(120, 114))
  assert.equal(reports, 2, '重新进入会话后允许再上报一次')
  doc.hidden = false
})

test('降级：主进程把模式推回 false 后，渲染层恢复指针语义（失焦复位、状态已清）', () => {
  const { pet, container } = loadPet({ boxes: BOXES })
  pet.setClickThroughHover(true)
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))

  // 主进程判定「读不到全局光标」→ 推 { clickThrough: false }
  pet.setClickThroughHover(false)
  assert.ok(!pet.stage.classList.contains('is-hovering'), '降级要清状态（不能卡在淡化）')
  container.dispatch('pointermove', pointer(120, 114))
  container.dispatch('win:blur', {})
  assert.ok(!pet.stage.classList.contains('is-hovering'), '降级后失焦复位恢复可用')
})

test('接线：入口订阅模式/光标并做启动握手，事件上报接到 IPC', () => {
  const src = read('src/renderer/pet-main.js')
  for (const marker of ['getHoverState', 'onHoverMode', 'onHoverCursor', 'reportHoverEvent', 'setClickThroughHover', 'setExternalCursor']) {
    assert.match(src, new RegExp(marker), `pet-main.js 必须接线 ${marker}`)
  }
  const preload = read('src/main/preload.cjs')
  for (const marker of ['onHoverMode', 'onHoverCursor', 'getHoverState', 'reportHoverEvent', 'hover:mode', 'hover:cursor', 'hover:cursor:get', 'hover:event']) {
    assert.match(preload, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `preload.cjs 必须暴露 ${marker}`)
  }
  const main = read('src/main/main.js')
  assert.match(main, /ipcMain\.handle\('hover:cursor:get'/, '主进程要有握手通道')
  assert.match(main, /ipcMain\.on\('hover:event'/, '主进程要接收事件存活证明')
  assert.match(main, /on\('did-finish-load', \(\) => syncHoverMonitor\(\{ resend: true \}\)\)/, '页面加载后要重发模式与光标')
  assert.match(main, /powerPaused = !!paused[\s\S]{0,400}syncHoverMonitor\(\)/, '锁屏/休眠要同步监控')
  assert.match(main, /hoverMonitor\?\.stop\(\)[\s\S]{0,80}endDrag\(\)/, '退出前要停监控（不留定时器）')

  // 配置变更（穿透/缩放/功能开关）后必须重新同步会话
  const applyBody = bodyOf(main, 'function applyWindowConfig(')
  assert.match(applyBody, /syncHoverMonitor\(\)/, 'applyWindowConfig 必须同步穿透悬停会话')
  // 窗口可见性/最小化变化要同步（隐藏/最小化 → 停；恢复 → 按当前光标重新判定）
  for (const ev of ['show', 'hide', 'minimize', 'restore']) {
    assert.match(main, new RegExp(`win\\.on\\('${ev}', \\(\\) => syncHoverMonitor\\(\\)\\)`), `main.js 必须监听 window ${ev}`)
  }
  // 监控器必须注入真实的光标/窗口框/发送（不是空实现）
  const initBody = bodyOf(main, 'function initHoverMonitor(')
  assert.match(initBody, /screen\.getCursorScreenPoint\(\)/, '必须读系统光标')
  assert.match(initBody, /win\.getContentBounds\(\)/, '必须读内容区边界（DIP）')
  assert.match(initBody, /hover:cursor/, '必须推 hover:cursor 通道')
  assert.match(initBody, /supported: HOVER_SUPPORTED/, '必须把平台闸门传给监控器')
  // 会话条件必须走 shouldRunHoverMonitor（Linux → false → 零行为）
  assert.match(bodyOf(main, 'function hoverSessionActive('), /shouldRunHoverMonitor\(/, '会话条件必须走 shouldRunHoverMonitor')
})

/* ---------------- 包装层 / 宽度上限 ---------------- */

test('构造：状态气泡被包进 .pet-status-wrap（包装层负责淡化，气泡保留显隐）', () => {
  const { pet } = loadPet({ boxes: BOXES })
  assert.equal(pet.statusWrap?.className, 'pet-status-wrap')
  assert.ok(pet.statusWrap.children.includes(pet.statusEl), '气泡必须在包装层内')
  assert.ok(pet.stage.children.includes(pet.statusWrap), '包装层必须挂在舞台上')
})

const LONG_TEXT = '推理中 ×3 · KV cache 87% · 12.3 tok/s · qwen2.5-72b-instruct'
const styleWidth = (pet) => Number(String(pet.statusEl.style.width || '').replace('px', ''))
// 前提守卫：字宽必须大到让上限真正起来，否则「布局宽 vs 渲染宽」两种实现会算出同一个数，用例空转
const assertCapBinds = () => {
  const textPx = [...LONG_TEXT].length * 7 + 4
  assert.ok(textPx > 246, `前提：伪排版下文本宽 ${textPx} 必须超过上限，否则区分不出实现`)
}
// 气泡上限公式：max(96, round(cw × 0.72))；style.width = 上限 - 20(padding)
const capStyleWidth = (cw) => Math.max(96, Math.round(cw * 0.72)) - 20

test('气泡宽度上限用容器的**布局宽**（clientWidth），不受祖先 CSS transform 放大', () => {
  assertCapBinds()
  // 预览页：#pet-holder 布局宽 240，被 scale(1.15) 渲染成 276 → 上限必须按 240 算
  const { pet, container } = loadPet({ boxes: { ...BOXES, container: rect(0, 0, 276, 322) } })
  container.clientWidth = 240
  container.clientHeight = 280
  pet.setStatusLine(LONG_TEXT)
  // 上限 = round(240×0.72) = 173 → style.width = 153；误用渲染宽 276 会算成 179（round(276*0.72)-20）
  assert.equal(styleWidth(pet), capStyleWidth(240), '上限必须按布局宽 240 算（173），而不是按渲染宽 276 算（179）')
  assert.equal(styleWidth(pet), 153, '上限 173 - 20 padding = 153')
  assert.ok((styleWidth(pet) + 20) * 1.15 <= 276, '按布局宽算出的气泡在 scale(1.15) 下仍装得进 276 的卡片')
})

test('气泡宽度上限用容器宽（不是整页视口宽）', () => {
  assertCapBinds()
  const { pet } = loadPet({ boxes: { ...BOXES, container: rect(0, 0, 240, 280) } })
  pet.setStatusLine(LONG_TEXT)
  assert.equal(styleWidth(pet), capStyleWidth(240), '上限 = round(240×0.72) - 20 = 153（整页视口宽会算出不受限的大气泡）')
})

test('气泡宽度上限公式：round(cw × 0.72)，下界 96（保证长文字时矩形两侧仍有留白）', () => {
  assertCapBinds()
  for (const [cw, expectBorder] of [[240, 173], [144, 104], [480, 346], [100, 96]]) {
    const { pet } = loadPet({ boxes: { ...BOXES, container: rect(0, 0, cw, 280) } })
    pet.setStatusLine(LONG_TEXT)
    assert.equal(styleWidth(pet) + 20, expectBorder, `cw=${cw} → border 上限应为 ${expectBorder}`)
  }
})

/* ---------------- 容器 resize 失效路径 ---------------- */

test('容器 resize → 命中矩形按新容器重算（不是停在旧位置）', () => {
  const { pet, container, fireResize, resizeObservers } = loadPet({ boxes: BOXES })
  assert.equal(resizeObservers.length, 1, 'resize 观察者只能注册一次')
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'), '前提：初始悬停中')
  const before = pet.getHoverRect()
  assert.equal(pet._hoverRectDirty, false, '前提：resize 前脏标记是干净的 —— 这正是「矩形停在旧位置」的根因')
  assert.equal(before.right, 204, '前提：初始矩形右边界 = 本体 192 + 外扩 12')

  // 外部布局变化：容器缩到 160×180（不改任何几何字段，脏标记不会被置位）
  container.rect = rect(0, 0, 160, 180)
  container.clientWidth = 160
  container.clientHeight = 180
  fireResize()

  assert.equal(pet._hoverRectDirty, false, 'resize 回调必须把矩形重算掉，而不是留着脏标记等下一次指针事件')
  const after = pet.getHoverRect()
  assert.notEqual(after, before, 'resize 后必须重算出新矩形')
  assert.deepEqual(after, { left: 36, top: 5, right: 160, bottom: 180 }, '矩形必须按新容器裁剪（160×180）')

  // 新矩形立刻生效：旧矩形内、新矩形外的点不再命中
  container.dispatch('pointermove', pointer(190, 100))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '缩窗后旧矩形覆盖的区域必须失效（190 > 新宽 160）')
  // 新矩形内仍然命中
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))
})

test('resize 不翻转悬停状态：指针没动，状态就不变（不抖动不变量）', () => {
  const { pet, container, fireResize } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))

  // 容器放大：指针仍在矩形内 → 保持悬停
  container.rect = rect(0, 0, 480, 560)
  container.clientWidth = 480
  container.clientHeight = 560
  fireResize()
  assert.ok(pet.stage.classList.contains('is-hovering'), '放大后仍在矩形内，不得掉状态')

  // 容器缩小到指针之外：resize 本身也不得把状态翻掉（等下一条指针事件才更新）
  container.rect = rect(0, 0, 100, 100)
  container.clientWidth = 100
  container.clientHeight = 100
  fireResize()
  assert.ok(pet.stage.classList.contains('is-hovering'), 'resize 不得翻转悬停状态（状态只随指针输入变化）')
  container.dispatch('pointermove', pointer(10, 90))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '下一条指针事件才按新矩形更新状态（x=10 < 左边界 36）')
})

/* ---------------- 滚动失效路径（预览页卡片在可滚动页面里） ---------------- */

test('页面滚动 120px → 命中矩形跟着上移（不是停在旧位置）', () => {
  const { pet, container, scrollBy, fireScroll } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'), '前提：初始悬停中')
  const before = pet.getHoverRect()
  assert.deepEqual(before, { left: 36, top: 5, right: 204, bottom: 280 }, '前提：初始矩形')

  // 页面向下滚 120：所有客户端矩形同步上移 120，容器尺寸不变（RO 不会回调）
  scrollBy(120)
  assert.equal(pet._hoverRectDirty, false, '前提：滚动不改几何字段，脏标记本来是干净的 —— 缺陷根因')
  fireScroll()

  const after = pet.getHoverRect()
  assert.equal(after.top, before.top - 120, '滚动后矩形上沿必须跟着上移 120（停在旧位置就会错位）')
  assert.deepEqual(after, { left: 36, top: -115, right: 204, bottom: 160 }, '整体上移 120，并按容器新位置裁剪')

  // 上移后才进入矩形的区域（旧矩形外）必须命中；移出矩形的区域（旧矩形内）必须不命中
  container.dispatch('pointermove', pointer(120, -60))
  assert.ok(pet.stage.classList.contains('is-hovering'), '滚动后头部露出的区域必须命中（旧矩形上沿是 5）')
  container.dispatch('pointermove', pointer(120, 200))
  assert.ok(!pet.stage.classList.contains('is-hovering'), '滚动后卡片下方的空白不得误触发（新矩形下沿 160）')
})

test('滚动不翻转悬停状态：指针没动，状态就不变（不抖动不变量）', () => {
  const { pet, container, scrollBy, fireScroll } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  assert.ok(pet.stage.classList.contains('is-hovering'))

  scrollBy(120)
  fireScroll()
  assert.ok(pet.stage.classList.contains('is-hovering'), '滚动本身不得翻转悬停状态（状态只随指针输入变化）')

  // 下一条指针事件才按新矩形更新（指针位置已经落在矩形外）
  container.dispatch('pointermove', pointer(120, 240))
  assert.ok(!pet.stage.classList.contains('is-hovering'))
})

test('无关滚动（目标不在本容器内）不触发重算', () => {
  const { pet, container, boxes, scrollBy, fireScroll } = loadPet({ boxes: BOXES })
  container.dispatch('pointermove', pointer(120, 114))
  const r1 = pet.getHoverRect()
  scrollBy(120)
  fireScroll({ contains: () => false })
  assert.equal(pet.getHoverRect(), r1, '别人的滚动不该重算本矩形的几何')
  assert.deepEqual(boxes.art, rect(48, -103, 192, 105), '前提：世界确实滚了（尺寸没变）')
})

test('resize 同尺寸回调（RO 首次回调）不重算，避免无谓的布局读取', () => {
  const { pet, fireResize } = loadPet({ boxes: BOXES })
  const r1 = pet.getHoverRect()
  fireResize()
  assert.equal(pet.getHoverRect(), r1, '同尺寸时矩形对象应原样复用（identity 相等 = 没有重算）')
})

/* ---------------- 入口接线 ---------------- */

function bodyOf(src, marker) {
  const at = src.indexOf(marker)
  assert.notEqual(at, -1, `找不到 ${marker}`)
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(open + 1, i) }
  }
  throw new Error(`${marker} 花括号不配对`)
}

const PET_MAIN = read('src/renderer/pet-main.js')
const PREVIEW_MAIN = read('src/renderer/preview-main.js')

test('pet-main.js / preview-main.js：启动与配置变更各应用一次 hoverFade', () => {
  assert.equal((PET_MAIN.match(/pet\.setHoverFade\(/g) || []).length, 2)
  assert.match(bodyOf(PET_MAIN, 'const applyConfig = async (saved) =>'), /pet\.setHoverFade\(saved\.hoverFade\)/)
  assert.equal((PREVIEW_MAIN.match(/pet\.setHoverFade\(/g) || []).length, 2)
  assert.match(bodyOf(PREVIEW_MAIN, 'onSaved: async (saved) =>'), /pet\.setHoverFade\(saved\.hoverFade\)/)
})

test('pet-main.js：power-pause 走 clearHoverState（连补发定时器一起清）', () => {
  assert.match(PET_MAIN, /if \(paused\) pet\.clearHoverState\('power-pause'\)/, 'power-pause 必须清掉待补发（clearHoverState）')
  assert.doesNotMatch(PET_MAIN, /clearHoverFade\('power-pause'\)/, '不得只清状态而留下补发定时器')
})

test('pet.js：不再有 .r-hover 告警与「换肤清状态」的旧逻辑', () => {
  const src = read('src/renderer/robot/pet.js')
  assert.doesNotMatch(src, /_warnIfNoHitRegion/, '缺分组不再告警（矩形兜底）')
  assert.doesNotMatch(src, /皮肤缺少 \.r-hover/, '旧告警文案必须删除')
  assert.doesNotMatch(src, /style\.opacity\s*=/, '不得写行内不透明度')
})

/* ---------------- 可测性：时钟与定时器可注入（阶段 2 的 100ms 窗靠它推进） ---------------- */

test('PetView 时钟注入：注入的 now/定时器被使用；未注入时回落到全局时钟', () => {
  const clock = makeClock(5000)
  const injected = loadPet({ boxes: BOXES, clock })
  assert.equal(injected.pet._now(), 5000, '注入的 now 必须被使用')
  clock.advance(25)
  assert.equal(injected.pet._now(), 5025, '推进假时钟必须反映到 _now()')

  const handle = injected.pet._setTimeout(() => {}, 30)
  assert.equal(clock.pending(), 1, '注入的 setTimeout 必须被使用（假时钟看得到）')
  injected.pet._clearTimeout(handle)
  assert.equal(clock.pending(), 0, '注入的 clearTimeout 必须生效')

  const real = loadPet({ boxes: BOXES })
  assert.equal(typeof real.pet._now(), 'number', '默认必须有可用时钟')
  assert.notEqual(real.pet._now(), undefined)
})

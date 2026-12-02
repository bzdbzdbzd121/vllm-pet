import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/robot/robot.css'), 'utf8')

/**
 * 断言按「逗号分支」逐条比对，而不是对整串选择器做 includes：
 * `.a, .a:hover` 这种分组里有一条写错，整串 includes 仍然命中 → 假阳性。
 */

/** 剥掉注释：注释里为说明会写出选择器与 :has()，不能当真实规则参与校验 */
const CSS_RULES_ONLY = CSS.replace(/\/\*[\s\S]*?\*\//g, '')

/** 顶层规则切分（只收深度 0 的普通样式规则，@keyframes 整段不展开） */
function parseRules(source) {
  const src = source.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  let depth = 0
  let preludeStart = 0
  let bodyStart = -1
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') {
      if (depth === 0) bodyStart = i + 1
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        rules.push({
          selector: src.slice(preludeStart, bodyStart - 1).trim().replace(/\s+/g, ' '),
          body: src.slice(bodyStart, i)
        })
        preludeStart = i + 1
      }
    }
  }
  return rules
}

/** 按顶层分隔符切分（括号内的逗号/空格不算），返回 [{branch, rule}] */
function splitTopLevel(text, separators) {
  const out = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (depth === 0 && separators.includes(ch)) {
      out.push(text.slice(start, i))
      start = i + 1
    }
  }
  out.push(text.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}

/** 复合选择器的「主体」= 最后一个组合器之后的部分（决定这条规则作用在谁身上） */
function subjectOf(selector) {
  const parts = splitTopLevel(selector, ' >+~')
  return (parts[parts.length - 1] || '').trim()
}

function decls(body) {
  return body
    .split(';')
    .map((d) => d.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .map((d) => {
      const i = d.indexOf(':')
      return i < 0 ? d.toLowerCase() : `${d.slice(0, i).trim().toLowerCase()}:${d.slice(i + 1).trim()}`
    })
}

const RULES = parseRules(CSS)
const BRANCHES = RULES.flatMap((rule) => splitTopLevel(rule.selector, ',').map((branch) => ({ branch, rule })))
const declsOf = (rule) => decls(rule.body)

/** 悬停淡化相关的规则：启用开关、锁存 class、以及任何使用 --hover-opacity 的规则 */
const HOVER_RELATED = RULES.filter(
  (rule) =>
    rule.selector.includes('hover-fade-enabled') ||
    rule.selector.includes('is-hovering') ||
    declsOf(rule).some((d) => d.includes('var(--hover-opacity'))
)

const FADE_TARGETS = ['.pet-scale', '.pet-shadow', '.pet-status-wrap']

/* ------------------------------------------------------------------
 * C1–C3 契约检查器：参数是**任意 CSS 文本**（不是写死的这张表）。
 * 这样反向验证才能真正证明“测试会失败”，而不是只相信断言长得对：
 * 把一段违规 CSS 喂进去，必须报出违规项。
 * ------------------------------------------------------------------ */

const rulesOf = (css) => parseRules(css)
const branchesOf = (css) => rulesOf(css).flatMap((rule) => splitTopLevel(rule.selector, ',').map((branch) => ({ branch, rule })))

/** 悬停淡化相关规则：启用开关 / 锁存 class / 消费淡化变量 / 主体就是三层之一 */
function hoverRelatedOf(rules) {
  return rules.filter((rule) => {
    const list = declsOf(rule)
    return list.some((d) => d.includes('var(--hover-opacity'))
      || rule.selector.includes('hover-fade-enabled')
      || rule.selector.includes('is-hovering')
      || splitTopLevel(rule.selector, ',').some((b) => FADE_TARGETS.includes(subjectOf(b)))
  })
}

const TIME_TOKEN = /(-?(?:\d+\.?\d*|\.\d+))(ms|s)\b/g
/** 值里的时间 token → 毫秒（按出现顺序；transition 简写里第 1 个是 duration，第 2 个是 delay） */
function timesMs(value) {
  return [...String(value).matchAll(TIME_TOKEN)].map((m) => Number(m[1]) * (m[2] === 's' ? 1000 : 1))
}

const TIMING_FUNCTION = /^(ease|linear|ease-in|ease-out|ease-in-out|step-start|step-end|steps\(|cubic-bezier\(|linear\()/
const TRANSITION_KEYWORDS = new Set(['normal', 'allow-discrete'])

/** 拆 transition 简写的非时间 token（属性名/时序函数/关键字） */
function transitionPropsOf(segment) {
  return String(segment)
    .replace(new RegExp(TIME_TOKEN.source, 'g'), ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((t) => !TIMING_FUNCTION.test(t) && !TRANSITION_KEYWORDS.has(t))
}

/**
 * 找“覆盖 opacity”的那一段简写，返回 { durationMs, delayMs }（delay 缺省记 0）。
 * 逐段解析：`transition: opacity 160ms ease, color 200ms` 这种多段写法不能被当成一个整体。
 */
function opacityTransitionOf(value) {
  for (const segment of splitTopLevel(String(value), ',')) {
    const props = transitionPropsOf(segment)
    if (!props.includes('opacity') && !props.includes('all')) continue
    const t = timesMs(segment)
    return { durationMs: t[0] ?? null, delayMs: t[1] ?? 0 }
  }
  return null
}

/**
 * 正的过渡延迟：`transition-delay` 与 `transition` 简写里的 delay。
 * 必须**按顶层逗号逐段**取第二个时间，否则
 * `transition: opacity 160ms ease, color 200ms 180ms` 这种多段写法会绕过检查（只看第一个时间）。
 */
function positiveTransitionDelays(body) {
  const out = []
  for (const d of decls(body)) {
    const i = d.indexOf(':')
    if (i < 0) continue
    const prop = d.slice(0, i)
    const value = d.slice(i + 1)
    if (prop === 'transition-delay') {
      // 可多段（逗号分隔），每段都可能是正延迟
      if (splitTopLevel(value, ',').some((seg) => timesMs(seg).some((ms) => ms > 0))) out.push(d)
    } else if (prop === 'transition') {
      for (const segment of splitTopLevel(value, ',')) {
        const t = timesMs(segment)
        if (t.length >= 2 && t[1] > 0) {
          out.push(d)
          break
        }
      }
    }
  }
  return out
}

/** 取同名选择器的**全部**分支（不只用 find 取第一条：重复声明可以用来遮蔽先写的那条） */
const branchesNamed = (css, name) => branchesOf(css).filter((b) => b.branch === name)

/** C1：三层常驻过渡按 token 校验 —— 必须覆盖 opacity、duration=160ms、delay 缺省或 0 */
function checkC1(css) {
  const bad = []
  for (const target of FADE_TARGETS) {
    const name = `.pet-stage.hover-fade-enabled ${target}`
    const found = branchesNamed(css, name)
    if (!found.length) {
      bad.push(`${target}：缺常驻过渡分支（${name}）`)
      continue
    }
    // 同名分支可能写多次（后写的会生效或叠加）：每一条都要合规，不能只看第一条
    for (const { rule } of found) {
      const list = declsOf(rule)
      const transitions = list.filter((d) => d.startsWith('transition:'))
      if (!transitions.length) {
        bad.push(`${target}：常驻分支没有 transition 声明（${rule.selector}）`)
      }
      for (const d of transitions) {
        const parsed = opacityTransitionOf(d.slice(d.indexOf(':') + 1))
        if (!parsed) {
          bad.push(`${target}：${d} 未覆盖 opacity`)
          continue
        }
        if (parsed.durationMs !== 160) bad.push(`${target}：${d} 的 duration=${parsed.durationMs}ms（应为 160ms）`)
        if (parsed.delayMs !== 0) bad.push(`${target}：${d} 的 delay=${parsed.delayMs}ms（应为 0 或缺省）`)
      }
      for (const d of positiveTransitionDelays(rule.body)) bad.push(`${target}：常驻过渡带正延迟 ${d}`)
    }
  }
  return bad
}

/** C2：命中分支仍是 opacity 变量 + transition-delay:0ms，且淡化只作用三层 */
function checkC2(css) {
  const bad = []
  for (const target of FADE_TARGETS) {
    const name = `.pet-stage.hover-fade-enabled.is-hovering ${target}`
    const found = branchesNamed(css, name)
    if (!found.length) {
      bad.push(`${target}：缺命中分支（${name}）`)
      continue
    }
    // 同名分支可能写多次：每一条都得带两个声明（后写的可覆盖成错误值）
    for (const { rule } of found) {
      const list = declsOf(rule)
      if (!list.includes('opacity:var(--hover-opacity, 0.4)')) bad.push(`${target}：缺 opacity:var(--hover-opacity, 0.4)（${rule.selector}）`)
      if (!list.includes('transition-delay:0ms')) bad.push(`${target}：缺 transition-delay:0ms（进入必须立刻开始淡化；${rule.selector}）`)
    }
  }
  for (const rule of hoverRelatedOf(rulesOf(css))) {
    for (const branch of splitTopLevel(rule.selector, ',')) {
      if (!FADE_TARGETS.includes(subjectOf(branch))) bad.push(`淡化作用到了三层之外：${branch}`)
    }
  }
  return bad
}

/** C3：悬停淡化相关规则里不得有正的 transition-delay（防止把 180ms hold 加回来），也不得用 :hover / :has( */
function checkC3(css) {
  const bad = []
  for (const rule of hoverRelatedOf(rulesOf(css))) {
    for (const branch of splitTopLevel(rule.selector, ',')) {
      if (branch.includes(':hover')) bad.push(`悬停淡化规则里出现了 :hover：${branch}`)
      if (branch.includes(':has(')) bad.push(`悬停淡化规则里出现了 :has(：${branch}`)
    }
    for (const d of positiveTransitionDelays(rule.body)) bad.push(`${rule.selector} → ${d}`)
  }
  return bad
}

test('C2：命中分支仍是 opacity 变量 + transition-delay:0ms，且只作用三层', () => {
  assert.deepEqual(checkC2(CSS), [], '命中分支契约被改动')
  // 主体必须正好是三层本身（逗号分组里混进 `.pet-stage` 之类必须被抓住）
  for (const target of FADE_TARGETS) {
    const branch = branchesOf(CSS).find((b) => b.branch === `.pet-stage.hover-fade-enabled.is-hovering ${target}`)
    assert.ok(branch, `缺少独立分支：${target}`)
    assert.equal(subjectOf(branch.branch), target, `该分支的主体必须正好是 ${target}`)
  }
})

test('C1：常驻过渡是单段 160ms（离开不再等 180ms）', () => {
  assert.deepEqual(checkC1(CSS), [], '常驻过渡契约被改动')
  // 过渡必须“常在”：不能依赖锁存 class，也不能依赖 :hover，否则离开悬停时没有过渡可跑
  for (const target of FADE_TARGETS) {
    const branch = branchesOf(CSS).find((b) => b.branch === `.pet-stage.hover-fade-enabled ${target}`)
    assert.ok(!branch.branch.includes(':hover'), '过渡规则不能依赖 :hover，否则离开悬停时没有过渡可跑')
    assert.ok(!branch.branch.includes('is-hovering'), '过渡规则必须常在（不得依赖锁存 class），否则离开时无过渡')
  }
})

test('C3：悬停淡化规则不得有正的 transition-delay，不得用 :hover / :has(', () => {
  assert.deepEqual(checkC3(CSS), [], '出现了被禁止的延迟或伪类命中')
})

/* ---------------- 反向验证：C1–C3 对违规 CSS 必须真实报错 ---------------- */

/** 与 robot.css 同构的最小片段（只留 C1–C3 关心的部分） */
const CSS_SNIPPET = `
.pet-stage.hover-fade-enabled .pet-scale,
.pet-stage.hover-fade-enabled .pet-shadow,
.pet-stage.hover-fade-enabled .pet-status-wrap {
  transition: opacity 160ms ease;
}
.pet-stage.hover-fade-enabled.is-hovering .pet-scale,
.pet-stage.hover-fade-enabled.is-hovering .pet-shadow,
.pet-stage.hover-fade-enabled.is-hovering .pet-status-wrap {
  opacity: var(--hover-opacity, 0.4);
  transition-delay: 0ms;
}
`

test('反向验证：合规片段三张契约全绿（说明检查器不是“永远报错”）', () => {
  assert.deepEqual(checkC1(CSS_SNIPPET), [])
  assert.deepEqual(checkC2(CSS_SNIPPET), [])
  assert.deepEqual(checkC3(CSS_SNIPPET), [])
})

test('反向验证：把 180ms 宽限加回简写 → C1 与 C3 必须同时报错', () => {
  const bad = CSS_SNIPPET.replace('transition: opacity 160ms ease;', 'transition: opacity 160ms ease 180ms;')
  assert.notEqual(bad, CSS_SNIPPET, '前提：片段必须真被改写')
  const c1 = checkC1(bad)
  const c3 = checkC3(bad)
  assert.ok(c1.length >= 3, `C1 必须对三层都报错，实际 ${JSON.stringify(c1)}`)
  assert.ok(c3.some((m) => /180ms/.test(m)), `C3 必须报出简写里的正延迟，实际 ${JSON.stringify(c3)}`)
})

test('反向验证：把 transition-delay 从 0ms 改成正值 → C2 与 C3 必须报错', () => {
  const bad = CSS_SNIPPET.replace('transition-delay: 0ms;', 'transition-delay: 120ms;')
  assert.notEqual(bad, CSS_SNIPPET)
  assert.ok(checkC2(bad).some((m) => /transition-delay:0ms/.test(m)), 'C2 必须报缺 0ms')
  assert.ok(checkC3(bad).some((m) => /120ms/.test(m)), 'C3 必须报正延迟')
})

test('反向验证：命中分支改回 :hover / 加 :has( → C2 与 C3 必须报错', () => {
  const withHover = CSS_SNIPPET.replace(
    '.pet-stage.hover-fade-enabled.is-hovering .pet-scale,',
    '.pet-stage.hover-fade-enabled .pet-scale:hover,'
  )
  assert.ok(checkC3(withHover).some((m) => /:hover/.test(m)), 'C3 必须报出 :hover')
  assert.ok(checkC2(withHover).length > 0, 'C2 必须报缺命中分支')

  const withHas = CSS_SNIPPET
    .replace('transition-delay: 0ms;', 'transition-delay: 0ms;\n  filter: drop-shadow(0 0 0 #000);')
    .replace('.pet-stage.hover-fade-enabled .pet-scale,', '.pet-stage.hover-fade-enabled:has(.r-hover) .pet-scale,')
  assert.ok(checkC3(withHas).some((m) => /:has\(/.test(m)), 'C3 必须报出 :has(')
})

test('反向验证：空 CSS / 缺分支也必须报错（不得因为“找不到规则”而静默通过）', () => {
  for (const bad of ['', '.pet-scale { opacity: 1 }']) {
    assert.ok(checkC1(bad).length >= 3, 'C1 必须报缺三层常驻分支')
    assert.ok(checkC2(bad).length >= 3, 'C2 必须报缺三层命中分支')
    assert.notEqual(checkC2(bad).length, 0)
  }
})

test('反向验证：多段简写里的正延迟不得绕过（顶层逗号逐段取第二个时间）', () => {
  // 改前的老盲区：timesMs 整值只取前两个时间 → 第二段 color 的 delay 被无视
  const bad = CSS_SNIPPET.replace(
    'transition: opacity 160ms ease;',
    'transition: opacity 160ms ease, color 200ms 180ms;'
  )
  assert.notEqual(bad, CSS_SNIPPET)
  assert.ok(checkC3(bad).some((m) => /180ms/.test(m)), 'C3 必须报出第二段的正延迟')
  // C1 也会报：常驻过渡里出现了正延迟（不管是第几段）
  assert.ok(checkC1(bad).some((m) => /180ms/.test(m)), 'C1 必须报出常驻过渡里的正延迟')

  // transition-delay 也可以多段
  const multiDelay = CSS_SNIPPET.replace('transition-delay: 0ms;', 'transition-delay: 0ms, 90ms;')
  assert.ok(checkC3(multiDelay).length > 0, 'C3 必须报出 transition-delay 第二段的正值')
})

test('反向验证：同名分支后写一条来遮蔽也必须被抓住（逼历所有同名分支）', () => {
  // 常驻过渡被后写的同名规则改慢 / 加延迟
  const slowConst = `${CSS_SNIPPET}\n${'.pet-stage.hover-fade-enabled .pet-scale { transition: opacity 300ms ease; }'}\n`
  const c1Slow = checkC1(slowConst)
  assert.ok(c1Slow.some((m) => /300ms/.test(m)), `C1 必须检查所有同名分支，实际 ${JSON.stringify(c1Slow)}`)

  // 命中分支被后写的同名规则去掉 transition-delay（进入就会等常驻的延迟）
  const dropHit = `${CSS_SNIPPET}\n${'.pet-stage.hover-fade-enabled.is-hovering .pet-scale { opacity: var(--hover-opacity, 0.4); }'}\n`
  const c2Hit = checkC2(dropHit)
  assert.ok(c2Hit.some((m) => /transition-delay:0ms/.test(m)), `C2 必须检查所有同名分支，实际 ${JSON.stringify(c2Hit)}`)
})

test('反向验证：C1 按 token 校验（0.16s / 带 0ms 延迟都合规，只约束值不约束写法）', () => {
  const withZeroDelay = CSS_SNIPPET.replace('transition: opacity 160ms ease;', 'transition: opacity 160ms ease 0ms;')
  assert.deepEqual(checkC1(withZeroDelay), [], 'delay 显式写 0ms 必须合规')

  const inSeconds = CSS_SNIPPET.replace('transition: opacity 160ms ease;', 'transition: opacity 0.16s ease;')
  assert.deepEqual(checkC1(inSeconds), [], '0.16s 等价于 160ms，按 token 换算后必须合规')

  const wrongDuration = CSS_SNIPPET.replace('transition: opacity 160ms ease;', 'transition: all 200ms ease;')
  assert.ok(checkC1(wrongDuration).some((m) => /duration=200ms/.test(m)), 'duration 不是 160ms 必须报错')

  const noOpacity = CSS_SNIPPET.replace('transition: opacity 160ms ease;', 'transition: transform 160ms ease;')
  assert.ok(checkC1(noOpacity).some((m) => /未覆盖 opacity/.test(m)), '过渡没覆盖 opacity 必须报错')
})

test('淡化主体白名单：只在 .pet-scale / .pet-shadow / .pet-status-wrap 上（不得整舞台、不得设置面板）', () => {
  assert.ok(HOVER_RELATED.length >= 2, '找不到悬停淡化规则')
  const bad = []
  for (const rule of HOVER_RELATED) {
    for (const branch of splitTopLevel(rule.selector, ',')) {
      const subject = subjectOf(branch)
      if (!FADE_TARGETS.includes(subject)) bad.push(branch)
    }
  }
  // 整舞台/状态文字/设置面板被淡化（例如 .pet-stage.hover-fade-enabled:has(...) { opacity } ）必须在此报红
  assert.deepEqual(bad, [], `这些分支把淡化作用到了 .pet-scale/.pet-shadow/.pet-status-wrap 之外：${bad.join(' | ')}`)
})

test('不透明度声明只有一处形态：var(--hover-opacity, 0.4)，且不得用 !important 硬压', () => {
  const badDecls = []
  const badImportant = []
  for (const rule of HOVER_RELATED) {
    for (const d of declsOf(rule)) {
      if (d.startsWith('opacity:')) {
        if (d !== 'opacity:var(--hover-opacity, 0.4)') badDecls.push(`${rule.selector} → ${d}`)
      }
      if (d.includes('!important')) badImportant.push(`${rule.selector} → ${d}`)
    }
  }
  assert.deepEqual(badDecls, [], `不透明度声明形态不对（会破坏「允许 0%」或让变量失效）：${badDecls.join(' | ')}`)
  // 追加 opacity: 1 !important（或任何 !important）都会让淡化的胜负反转 → 在此报红
  assert.deepEqual(badImportant, [], `悬停淡化规则里不允许 !important：${badImportant.join(' | ')}`)
})

test('不透明度变量只被 .pet-scale / .pet-shadow / .pet-status-wrap 消费（不许挂到舞台或气泡本身）', () => {
  const consumers = BRANCHES.filter(({ rule }) => declsOf(rule).some((d) => d.includes('var(--hover-opacity')))
  assert.ok(consumers.length > 0, '找不到 --hover-opacity 的使用点')
  const bad = consumers.filter(({ branch }) => !['.pet-scale', '.pet-shadow', '.pet-status-wrap'].includes(subjectOf(branch)))
  assert.deepEqual(bad.map((b) => b.branch), [], '--hover-opacity 只能写在 .pet-scale / .pet-shadow / .pet-status-wrap 的规则里')
})

test('不得用舞台/缩放层/SVG 根做命中判定（旁边空白误触发的成因）', () => {
  const forbidden = /^\.(pet-stage|pet-scale|r-svg)(\.[\w-]+)*(::?[\w-]+(\([^)]*\))?)*:hover/
  const hit = BRANCHES.filter(({ branch }) => forbidden.test(branch) || /\.pet-stage:has\(:hover\)/.test(branch))
  assert.deepEqual(hit.map((b) => b.branch), [], '出现了以舞台/缩放层/SVG 根为命中区的规则')
})

test('命中判定不得再用 :has()/容器 :hover（宠物自主动画会让它们逐帧翻转 → 呼吸式明暗）', () => {
  // 硬护栏：整份 CSS 里不得出现任何 :has( —— 命中状态改由指针事件锁存到 .is-hovering
  const hasArgs = [...CSS_RULES_ONLY.matchAll(/:has\(([^)]*)\)/g)].map((m) => m[0])
  assert.deepEqual(hasArgs, [], `robot.css 不得再用 :has() 作命中判定（实测会抖动）：${hasArgs.join(' ')}`)
  // 也不得拿 .r-hover 的 :hover 伪类（Pseudo-class 依旧会随动画重算）
  assert.doesNotMatch(CSS_RULES_ONLY, /\.r-hover\s*:hover/, '不得用 .r-hover:hover 作命中判定')
})

test('天线光晕保持 pointer-events:none（矩形命中不再依赖它；这条锁住「光晕不是可点击目标」）', () => {
  const glow = BRANCHES.filter(({ branch }) => subjectOf(branch) === '.r-antenna-glow')
  assert.ok(glow.length > 0, '找不到 .r-antenna-glow 规则')
  assert.ok(
    glow.some(({ rule }) => declsOf(rule).includes('pointer-events:none')),
    '.r-antenna-glow 须设置 pointer-events: none（否则灯泡周围一圈柔光会误触发）'
  )
})

test('状态文字经包装层参与淡化；气泡自身与设置面板都不参与', () => {
  // 淡化变量只能出现在 .pet-status-wrap 上，不能直接写 .pet-status（那会和 0/1 显隐打架）
  for (const { branch, rule } of BRANCHES) {
    if (!declsOf(rule).some((d) => d.startsWith('opacity:var(--hover-opacity'))) continue
    assert.match(subjectOf(branch), /^\.(pet-scale|pet-shadow|pet-status-wrap)$/, `淡化变量用在了意外的元素上：${branch}`)
  }
  // 包装层必须存在且不接收鼠标事件（否则会挡住拖动/右键）
  const wrap = BRANCHES.find(({ branch }) => subjectOf(branch) === '.pet-status-wrap' && !branch.includes('is-hovering') && !branch.includes('hover-fade-enabled'))
  assert.ok(wrap, '缺少 .pet-status-wrap 基础规则')
  assert.ok(declsOf(wrap.rule).includes('pointer-events:none'), '包装层不得接收鼠标事件')
  assert.ok(declsOf(wrap.rule).includes('position:absolute'))
  assert.ok(declsOf(wrap.rule).includes('inset:0'), '包装层必须铺满舞台，保持气泡原定位')

  // 设置面板：任何一条悬停淡化分支都不得作用到它
  for (const { branch } of BRANCHES) {
    if (!branch.includes('hover-fade-enabled') && !branch.includes('is-hovering')) continue
    assert.doesNotMatch(branch, /\.pet-settings/, `设置面板不得参与淡化：${branch}`)
  }
})

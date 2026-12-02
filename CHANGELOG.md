# CHANGELOG

本文件的 v0.3.6 起逐版记录；更早的版本说明保留在 `README.md` 的「更新说明（v0.3.x）」章节。

## v0.3.6

### 修复

- **悬停淡化「快速移入移出后透明不恢复」**（用户可见缺陷）：
  - 离开方向的 `transition-delay: 180ms` 去掉，常驻过渡改为单段 `160ms ease` —— 移出即刻开始回升
    （改前约 340ms 才回满；快速进出时回升会被反复打断，看着像卡住）。
    **代价（已接受）**：拖动时窗口跟随系统光标短暂滑出矩形会有一次 160ms 明暗回弹，发布前由 M4 实机确认观感。
  - 穿透会话的离开确认从「100ms 窗内合并即丢弃」改为**前沿立即 + 窗尾补发**：最后一条
    `pointerleave`/`pointercancel` 必有裁决（I2），补发同样受 100ms 下限约束，IPC ≤1 次/100ms 与改前持平。
  - 离开裁决改为**按命中矩形和解**：主进程只回答「在不在窗口内」，落在窗内但矩形外同样恢复；
    矩形内保持（幂等）。
  - **跨来源仲裁**：主进程 `hover:cursor` 推送只作废在飞裁决、不动合并窗，修掉两条竞态
    （旧裁决把 `external-null` 清掉的淡化重新点亮 / 把 external 判定的悬停清掉），也避免
    推送把合并窗反复废掉导致 IPC 反向膨胀。

### 新增

- **事件饥饿单发复核（仅指针模式）**：淡化中且 **400ms 无任何指针事件、或命中矩形变更**
  （resize / 滚动 / 状态文字变化 / 换肤 / 缩放）时，经 `hover:cursor:peek` **纯采样**问一次物理光标；
  **只清不亮**（读到矩形内或不可读一律不动），每次悬停最多 2 次，被作废的回包退还预算。
  穿透会话双门控 —— 一次都不问。
- **时间线探针** `scripts/probe-hover-timeline.mjs`（专用模式 `VLLM_PET_PROBE_TIMELINE=1`，
  16ms 采 `getComputedStyle('.pet-scale').opacity`，输出逐场景判定 + CSV），启动前校验 `dist` 新鲜度。
- **诊断字段**（`VLLM_PET_DEBUG_HOVER=1`）：事件 `timeStamp`、代次 `seq`、命中矩形四边、
  合并窗 `count/dropped/dirty/inFlight/epoch`、清状态原因、复核 `recheck:` 行。
- 验收 runbook：[`docs/hover-fade-acceptance.md`](docs/hover-fade-acceptance.md)
  （改前/改后基线步骤、穿透会话日志形态、§1.3 四问定性、M1–M9 清单）。

### 测试

- 渲染层状态机：合并窗（前沿/补发/下限/放弃上限）、跨来源仲裁、矩形和解、复核（只清不亮/续期/
  在飞作废/预算退款/几何变更重新武装）、清理路径；配假时钟推进 100ms 窗与 400ms 复核时限。
- CSS 契约：C1（单段 160ms，按 token 校验、覆盖重复段与长写）、C2（命中分支变量 + `transition-delay:0ms`
  + 三层白名单）、C3（禁正延迟与 `:hover`/`:has(`），并带反向验证用例。
- 探针判定：合成时间线证明「改前红 / 改后绿」、平台与抖动检测、灵敏度守卫、驱动器集成用例。

### 待实机（不随本次发布宣称已通过）

- 真实 Chromium 时间线：E1dim/E2 的改前红与改后绿、E1 参考值；
- 穿透会话现场日志形态（`count=2 dropped=1 inFlight=false`）与 M5；
- M1–M9 全部人工项，以及 §1.3 的四问定性结论。

步骤与记录表见 [`docs/hover-fade-acceptance.md`](docs/hover-fade-acceptance.md)，结论列当前均为「待实机」。

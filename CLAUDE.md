# CLAUDE.md — 给 AI 协作者的开发说明

本文件帮助 AI 与人类协作时理解项目结构与约定。

## 项目是什么
一个 Windows 透明桌面宠物（悬浮球 + 全面板），实时反映 **Claude Code CLI** 的工作状态。
零外部依赖：Node.js 内置模块 HTTP 服务 + WinForms/WebView2 无边框真透明宿主 + PowerShell 辅助。

## 目录结构
```
app/                  ← 部署单元（必须保持扁平：server.js 与 pet.html/gif 同目录）
  server.js            HTTP 服务 @127.0.0.1:9876 + SSE + hook 事件入口 + 进程探活
  state.js             纯状态机（无 IO、无全局，可直接单测）
  transcript.js        转录快照（一次扫描 + 一次尾部读，按 (path,size,mtime) 缓存）
  usage.js             token 用量账本（增量扫描 jsonl，按 message.id 去重，落盘 usage.json）
  alerts.js            用量告警规则（纯函数、边沿触发 + 冷却）
  labels.js            工具名 → 中文短标签（MCP 一并处理；pet.html 内有同步副本）
  log.js               控制台 / 未捕获异常写入 pet.log（隐藏窗口下唯一现场）
  util.js              safeJson：SSR 注入转义
  pet.html             赛博朋克 HUD，EventSource 订阅 /events 切 GIF
  notify.cmd           hook 转发器（stdin → POST /event，永远 exit 0）
  hooks.js             幂等挂载/摘除 ~/.claude/settings.json 里的 hooks
  pet.ps1              窗口助手（开宿主窗 / 焦点 / 收起 / 展开终端）
  pet-term.ps1         终端宿主（在 $env:USERPROFILE 里启动 claude）
  *.test.js            node --test 用例
  *.gif  pet.ico       状态动画与图标
check-env.bat/.js      环境自检（node / claude / WebView2 / curl / 转录目录）
install.bat / uninstall.bat
start-both.bat         终端+claude + 服务 + 桌宠窗（幂等，先自检）
start-pet.bat / stop-pet.bat
docs/                  INSTALL / CONFIG / DESIGN / HOST
```

## 硬性约定（踩过坑，勿破）
1. **`.bat` 文件必须纯 ASCII**——中文会被 cmd 代码页乱码。中文只写进 `.js` / `.md` / `.txt`。
2. **零外部依赖**——只允许 Node 内置模块；窗口操作用系统自带的 PowerShell；压缩用 `Compress-Archive`。不要引入 npm 包。
3. **路径一律 `%~dp0` / `%CD%` 展开**，不要在 .bat 里写死含中文的路径字面量。
4. PowerShell 里 **`$PID` 是只读自动变量**，参数名不能叫 `Pid`（会导致静默失败），用 `ProcId`。
5. **自身进程误判**：server.js 检测 claude 时，命令行含 `server.js` 的 node 进程必须排除（安装路径 `ClaudePet` 含 "claude" 字样，否则会自匹配误报在线）。
6. **`.bat` 块内文本严禁未加引号的括号**：凡位于 `if (...) (  ...  )` 或 `for ... do (  ...  )` 块内的 `echo`/文本不能含裸露的 `(` `)`（如 `echo ...(first run)...`)，否则 cmd 解析整份 `.bat` 会崩、直接 `exit 255` 且不进入任何后续分支（曾导致首次启动静默失败）。必须改为不加括号的写法（如 `- first run`），或塞进被块内引号包住的字符串里。

7. **改 `~/.claude/settings.json` 只准动 hooks，且只动带 `notify.cmd` 标记的条目**——`app/hooks.js` 已封装
   （幂等、自动备份、保留他人条目）。不要手写这段 JSON，也不要碰 `env` 等其它字段。
8. **`notify.cmd` 必须永远 `exit /b 0`**——它挂在每一次工具调用上，非零退出会在你的会话里刷警告。
9. **token 统计必须按 `message.id` 去重**——同一条 API 响应会以 `thinking`/`text`/`tool_use` 分块连续写 2~4 行，
   每行带**完全相同**的 `message.usage`。实测 4852 行只有 1763 个唯一 id：按行计会虚报 2.75 倍行数、3.13 倍 token。
   `usage.js` 用「批内连续去重 + 32 个 id 的环形缓冲」两层拦。
10. **用量扫描不得进入 500ms 的 tick**——单独节奏（4s）+ 按 `(size,mtime)` 水位线增量。稳态是 1 次 readdir + N 次 stat；
    首次全量（36MB ≈ 200ms）用 `setImmediate` 切片，否则会卡住 tick 与首屏。
11. **告警必须边沿触发**——见 CHANGELOG 里 v2.0.0 那条"每 500ms 响一次"的教训：条件持续成立时只能报一次，
    回落才重新武装，另有冷却兜底。另外**首次建账那一帧不能评估速率类规则**（账本从 0 跳到全量语料 = 假暴涨）。
12. **会话 id 是转录的【文件名】**，不是行里的 `session_id`。转录里 `sessionId`（驼峰）== 文件名，
    而 `session_id`（下划线）是**另一个值**。hook 载荷里也没有 PID，所以进程 ↔ 会话无法对应——
    **不要写那种看起来能对应、实际永远匹配不上的代码**；用 hook 的 `transcript_path` 反推文件名才可靠。
13. **带倒计时的元素不能每帧重建**。球上告警胶囊挂在每一帧 SSE 上，只在 `id:firedAt` 变化时才重建 DOM；
    否则动画被无限重启，进度条永远走不完。列表类同理：签名里**不要包含每秒都在变的东西**（如 ageMs），
    变化的部分单独原地更新文本。
14. **加了新的面板区块，必须重新做高度预算**。面板固定 320×480，fs 最大 1.35 时：
    header 20 + statebox 39 + ubar 22 + nowbar 22 + footer 48 + 各级 margin ≈ 179，
    剩下约 285 给「桌宠区 + 告警区 + 会话区」。告警卡 48px/张、会话行 24px/行
    （上限：告警 2 张、会话 2 行 + 一行「还有 N 个」）。**改上限前先算这笔账**，
    超出的表现是 footer 被切掉（`.stage` 的 `min-height` 撑着不肯缩，只能往外挤）。

## 关键文件入口
- 状态机与阈值：`app/state.js` 的 `DEFAULTS` 与 `reduce()`（优先级：shuttingDown → forced → error → !alive → 活动）。
- 存活判定：`app/state.js` 的 `computeAlive()`；探活频率与"有活动就跳过"在 `app/server.js` 的 `shouldProbe()`。
- 信号仲裁：`app/server.js` 的 `currentActivity()`（hooks 优先，转录兜底）。
- 转录解析：`app/transcript.js` 的 `parseTail()` / `classify()` / `errorOf()`。
- 进程检测：`app/server.js` 的 `probe()`（claude.exe 或 node 跑 claude CLI，排除自身；
  一次 PowerShell 同时返回进程数与终端是否存活）。
- 多会话：`app/transcript.js` 的 `snapshotAll()`（每个近期写过的转录 = 一个会话），
  `app/server.js` 的 `buildSessions()` 负责状态归类与空闲过滤。
- 工具中文名：`app/server.js` 的 `TOOL_LABELS` 与 `app/pet.html` 的 `TOOL_CN`（**两处要一致**）。
- 用量账本：`app/usage.js` 的 `createScanner()` / `scanOne()` / `snapshot()`；去重与水位线都在 `ingest()`。
  `windowFor()` 决定分母：已知模型按 1M/200k 表，非默认 `ctxWindow` 一键覆盖；超窗只置 `ctx.over`，**绝不抬分母**。
- 本次会话与命名：`app/server.js` 的 `pickActiveSession()` / `rememberSessions()` / `activeMeta`；
  标题来自 `app/transcript.js` 的 `parseTail()`（`ai-title`，没有则 `last-prompt`）。**不要在界面里出现「未命名会话」**。
- 会话行用量：`app/server.js` 的 `sessionUsage()`（读 `ledger.lastBySession`）→ `sessions[].usage`。
- 面板渲染开销：`pet.html` 的 `setText`/`setTitle`/`setVar` 守卫、各渲染器的签名（`usageViewSignature` 等）、
  `schedulePanelSync(delay, force)`（只有结构变化才测量高度：计数 + 单行文本长度签名，`panelShape()`）。
  **改渲染器时不要退回到无条件写 DOM**；拖拽/缩放必须按 rAF 合并。
- 固定会话：`app/server.js` 的 `pinnedSession` / `resolveUsageSession()` / `liveUsage()`；页面端 `pinSession()`（`pet.html`）。
  `POST /api/usage/session?id=` 固定、`?follow=1` 还原。**告警必须读 `liveUsage()`（最新会话）**，
  不许跟着固定会话走；`snapshot()` 只有在传了 session 时才把 `spark` 换成该会话的每日切片（`sessionDayAgg()`，读 `frec.days`，不需要重建账本）。
- 告警规则：`app/alerts.js` 的 `RULES` / `reduce()`（边沿 + 冷却）/ `sanitize()`（配置白名单与 clamp）。
- 面板拖动区：`app/pet.html` 的 `makeDraggable()`（球 + `.header` + `.statebox`）。
- API 说明：见 `docs/CONFIG.md`。

## 测试流程
1. `node --test app/*.test.js` —— 状态机/解析/转义的单测，改完先跑这个。
2. `check-env.bat` → `start-both.bat`（或 `node app/server.js`）→ 观察 `/api/state`、GIF 切换。
3. 与正在运行的桌宠共存调试：`CLAUDEPET_PORT=19876 node app/server.js`（宿主窗固定在 9876，别改默认端口）。
4. 手动喂事件：`curl -X POST http://127.0.0.1:9876/event -H "Content-Type: application/json" -d '{"hook_event_name":"PreToolUse","session_id":"t","tool_name":"Bash"}'`。
5. 关掉终端验证 5s 内桌宠自退。`.bat` 层面因沙箱限制常用 `node` 包装 `execFile` 来调用。

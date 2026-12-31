# 桌面观察与代操作实施计划

- 状态：G0、G1、G2、G3、G4 已完成（G3 走方案 A；G4 视觉理解含「看看我在干嘛」菜单项与设置页开关）；观察中常驻标识（网页 / 桌面）与托盘 / 快捷键暂停、桌面端周期视觉分析已补齐；G5-1（Cordis 只读快照 + api-tester）与 G5-3（pet pack 示例）已完成，G5-2 新素材待制（清单见 `prompts/桌面观察与代操作动画清单.md`）；另已完成独立模式扩展（Windows 本地代操作 + 视觉多模态，见 FEATURES.md）；全量门禁通过
- 修订依据：2026-12-29 本机 DSH 接口探测 + ChatGPT / DeepSeek 方案调研
- 开发分支：`feature/pet-desktop-observe`（从 `main` 创建）
- 关联文档：`FEATURES.md`（工作状态联动）、`API.md`、`CORDIS.md`

## 0. 调研结论（先看这一节）

### 0.1 主流方案怎么做

| 方案 | 观察 | 决策 | 执行 | 权限与安全 |
| --- | --- | --- | --- | --- |
| OpenAI CUA / ChatGPT 桌面 Computer Use | 截屏为主，循环截图 → 推理 → 定位 → 动作；桌面版另需「屏幕与音频录制」+「辅助功能」权限 | 模型只输出动作请求，不直接碰机器 | 客户端 / 随附运行时执行鼠标键盘 | 登录、密码、验证码、支付时进入 takeover 暂停；截图进会话历史 |
| DeepSeek V4.1 Flash 1214（2026-12-14） | 原生 CUA 能力，带视觉；OSWorld V2.1 报 83.3 | 模型看屏输出点击 / 输入 / 滚动 | 本地客户端执行并回传结果 | 支持 macOS 14+ / Windows 11 x64 |
| DSH 内置 Computer Use（0.4.0-rc.1） | **无障碍树优先**（`getAccessibilityTree` + `showDiff`），截图补充；默认后台、不抢鼠标焦点 | 模型写 TypeScript 经 `cua_run_code` 批量调用 `cua` 对象 | 签名原生 helper：`dsh-cua-windows.exe`（UIA）/ macOS Swift helper | 按应用授权卡片（会话级 / 始终允许，30s 超时）、系统键鼠输入单独审批、`cua/operation-submit` / `prepare` 事件、kill-on-close Job、输入空隙让路、独立 `cua-mcp` MCP 服务器 |
| DSH 社区插件 | `dsh-computer-use`（LJL454，18 工具、UIA 控制树、审计日志、`/cu stop` `/cu revoke`）；`dsh-computer-use-win`（22 个 MCP 工具、PowerShell/UIA、OCR 兜底、急停）；npm `deepseek-computer-use` | 各自跑模型循环 | 各自实现输入注入 | 审计日志 + 急停；社区列表明确「上架不等于安全审查」 |

**共性**：模型只产出动作指令，执行器独立；观察 = 截图 +（有则用）无障碍树；安全 = 应用级授权 + 人工确认 + 人工接管 + 急停；千万不要自己发明一套输入注入。

### 0.2 本机 DSH 接口探测（Windows，DSH Desktop 0.4.0-rc.1）

安装包 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar` 中已带：

- `@deepseek-ai/dsh-computer-use`：提供方注册表 `ctx.computerUse.register(name)`，每次部署仅一个提供方。
- `@deepseek-ai/dsh-cua`：共享 CUA 库（应用 / 窗口对象、无障碍树、截图、输入派发、授权存储）。
  - 授权落盘：`$DSH_HOME/storages/cua_permissions_<sha256>.json`（本机存在但为空，尚未授权过应用）。
  - Host 事件：`cua/operation-submit`（每次 Agent CUA 操作提交时发，带 `sessionId`、`method`、`target{appId,appName,windowId}`、`useSystemInput`、`finished`）；`cua/operation-prepare`（**parallel** 事件，指针操作真正执行前触发，helper 最多等监听器 2 秒，可用来做“点下去之前”的反应）。
  - 配置默认值：`requireSystemInputApproval: true`、`approvalTimeoutMs: 30000`、`agentPreset: 'ptc'`、`offerSkill: true`、`progressiveDisclosure: true`、`maxElements: 2000`、`maxDepth: 25`。
- `@deepseek-ai/dsh-cua-windows`：自带 `native/bin/win-x64/dsh-cua-windows.exe` 与 `dsh-app-cast-helper.exe`；Windows 只支持窗口作用域的无障碍与输入，默认后台操作（四级打扰模型：L4 无障碍 → L3 窗口恢复 → L2 前台激活 → L1 系统键鼠）。
- `@deepseek-ai/dsh-cua-animations`：`dsh-cua-animator.exe` 在目标窗口画钴蓝边框 + 虚拟指针，订阅 `cua/*` 事件；受 `ui-cua.blockAnimations`（`cuaAnimationPreference`）控制。
- `@deepseek-ai/dsh-cua-mcp`：`dsh --profile cua-mcp` 即 stdio MCP 服务器，暴露 `cua_get_api_reference` / `cua_run_code` / `cua_reset`；授权经 MCP elicitation 或 `DSH_CUA_CONSENT`。
- 接线（`dsh-web-app/cua.patch.yml`）：`ui-cua` 插件 + `cua-provider-registry` + `cua-windows`（`agentPreset: ptc`）+ `frame-forwarding` + `app-cast` + `cua-animations`。
- 本机 profile：模型 `minimax-cn / DeepSeek-Flash`（「DeepSeek V4.1 Flash 1214」），`input: [text, image]`；`cua-windows` 等内置行未被禁用。
- 桌宠已用到的宿主接口：`ctx.on('session/event')`、`ctx.llm`（已支持 image block）、`ctx.commands`、`ctx.webServer`、`ctx.connection`、`ctx.agentDefaultModel`；`src/host/plugin/context.ts` 是唯一的 HostContext 入口。
- 限制：`cua` / `cua_run_code` 是 **Agent 作用域工具**（PTC 预设的会话才有，内置聊天预设不含），不是可被任意插件 inject 的全局服务；独立模式（无 DSH）没有这套栈。

### 0.3 对原方案的三处修订

1. **代操作不自建输入注入**。原方案的 PowerShell `SendInput` / CGEvent / xdotool 全部砍掉，改为**复用 DSH 内置 CUA**：执行器、授权、急停、原生 helper 都是现成的且经过官方验证；重复实现只会多一份安全风险。独立模式不提供代操作（2026-12-30 调整：独立模式 Windows 增加本地代操作执行器与视觉多模态，既有原则与安全约定仍适用）。
2. **桌宠的增量价值是「实体化身 + 叙事 + 可见性」**：监听 `cua/operation-submit` / `cua/operation-prepare` 把 Agent 的每一步翻译成动画、气泡和语音（“点一下 Excel 的保存”“在浏览器地址栏输入…”），配合已有的操作边框/虚拟指针，而不是再造执行器。
3. **观察分两层**：
   - 环境观察（M1，桌宠自己的 Electron helper）：前台窗口 / 空闲时间 / 锁屏解锁 → 久坐、深夜、摸鱼等提醒。不需要 CUA 授权，隐私由桌宠自己控制（默认只看窗口标题与进程名，不截屏）；
   - 操作观察（M2，订阅 DSH CUA 事件）：只在 DSH Agent 真的操作电脑时生效，零额外权限。

## 1. 实施原则

1. 先只读观察，后操作；先轻量信号，后视觉理解。
2. 代操作全部走 DSH 内置 CUA，桌宠不碰鼠标键盘。
3. 观察默认关闭、开启需用户显式同意；常驻可见标识；一键暂停（右键、托盘、快捷键）。
4. 所有对外新增能力走现有协议：`/state` 新增 `observe` 段、HTTP 路由挂在 `/dsh-pet-7340` 前缀下、设置页与右键菜单进入，不分叉第二套。
5. 新的动画 / 音效都留槽位（`animations.events.observe` 等），缺素材时回落到现有动画名，不阻塞功能上线。
6. 独立模式与 DSH web 形态自然降级：没有桌面 helper 或没有 DSH CUA 时明确报告不可用，不假装成功。

## 2. 建议目录与模块

```text
dsh-pet/src/host/observe/
├── config.ts        # observe 配置解析与默认值（用户层覆盖、非法降级）
├── signals.ts       # 前台窗口 / 空闲 / 锁屏信号归一化
├── rules.ts         # 纯规则：信号 + 配置 → 场景（coding / meeting / late-night / idle / break …）
├── reactor.ts       # 场景 → 动作（动画 + 气泡 + TTS），冷却、安静时段、优先级仲裁
├── routes.ts        # GET /observe/state、POST /observe/toggle、POST /observe/analyze
└── *.test.ts

dsh-pet/src/host/cua/
├── watch.ts         # 订阅 cua/operation-submit / prepare、agent/paused / resumed
├── narrate.ts       # 操作 → 中文短语 / 动画档位映射（纯函数）
├── probe.ts         # 能力探测：cuaEnabled、ui-cua 配置、事件是否可用
└── *.test.ts
```

Helper 侧（`runtime/electron-helper/main/` 新增 `observe.js`）：

- 前台窗口查询（平台适配）：
  - Windows：常驻 PowerShell 进程（`Add-Type` P/Invoke `GetForegroundWindow` / `GetWindowThreadProcessId` / 进程路径与产品名），stdio 收 JSON，避免每次冷启动；
  - macOS：`osascript` 查前台应用名（System Events）；
  - Linux：X11 走 `xdotool`（失败则降级为仅空闲时间）。
- 空闲时间与锁屏：Electron 自带 `powerMonitor.getSystemIdleTime()`、`lock-screen` / `unlock-screen` 事件，无需原生调用。
- 截屏继续用现有 `pet:capture-screen` IPC（已实现），仅在 M4 视觉理解时按需调用。
- 信号回传：helper 主进程在 stdout 输出专用前缀协议行（`dsh-pet-observe:` + JSON，与 `dsh-pet-bridge:` 并列），由 `src/host/helper/child.ts` 的 stdout 行解析处截获并回调宿主（bridge 是渲染端→宿主的请求通道，不能反向用；宿主的请退走 helper 回调端口，方向也不同）。是否采集与轮询间隔经现有 helper 环境变量注入（与 `DSH_PET_PETS` / `DSH_PET_ALWAYS_ON_TOP` 同处，见 `src/host/plugin/desktop/sync.ts`），配置变更随 helper 重载生效。

## 3. 配置

在 `assets/config.jsonc` 增加全局默认 `observe` 段（用户层 `main-config.jsonc` 覆盖，整段替换口径不变）；M1 只做全局开关，不增加每只宠物的实例开关：

```jsonc
"observe": {
  "enabled": false,               // 全局总开关：默认关，打开才轮询
  "pollMs": 1500,                 // 前台窗口轮询间隔
  "signals": { "window": true, "idle": true, "screen": false },
  "quietHours": ["23:00", "08:00"], // 静音时段（只弹气泡不念；深夜提醒除外规则见下）
  "excludeApps": [                // 命中则只记录不分析、不提醒
    "1Password", "KeePassXC", "Bitwarden", "Windows Security", "BitLocker"
  ],
  "rules": {
    "breakReminder": { "enabled": true, "focusMinutes": 50, "cooldownMinutes": 50 },
    "lateNight": { "enabled": true, "after": "23:30", "cooldownMinutes": 240 },
    "distraction": { "enabled": false, "apps": [], "cooldownMinutes": 30 },
    "meetingSilent": { "enabled": true, "apps": ["Teams", "Zoom", "ms-teams", "Feishu", "wemeetapp"] },
    "backFromAway": { "enabled": true, "awaySeconds": 600 }
  },
  "speak": true                   // 观察类提醒是否念出来（沿用语音总开关与音色）
}
```

配置校验只做结构判断，非法值回落默认并告警（沿用 `src/host/config` 的现有口径）。

## 4. 场景、动画、语音映射

`animations.events.observe`（照 `events.balance` 分档数组写法，pet pack 可覆盖）：

| 场景键 | 复用现有动画（回落） | 建议补的新素材 | 气泡示例 | 语音 |
| --- | --- | --- | --- | --- |
| `watching`（刚开启 / 看一眼） | `东张西望`、`工作状态-原地踱步张望` | 戴眼镜凑近看屏 | 「我在看哦～」 | 短句 |
| `focus`（IDE / 终端 / 文档） | `写代码`、`工作状态-忙碌点按` | 安静陪读点头 | 不打扰 | 关 |
| `break`（久坐满 50 分钟） | `超大伸懒腰`、`哈欠连天` | 举「休息一下」牌、递水杯 | 「坐好久啦，起来伸个懒腰嘛」 | 开 |
| `lateNight` | `打瞌睡被惊醒`、`原地小憩沉眠` | 拉被子关灯 | 「都这个点啦，早点睡嘛」 | 开 |
| `meeting` | `女仆屈膝礼仪` | 「嘘」手势 | 静默标识 | 强制关 |
| `distraction`（摸鱼，默认关） | `玩游戏气急败坏`、`偷吃零食被抓住` | 偷瞄 | 「又在摸鱼啦？」 | 开（可关） |
| `away` / `back` | `原地小憩沉眠` / `点击回应-元气挥手` | — | 「欢迎回来～」 | 开 |

语音策略：复用 `voice` 注册表与气泡等语音的逻辑；每条规则独立冷却；场景去抖（停留 ≥ 10 秒才算）；优先级 `待办提醒 > 观察提醒 > 碎碎念`；`quietHours` 内只弹气泡、不朗读（深夜提醒默认落在静音时段内，因此仍有气泡）；会议命中与睡觉 / 锁占用期间完全静默（不弹观察气泡、不出声）。

## 5. 操作反应层（M2，订阅 DSH CUA 事件）

宿主插件里：

```ts
ctx.on('cua/operation-submit', (event) => { /* 记录当前操作：method、appName、windowId */ });
ctx.on('cua/operation-prepare', async (event) => { /* parallel：≤ 2s 内完成桌宠预反应，不阻塞 */ });
```

- `submit` 不带输入明细，用来切换「代操作中」状态与按应用名说话（“切到 记事本 窗口了”）；`prepare` 带即将发送的指针 / 键 / 文本输入，用来在动作前给出精准短语（“点这里”“敲字”）。`typeText` / `paste` 的文本可能含密码，**只做长度与动作类型识别，不念、不落盘**。
- 动画映射：观察（`getAccessibilityTree` / `getScreenshot`）→ `工作状态-思考冒泡`；点击 / 移动 / 滚动 / 拖拽 → `原地敲击桌面互动`；输入 / 按键 → `写代码` 或 `工作状态-忙碌点按`；激活 / 恢复窗口 → `女仆屈膝礼仪`；等待审批（`agent/paused`）→ 睡觉 / `东张西望` 举问号牌；完成 / 失败沿用工作状态的 `雀跃庆祝` / `垂头叹气冒汗`（失败带错误码）。
- 表现骨架复用现有 lock + `/anim` + `/broadcast` + 语音播报，与 `work-status` 外部槽协调优先级；桌宠自己的观察提醒在 Agent 操作期间静默让路。
- 能力探测：`ctx.get('cuaEnabled')` 与事件监听存在性；DSH 版本太旧或关闭「自动电脑操作」时，此层自动禁用（`state.capabilities.cua = false`）。

## 6. 触发代操作（M3：让桌宠“帮我做件事”）

桌宠不能直接调用 Agent 作用域工具，两条候选通道，M3 开工前先探测再定：

- **方案 A（已探测可行，G3-0 结论）**：宿主把任务推进当前 DSH 会话，由会话里的 PTC Agent（自带 `cua` / `cua_run_code`）执行；桌宠监听 CUA 事件做叙事，复用 DSH 自带的授权卡片与停止按钮。
  - 本机 DSH Desktop 0.4.0-rc.1（`app.asar` 内 `@deepseek-ai/dsh-agent` 与 `@deepseek-ai/dsh-api-session-controller`）已确认提供宿主进程内接口：
    - 公开 Agent 句柄（README「The handle's methods route identified user-role messages into the agent's inbox」）：`ctx.agents.get(sessionId)` 拿在线 Agent，经 `agent.followup(UserMessage)`（新一轮）/ `steer(UserMessage)`（下一步插入）/ `inject(UserMessage)`（只注入模型上下文）投递；`UserMessage` 由 `@deepseek-ai/dsh-llm` 的 `createUserMessage({ content, source })` 构造，`source.kind` 可带插件名。
    - 宿主服务 `ctx.sessionController`：`resolveAgent(sessionId)` 可解析 / 恢复普通会话（含冷会话），`prompt(SessionPromptRequest, signal)` 走完整提示准入（附件、队列 / steer 模式、去重）。
  - 结论：G3 走方案 A。优先用 `sessionController.prompt`（能恢复冷会话并复用附件 / 队列语义）；若 DSH 版本变化导致该服务不可用，降级用 `ctx.agents.get(sessionId)` 的 `followup`（仅在线会话，提示词为纯文本）。两者都不涉及自建输入注入，授权仍由 DSH CUA 自身流程负责。
  - 仍需在 G3 解决的问题：如何确定「当前会话」（`ctx.on('session/event')` / 会话列表）；`source` 归属与审计字段；目标会话预设不含 CUA 时明确提示不可用。
- **方案 B（备选）**：宿主拉起 `dsh --profile cua-mcp` 子进程作为标准 MCP stdio 客户端，调用 `cua_get_api_reference` / `cua_run_code` / `cua_reset`；权限请求通过 MCP elicitation 转成桌宠对话窗的确认卡片（允许这一次 / 允许本任务 / 拒绝）。适用于独立模式之外、无会话可用的场景。

无论哪条通道：对话窗里的委托确认卡片、任务进度气泡、取消按钮、审计日志（本地 `agent-audit.jsonl`，只记动作类型 / 应用名 / 时间，不记文本内容）都由桌宠侧提供；**不新增自己的输入注入代码**。

## 7. 演进阶段

- **M0 地基**：config schema（`observe` 段）、`state` 新增 `observe` 与 `capabilities`、helper 前台窗口 / 空闲 / 锁屏信号 IPC、能力探测。
- **M1 只观察 MVP**：规则场景 + 排除名单 + 冷却 / 安静时段 + 现有动画回落 + 气泡 + TTS + 右键「观察桌面 / 看看我在干嘛」+ 观察标识 + 设置页「桌面观察」卡片。
- **M2 CUA 叙事层**：订阅 `cua/operation-submit` / `prepare`、`agent/paused` / `resumed`；操作 → 动画 / 气泡 / 语音；补 `events.cua` 动画槽位。
- **M3 代操作触发**：按第 6 节探测结果选 A 或 B，加委托确认卡片、进度与取消、审计。
- **M4 视觉理解（可选）**：按需 / 低频把截图交 `ctx.llm` 视觉模型做结构化场景判断；复用现有截屏与对话图片管线。
- **M5 开放**：HTTP / Cordis 暴露观察状态与事件；pet pack 自定义观察 / 代操作动画；补新动画素材与音效。

## 8. 测试计划

- 规则纯函数：信号序列 → 场景、冷却、安静时段、排除名单、去抖。
- 配置：缺省 / 非法值回落 / 用户层覆盖。
- Reactor：优先级仲裁、睡觉静默、语音开关。
- CUA narrate：各 method → 短语 / 动画映射；`typeText` 内容不进入日志与语音；`prepare` 超时绝不阻塞（只做同步轻量工作）。
- 能力探测：无 CUA / 关闭 CUA / 独立模式下的降级。
- 路由：`toggle` / `analyze` 参数校验与鉴权口径同现有路由。
- Helper：信号 IPC 形状、解析失败静默重试、无桌面环境跳过。

## 9. 风险与未决

- 用户层 DSH 若未启用内置「自动电脑操作」或会话用的是不含 CUA 的预设，M2 只体现为能力不可用。
- ~~方案 A 依赖的 DSH 会话输入接口尚未确认，M3 先探测。~~ 已确认可行（见第 6 节 G3-0 结论）：`ctx.sessionController.prompt` / `ctx.agents.get(...).followup` / `sessionController.resolveAgent`。当前实现走 `resolveAgent + followup`（未调用 `sessionController.prompt`），仅在真实 DSH 0.4.0-rc.1 上做过接口形态软探测；如 `prompt` 的完整准入（附件 / 队列 / 去重）成为必需，需在真实环境验证后切换。剩余风险是 DSH 小版本间宿主服务名或 `UserMessage` 构造签名变化，G3 需做软探测与降级。
- Windows 前台窗口探测若 PowerShell 不可用（受限环境），降级为仅空闲时间 + CUA 事件。
- 观察隐私：默认只读窗口标题 / 进程名、不截屏、不落盘；开启截屏分析时设置页明确告知会发送给哪个模型。
- 新动画素材制作周期长，M1 全程用现有动画回落。

## 10. 开发任务分组与验收标准

分组与第 7 节的阶段一一对应（G0 ↔ M0 …）。每个分组独立可交付，前一组验收通过再开下一组；同一组内的任务可并行但验收以整组为单位。每组的通用完成条件（DoD）见 10.7。

### 10.1 G0 · 地基与能力探测（对应 M0，建议 0.5–1 天）

目标：把配置、状态、信号通道、能力位搭好，**不改变任何默认行为**。

| 任务 | 内容 | 涉及位置 |
| --- | --- | --- |
| G0-1 | 顶层 `observe` 配置段（全局开关）；配置读取 / 校验 / 用户层覆盖；`PUT /config` 白名单纳入 `observe`（非法值回落默认并告警） | `assets/config.jsonc`、`src/host/config/`、`src/shared/types.ts`、`src/client/settings/defaults.ts` |
| G0-2 | `/state` 的 `SectionName` 增加 `observe`（`enabled` / `active` / `scene` / `since` / `signals`）与 `capabilities`（`desktopHelper` / `observeSignals` / `cua`）两个全局叶子；同步 `src/host/state.ts` 联合类型与构造函数、`src/shared/state.ts` 消费端按键读取 | `src/host/state.ts`、`src/shared/state.ts` |
| G0-3 | Helper 信号采集：`runtime/electron-helper/main/observe.js` —— 前台窗口（Windows 常驻 PowerShell P/Invoke、macOS osascript、Linux xdotool 失败降级）、`powerMonitor.getSystemIdleTime()`、锁屏 / 解锁事件；结果以 `dsh-pet-observe:` 协议行走 stdout，由 `src/host/helper/child.ts` 行解析截获回调宿主；开关与间隔经 helper 环境变量注入（同 `DSH_PET_PETS`） | `runtime/electron-helper/main/`、`runtime/electron-helper/main.js`、`src/host/helper/child.ts`、`src/host/plugin/desktop/sync.ts`、`src/host/observe/signals.ts` |
| G0-4 | 能力探测模块：`cuaEnabled`、`cua/operation-*` 事件是否可订阅；独立模式 / 无桌面 helper（纯 web 形态）/ 旧 DSH 版本明确降级 | `src/host/cua/probe.ts` |
| G0-5 | 契约与文档：新增状态段与 `PUT /config` 的 `observe` 字段同步 `API.md` / `openapi.yaml` | 根目录文档、`openapi.yaml` |

验收标准：

- 默认 `observe.enabled = false` 时，不新增任何轮询、动画、气泡或日志；现有测试全绿；
- 用户层写 `observe.enabled = true` 生效；非法字段（类型错、越界、未知键）回落默认并产生告警日志——有对应单测；
- `GET /state` 原有字段与 counter 行为不变，新增 `observe` / `capabilities` 可被 `/state` 长轮询感知更新；
- Windows 桌面形态下 helper 就绪后 3 秒内能给出当前前台进程名 / 窗口标题与空闲秒数；只读，不截屏、不落盘；受限环境（无 PowerShell）降级为仅空闲时间且不抛错；
- 纯 web 形态（无桌面 helper）下 `capabilities.observeSignals = false`，不尝试拉起额外进程；
- 独立模式无 DSH CUA 时 `capabilities.cua = false`，任何路径不报错、不假装可用；
- `src/host/plugin/context.ts` 仍是唯一宿主上下文入口；未新增循环依赖（`check:cycles` 通过）；
- 全量门禁通过：`npm run typecheck`、`lint`、`format:check`、`check:cycles`、`check:runtime`、`check:openapi`、`npm test`、`npm run build`。

### 10.2 G1 · 桌面观察 MVP（对应 M1，建议 2–3 天）

目标：环境观察闭环可用——**场景识别 → 动画 + 气泡 + 语音**，可开关、可见、可静音。

| 任务 | 内容 | 涉及位置 |
| --- | --- | --- |
| G1-1 | 纯规则引擎：信号序列 → 场景（`focus` / `break` / `lateNight` / `meeting` / `distraction` / `away` / `back`），停留去抖 ≥ 10 秒 | `src/host/observe/rules.ts` |
| G1-2 | Reactor：每条规则独立冷却、`quietHours`、`excludeApps`、睡觉静默、锁占用让路；优先级 `待办 > 观察 > 碎碎念`；语音复用现有 `voice` 与气泡等语音逻辑 | `src/host/observe/reactor.ts` |
| G1-3 | 动画槽位：`animations.events.observe` 按场景分档数组，缺素材时回落现有动画名（`东张西望` / `写代码` / `超大伸懒腰` / `打瞌睡被惊醒` / `女仆屈膝礼仪` / `原地小憩沉眠` / `点击回应-元气挥手`） | `assets/config.jsonc`、`src/host/anim.ts` |
| G1-4 | 路由：`POST /observe/analyze`（M1 仅占位并结构化返回“未启用视觉理解”）；状态从 `/state` 读；开关不另造持久化，右键与设置页统一走现有 `PUT /config`（`observe` 进白名单） | `src/host/observe/routes.ts`、`src/host/routes/index.ts` |
| G1-5 | 客户端：右键「观察桌面」开关（网页端 + 桌面端，`POST /observe/toggle`）；设置页「桌面观察」卡片（总开关、朗读、静音时段、排除名单、五条规则开关）；8 语言 locale。「看看我在干嘛」与观察中常驻标识延后到 M4（依赖视觉理解） | `src/client/pet/`、`src/client/settings/observe-card.ts`、`src/client/settings/locales/`、`runtime/electron-helper/sprite/menu.js`、`src/host/routes/observe.ts` |
| G1-6 | 单测：规则、冷却、仲裁、配置校验、路由、菜单与设置 | `src/host/observe/*.test.ts` 等 |

验收标准（按场景逐条可手测 + 自动化覆盖规则层）：

- 关闭态：开启开关前无任何观察轮询与提醒；关闭后标识消失、行为立即停止，无需重启；
- `focus`（IDE / 终端 / 文档持续 ≥ 10 秒）：只切安静陪同动画，**不弹气泡、不出声**；
- `break`：连续专注满 `focusMinutes`（默认 50）→ 播一次提醒（动画 + 气泡 + 语音，按 `observe.speak`），此后 `cooldownMinutes` 内不重复；切出专注超过阈值后重新计时；
- `lateNight`：`after` 时间（默认 23:30）后触发一次，冷却默认 4 小时；同一晚不反复打扰；
- `meeting`：命中会议应用期间强制静音、不弹提醒气泡，只显示静默标识；
- `distraction` 默认关闭；开启后按冷却触发，可被排除名单覆盖；
- `away` / `back`：空闲满 `awaySeconds` 后判定离开；回来后发一次问候，且不补发离开期间的提醒；
- 排除名单（密码管理器等）：命中时既不提醒也不把窗口标题写入状态 / 日志；
- 安静时段内观察提醒只弹气泡不出声；睡觉状态、桌宠被占用锁期间：观察提醒一律不出声不弹气泡（解除后补发，不丢冷却计时）；
- 默认 `signals.screen = false`，全流程不调用截屏 IPC、不写截图文件；
- 气泡等待语音的时长行为与现有对话 / 待办一致，不新增第二套音频播放器；
- 设置页修改即时生效；右键开关与设置页状态单向同源（都来自 `/state`）；
- 新增单测全部通过，全量门禁通过。

### 10.3 G2 · CUA 叙事层（对应 M2，建议 2 天）

目标：DSH Agent 用内置 CUA 操作电脑时，桌宠同步表演并说人话。**不新增任何输入注入代码。**

| 任务 | 内容 | 涉及位置 |
| --- | --- | --- |
| G2-1 | 订阅 `cua/operation-submit`、`cua/operation-prepare`（parallel，预算 2 秒）、`agent/paused` / `agent/resumed`；重载 / 卸载时正确 dispose | `src/host/cua/service.ts`（`src/host/index.ts` 以 `ctx.effect` 接生命周期） |
| G2-2 | 纯映射：`method` + `appName` → 中文短语 + 动画档位；`typeText` / `paste` 只识别“动作类型 + 长度”，**不读取、不记录、不播报文本内容**；敏感应用名过滤 | `src/host/cua/narrate.ts` |
| G2-3 | 表现接入：写 `anim` / `say` 叶子（`say.anim=false`）+ 语音（受 `voiceEnabled` 控制）；Agent 操作期间观察提醒静默让路（`observe` 的 `isAgentActive`） | `src/host/cua/service.ts`、`src/host/observe/service.ts` |
| G2-4 | `animations.events.cua` 动画槽位（think / act / type / window / wait / done / error；缺素材回落内置名单） | `assets/config.jsonc` |
| G2-5 | 能力位 `capabilities.cua` 启动时由 `cuaEnabled` 探测写入；旧版宿主没有事件时订阅逐项 try/catch 跳过 | `src/host/cua/probe.ts` |

验收标准：

- 在 DSH 桌面端用带 CUA 的 PTC 会话执行一次真实点击任务：桌宠依次出现 观察/思考 → 执行（敲击 / 输入）→ 完成（或失败）动画与对应气泡；`events.cua` 已配置时优先用它；
- `cua/operation-prepare` 的回调只做同步轻量工作，实测耗时 < 100ms（单测断言无异步等待），绝不拖慢操作；
- 含密码 / 敏感文本的 `typeText` / `paste`：文本不出现在气泡、语音、state、日志、审计记录中（单测断言）；
- 关闭 CUA / 未安装 / 会话无 CUA 工具：`capabilities.cua = false`，无报错、无观察气泡；
- 操作被取消、报错、Agent 暂停 / 恢复时桌宠状态正确复原，不残留锁、气泡或忙碌动画；
- 事件重复或乱序到达时表现幂等（单测覆盖）；
- 新增单测全部通过，全量门禁通过。

### 10.4 G3 · 代操作触发（对应 M3，建议 2–3 天）

> 状态：已完成（`src/host/agent/`、`src/host/routes/agent.ts`、`sections.agent`、对话窗委托入口与确认/进度/停止 UI、审计日志与设置页路径展示）。

目标：用户从桌宠侧发起「帮我做…」，执行仍由 DSH 内置 CUA 完成；桌宠负责委托确认、进度、取消与审计。

| 任务 | 内容 | 涉及位置 |
| --- | --- | --- |
| G3-0 | 先探测方案 A：DSH 宿主插件是否可向当前会话注入消息；把结论写回本文档“未决”节，不可用则转方案 B（**已完成**：本机 0.4.0-rc.1 确认 `ctx.sessionController.prompt` 与 `ctx.agents.get(id).followup/steer` 可用，结论见第 6 节） | 调研记录 |
| G3-1 | 委托入口与确认卡片：对话窗 / 右键「让它帮我…」；`允许这一次 / 允许本任务 / 拒绝`；超时默认拒绝 | `src/client/chat/`、`src/host/routes/` |
| G3-2 | 方案 A（会话委托）或方案 B（`dsh --profile cua-mcp` 子进程 + MCP stdio 客户端，elicitation 转桌宠确认卡）实现 | `src/host/agent/` |
| G3-3 | 进度、取消与急停：取消映射到 DSH stop / `cua_reset`；对话窗停止按钮 + 快捷键；输入释放依赖 CUA 自身清理语义并在状态里回报 | `src/host/agent/`、`src/client/chat/` |
| G3-4 | 审计日志：本地 `$DSH_HOME/dsh-pet/agent-audit.jsonl`，仅时间 / 动作类型 / 应用名 / 结果，不存文本与截图；设置页可查位置 | `src/host/agent/audit.ts` |
| G3-5 | 单测：mock MCP / 会话输入、确认拒绝、超时、取消、进程崩溃清理、审计字段白名单 | `src/host/agent/*.test.ts` |

验收标准：

- 拒绝确认或超时后：零操作发出，状态回到空闲；
- 确认后任务执行过程在对话窗可见（步骤 / 动作标签），桌宠同步叙事（复用 G2）；
- 点取消后 2 秒内桌宠回到空闲并回报结果；异常退出 / 宿主重启后不残留子进程（kill-on-close 依赖 + 测试）；
- DSH 形态无 CUA / 无宿主会话接口时入口不可用并说明原因，不发起任何调用；独立模式（无 DSH CUA）改走本地执行器，Windows 以外、未配置模型或控制器启动失败时同样明确提示不可用；
- 密码管理器 / 银行类应用默认拒绝委托并给出说明；
- 审计日志不含输入文本、截图或模型原始输出；字段白名单有单测；
- 新增单测全部通过，全量门禁通过。

### 10.5 G4 · 视觉理解（可选，对应 M4，建议 1–2 天）

> 状态：已完成（`src/host/observe/vision.ts`、`/observe/analyze`、右键「看看我在干嘛」、设置页「视觉理解」开关与 `observe.vision` 分频/超时配置）。

目标：在 `signals.screen = true` 时按需 / 低频用现有 `ctx.llm` 视觉能力理解屏幕内容，增强场景判断，失败必降级。

| 任务 | 内容 | 涉及位置 |
| --- | --- | --- |
| G4-1 | 截屏（复用 `pet:capture-screen`）→ 现有 image attachment 管线 → `ctx.llm` 结构化输出（场景 / 活动 / 是否建议提醒）；输入缩放与超时上限 | `src/host/observe/vision.ts` |
| G4-2 | 触发策略：右键「看看我在干嘛」按需一次；周期分析低频上限；设置页明确告知截图会发送给哪个模型 | 配置 / 设置页 |
| G4-3 | 降级：无视觉能力 / 模型失败 / 超时 → 回落纯规则结果，不编造 | `src/host/observe/rules.ts` |

验收标准：

- `signals.screen = false`（默认）时，全流程不发起截屏，也不产生任何外发请求；
- 开启后，截图只走现有附件管线、不落用户目录（或明确标注临时位置与清理策略），频率与超时受配置上限约束且有单测；
- 模型返回非法结构 / 超时 / 不支持图片输入时：记录原因并回落规则结果，不产生新场景误报；
- 「看看我在干嘛」返回结构化结果并在气泡展示，不修改任何场景冷却状态之外的持久数据；
- 新增单测全部通过，全量门禁通过。

### 10.6 G5 · 开放与素材（对应 M5，建议按需）

> 状态：**G5-1 / G5-3 已完成**（宿主 `petApi7340.observe` / `.agent` 只读快照、api-tester「观察与代操作」页、CORDIS/API/OpenAPI 同步、pet pack 覆盖示例）；**G5-2 待制**：新素材提示词与接入清单一经列入 `prompts/桌面观察与代操作动画清单.md`，素材仍由现有动画回落。

| 任务 | 内容 | 涉及位置 |
| --- | --- | --- |
| G5-1 | 对外 HTTP / Cordis 接口暴露观察状态、开关与事件；同步 `API.md` / `CORDIS.md` / `openapi.yaml` / api-tester | 根目录文档、`tools/` |
| G5-2 | 新动画素材与短音效：列出清单走 `prompts/` → `step01–04` → webm 链路；`events.observe` / `events.cua` 支持多候选 | `assets/`、`prompts/` |
| G5-3 | 第三方消费示例与 pet pack 覆盖示例 | `tools/`、`MAKE-YOUR-OWN-PET.md` |

验收标准：

- 第三方可通过 HTTP / Cordis 读取观察状态并切换开关，权限口径与现有接口一致；`check:openapi` 通过；
- 新素材缺失时功能仍按回落动画运行；pet pack 覆盖 `events.observe` / `events.cua` 生效；
- 新音效不覆盖语音播报，音量与总开关受现有设置控制。

### 10.7 通用完成条件（每组均适用）

1. 任务范围内改动有对应单测 / 测试更新，且全量门禁通过：`typecheck`、`lint`、`format:check`、`check:cycles`、`check:runtime`、`check:openapi`、`npm test`、`npm run build`。
2. 对外可见变化同步更新 `README.md` / `FEATURES.md` / `API.md` / `openapi.yaml` 中受影响的部分。
3. 新增模块遵守仓库注释规范（模块头分档、导出符号一行摘要、只写 why）。
4. 默认路径零副作用：所有新功能默认关闭或按能力自动降级。
5. 不提交、不推送，除非用户明确要求。

### 10.8 建议排期顺序

`G0 → G1`（本次 M1 交付）→ `G2`（独立价值高、风险低）→ `G3`（含 G3-0 调研决策点）→ `G4`（可选）→ `G5`。

## 11. 下一阶段开发计划（2026-12-30）

按价值与风险排序；每批完成后同步更新本节状态与验收清单 `QA-DESKTOP-OBSERVE.md`。

### 第 1 批 · 收尾与体验一致性（进行中）

- [x] 真实环境验收清单：`QA-DESKTOP-OBSERVE.md`（DSH Desktop / DSH web / 独立模式 / 隐私 / 门禁）
- [x] 本地代操作接入统一 agent 活跃与叙事：`CuaNarrator.beginExternal / narrateExternal / endExternal`，本地每一步驱动宠物动画 / 气泡 / 语音，进行期间观察提醒静默让路
- [ ] G5-2 观察 / 代操作新动画素材：按 `prompts/桌面观察与代操作动画清单.md` 优先制作 `观察-举休息牌`、`代操作-凑近看屏`、`代操作-戳一下`、`代操作-比耶收工`

### 第 2 批 · 本地代操作可用性与安全

- [x] 多显示器与混合 DPI：控制器改截 `SystemInformation.VirtualScreen`，输入坐标按虚拟屏幕原点偏移；进程优先 per-monitor DPI v2，失败回落 `SetProcessDPIAware`
- [ ] 视觉模型独立配置（`agentModel`）与视觉能力预检，避免把纯文本模型配给本地代操作
- [x] 全局急停：托盘「停止代操作」+ DSH 全局快捷键（默认 `Ctrl+Shift+X`，可改绑）
- [x] 常驻「代操作中 / 待确认」标识（网页端可点击停止；桌面端由托盘 / 快捷键停止）
- [x] 风险扩展：UAC / 锁屏 / 安全中心前台命中直接拒绝；提权窗口 `SendInput` 被拒（UIPI）中止并给出 `input-blocked` 原因
- [ ] 登录 / 支付 / 删除确认等更高风险动作的额外确认策略
- [ ] 长文本 / 中文输入剪贴板粘贴回退；单步 token / 耗时 / 截图数结构化日志

### 第 3 批 · 质量与体验深化

- [ ] Windows UIA 无障碍树辅助定位（控件名 + 位置），纯视觉坐标作为兜底
- [ ] 收敛 `shared/chat/dom.ts` 与 `client/chat` 两套状态渲染，避免提示分叉
- [ ] 构建产物端到端测试：mock OpenAI / Anthropic SSE + 假桌面，覆盖打包后的多模态与本地代操作链路
- [ ] 观察统计与隐私面板（专注时长 / 最近一次视觉分析模型与时间）

### 第 4 批 · 平台与产品化

- [ ] macOS（Accessibility + CGEvent）/ Linux（xdotool / ydotool）本地执行器后端与权限引导
- [ ] 独立模式设置页「本地代操作」能力卡片（控制器 / 模型 / 缓存 / 审计入口）
- [ ] 本地代操作 Agent 升级：多步规划、执行后校验、任务预算、敏感信息预筛


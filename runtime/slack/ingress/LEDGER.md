# Mac Harness：Bridge、SQLite 账本与 CLI 参考

本文说明 Mac 本地确定性 Harness（`slack/ingress/payload/`，线上安装于 `~/.consigliere/slack-bridge/`）的完整设计：入口规则、账本状态机、Multica 调度与插话、出口闸门、主人 Bot 控制面、定时巡检、规则守卫与故障处理。

## 文件结构

运行时所有脚本位于同一目录（Mac：`~/.consigliere/slack-bridge/`），使用 Node.js 24+ 内置 `node:sqlite`，无任何第三方 npm 依赖：

| 文件 | 职责 |
|---|---|
| `bridge.mjs` | Slack Socket Mode 接入守护进程：先入账再 ACK、身份鉴权、调度/插话、按钮/弹窗回调、分钟级后台巡检 |
| `multica.mjs` | Multica CLI 适配器：建任务、发表带 `--steer-active` 的评论唤醒/插话、检查活跃运行与例行任务状态 |
| `items.mjs` | SQLite 账本与状态机：`items`、`notices`、`conversation_tasks`、`meta` 四张表及硬约束校验 |
| `item-cli.mjs` | 事项读写 CLI：供 Siri 设定结局、追问、批准、结单、核销与生成简报，自动联动 `:eyes:` 与主楼状态卡 |
| `slack-cli.mjs` | 出口安全闸门 CLI：按事项编号读/回/加表情、频道/私聊身份路由、AI 双签名、密钥拦截、图片魔数校验、`tell-owner` |
| `owner-channel.mjs` | 主人控制面（Slack Bot DM）渲染与发送：主楼可变状态卡、交互按钮块、只增不改 thread、脱敏与分段 |
| `home-tab.mjs` | Slack App Home 工作台与活 Thread 追踪（轨道 2）：按 `user_id` 存 `thread_watches`、合并展示助理账本与外部 Bot / `:pushpin:` 追踪、AI 起草原生 Slack 草稿、Brain 活跃现场与按需 AI 整理 |
| `guard.mjs` / `guard-cli.mjs` | 规则自修改守卫：GitOps 准入、受保护段落审批流、每小时防漂移检测与自动恢复 |
| `items.sqlite` | 运行时账本文件（首次运行自动创建，权限 `600`，不入库） |

`bridge.mjs` 与 `slack-cli.mjs` 静态依赖 `items.mjs` 和 `owner-channel.mjs`，安装更新时需整组保持一致。

## 配置（`config.json`）

`bridge.mjs` 每次处理事件与定时扫描时实时读取 `config.json`，改配置无需重启（`owner` 段除外，占位模板见 [templates/slack-bridge.config.json.example](../../templates/slack-bridge.config.json.example)）。

### `owner` 段（必填）

主人与助理的身份，由 `items.mjs` 的 `readOwnerConfig` 读取。与其它段不同，`bridge.mjs` 只在启动时读一次，改了要重启；缺 `owner.userId` 时 bridge 拒绝启动（`OWNER_NOT_CONFIGURED`），代码里不保留任何人的默认 ID。

| 字段 | 说明 |
|---|---|
| `name` | 主人的名字，用在给助理的任务描述、bot 私聊通知、婉拒他人的英文提示与助理标识里 |
| `userId` | 主人的 Slack 用户 ID（`U…`）：判断 `@主人`、主人本人发言、`:eyes:` 是谁加的 |
| `selfDmChannel` | 主人的自 DM（`D…`）：只读他 `@自己` 交办的那一条和之后的回复，`:eyes:` 与婉拒不在这里生效 |
| `assistant.name` | 助理的名字；助理标识为 `✦ <name>'s <assistant.name> · AI Autopilot / Triggered by <name>` |
| `assistant.botUserId` | 助理 bot 的 Slack 用户 ID：它发的消息不入账，别人 `@` 它时婉拒 |
| `ignoreMentions` | 提到这些 ID 的消息不入账（例如旧助理的 bot） |
| `unsignedDmChannels` | 发到这些私聊时不带助理标识（例如发给另一个 AI 工具的私聊） |

### `multica` 段（必填）

| 键 | 含义 |
|---|---|
| `cli` | 本机 `multica` 可执行文件路径（如 `~/.local/bin/multica`） |
| `profile` | Multica profile 名称 |
| `workspaceId` | 目标 workspace UUID |
| `agentId` | 主脑 Siri 的智能体 UUID |
| `agentName` | 评论开头 `@` 的名字，默认 `Siri` |

前四项缺任一项时 bridge 拒绝启动。

### `ledger` 段

| 键 | 默认值 | 含义 |
|---|---|---|
| `entries` | `["mention"]` | 启用入口列表：`mention`、`dm`、`eyes`、`self` |
| `batchMinutes` | `15` | 攒批唤醒的检查间隔（分钟） |
| `rewakeMinutes` | 不启用 | 唤醒后超时仍是 `new` 时的重试间隔（只重叫一次） |
| `remindAfterMinutes` | `120` | 等待 Owner 处理/确认的默认提醒延迟（按工作分钟计） |
| `briefAt` | 不启用 | 工作日每日简报触发时刻（`HH:MM`） |
| `ownerChannel` | 不启用 | 设为 `"slack_bot"` 且存在 `SLACK_BOT_TOKEN` 时启用 Bot DM 控制面 |
| `channelIdentity` | `"owner"` | 频道发信与加 `:eyes:` 身份：`"bot"` 时频道由 Siri Bot 发出，私聊仍用主人账号+双签名 |
| `agentSessions` | `false` | 设为 `true` 时把 bot 私聊里每件事的 thread 同步成 Slack 原生 agent 会话（状态与标题，见下文「Slack agent 会话」）；需 Slack app 先开 Agent 并重装 |
| `ownerOnlyChannels` | 不启用 | 只听 Owner 本人交办的频道 ID 列表（忽略他人的 `@` 与请求方回复） |
| `pausedChannels` | `[]` | 完全静音的频道 ID 列表（连 Owner 的消息也忽略） |
| `mentionGroups` | 不启用 | 视同 `@Owner` 的 Slack 用户组 ID 列表（`S…`），入口记为 `group` |
| `trustedBots` | 不启用 | 视同内部成员（`member`）的可信 Bot 列表（`U…` 或 `B…`），可走自动档 |
| `autoResolve` | 不启用 | 线程结果自动结单规则：`[{ "pattern": 正则, "note": 结单依据 }]` |
| `workHours` | `09:00`–`19:45` `Asia/Singapore` | 周一至周五工作时间：影响 DM 是否入账、提醒工作分钟计数与简报日 |

### `routines` 与 `guard` 段

- `routines`：`[{ name, autopilotId, days: [0-6], dueBy: "HH:MM" }]`，bridge 按 `workHours.timezone` 每日检查例行任务是否已运行并完成，未完成则经 Bot DM 告警。
- `guard.targets`：`[{ name, kind: "skill"|"agent"|"autopilot", id, path }]`，`path` 相对本仓库根目录；状态存在同目录 `guard.json`。

### `home` 段（可选：Slack App Home 工作台与活 Thread 追踪）

默认关闭（`enabled: false`）；需在 Slack App 后台开启 Home Tab，订阅 `app_home_opened`、`reaction_added`、`reaction_removed`，并授予 User Token `search:read.public` / `search:read.private`（用于 `assistant.search.context` 兜底补扫）。

| 键 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `false` | 启用后把轨道 1（助理账本未结项）与轨道 2（`thread_watches` 活 Thread）合并渲染到主人专属的 App Home；非主人打开仅显示隐私占位卡 |
| `pinReaction` | `"pushpin"` | 手动钉住整个 thread 的 emoji（禁止设为 `"eyes"` 防与助理委托冲突）；取消该表情自动归档 |
| `watchAllBots` | `false` | 设为 `true` 时，Layer 0 自动把除助理自身与 `USLACKBOT` 外的所有外部 Bot `@主人` 频道消息静默收入 `thread_watches`（不唤醒 Multica、不发 Bot DM 卡片） |
| `watchBots` | `[]` | 额外指定的静默入 Home 待办外部 Bot ID 列表（`U…`/`B…`）；不唤醒 Multica、不发 Bot DM 卡片 |
| `fyiPatterns` | `[]` | 额外纯通知正则（如 `\\bFYI\\b`），命中后归入底部近 24h FYI 抽查区并支持一键捞回 |
| `fallbackPollMinutes` | `15` | 用 `SLACK_USER_TOKEN` 补扫活跃追踪 thread 最新楼层与遗漏 `watchBots` 提及的周期（分钟） |
| `snoozeMinutes` | `120` | Home 页「稍后再看」的默认延后时长（分钟），到期自动恢复到待处理 |
| `brainDir` | 不启用 | 可选本地 Brain 根目录（绝对路径），启用后可在 Home「Brain 现场」视图用原生表格浏览所有 `status: active` 现场 |
| `aiTriageNote` | `""` | 可选 AI 整理长期偏好，点击顶栏「AI 整理」时生效（默认调用本机只读 `codex exec`，无需新 API Key） |

## 入口识别与入账

### 哪些消息入账

- **`mention`**：正文或 blocks 明确 `<@Owner>`。**默认过滤纯 Bot 消息**（含 `bot_message` 及 `is_bot: true` 的 Bot 用户，避免与原频道通知双重提醒），仅 `trustedBots` 白名单中的 Bot 放行；公司员工经应用用个人 token 代发不受影响。需要助理接手某条 Bot 消息时，由 Owner 主动点 `:eyes:` 或 `@Siri`。
- **`group`**：消息 `@` 了 `mentionGroups` 中的用户组（`<!subteam^S…>`）且未直接 `@Owner`，立即唤醒由 Siri 判断是否相关。
- **`dm`**：管别人在 1:1 私聊、多人私聊里的全部消息。**不开时**这些消息一律不入账，私聊里的 `@Owner`、`@用户组` 也不入账，Owner 要助理接手时自己加 `:eyes:` 或 `@自己`（Owner 的配置不开，2026-12-08）。**开了时**，**非工作时间**发给 Owner 的人类私聊（不含应用/Bot 通知）入账，工作时间到达的不入账；私聊内明确 `@Owner` 走 `mention` 随时立即唤醒。若私聊入账后、唤醒前 Owner 已自己回复，bridge 直接将其结为知会（`owner_replied`）且不唤醒。
- **`eyes`**：Owner 给任意消息添加 `:eyes:`（入账对象是被加表情的原消息）。
- **`self`**：Owner 本人在任意会话（频道、thread、他人 DM、自 DM）中 `@自己` 或 `@Siri`，或在 Bot DM 直接发消息。他人 `@Siri` 不入账，Bot 在其消息上加 `:x:` 提示不接。
- **自 DM 隔离**：自 DM 只认 `self` 交办；普通笔记和 `:eyes:` 不入账。`thread-item` 对自 DM 仅返回交办那条及其后的回复，不读取自 DM 其它内容。

不入账：Owner 未 `@自己` 的普通发言、助理自身发出的消息（按 Bot ID 或已登记的 `sent-ts.json`/助理标识防回环）、`pausedChannels` 内的消息、编辑/删除类 subtype 事件。bridge 离线期间的消息不补拉。同一条消息（`channel + ts`）全局去重，只落一行。

### 请求方身份与职位

bridge 在 ACK 之后、唤醒之前调用 `users.info` 识别发送者身份并记录 `requester_title`（用于按读者角色调整回复话术）：

| 身份 | 判定条件 |
|---|---|
| `owner` | 发送者为 Owner 本人 |
| `member` | 非 Bot、非外部/受限访客，且 `team_id` 与 Owner 同 workspace（含公司员工经应用用个人 token 代发，即 `bot_id` 存在但 `is_bot` 为假；以及 `trustedBots` 白名单） |
| `external` | `is_stranger` / `is_external` / `is_restricted` / `is_ultra_restricted` 任一为真，或 `team_id` 与 Owner 不同（覆盖 Slack Connect） |
| `bot` | `is_bot` 为真、仅有 `bot_id` 无 `user`，或 Owner 账号经应用代发 |
| `unknown` | 查不到用户信息或 `team_id`（保守按非成员处理，禁止自动档） |

## 调度路径与运行中插话

对话键（`conversation`）= 频道 thread（`channel:thread_ts`），或非 thread 私聊会话。

| 场景 | 行为 |
|---|---|
| `mention` / `group` / `eyes` / `self`，对话已有任务 | 立即评论到该任务，携带 `--steer-active`：若有正在运行且可插话的轮次，直接插进当前步骤之后；否则触发下一轮 |
| `mention` / `group` / `eyes` / `self`，对话无任务 | 立即新建 Multica 任务交给 Siri（若同对话另一件事正在建任务中，则入账攒着避免重复建单） |
| `dm`（非工作时间） | 入账攒批，按 `batchMinutes`（默认 15 分钟）合批唤醒；唤醒前主人已回复则自动结为知会 |
| 立即交接失败或进程中途重启 | 事项保留在 SQLite 账本，2 分钟后自动并入攒批兜底 |

任务被取消、找不到、所属工作区与当前 `multica.workspaceId` 不一致（`conversation_tasks.workspace_id`），或非 thread 私聊超过 1 天无活动时，自动为对话新建任务。

## `:eyes:` 生命周期

- **自动添加**：
  - `item-cli outcome <id> auto` 成功时由程序自动在原消息加 `:eyes:`（半自动/手动/知会不加）。
  - Owner 主动交办（Bot DM、或 Bot 所在频道里 `@Siri`/`@自己`）以及 `trustedBots` 白名单内 Bot 的 `@Owner` / `@用户组` 提醒（如告警 Bot），在 bridge 成功交接给 Siri 后，由 Bot 立即加 `:eyes:` 给出已接单反馈（Bot 不在的频道不加）。
- **自动撤回**：事项执行 `close`、`stop`、非 `--quiet` 的 `resolve`、命中 `autoResolve` 自动结单，或对已加过 `:eyes:` 的事项执行 `outcome fyi` 直接结单时，程序按 `eyes_by`（`bot` 或 `user`）自动撤回助理加过的 `:eyes:`；原消息原本就有的 `:eyes:`（多为 Owner 自己所加）不记录也不撤回。

## 账本状态机与 `item-cli.mjs`

```bash
node item-cli.mjs list [--open] [--status <status>] [--conversation <key>] [--session <id>]
node item-cli.mjs show <id>
node item-cli.mjs outcome <id> <auto|semi|manual|fyi> [--topic <短主题>] [--thread-title <整个 thread 在聊什么>] [--summary <text>] [--remind-at <ISO>]
node item-cli.mjs approve <id> [--note <text>]
node item-cli.mjs link <id> --session <id>
node item-cli.mjs dispatch <id> --session <id> [--lookback-minutes <n>]
node item-cli.mjs lookback <id> --minutes <n>
node item-cli.mjs remind <id> --at <ISO>
node item-cli.mjs ask <id> --question <text> [--wait-minutes <n>]
node item-cli.mjs close <id> [--evidence <text>] [--notify]
node item-cli.mjs resolve <id> --evidence <text> [--quiet]
node item-cli.mjs stop <id> [--note <text>]
node item-cli.mjs brief [--since <ISO>]
node item-cli.mjs agenda [--include-fyi]
node item-cli.mjs watch-done <watch-id>
node item-cli.mjs watch-ignore <watch-id>
node item-cli.mjs watch-snooze <watch-id> [--minutes <n>]
```

- `agenda` 一次性合并返回轨道 1（人类待办与跟进）与轨道 2（外部 Bot / `:pushpin:` 活跃追踪），供助理作为 Chief of Staff 做统一议程汇总与批处理；`watch-done` / `watch-ignore` / `watch-snooze` 对应轨道 2 条目的结单、忽略与延后。
- `slack-cli.mjs` 另提供 `draft <channel> <thread_ts|->` 与 `draft-item <item-id>`：直接复用 `SLACK_USER_TOKEN` 经官方 Slack MCP（`https://mcp.slack.com/mcp` → `slack_send_message_draft`）往原 thread 输入框写入原生草稿，由主人按 Enter 以纯人类身份发出（天然绕过外部 Bot 的 `BotID` 过滤）；遇到同频道旧草稿占位时返回 `ATTACHED_DRAFT_EXISTS` 与 `draft_text` 便于降级展示。

命令输出单行 JSON（变更类命令附带 `still_open` 列出同对话/同批其它未结事项）；失败时 `ok: false`、带错误码、退出码 `1`。

### 状态流转与硬约束

| 结局 / 动作 | 目标状态 | 程序硬约束 |
|---|---|---|
| 初始入账 | `new` | — |
| `outcome auto` | `in_progress` | 非 `member`/`owner`（且非 Owner 交办/已批准）硬拦 `NOT_MEMBER`；同步加 `:eyes:` 并排首次回头看 |
| `outcome semi` | `awaiting_approval` | 批准前执行 `dispatch` / `close` / `outcome auto` / `send-item` 均硬拦 `NOT_APPROVED`；Owner 点「改指令」提交意见后暂切 `in_progress`（主楼变 `🔵 按意见处理中`、清按钮、会话切 `processing`、排 `lookback`），但未 `approve` 前硬锁照旧生效 |
| `outcome manual` | `awaiting_owner` | 推送主楼状态卡并排提醒；经 `approve` 后可转交给 Siri 进入 `in_progress` |
| `outcome fyi` | `done` | 静默归档，进入每日简报计数；若 bridge 交接时已加 `:eyes:` 一并自动撤回 |
| `ask` | `awaiting_requester` | 仅限 `member`/`owner` 且非待审批状态；请求方在同对话回复即自动回 `in_progress` 唤回 Siri |
| `close` / `resolve` | `done` | 自动撤助理 `:eyes:` 并刷新主楼卡片；`resolve --quiet` 只写账本不调 Slack（供只读 Brain Daily 用） |
| `stop` | `stopped` | 自动撤助理 `:eyes:` 并刷新主楼卡片 |

### 自动结单与外部核销

- **按配置自动结单（`autoResolve`）**：处于 `awaiting_owner` / `awaiting_approval` 的 thread 内，若出现晚于该事项且非助理发出的消息，正文/附件命中 `autoResolve[].pattern`，bridge 直接结单（`closed_by = rule`）、撤 `:eyes:`、刷新主楼为 `✅ 已办完`。以实时消息事件为主，进程重启后与提醒/简报前各补读一次 `conversations.replies` 兜底。
- **核实后结单（`resolve`）**：用于结果发生在 thread 外（如 PR 已在 GitHub 合并）的场景；必填 `--evidence`，只记录事实不执行外部动作。其中针对某 PR 的**验收事项**（如设计/QA 走查与对应改动确认），只要目标 PR 已合入即视为已经 Owner 确认并完结，直接 `resolve`，不因原对话未回复而继续保留待办；其它类型事项仍需视情况核实判断，不因 PR 合入一概核销（Owner 2026-12-01）。

## 出口闸门（`slack-cli.mjs`）

```bash
node slack-cli.mjs reply-item <id> ([正文...] | --body-stdin | --body-file <path>) [--image <路径>]... [--rich-text] [--plan-file <plan.json>] [--table-file <table.json>] [--container-file <container.json>] [--buttons-file <buttons.json>] [--context <底部元信息>] [--as-owner | --to-owner [--summary <一两行摘要>]]
node slack-cli.mjs send-item <id> (--to-user <U…> | --to-channel <C…|G…> [--thread-ts <ts>]) ([正文...] | --body-stdin | --body-file <path>) [--image <路径>]... [--rich-text] [--table-file <table.json>] [--container-file <container.json>] [--buttons-file <buttons.json>] [--context <底部元信息>] [--as-owner]
node slack-cli.mjs plan-item <id> (--plan-file <plan.json> [--text "<一句话进展>"] | --clear)
node slack-cli.mjs eyes-item <id>
node slack-cli.mjs thread-item <id>
node slack-cli.mjs notify-item <id> ([要问 Owner 的话...] | --body-stdin | --body-file <path>)
node slack-cli.mjs tell-owner --topic <主题> [--summary <一两行摘要>] [--rich-text] [--table-file <table.json>] [--container-file <container.json>] [--buttons-file <buttons.json>] [--context <底部元信息>] ([正文...] | --body-stdin | --body-file <path>)
node slack-cli.mjs reply|send <channel> <thread_ts|-> ([正文...] | --body-stdin | --body-file <path>) [--as-owner]
node slack-cli.mjs update <channel> <ts> ([正文...] | --body-stdin | --body-file <path>) [--rich-text] [--plan-file <plan.json>] [--table-file <table.json>] [--container-file <container.json>] [--buttons-file <buttons.json>] [--context <底部元信息>]
node slack-cli.mjs react|unreact <channel> <timestamp> <name>
```

- **安全正文输入（防 shell 命令替换）**：`slack-cli.mjs` 的 `reply-item` / `send-item` / `notify-item` / `tell-owner` / `reply` / `send` / `update` 均支持 `--body-stdin` 与 `--body-file <path>`，`item-cli.mjs` 支持 `--summary-stdin` / `--evidence-stdin` / `--note-stdin` / `--question-stdin`；调用方传含反引号 `` `code` ``、`$` 或多行 Markdown 正文时走单引号 heredoc `<<'EOF'`，避免 bash 双引号下反引号被当命令替换吞字。

- **身份路由**：`channelIdentity: "bot"` 时，公开/私有频道由 Siri Bot 发出（公开频道依赖 `chat:write.public`，私有频道未受邀返回 `BOT_NOT_IN_CHANNEL`，绝不悄悄退回主人账号）；1:1 与多人私聊以主人账号发出。显式 `--as-owner` 可单次切回主人身份。读消息（`thread-item`）一律使用主人 token。
- **个人身份 AI 双签名**：以主人个人账号发出时，自动附带 context 签名且不可禁用（`--no-sig` 已忽略）：
  - 来自 Owner 主动触发（`self`、`eyes`）、经 Owner 批准（`approved_at`）或 `--as-owner`：`✦ Owner's Siri · Triggered by Owner`
  - 其余自动档：`✦ Owner's Siri · AI Autopilot`
  - 频道 Bot 发信、Bot DM 与 `owner.unsignedDmChannels` 例外私聊不加此签名。
- **内容防泄漏**：发送前使用与 `tools/secret_scan.py` 一致的密钥正则（含 Slack app token）扫描正文；命中则阻断发送（退出码 `2`，错误码 `SECRET_PATTERN`），`reply-item` 同时将该事项降为 `manual` 通知 Owner。
- **原生 Slack `plan` 进度块**：`reply-item --plan-file`（仅 bot 身份）、`update --plan-file` 与 `plan-item` 支持嵌入并原地刷新 Slack 原生 `plan` Block Kit 块（`type: "plan"`，`tasks[].status` 支持 `pending`/`in_progress`/`complete`/`error`，可带 `sources` URL 胶囊与 `output`）；每次更新自动生成新的 `block_id` 避免客户端缓存不重绘，同时全部文案照常经过 `findSecret` 出站扫描。`plan-item` 会把进度条持久挂在该事项的 Bot 私聊主楼状态卡内（或 bot 私聊交办 thread 的固定进度消息上，上方附一行 Markdown 进展说明：传 `--text` 用自定义文案，未传按步骤状态自动生成）并随后续状态刷新保留，直到 `--clear`。
- **原生 Slack `container` 可折叠容器块**：`reply-item --container-file`（仅 bot 身份或 `--to-owner`）、`update --container-file` 与 `tell-owner --container-file` 支持嵌入 1–5 个 Slack 原生 `container` 块（`type: "container"`，默认 `is_collapsible: true`、`default_collapsed: true`，可与正文、`--plan-file`、`--buttons-file` 自由组合）；JSON 支持 `title`（≤ 150 字）、可选 `subtitle`、`text` / `items` 简写（自动转为 `rich_text` 并解析行内 `**bold**` / `` `code` `` / `[label](url)`）或原生 `child_blocks`（1–10 块，拒绝 Slack 不支持的 `markdown` 等子块类型）。每次构造生成新的 `block_id`，且完整块 JSON 经过 `findSecret` 出站扫描。默认保持单列清晰分节，避免把长文本硬塞进 `section.fields` 双栏。
- **结构化 `rich_text` 正文（`--rich-text`）**：`reply-item`、`update`、`tell-owner` 支持将 Markdown 正文渲染为 Slack 原生 `rich_text` 块（支持段落、标题、多级缩进无序/有序列表、引用块、代码块及行内 `**bold**` / `` `code` `` / `~~strike~~` / `[label](url)`），彻底规避中文标点紧贴 `**加粗**` 导致的星号外露。
- **原生 Slack `table` 表格块（`--table-file`）**：支持在 `reply-item`、`update`、`tell-owner` 中嵌入 1 个 Slack 原生 `table` 块（`headers` 1–20 列、`rows` 1–99 行、可选 `align: left|center|right`）；单元格含行内 Markdown 时自动转为 `rich_text` 单元格，纯文本为 `raw_text`，全部内容经 `findSecret` 出站扫描。
- **底部小字元信息（`--context`）**：支持在消息最底部附浅灰色 `context` 块（≤ 1000 字，自动转换 `[label](url)` 并经 `findSecret` 出站扫描）。
- **关键链接 URL 按钮（`actions` 块）**：`reply-item --buttons-file`（仅 bot 身份或 `--to-owner`）、`update --buttons-file` 与 `tell-owner --buttons-file` 支持在消息底部附一排 1–5 个纯外链按钮（JSON 数组 `[{ text, url, style? }]`，`style` 支持 `primary` / `danger`，仅允许 `http://` / `https://` URL，全部文案与 URL 经 `findSecret` 出站扫描）；点击纯外链按钮由 Slack 客户端直接打开浏览器，`bridge.mjs` 对 `link_*` 外链回调静默忽略。
- **图片校验**：`--image` 最多 10 张、单张 ≤ 20 MB，按文件头魔数校验 PNG/JPEG/GIF/WebP（不信扩展名），图文通过 `files.completeUploadExternal` 合为同一条消息发出。
- **超长分段与原地更新**：`send` / `reply` 超过 11,800 字符按段落自动续发至同一 thread；`update` 仅允许编辑 Bot 自身消息，并自动截断顶层 fallback preview 以避开 Slack `msg_too_long`。
- **私发给主人**：`reply-item --to-owner` 将结果发至 Bot DM 而不回原 thread，支持 `--summary <一两行摘要>`。`reply-item --to-owner` 与 `tell-owner` 在正文偏长（> 300 字或 > 5 行）时强制要求传入 `--summary`（否则拒发并返回 `SUMMARY_REQUIRED`），主楼只发极简标题与摘要，完整正文（及图片）按段下沉进该主楼的 thread，避免 Bot 私聊刷屏。
- **跨目标发给同事或内部频道（`send-item`）**：绑定账本事项编号，程序硬校验该事项非已关闭/待审批状态且满足 `entry === 'self' || approved_at != null`（否则拦截 `OWNER_AUTH_REQUIRED` / `NOT_APPROVED`）。`--to-user <U…>` 校验目标为同 workspace 内部人类成员（拒外部/访客/Bot/自己），经 `conversations.open` 打开 1:1 DM 并以主人账号发出、强制附 `Triggered by Owner` 签名；`--to-channel <C…|G…> [--thread-ts <ts>]` 校验非私聊/归档/外部 Slack Connect 共享频道（`is_ext_shared`），按 `channelIdentity` 由 Bot 发出（私有频道未进报 `BOT_NOT_IN_CHANNEL`）。照常执行 `findSecret` 出站防泄漏；发频道记 `reply_as = 'bot_forward'`，不触发原频道 agent 会话且 `close` 时自动在 Bot DM 同步结果给主人。

## 主人控制面（Slack Bot DM）

当 `ownerChannel: "slack_bot"` 且配置了 `SLACK_BOT_TOKEN` 时启用，采用**「可变主楼状态卡 + 只增不改 Thread 历史」**模式：

- **主楼状态卡（按活跃对话合并复用）**：加粗 `图标 状态｜主题` + 来源/频道/编号/原消息链接 + ≤ 120 字短摘要。同一个 `conversation` 仍有未结主楼状态卡时，后续事项原地刷新该主楼状态卡并把详情追加到其 thread，不再反复弹新顶层卡（其中 `done` 通知追加到 thread 但不覆盖仍挂着其它未结事项的主楼状态与按钮）；若该对话之前的旧主楼卡下所有事项均已结单/已停，新事项会新开顶层主楼卡，避免被埋进陈年旧楼。
  - `awaiting_approval` 挂 `[ ✅ 按方案执行 ]` `[ ✏️ 改指令 ]` `[ 🙋 我自己来 ]` `[ ❌ 不执行 ]`（默认排工作时间提醒）
  - `awaiting_owner` 挂 `[ ✅ 已办完 ]` `[ 🤖 让 <助理> 办 ]` `[ ✏️ 写指示给 <助理> ]` `[ ⚪ 不用处理 ]`（默认不排延迟提醒，只进每日简报；显式传 `--remind-at` 仍可提醒）
  - 进入在办或终态（`🔵` / `✅` / `⚪`）时原地 `chat.update` 主楼并清空按钮；Owner 在原频道 thread 自己回复后，自动静音该对话下等待卡片的后续提醒并在主楼标注 `原 thread 已回复`。
- **Thread 历史（Append-only）**：首次通知后立刻在 thread 追加第 1 条完整正文；卡内后续追加仅 `remind`、`approval` 与显式 `close --notify` 显式 `@Owner`，其余 `note` / `done` / `withheld` / `owner` 静默追加不强弹窗；无文本输入的一键按钮只原地更新主楼不再刷 thread，仅用户填写了补充说明或原因时才追加进 thread。显式 `close --notify` 即使 bot 已在原 thread 回过（`reply_as = 'bot'`）也照常通知主人，用于先回原 thread、后异步产出新 PR 等主人接手的场景。
- **交互按钮回调**：bridge 复用 Socket Mode 接收 `block_actions` 与 `view_submission`，硬校验 `user.id === Owner`。点「按方案执行 / 让助理办」直接 `approve` 并唤醒助理；点「我自己来」将 `semi` 原地转为 `manual`（不取消，做完前置准备后仍可点「让助理办」或「已办完」）；点「改指令」弹窗输入新指令或条件，默认调用 `revise` 将事项暂切入 `in_progress`（保留未放行 `semi` 硬锁、原地刷新主楼为 `🔵 按意见处理中` 并撤按钮、同步 Slack 会话为 `processing`、清延迟提醒并排 `lookback`）再唤醒助理，也可选「附此条件直接执行原方案」；点「不执行」弹出可选原因输入框提交后 `stop`；点「已办完」走 `resolveVerified`；并兼容旧卡片的「静音提醒」。`guard.notifyUnprotected: false` 时非受保护规则同步静默生效，不再发 Bot DM。
- **每日简报收敛**：主楼只发 1 行各组计数；有未结待办时 thread 仅展开待办（每组最多 15 条、摘要 ≤ 70 字），已归档组只计总数；无未结待办时只发主楼一行。
- **私聊访问隔离**：Bot DM 仅服务 Owner。其他人私聊 Bot 一律不入账，仅以英文礼貌说明这是 Owner 的个人助理（每会话每天最多回复一次）。

### Slack agent 会话（`agentSessions`）

Slack app 开启 Agent（manifest `features.agent_view`，带 `assistant:write`）后，bot 出现在 Slack 顶栏的 Agents 入口，bot 私聊的 thread 可以作为 agent 会话显示状态。开启 `ledger.agentSessions` 后，Harness 用 bot token 调 `agents.sessions.setStatus`（不存在时由它创建会话，`initiator_user_id` 为 Owner）：

| 会话所在 thread | 何时同步 |
|---|---|
| bot 私聊里交办的事：Owner 说话的那个 thread | bridge 交给 Siri / 回头看之后，以及每次状态变化 |
| 其它事：它在 bot 私聊的主楼通知 thread | 每次状态变化（`refreshHead`）；还没通知过 Owner 的事不建会话 |

| 账本状态 | 会话状态 |
|---|---|
| `new` / `in_progress` | `processing`（Slack 显示 "Working…"，1 小时未刷新自动回 `active`） |
| `awaiting_approval` / `awaiting_owner`，以及请求方是 Owner 的 `awaiting_requester` | `suspended`（等 Owner 介入） |
| 请求方是别人的 `awaiting_requester`、`done`、`stopped` | `active`（不用 `closed`：Owner 在 thread 里再说话时这件事还要接着办） |

- 一个 thread 里挂着几件事（Owner 在同一 thread 接着交办、或在通知下回复）时共用一个会话：状态取最需要注意的一件（`suspended` > `processing` > `active`）。
- 标题优先取该 thread 里最早显式定下的 `thread_title`（`item-cli outcome --thread-title`，代表整个 thread 整体在聊什么，即使它记录在先到达的 `semi`/`manual` 事项上也能被后续频道会话继承）；未传时回退到该 thread 第一件事的 `topic`（`--topic`），都没有时 bot 私聊用摘要或编号占位（≤ 60 字）。助理定了标题后从占位或旧 `topic` 改名一次，之后不再来回改，Owner 或他人在 Slack 里手改的标题也不覆盖。Slack 不收标题里的 `#`（建会话时开头的去掉、中间的变成 `_`，改名直接报 `invalid_name`），发出的标题统一去掉 `#`；判断“还是占位”时按 Slack 的改法还原后比对。
- **频道 thread 也建会话（Owner 2026-12-02，不限频道）**：仅当助理在那个 thread 里看得见地干活——自动档、Owner 当场 `@Siri`/`@自己` 交办，或已用 bot 身份回过话。频道里的人都看得到状态和标题，所以口径不同：
  - 在办 `processing`；在等请求方回答 `suspended`；等 Owner 确认/处理、办完、叫停一律 `active`，不把"等 Owner"公开出去。
  - 标题只用主题，不用摘要或编号占位；没有主题时不带标题（Slack 显示默认名），有了主题再改名一次。
  - 私聊（`D…`）不建；bot 不在的频道（`not_in_channel` 等）静默跳过。
- 未订阅 `agent_session_stopped`，因此 Slack 不显示停止按钮；停止仍走主楼按钮与 `item-cli stop`。
- 这是附带展示：Slack 拒绝（如 `feature_disabled`、`missing_scope`）时通知与记账照常，bridge 只在日志记 `Owner channel error`。

## 分钟级定时巡检

`bridge.mjs` 每分钟扫描一次账本与配置：

| 巡检项 | 触发条件 | 动作 |
|---|---|---|
| 超时重叫 | `new` 且已交接满 `rewakeMinutes` | 在原任务下再评论一次（仅一次） |
| 斐波那契回头看 | `in_progress` 到达 `lookback_at` | 间隔按斐波那契 × 10m（10、10、20、30、50、80…）；任务有活跃运行时跳过并排下次 |
| 工作时间提醒 | `awaiting_owner` / `awaiting_approval` / 二次未响应 `new` 到提醒点 | 经 Bot DM 提醒一次（静音后跳过） |
| 自动结单兜底 | 配了 `autoResolve` 的等待项 | 进程重启后、提醒前、简报前各读一次原 thread 核对 |
| 每日简报 | 工作日过了 `briefAt` 且当天未发 | 经 Bot DM 发送汇总（开机补发当天一次） |
| 例行任务看门狗 | `routines` 中当天过了 `dueBy` 未检查 | 支持 Multica（`autopilotId`，查当天运行与任务是否 `done`）与本机定时任务（`statusFile`，查 `date`/`finishedAt`/`exitCode`/`reportWritten`），异常则告警 |
| 规则防漂移巡检 | 每小时一次（`guard_checked_at`） | 核对线上 `guard.targets`，发现绕过直改自动备份恢复并告警 |

## 故障处理与回滚

| 故障场景 | 处理策略 |
|---|---|
| 账本打开或写入失败 | 日志记 `LEDGER_OPEN_FAILED` / `LEDGER_WRITE_FAILED`，不交付任务，经 Bot DM 告知 Owner 频道与消息位置 |
| Multica 调用失败或超时 | 不盲目重试，放回攒批下一检查点再交；同类故障 1 小时最多告警一次，日志仅记错误码不落命令行原文 |
| 入账后、交接前进程退出 | 事项留在 SQLite，2 分钟后自动并入攒批 |
| Bot DM 发送失败 | 提醒与简报不记已发，下一分钟重试；告警不重试；不影响其它巡检 |

**回滚**：线上升级前习惯备份到 `~/.siri/backups/<tag>/`；回滚时恢复备份目录中的 `*.mjs` 与 `config.json` 并重启 `com.owner.siri-slack-bridge` LaunchAgent 即可。

# Consigliere Setup Guide（Agent 引导式初始化）

把本文件交给你的 AI Agent（T3 Code / Claude Code / Codex / Antigravity），它会一步步确认你的选项并帮你搭好私有实例。

> **前置要求**：Node.js **24+**（使用内置 `node:sqlite`）、Git、Python 3（跑离线自检）。
> **重要**：永远不要直接在公开的模板仓库里写你的真实记忆、Slack ID 或配置。请为自己建**私有仓库**来承载个人实例。

---

## Step 0 · 决定你要启用到哪一层

跟 Agent 确认你的起点（可以随时从低层往上加）：

- **L0（仅 Brain）**：只想要一个带本地检索和健康检查的个人 AI 记忆库 → 做到 **Step 1** 即可。
- **L1（Brain + 本机 Daily）**：希望每天自动整理工作进展、过期现场与经验 → 做到 **Step 2**。
- **L2（Brain + Daily + Slack/Multica 个人助理）**：希望 Slack `@你` / `:eyes:` / Bot 私聊交办自动由个人幕僚分流处理 → 做完 **Step 3** 并跑完 **Step 4**。

---

## Step 1 · 初始化个人 Brain（L0）

1. **创建你的私有 Brain 仓库**（例如 `~/Brain`，远端设为你的私有 GitHub 仓库）：
   - 将本模板 `brain/` 目录下的全部内容复制到你的私有仓库根目录（**不要**复制本模板的 `.git` 历史）。
   - 在你的私有 Brain 根目录执行：
     ```bash
     npm ci --ignore-scripts
     ```
2. **填写实例配置 `brain.yaml`**：
   - `owner.name`：你的名字（用于视图与健康报告展示，如 `Alice`）。
   - `owner.attention`：需要你关注的 frontmatter 标记（小写 slug，默认 `owner`，也可设为你的小写英文名）。
   - `scopes`：记忆作用域列表（默认 `personal` + `work`，也可改为你的公司/组织 slug）。
   - `live_source_types`：只存导航 record 不落静态 artifact 的活来源类型。
3. **审阅并选用 `examples/self/` 规则**：
   - `self/core.md` 默认自带一份最小骨架，`examples/self/` 里的规则默认**不生效**。
   - 让 Agent 逐份带你过 `examples/self/` 里的 `core.md`、`engineering.md`、`review.md`、`delivery.md`，**只把你本人认同的条款**合并或替换到 `self/`，不认同的直接删改。
   - 完成后可删除 `examples/`（同时从 `AGENTS.md` Layout 中移除 `examples/` 一行，并清掉 `self/core.md` 里指向 `examples/` 的说明）。
4. **审阅 `AGENTS.md` 高危限制与全局入口**：
   - 在 `AGENTS.md` 确认 5 条高危限制；如果有需要排除的 Slack 自 DM 频道 ID，记入实例的高危限制区。
   - 在你的 AI 工具全局规则（如 `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md` / T3 Code 全局规则）加一句：会话开始前读 `~/Brain/AGENTS.md` 并完成 Bootstrap。
5. **验收 L0**：
   ```bash
   node scripts/brain-lint.mjs
   npm run -s health
   npm test
   ```
   空实例默认进入新实例模式（`lint_errors: 0` 仍为硬门槛，正例满 10 条 / 反例满 5 条后自动开启检索率硬门槛）。确认全绿后提交并推到你的私有仓库 `main`。

---

## Step 2 · 配置本机 Brain Daily（L1，自由选 Harness）

个人 Brain Daily 推荐**只在本机跑**（让私聊与会议逐字稿原文只在本机采集与消化；注意：最终写入 Brain 仓库并 commit 的现场与摘要仍会 push 到你自己的私有 GitHub，不希望入库的私密原文应排除在提交之外）。

先在仓库外创建 `~/.brain/config.json`（最小可用配置）：

```json
{
  "teamBrains": [],
  "daily": {
    "label": "com.consigliere.brain-daily",
    "schedule": { "hour": 10, "minute": 0, "weekdays": [1, 2, 3, 4, 5] },
    "before": []
  }
}
```

- **可选扩展字段（按需添加，注意真实数据结构）**：
  - `teamBrains`：接入团队共享 brain 只读快照（对象数组，不是纯路径数组）：
    ```json
    "teamBrains": [{ "name": "Team", "snapshot": "/Users/<you>/.brain/team-brain.json" }]
    ```
  - `daily.before`：每日开跑前执行的本机刷新脚本（命令 argv 二维数组）：
    ```json
    "before": [["/Users/<you>/.brain/scripts/refresh-team-brain.sh"]]
    ```
  - `daily.upstream`：等待上游 Multica 团队每日整理完成后再开跑（默认最多等 40 分钟，超时或失败不阻断；手动 `run --now` 会跳过等待）：
    ```json
    "upstream": {
      "cli": "/path/to/multica",
      "profile": "<your-profile>",
      "workspaceId": "<team-workspace-uuid>",
      "autopilotId": "<upstream-autopilot-uuid>"
    }
    ```
  - `daily.platformFile`：可选，供方式 B/C 的 `run` 注入本机渠道指令（如发私聊汇总）；**只有当你已经创建该文件时才填写此字段**，否则 `run` 会因文件不存在而报错退出。

然后按你常用的工具**任选一种定时跑法**（同一时间只启用一个入口，避免并发抢锁）：

### 方式 A：T3 Code 定时任务（推荐给常开 T3 Code 的用户）
- 在 T3 Code 里为你的 `Brain` 项目新建定时任务（如工作日 `10:00`，选固定单 thread + 每次开新 session `freshSession: true`）。
- 任务 prompt 必须包含完整闭环：
  1. 开头运行 `node ~/Brain/scripts/brain-daily.mjs prepare --runner t3-code`，读取返回的 JSON（含 `status`、`runId`、`report`、`upstream`、`before`）。若 `status` 为 `skipped` 直接停止，**不要**调 `finish`（避免误删正在运行实例的锁）。
  2. 拿到 `status: "ready"` 后，按 `~/Brain/AGENTS.md` + `system/operations/maintain.md` 执行增量整理，把报告写入 `prepare` 返回的 `report` 路径（若配置了本机授权说明文件，在 prompt 中一并读取）。
  3. 本次 `ready` 运行结束前（无论成功失败），务必带本次 `runId` 调用 `node ~/Brain/scripts/brain-daily.mjs finish --exit-code <0|1> --run-id <runId>` 写入 `~/.brain/daily/last-run.json` 并释放锁；手动验收时除确认 `reportWritten: true` 与本次 `runId` 一致外，务必点开报告核对实际已采集的来源与缺口（确保没有静默权限失效）。

### 方式 B：macOS `launchd` + 任意本机 Agent CLI
- 在 `~/.brain/config.json` 的 `daily` 段**必须**补充 `agent`（方式 B/C 执行 `run` 时强制需要 `daily.agent.command`）：
  ```json
  "agent": {
    "command": "/path/to/your-agent-cli",
    "args": ["--model", "<model>", "-p"]
  }
  ```
- 运行 `node ~/Brain/scripts/brain-daily.mjs install` 安装 LaunchAgent；随时可用 `node ~/Brain/scripts/brain-daily.mjs run --now` 手动试跑或 `uninstall` 卸载。

### 方式 C：Linux `cron` / 其他调度器
- 同样需在 `daily` 段配置 `agent.command`，定时调用 `node ~/Brain/scripts/brain-daily.mjs run`（或像方式 A 一样用 `prepare` / `finish` 包裹你自己的调度器）。

> 若希望 Daily 在跑完后自动发一条精简私聊给你、或核销本机账本，必须先经你本人明确确认并在 `~/Brain/AGENTS.md` 的 `<!-- instance: high-risk-exceptions -->` 处登记例外。

---

## Step 3 · 搭建 Slack + Multica 个人助理（L2）

### 3.1 准备私有运行时仓库与 Slack App
1. 新建你的私有运行时仓库（例如 `~/Repos/my-consigliere-runtime`），复制本模板 `runtime/` 下的全部内容（复制后文件位于你仓库根目录的 `slack/ingress/`、`multica/`、`templates/`、`tools/`）。
   - 在私有运行时仓库根目录先跑一次离线自检确认环境正常：
     ```bash
     python3 tools/test_offline.py
     ```
   - 在 `multica/skills/` 下基于 `personal.example/SKILL.md` 建立你的个人覆盖层 Skill（名称 `assistant-personal`，填好 `$NODE`、`$ASSISTANT_HOME`、你的 Multica 用户名、Brain 路径与私有运行时仓库名），并与通用 Skill `assistant`（`multica/skills/assistant/SKILL.md`）一起发布到 Multica。
   - **首次发布到线上前**：将 `multica/skills/assistant/SKILL.md` 与各 Agent 指令里的 `{{owner}}` / `{{assistant}}` 渲染替换成你的真实名字与助理名（Guard 在 `adopt` / `sync` 时也会按渲染后的内容与线上比对）。
2. 在 Slack 创建一个个人 App：直接复制 [runtime/templates/slack-app-manifest.json](runtime/templates/slack-app-manifest.json)，把其中的 `{{OWNER}}` 与 `{{ASSISTANT}}` 替换成你的名字和助理名，在 Slack App 后台选择 **Create New App → From a manifest** 一键导入（已按运行时实际调用过滤为最小权限集）。
   - 安装到工作区（若工作区开启应用审批需等管理员通过）后，在 App 后台 **Basic Information → App-Level Tokens** 单独生成一个带 `connections:write` 权限的 App-Level Token（`xapp-...`），连同 Bot Token（`xoxb-...`）和 User Token（`xoxp-...`）写入本机 `~/.consigliere/slack-bridge/secrets.json`（键名见 `templates/slack-bridge.env.example`，权限 `chmod 600`，**永不入库**）。
   - **获取三个 Slack 身份 ID**：
     - `owner.userId`：用 User Token 调 `curl -s https://slack.com/api/auth.test -H "Authorization: Bearer $SLACK_USER_TOKEN"` 取 `user_id`；
     - `owner.assistant.botUserId`：用 Bot Token 调同一个 `auth.test` 取 `user_id`；
     - `owner.selfDmChannel`：在 Slack 打开**你与自己的 DM** → 右键任意消息 **Copy link** → 取 URL 里 `/archives/D.../` 这一段 `D...`（不要漏填，`thread-item` 依赖它裁掉自 DM 中早于交办的历史记录）。
3. **首次在 Multica 发布 Skill 与创建 Agent**：
   ```bash
   # 1) 确认本机 runtime ID
   multica --profile <profile> --workspace-id <workspace-uuid> runtime list --output json
   # 2) 创建通用 Skill 与个人覆盖层 Skill（内容须为 {{owner}}/{{assistant}} 渲染后的完整文本）
   multica --profile <profile> --workspace-id <workspace-uuid> skill create --name assistant --content-file /tmp/assistant.rendered.md --output json
   multica --profile <profile> --workspace-id <workspace-uuid> skill create --name assistant-personal --content-file /tmp/assistant-personal.rendered.md --output json
   # 3) 创建个人主脑（共享工作区务必加 --permission-mode private）并绑定两个 Skill
   multica --profile <profile> --workspace-id <workspace-uuid> agent create --name "<Owner>'s <Assistant>" --runtime-id <runtime-uuid> --instructions "$(cat /tmp/chief.rendered.md)" --permission-mode private --output json
   multica --profile <profile> --workspace-id <workspace-uuid> agent skills add <agent-uuid> --skill-ids <assistant-skill-uuid>,<personal-skill-uuid> --output json
   # 4) 查询 agentId / skillId 填入 config.json
   multica --profile <profile> --workspace-id <workspace-uuid> agent list --output json
   ```
4. 把私有运行时仓库里的 `slack/ingress/payload/*.mjs` 安装到本机运行目录 `~/.consigliere/slack-bridge/`，按 [runtime/templates/slack-bridge.config.json.example](runtime/templates/slack-bridge.config.json.example) 填写 `config.json`（务必填好 `owner`、`ledger`、`multica`、`routines`、`guard.repo` 与 `guard.targets`）。

### 3.2 选择 Multica 工作区形态
- **独立个人工作区（默认推荐，隐私边界最清晰）**
  - 在你自己的个人 Multica 工作区创建 1 个主脑（`multica/agents/chief.md`）+ 2 个子 Worker（`multica/agents/worker.md`、`worker-light.md`；如无公共 Code Review Gate 再按需增加 `worker-critic.md`），挂载 `assistant` 与 `assistant-personal` 两个 Skill。
- **放入团队共享工作区 + 共用子 Worker（可选进阶）**
  - 若团队已有共享 Multica 工作区、统一调度 Bot 和公共静态 Code Review Gate：
    1. 将你的个人主脑设为 **`private`** 放进团队工作区，并确认 `assistant-personal` Skill 仅本人可见。
    2. **注意隐私边界**：`private` 隐藏的是智能体本身，共享工作区里创建的 issue 默认团队可见；因此默认不开私聊自动收单（`entries` 不含 `dm`），涉及高敏感私事时不往共享工作区发，或改用**独立个人工作区**。
    3. 子 Worker 若与团队研发 Worker 合用，在 `worker*.md` 中明确列出所有团队派发来源，严格约束团队派发任务**禁读禁写 `~/Brain` 与个人覆盖层**；发给共享 Worker、公共 Code Review Gate 与团队 Brain 的描述只带可共享事实，不带私聊原文或个人 Brain 摘录。

### 3.3 建立 Guard 基线并启动 Bridge
1. 在 `config.json` 的 `guard.targets[]` 中把所有要受保护的 Skill / Agent 指令配齐（模板默认仅含 `assistant` 一项，建议把 `assistant-personal` 与主脑/Worker 指令也加上）。
2. 将你的私有运行时仓库提交并推送到 GitHub。
3. 核对线上 Multica 的每个目标内容与仓库**渲染后**的内容一致，逐项执行基线登记并确认每项返回 `"guarded": true`：
   ```bash
   node ~/.consigliere/slack-bridge/guard-cli.mjs adopt <target-name> --checkout ~/Repos/my-consigliere-runtime
   ```
   > **注意**：`guard-cli.mjs check` 会跳过尚未 `adopt` 的目标，所以空数组 `[]` 只有在所有目标都已成功 `adopt` 后才代表健康；此外 `check` 发现漂移时会主动写回线上恢复基线。
4. **安装并启动 Bridge 常驻服务（macOS `launchd`）**：
   - 复制 [runtime/templates/bridge.launchagent.plist.example](runtime/templates/bridge.launchagent.plist.example) 到 `~/Library/LaunchAgents/com.consigliere.slack-bridge.plist`，把其中的 `/Users/user` 和 Node 24+ 路径替换为你本机实际路径（`which node`），执行：
     ```bash
     mkdir -p ~/Library/LaunchAgents
     launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.consigliere.slack-bridge.plist
     launchctl print "gui/$(id -u)/com.consigliere.slack-bridge" | grep -E "state =|pid ="
     tail -n 20 ~/.consigliere/slack-bridge/bridge.log
     ```
   - 确认日志出现 `Connected to Slack Socket Mode!` 且 `guard-cli.mjs check` 返回 `{"ok":true,"results":[]}`（重启/卸载分别用 `launchctl kickstart -k` / `launchctl bootout`）。
   - 若同时在 Mac 上跑 Multica 本机执行器，建议将 `multica daemon` 也配置登录自启。
5. 按下方 **Step 4** 跑一遍 5 分钟端到端冒烟验证。

---

## Step 4 · 部署后 5 分钟冒烟验证清单（L2 · 4 项检查）

全部配完后，按以下 4 项检查逐一验收端到端链路（前 3 项在 Slack，第 4 项在终端）：

### 1. Bot DM 基础收单与自动闭环（`:eyes:` + 账本 + 回复）
在你的 **Slack Bot DM** 发送：
> 做一次只读连通性自检：检查我的 Brain 根目录最近一条 git commit 哈希，直接把结果回复在这里并结单。

预期：
- Bridge 将消息成功交给 Multica 后出现 `:eyes:`；
- 助理在 thread 内回复最新 commit 哈希，结单后自动移除 `:eyes:`；
- 运行 `node ~/.consigliere/slack-bridge/item-cli.mjs list --open` 看不到该事项残留。

### 2. 原生 Slack `plan` 进度条与状态行（`plan-item`）
在你的 **Slack Bot DM** 发送：
> 做一次多步进度条演练（业务仓库只读，仅允许在 `/tmp` 写临时 plan JSON 并更新 Slack/账本）：拆成 3 步（1 检查 Brain 最新提交、2 检查 Guard 漂移状态、3 汇总结论），先用 `plan-item` 发出初始进度条，每完成一步更新 JSON 原地刷新一次，最后一步把 3 项全部标为 `complete`，再用 `reply-item` 回复最终结论并结单。

最小合法 `plan.json` 格式示例（供参考）：
```json
{
  "title": "进度条演练",
  "tasks": [
    { "task_id": "s1", "title": "检查 Brain 最新提交", "status": "in_progress" },
    { "task_id": "s2", "title": "检查 Guard 漂移状态", "status": "pending" },
    { "task_id": "s3", "title": "汇总结论", "status": "pending" }
  ]
}
```

预期：
- thread 第 1 条出现**上方一行状态说明 + 下方可折叠原生 `plan` 进度条**，并原地刷新 3 次（不刷多条消息）；
- 全部标为 `complete` 后上方自动切为 `✅ 步骤已全部完成（3/3）`（或助理自定义 `--text`），thread 第 2 条给出最终文字结论。

### 3. 半自动审批卡与交互按钮（`semi` + Block Kit 按钮）
> Bot DM 里的 `semi` 走原 thread 文本确认；要验收 **4 个交互按钮**，需从频道触发。

在一个**测试频道**里 `@你自己` 发送：
> 模拟一次半自动确认流程：请帮我把一个虚构测试 PR 合入 main，先按 `semi` 记账并等我确认，不要执行任何外部写操作。

预期：
- 你的 **Slack Bot DM 主楼**出现 `🟡 等你确认` 状态卡与 4 个按钮（`✅ 批准 / ✏️ 补充/改方案 / 🙋 我来手动办 / ❌ 拒绝`）；
- 点击 `❌ 拒绝` 会弹出确认/原因弹窗，提交弹窗后账本变为 `stopped`、主楼状态卡更新为 `⚪ 已停` 且按钮自动移除（或直接在卡片下回复“取消”，由助理调用 `stop` 结单）。

### 4. Guard 防漂移与红线守卫（终端）
先确认已对全部受管目标执行过 `adopt` 并返回 `guarded: true`，再运行：
```bash
node ~/.consigliere/slack-bridge/guard-cli.mjs check
```
预期：
- 返回 `{"ok":true,"results":[]}`（无漂移）；
- 如需验收红线拦截：在私有运行时仓库临时改一行 `<!-- guard: owner-only -->` 区块内的注释并 push，执行 `guard-cli.mjs sync <target> --checkout <repo> --reason "smoke test"`，应返回退出码 `3` 与 `PENDING_APPROVAL` 并在 Bot DM 弹出 `✅ 批准 / ❌ 拒绝` 卡片（点 `❌ 拒绝` 后回滚该测试 commit 即可）。

### 附：Brain 记忆积累后的回归评测
- 新实例前期保持 `brain/system/checks/recall.yaml` 为空即可；使用一段时间后，可参照 [brain/examples/checks/](brain/examples/checks/README.md) 中的 `recall.example.yaml` 与 `qa-bank.example.json` 逐步沉淀你自己的检索与问答回归题库。

---

## 可选扩展 · App Home 个人工作台、全 Bot 静默监听与 AI 起草（`home`）

如果你想把轨道 1（助理账本待办）与轨道 2（所有外部 Bot `@你` + 手动 `:pushpin:` 盯盘 thread）收进同一个 Slack App Home 工作台，并开启「AI 整理」与「AI 起草（原生 Slack MCP 草稿）」：

1. **确认 Slack App 配置**：使用内置 [slack-app-manifest.json](runtime/templates/slack-app-manifest.json) 创建的 App 默认已开启 **App Home Tab**，并包含 `app_home_opened`、`reaction_added`、`reaction_removed` 及 `chat:write` / `search:read.public` / `search:read.private` 权限（与 Slack 官方 MCP `https://mcp.slack.com/mcp` 通用，无需额外 OAuth 流程）。
2. **在 `config.json` 中启用 `home` 段**：
   - 将 `home.enabled` 设为 `true`；
   - 将 `home.watchAllBots` 设为 `true`（Layer 0 自动静默收录除助理自身与 `USLACKBOT` 外的所有外部 Bot `@你`，不唤醒 Multica、不发 DM 噪音），或只在 `home.watchBots` 里列指定 Bot ID；
   - 可选填 `home.brainDir`（你的个人 Brain 绝对路径），在 Home 的「Brain 现场」视图里直接浏览所有活跃现场；
   - 「AI 整理」与「AI 起草」默认调用本机只读 `codex exec --skip-git-repo-check --sandbox read-only`（可通过 `home.aiTriageCli` / `home.aiTriageArgs` 切换其他本机只读 CLI，无需新配 API Key）。
3. **重启 Bridge 并验证**：在 Slack 左侧打开你的助理 App 的 **Home** 标签页即可看到工作台；对任意外部 Bot 消息点 **「AI 起草」** 可把回复草稿直接写入原 thread 输入框（你扫一眼按 Enter 发出）；也可在终端运行 `node item-cli.mjs agenda` 查看 Chief of Staff 统一议程，或用 `node slack-cli.mjs draft <channel> <thread_ts|-> "<文案>"` 直接写草稿。

---

## 可选扩展 · 飞书会议与录音自动总结触发器（`feishuMeeting`）

如果日常使用飞书视频会议或手机飞书现场录音转录并开启智能纪要/妙记，可在 L2 的 `bridge.mjs` 中按需启用 `feishu-meeting.mjs`：

- **双层触发（智能纪要为主、妙记为可选兜底，覆盖会议与独立录音）**：实时层通过 `lark-cli event consume --as user` 长连接监听 `vc.note.generated_v1`（智能纪要生成）与 `minutes.minute.generated_v1`（妙记生成），同时接收视频会议与手机录音/本地上传等非会议来源；兜底层在启动、定时周期及 Mac 休眠唤醒后用 `vc +search` + `vc +detail` 补扫近 1 天有产物的视频会议，并用 `minutes +search --owner-ids me` + `minutes +detail` 补扫本人名下的非会议录音/独立妙记，跨 `meeting_id` / `note_id` / `minute_token` 去重。智能纪要和逐字稿（`note_id`）为主来源；若仅检测到录制妙记（`minute_token`）而尚无 `note_id`，默认等待 `minuteFallbackGraceMinutes`（15 分钟）宽限期避免抢跑无权妙记，且即便已兜底触发，后续补出 `note_id` 仍会自动升级补跑一次。
- **首次基线**：首次无状态文件启动时，自动跳过已有产物的历史会议与录音（不补发刷屏），但正在进行中尚未出产物的会议/录音不跳过。
- **启用方式**：
  1. 本机安装并登录 `lark-cli`（user 身份授予 `vc:note:read`、`minutes:minutes.basic:read`、`minutes:minutes.artifacts:read`、`vc:meeting.search:read` 等 scope）。
  2. **开通飞书事件订阅（关键步骤）**：
     - 依次试跑一次：
       ```bash
       lark-cli event consume vc.note.generated_v1 --as user --timeout 2s
       lark-cli event consume minutes.minute.generated_v1 --as user --timeout 2s
       ```
     - 若返回 `failed_precondition`，直接打开报错 `hint` 里的官方一键开通链接（`https://open.feishu.cn/page/launcher?...`）完成授权添加。**注意**：`vc.note.generated_v1` 属于飞书 CLI 专用用户事件，开放平台「事件与回调 → 添加事件」手动搜索框里搜不到，只能走上述 launcher 链接添加。
     - **手动补发应用版本**：如果逐条点多个 launcher 链接，后续链接看到草稿里已存在会直接提示「配置成功」而**不再触发自动发布**。打开开放平台 `https://open.feishu.cn/app/<你的_app_id>/version`（「版本管理与发布」），点右上角 **创建版本**（如递增一个小版本号）并 **申请线上发布**，确认新版本发布通过。
  3. 将 `runtime/slack/ingress/payload/feishu-meeting.mjs` 随 `bridge.mjs` 安装到本机运行目录，在 `config.json` 中设置 `feishuMeeting.enabled = true`，并将 `feishuMeeting.larkCli` 填为 `lark-cli` 的绝对路径（`feishu-meeting.mjs` 会自动将当前 `node` 与 `larkCli` 所在目录拼入子进程 `PATH`，适配 `launchd` 环境），然后重启 Bridge LaunchAgent。
- **验证与常见注意点**：
  1. **发布后存在传播延迟（实测可达 30 分钟以上）**：即使新版本已发布通过，`lark-cli event consume` 仍可能继续报 `failed_precondition` 一段时间（实测出现过约 35 分钟后才自动变通的情况）。无需反复重启 Bridge：`feishu-meeting.mjs` 会按指数退避（最长每 120s）自动重连，飞书侧生效后自动接入；在此期间，兜底轮询层（`vc +search` + `vc +detail`）不受事件订阅影响，已经可以正常工作。
  2. **核对已连上的实时流**：运行 `lark-cli event status --json` 查看 `consumers` 列表，确认 `vc.note.generated_v1` 与 `minutes.minute.generated_v1` 均在线；若某条发布后超过 1 小时仍持续 `failed_precondition`，先核对开放平台最新已发布版本号是否已递增，再决定是否仅保留已通事件并调短 `pollIntervalMinutes`（如 `15`）。

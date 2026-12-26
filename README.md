# Consigliere

> **站在你身后的个人 AI 幕僚（Monorepo 模板）**  
> 本地 Git 长期记忆系统（`brain/`）+ 确定性 Slack / Multica 个人助理运行时（`runtime/`）

<p align="center">
  <a href="#为什么做-consigliere">为什么做</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#日常使用长什么样">日常体验</a> ·
  <a href="#三层渐进启用">三层启用</a> ·
  <a href="#安全与隐私边界">安全边界</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档导航">文档导航</a>
</p>

---

**Consigliere** 不是替你擅自拍板的“裸跑替身”，也不是团队公共派单入口，而是**只服务你一个人的 Chief of Staff（幕僚长）**。

它**不限于工程师**——无论你是产品经理、管理者、Founder、设计师、研究员还是工程师，只要你每天在多条项目线、Slack 频道、外部 Bot、会议与多个 AI 工具之间高频切换，只要认同这套**“本地私有记忆 + 确定性护栏 + 人机闭环控制面”**的架构，都可以从本模板生成自己的私有实例，按需从 L0 到 L2 渐进启用，并随时同步上游改进。

- **私有优先，零绑定**：不依赖任何公司基础设施，记忆与账本全部留在你自己的私有仓库和本机磁盘。
- **轻量确定性 Harness**：运行时基于 Node.js 24+ 原生能力（内置 `node:sqlite` 与 `fetch`），**零第三方 npm 运行时依赖**。
- **双轨低打扰交互**：Slack Bot DM 审批控制面 + 仅主人可见的 **Slack App Home 个人工作台** + **官方 Slack MCP 原生草稿（AI 起草，你按 Enter 发出）**。

---

## 为什么做 Consigliere？

| 高频痛点 | 传统做法的局限 | Consigliere 的解法 |
|---|---|---|
| **AI 会话天天失忆，跨工具割裂** | 换个工具或开新会话，就要重新交代项目背景、历史决策和个人偏好 | **`brain/` 本地长期记忆**：纯 Markdown（自我模型 / 活跃现场 / 经验 / 出处）+ 毫秒级本地 IDF 与图扩散检索，Claude Code、Codex、T3 Code、Antigravity、Multica 共用同一份记忆，并支持只读联合检索团队共享 Brain |
| **Slack 频道、Thread 与外部 Bot 满天飞，已读就忘回** | 忙着做高优事时扫了一眼消息，未读红点消了，事后彻底忘回；在十几个 thread 间反复跳转 | **双轨工作台 + 统一议程**：轨道 1 将同事 `@你` 与主动交办收进 SQLite 账本与四档分流；轨道 2（Layer 0）将所有外部 Bot `@你` 与手动 `:pushpin:` 静默汇入 **专属 App Home** 与 `item-cli agenda`，不刷屏、不漏单 |
| **不敢放权给“裸跑 Agent”，全手动又太耗心智** | 纯靠提示词约束总有越界风险；Bot 代发还会被其他外部 Bot 因 `bot_id` 静默忽略 | **程序硬护栏 + 原生草稿闭环**：审批门禁、密钥拦截、Guard 防漂移全部由确定性代码强制执行；回复外部 Bot 或敏感对话时，用 **AI 起草** 经官方 Slack MCP 直接写入原 thread 输入框，你扫一眼按 Enter 以本人身份发出 |

---

## 系统架构

```mermaid
flowchart LR
  subgraph S["Slack 工作面"]
    CH["频道 @你 / :eyes:"]
    BOTS["外部 Bot @你 / :pushpin:（Layer 0）"]
    HOME["App Home 个人工作台（仅主人可见）"]
    DM["Bot 私聊控制面：状态卡 · Plan · 审批"]
  end

  subgraph L["本机确定性 Harness（Node 24+，零 npm 依赖）"]
    BR["Socket Mode Bridge：鉴权 · 分流 · 插话 · 巡检"]
    DB["SQLite 双轨账本：items + thread_watches"]
    GATE["出站闸门：密钥扫描 · 双签名 · 官方 MCP Draft · Guard"]
  end

  subgraph M["Multica 幕僚团队（独立或共享工作区 private 模式）"]
    CHIEF["个人主脑 Chief of Staff：统一议程 · 定结局 · 拆活 · 收尾"]
    W1["子 Worker：调研 · 起草 · 排查 · 执行"]
  end

  subgraph B["个人私有 Brain（Git + Markdown）"]
    MEM["self / scenes / notes / sources"]
    REC["brain-recall：本地检索 + 团队快照"]
    DAY["brain-daily：每日离线巩固与健康门禁"]
  end

  CH --> BR
  BOTS --> BR
  HOME <--> BR
  DM <--> BR
  BR <--> DB
  BR --> CHIEF
  CHIEF --> W1
  CHIEF --> GATE
  GATE --> CH
  GATE --> DM
  CHIEF <--> REC
  REC <--> MEM
  DAY --> MEM
```

---

## 日常使用长什么样？

1. **开启任意新 AI 会话（写方案、跟项目、做调研、排查代码）**  
   Agent 启动前先跑 `brain-recall`，自动召回相关项目现场、历史决策、已知陷阱与你的个人协作规则，不再从头复述上下文。
2. **Slack 收到同事 `@你`（四档自动分流，零遗漏）**
   - **明确且安全（`auto`）**：自动加 `:eyes:`，查完资料在原 thread 回复结论，结单并撤回 `:eyes:`，全程零打扰。
   - **需要拍板或有外部影响（`semi` / `manual`）**：在 Bot 私聊主楼推一张原地刷新的紧凑状态卡（支持原生 Slack `plan` 折叠进度条与交互按钮：`✅ 批准` / `✏️ 补充改方案` / `🙋 我来手动办` / `❌ 拒绝`）；一旦你在原 thread 亲自回过话，卡片自动静音不再反复提醒。
3. **打开专属 App Home 工作台（一站式处理人类待办 + 外部 Bot + 盯盘 Thread）**
   - 顶栏一行切换视图：**全部 / 待处理 / Pin & Bot / 今日已办 / Brain 活跃现场**，底部展示例行巡检与 Guard 健康状态。
   - 点 **「AI 整理」**：只读沙箱批量提炼人话标题与行动摘要、置顶高优项、自动把纯进度播报分拣进底部近 24h FYI 抽查区（可一键捞回防误杀）。
   - 点 **「AI 起草」**：可选填一句你的方向（也可留空），AI 读完原 thread 后经官方 Slack MCP 把回复草稿**直接写进原 thread 的 Slack 输入框**——你去侧边栏「草稿」扫一眼按 Enter，以纯人类身份发出，100% 唤醒各类外部 Bot；若该频道已有旧草稿占位，则自动降级把可复制文案与原 thread 链接发回私聊。
4. **Chief of Staff 统一议程与每日离线巩固**
   - 随时通过 `item-cli agenda` 合并拉取轨道 1（人类待办）与轨道 2（所有外部 Bot / `:pushpin:` 追踪），在私聊里一句话批处理（起草、结单、延后或忽略）。
   - 工作日定时运行 `brain-daily`（并可选接入飞书会议/录音自动总结），把高信号讨论沉淀回个人 Brain，同时校验结构与记忆健康度。

---

## 三层渐进启用

按需启用到哪一层都独立完整可用，没有强绑定的全家桶门槛：

| 层级 | 模块 | 你会得到什么 | 依赖 |
|---|---|---|---|
| **L0 · 纯 Brain** | `brain/` | 结构化 Markdown 个人记忆库 + `brain-recall` 本地检索 + `brain-lint` / `health` / `qa` 质量门禁 | Node.js 24+、Git |
| **L1 · 本机 Daily** | `brain/scripts/brain-daily.mjs` | 每日离线增量巩固、跨脑（个人 + 团队）只读快照检索、运行锁与看门狗状态文件 | 任意本机 Agent（T3 Code 定时任务 / macOS `launchd` / `cron`） |
| **L2 · Slack + Multica 幕僚** | `runtime/` | Socket Mode Bridge + SQLite 双轨账本 + Bot DM 审批控制面 + **App Home 工作台** + **Layer 0 全 Bot 静默追踪** + **官方 Slack MCP AI 起草** + GitOps Guard（另可选飞书会议自动总结） | Multica、Slack App（一键导入内置 Manifest） |

---

## 安全与隐私边界

所有关键约束都在本机确定性代码里**硬拦截**，不依赖大模型“提示词自觉”：

- **私聊默认纯手动**：模板默认 `ledger.entries` 不开启 `dm`，他人的 1:1 / 多人私聊不会自动入账；需要助理接手时手动加 `:eyes:` 或 `@自己`。
- **App Home 严格按人隔离**：渲染与交互按钮硬校验 `user.id === owner`；团队其他人点进你的 App Home 只会看到一句礼貌的隐私占位卡，零数据暴露。
- **请求方与审批硬门禁**：外部用户与非可信 Bot 禁走 `auto`（`NOT_MEMBER`）；半自动事项批准前无法派活、结单或改档为 `auto`/`fyi`（`NOT_APPROVED`）。
- **AI 起草只写原生草稿不代发**：草稿生成在只读沙箱运行并过密钥扫描，写入 Slack 原生草稿框由主人按 Enter 发出；绝不覆写已有草稿（撞上 `ATTACHED_DRAFT_EXISTS` 时自动降级私聊给文案）。
- **全链路出站防泄漏**：发送正文、原生 `plan` 块、草稿文案、附件文件名与写入 Multica 的补充说明均经凭据/密钥正则扫描（`SECRET_PATTERN`）；图片校验二进制文件头魔数。
- **GitOps 规则防漂移（Guard）**：受 `<!-- guard: owner-only -->` 保护的规则段落须经 Git 提交推送 + 主人在 Bot 私聊批准才生效，且每小时巡检自动回滚未授权改动。
- **最小权限一键导入**：内置 [slack-app-manifest.json](runtime/templates/slack-app-manifest.json) 已裁剪至最小 scope 集（含 Home Tab、Real-Time Search 细粒度权限与官方 Slack MCP 草稿所需权限）。

---

## 快速开始

### 方式一：让你的 AI Agent 引导初始化（推荐）

把 [SETUP.md](SETUP.md) 交给任意 AI Agent（T3 Code / Claude Code / Codex / Antigravity），直接发送：

```text
请阅读本仓库的 SETUP.md，先确认我要启用到哪一层（L0 / L1 / L2），再一步步引导我创建自己的私有实例。
```

### 方式二：先在本地一键验证模板

环境要求：**Node.js 24+**、**Git**、**Python 3**：

```bash
python3 tools/test_all.py
```

命令会依次运行完整离线门禁（纯临时目录与合成 fixture，零外部网络请求）：
1. **防泄漏与密钥扫描**（`tools/leak_scan.py`，支持 `--blocklist` / `CONSIGLIERE_LEAK_BLOCKLIST` 挂载仓外私有词表）
2. **Brain 单测 + 结构 Lint + 新实例健康报告**
3. **Runtime 全隔离离线测试与语法检查**（覆盖 Bridge、SQLite 双轨账本、Bot DM 控制面、App Home、AI 整理/起草、Slack MCP Draft 与 Guard）

---

## 仓库结构

```text
consigliere/
├── README.md
├── SETUP.md                          # Agent 引导式分步初始化、冒烟验证与可选扩展指南（L0 → L2）
├── UPSTREAM_SYNC.md                  # 个人私有实例 ↔ 上游模板双向同步指南
├── SECURITY.md                       # 隐私模型与安全/误泄漏上报渠道
├── LICENSE                           # MIT License
├── brain/                            # L0 + L1：空实例 Brain 模板（独立 .gitignore，开箱过 lint + health）
│   ├── AGENTS.md                     # 通用 Brain 协议与 5 条高危红线
│   ├── brain.yaml                    # 实例配置（owner / scopes / live_source_types）
│   ├── examples/
│   │   ├── self/                     # 可选参考规则（初始化时逐条确认后再写入 self/）
│   │   └── checks/                   # 合成 recall.yaml 与 qa-bank.json 格式样例（不自动加载）
│   ├── scripts/                      # recall / views / lint / health / daily / accuracy / qa / tests
│   └── system/                       # contracts / operations / templates / checks
├── runtime/                          # L2：Slack + Multica 个人幕僚运行时（独立 .gitignore）
│   ├── SPEC.md                       # 产品边界、四档分流与程序级安全红线
│   ├── slack/ingress/                # Socket Mode Bridge、SQLite 双轨账本、Bot DM 控制面、App Home 与离线测试
│   ├── multica/                      # 通用 assistant Skill、个人覆盖层模板与主脑/子 Worker 指令模板
│   ├── templates/                    # 最小权限 Slack App Manifest、config.json、launchd 与 .env 模板
│   └── tools/                        # secret_scan.py 与 test_offline.py
└── tools/
    ├── leak_scan.py                  # 全仓 / 暂存区 / 提交元数据防泄漏扫描
    ├── sync_upstream.py              # 上游机制同步辅助脚本
    └── test_all.py                   # 全仓一键门禁（与 GitHub Actions CI 一致）
```

---

## 文档导航

| 文档 | 内容 |
|---|---|
| [SETUP.md](SETUP.md) | 从 L0 到 L2 的完整初始化步骤、5 分钟冒烟验证、App Home 与飞书会议扩展 |
| [brain/AGENTS.md](brain/AGENTS.md) | Brain 记忆模型、Bootstrap 检索协议、写入规范与验收门禁 |
| [runtime/SPEC.md](runtime/SPEC.md) | 个人幕僚产品边界、四档分流与程序级安全红线 |
| [runtime/slack/ingress/LEDGER.md](runtime/slack/ingress/LEDGER.md) | Bridge、SQLite 双轨账本、App Home、`item-cli` / `slack-cli` 契约与 Bot DM 控制面 |
| [UPSTREAM_SYNC.md](UPSTREAM_SYNC.md) | 个人私有实例如何持续吸收上游改进 |
| [SECURITY.md](SECURITY.md) | 隐私红线与安全问题私密上报方式 |

## License

[MIT](LICENSE)

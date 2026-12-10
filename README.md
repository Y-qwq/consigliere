# Consigliere

**一套面向工程师的个人 AI 幕僚模板（Monorepo）**：Git 管理的本地长期记忆系统（`brain/`） + 确定性 Slack/Multica 个人助理运行时（`runtime/`）。

> **核心定位**：站在你身后的个人幕僚——不是替你擅自做主的替身，也不是团队公共入口。  
> 不集中化、不绑定任何公司：每人从本模板生成自己的**私有实例**，按需从 L0 到 L2 渐进启用，并可随时同步上游机制改进。

---

## 为什么做 Consigliere？

- **AI 会话天天失忆**：每次换工具、开新对话都要重复讲项目背景、踩过的坑和个人工程习惯 → `brain/` 用纯 Markdown（现场 / 经验 / 自我模型 / 出处）+ 毫秒级本地 IDF 与图扩散检索，让 Claude Code、Codex、T3 Code、Antigravity 共用同一份可持续进化的个人记忆。
- **Slack 琐事打断心流，又不敢把账号交给“裸跑 Agent”**：同事 `@你`、PR review、方案确认、进度追问频繁打断深度工作 → `runtime/` 用本机确定性 Harness（Socket Mode Bridge + SQLite 账本 + 四档结局 + Bot DM 控制面）把 AI 放进程序级安全边界里。
- **团队共享与个人隐私天生冲突**：团队共享记忆记“换人接手需要知道的事”；个人 Brain 记你的协作偏好、个人项目与私聊——两者通过本机只读快照互通检索，原始私聊与会议逐字稿留在本地。

---

## 系统架构

```mermaid
flowchart LR
  subgraph S["Slack Workspace"]
    CH["频道 @你 / :eyes:"]
    DM["Bot 私聊控制面：状态卡 · Plan 进度条 · 审批按钮"]
  end

  subgraph L["本机确定性 Harness（Node 24+，零 npm 依赖）"]
    BR["Socket Mode Bridge：鉴权 · 分流 · 插话 · 巡检"]
    DB["SQLite 账本：四档结局 · 状态机硬门禁"]
    GATE["出站安全闸门：密钥扫描 · 双签名 · Guard 防漂移"]
  end

  subgraph M["Multica 智能体（独立工作区或共享工作区 private 模式）"]
    CHIEF["个人主脑 Chief：读对话 · 定结局 · 拆子任务 · 收尾"]
    W1["Worker / Light：编码 · 排查 · 跑测"]
  end

  subgraph B["个人私有 Brain（Git + Markdown）"]
    MEM["self / scenes / notes / sources"]
    REC["brain-recall：本地检索 + 团队快照"]
    DAY["brain-daily：每日离线巩固与健康检查"]
  end

  CH --> BR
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

1. **开新会话写代码 / 查 Bug**：Agent 启动前先运行 `brain-recall`，自动召回这个功能的历史现场、已知陷阱和你的分支/Review 规范，不用重新交代上下文。
2. **Slack 收到同事 `@你`**：
   - **明确且安全的事（`auto`）**：自动加 `:eyes:`，查代码/文档办完后在原 thread 回复结论，结单并撤掉 `:eyes:`，全程零打扰。
   - **需要拍板或有外部影响的事（`semi` / `manual`）**：在你的 Bot 私聊主楼推一张紧凑状态卡（可嵌入原生 Slack `plan` 可折叠进度条）与交互按钮（`✅ 批准` / `✏️ 补充改方案` / `🙋 我来手动办` / `❌ 拒绝`）；若你在原 thread 自己回过话，卡片自动静音不再提醒。
3. **工作日定时本机 Daily**：自动汇总昨日 GitHub、Slack、会议与本机 AI 工具会话中的高信号，更新现场、提炼经验、清理过期证据并产出健康报告。

---

## 三层渐进启用（按需做到哪一层都完整可用）

| 层级 | 模块 | 你会得到什么 | 依赖 |
|---|---|---|---|
| **L0 · 纯 Brain** | `brain/` | 结构化 Markdown 记忆库 + `brain-recall` 本地检索 + `brain-lint` / `health` / `qa` 质量门禁 | Node.js 24+、Git |
| **L1 · 本机 Daily** | `brain/scripts/brain-daily.mjs` | 每日离线增量巩固、跨脑快照检索、运行锁与看门狗状态文件 | 任意本机 Agent（T3 Code 定时任务 / macOS `launchd` + CLI / `cron`） |
| **L2 · Slack + Multica 助理** | `runtime/` | Socket Mode Bridge + SQLite 账本 + Bot DM 审批控制面 + 原生 `plan` 进度条 + GitOps Guard | Multica、Slack App（一键导入 Manifest） |

---

## 安全边界（程序硬拦截，不靠提示词自觉）

- **私聊默认纯手动**：模板默认 `ledger.entries` 不含 `dm`，他人 1:1 / 多人私聊不会自动入账；需要助理接手时手动加 `:eyes:` 或 `@自己`。
- **请求方与审批门禁**：外部用户与非可信 Bot 禁走 `auto`（`NOT_MEMBER`）；半自动事项批准前无法派活、结单或改档为 `auto`/`fyi`（`NOT_APPROVED`）；按钮交互硬校验 `user.id === owner`。
- **全链路出站防泄漏**：发送正文、原生 `plan` 块、图片文件名与写入 Multica 的补充说明均经密钥/凭据正则扫描，命中立即阻断并降档转人工（`SECRET_PATTERN`）；图片校验二进制魔数。
- **防漂移规则守卫（Guard）**：`<!-- guard: owner-only -->` 保护段须经 Git 提交推送 + 本人 Bot 私聊批准才生效，且每小时巡检自动恢复未授权篡改。
- **最小权限 Slack Manifest**：内置 [slack-app-manifest.json](runtime/templates/slack-app-manifest.json) 已按实际调用裁剪至最小 scope 集，导入即可使用。

---

## 快速开始

### 方式一：让你的 AI Agent 引导初始化（推荐）

把 [SETUP.md](SETUP.md) 交给你的 AI Agent（T3 Code / Claude Code / Codex / Antigravity），直接发给它：

```text
请阅读本仓库的 SETUP.md，先确认我要启用到哪一层（L0 / L1 / L2），再一步步引导我创建自己的私有实例。
```

### 方式二：先在本地一键验证模板

要求 **Node.js 24+**、**Git**、**Python 3**：

```bash
python3 tools/test_all.py
```

命令会依次运行：
1. **防泄漏与密钥扫描**（`tools/leak_scan.py`，支持通过 `--blocklist` / `CONSIGLIERE_LEAK_BLOCKLIST` 挂载仓外私有词表）
2. **Brain 单测（38 项）+ 结构 Lint + 新实例健康报告**
3. **Runtime 全隔离离线测试（145 项）**（纯临时目录与合成 fixture，零外部网络请求）

---

## 仓库结构

```text
consigliere/
├── README.md
├── SETUP.md                          # Agent 引导式分步初始化与 5 分钟冒烟验证清单（L0 → L2）
├── UPSTREAM_SYNC.md                  # 个人实例 ↔ 上游模板同步指南
├── SECURITY.md                       # 隐私模型与安全/误泄漏报告渠道
├── LICENSE                           # MIT License
├── brain/                            # L0 + L1：空实例 Brain 模板（独立 .gitignore，开箱过 lint + health）
│   ├── AGENTS.md                     # 通用 Brain 协议与 5 条高危红线
│   ├── brain.yaml                    # 实例配置（owner / scopes / live_source_types）
│   ├── examples/
│   │   ├── self/                     # 可选参考规则（setup 时逐条确认后才写入 self/）
│   │   └── checks/                   # 合成 recall.yaml 与 qa-bank.json 格式样例（不自动加载）
│   ├── scripts/                      # recall / views / lint / health / daily / accuracy / qa / tests
│   └── system/                       # contracts / operations / templates / checks
├── runtime/                          # L2：Slack + Multica 个人助理运行时（独立 .gitignore）
│   ├── SPEC.md                       # 产品边界、四档分流与安全红线
│   ├── slack/ingress/                # Socket Mode Bridge、SQLite 账本、Bot DM 控制面与 145 项离线测试
│   ├── multica/                      # 通用 assistant Skill、个人覆盖层模板与主脑/子 Worker 指令模板
│   ├── templates/                    # 最小权限 Slack App Manifest、config.json 与 .env 模板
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
| [SETUP.md](SETUP.md) | 从 L0 到 L2 的完整初始化步骤与部署后 5 分钟冒烟验证 |
| [brain/AGENTS.md](brain/AGENTS.md) | Brain 记忆模型、Bootstrap 检索协议、写入与验收规则 |
| [runtime/SPEC.md](runtime/SPEC.md) | 个人幕僚产品边界、四档分流与程序级安全红线 |
| [runtime/slack/ingress/LEDGER.md](runtime/slack/ingress/LEDGER.md) | Bridge、SQLite 账本状态机、CLI 参数与 Bot DM 控制面契约 |
| [UPSTREAM_SYNC.md](UPSTREAM_SYNC.md) | 个人私有实例如何持续吸收上游改进 |
| [SECURITY.md](SECURITY.md) | 隐私红线与安全问题私密上报方式 |

## License

[MIT](LICENSE)

# Consigliere

一套面向工程师的个人 AI 幕僚模板（Monorepo）：**个人记忆系统（`brain/`） + Slack/Multica 个人助理运行时（`runtime/`）**。

> **定位**：站在你身后的个人幕僚，不是你的替身，也不是团队入口。不集中化、不绑定具体公司——每人从本模板生成自己的私有实例，按需从低到高启用，也可随时从上游同步机制改进。

## 三层渐进架构（按需启用）

| 层级 | 包含内容 | 你会得到什么 | 依赖 |
|---|---|---|---|
| **L0 · 纯 Brain** | `brain/` | 按“现场 / 经验 / 自我模型 / 出处”组织的 Markdown 记忆库 + 本地 IDF/图扩散检索（`brain-recall`）+ 结构检查与健康报告 | Node.js 24+、Git |
| **L1 · 本机 Daily** | `brain/scripts/brain-daily.mjs` | 每日定时离线巩固（从 Slack/GitHub/会议/本机 AI 工具记忆捞取高信号更新现场、提炼经验、核对过期与 recall 日志），私聊原文不出本机 | 任意本机 Agent harness（T3 Code 定时任务 / macOS `launchd` + `agy`/`claude`/`codex` / `cron`） |
| **L2 · Slack + Multica Runtime** | `runtime/` | Slack Socket Mode Bridge + SQLite 账本 + 四档结局（`auto`/`semi`/`manual`/`fyi`）+ Bot DM 审批控制面 + GitOps Guard 防漂移守卫 | Multica、Slack App（Socket Mode） |

## 仓库结构

```text
consigliere/
├── SETUP.md           # Agent 引导式分步初始化指南（从 L0 到 L2）
├── UPSTREAM_SYNC.md   # 实例 ↔ 上游模板同步指南
├── brain/             # L0 + L1：空实例 Brain 模板（开箱通过 lint + health）
│   ├── AGENTS.md      # 通用 Brain 协议与 5 条高危红线
│   ├── brain.yaml     # 实例配置（owner / scopes / live_source_types）
│   ├── examples/      # 可选参考规则（self/）与评测题库格式样例（checks/），不自动生效
│   ├── scripts/       # recall / views / lint / health / daily / accuracy / qa
│   └── system/        # contracts / operations / templates / checks
├── runtime/           # L2：Slack + Multica 个人助理运行时
│   ├── SPEC.md        # 幕僚产品边界、四档分流与安全红线
│   ├── slack/ingress/ # Socket Mode Bridge、SQLite 账本、Bot DM 控制面与 145 项离线测试
│   ├── multica/       # 通用 Skill 与主脑/子 Worker 模板（含可选团队工作区共用模式）
│   └── templates/     # config.json 与 .env 占位符模板
└── tools/
    ├── leak_scan.py   # 防泄漏扫描（密钥、真实 ID、本机绝对路径等）
    └── test_all.py    # 全仓一键验证
```

## 快速开始

推荐把 [SETUP.md](SETUP.md) 直接交给你的 AI Agent（T3 Code / Claude Code / Codex / Antigravity），让它按步骤询问你的偏好并为你初始化私有实例。

也可以先在本地验证模板本身：

```bash
python3 tools/test_all.py
```

## 设计原则

- **代码与个人实例彻底分层**：`brain.yaml`、`self/`、`config.json` 与 `personal` Skill 承载个人配置，脚本与通用机制零硬编码。
- **隐私默认从严**：个人 Brain Daily 只在本机运行，私聊与会议逐字稿不进共享团队工作区；Runtime 默认私聊纯手动（`entries` 不含 `dm`）。
- **程序硬拦截，不靠提示词自觉**：外部用户禁走自动档、半自动批准前禁执行、出站正则拦密钥、受保护规则修改走 GitOps 审批 + 每小时防漂移回滚。
- **团队与个人脑分工清晰**：团队共享记忆记“换人接手需要知道的事”；个人 Brain 记“只与你本人有关的规则、偏好、私聊与个人项目”，两者通过本机只读快照互通检索。

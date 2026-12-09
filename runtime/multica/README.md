# Multica 编排与规则守卫（Guard）

本目录提供 Multica 智能体、Skill 与 Guard 的通用模板。

## 两种部署模式

1. **独立个人工作区（默认推荐）**：在个人 Multica 工作区部署主脑 + 3 个子 Worker（主力编码 / 轻量执行 / 只读红队），与团队完全隔离。
2. **团队工作区 + 共用子 Worker（可选进阶）**：当团队已有共享工作区与统一调度 Bot 时，可将个人主脑设为 `private` 迁入团队工作区，并与团队入口共用同一套子 Worker——通过 `agents/worker*.md` 按派发来源分流（来自团队入口的任务严格遵守团队流程且**禁读个人覆盖层与 `~/Brain`**），避免在本机重复维护多套相同 Worker。

## 资产清单

| 路径 | 职责 |
|---|---|
| `skills/assistant/SKILL.md` | 通用运行规范（四档结局、账本命令、回复规范、子任务模式），使用 `{{owner}}` / `{{assistant}}` 占位符 |
| `skills/personal.example/SKILL.md` | 个人覆盖层模板（复制到私有实例后填写本机路径、子任务分工与个人定结局规则） |
| `agents/chief.md` | 个人主脑指令模板 |
| `agents/worker.md` | 主力编码执行槽模板（含可选团队派发分流段） |
| `agents/worker-light.md` | 轻量执行槽模板（验收、E2E、批量跑测、整理数据） |
| `agents/worker-critic.md` | （可选）纯只读红队审查槽模板；若团队已有共享 Code Review Gate，建议直接复用共享门禁而不单独建 Critic |

> 模型、推理强度与并发数建议仅在 Multica 智能体配置中维护，不写死进 Skill 或指令文案，避免调整配置后文案漂移。

## Guard 同步与防漂移

- `skills/` 与 `agents/` 中用 `<!-- guard: 只由 {{owner}} 改 -->`（或 `<!-- guard: owner-only -->`）… `<!-- /guard -->` 圈起来的段落受 Guard 保护。
- 每次同步前 `guard-cli.mjs` 自动将 `{{owner}}` / `{{assistant}}` 渲染为 `config.json` 中 `owner.name` 与 `owner.assistant.name`，并校验仓库 `origin` 匹配 `config.json` 的 `guard.repo`、目标文件已提交且已推送。
- 未触及受保护段直接同步；触及受保护段拦截并向 Slack Bot DM 推送带 diff 的审批卡，经主人批准后才写入线上。
- Bridge 每小时巡检线上内容，发现绕过 Guard 的漂移时自动备份、回滚并告警。

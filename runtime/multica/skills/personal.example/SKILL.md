---
name: assistant-personal
description: "{{owner}} 的个人覆盖层模板：本机路径、Brain 位置、规则仓库、执行方与个人定结局偏好。复制到自己的私有实例后按需填写，建议设为仅本人可见。"
---

# Personal overlay (Example)

本文件放在各人私有实例中，与通用 `assistant` skill 同时挂在个人主脑上（**团队共享 Worker 在承接团队派单时严禁读取本文件与个人 Brain**）。未加守卫段冲突时以本文件为准。

## 本机路径

- `$NODE`：`/opt/homebrew/bin/node`（或你本机 Node 24+ 绝对路径，可用 `which node` 查看）
- `$ASSISTANT_HOME`：`/Users/<you>/.consigliere/slack-bridge`
- `{{owner}}` 的 Multica 用户名：`"<Your Multica Display Name>"`（用于 `multica issue subscriber add`）

## Brain

- 个人 Brain 根目录：`/Users/<you>/Brain`（按 `AGENTS.md` 执行 Bootstrap 与 `brain-recall.mjs`）
- 仅在个人主脑任务及个人主脑派发的子任务中读取；**团队派发任务严禁读写个人 Brain**

## 规则仓库

<!-- guard: owner-only -->
- 私有运行时与规则仓库：`<your-github-owner>/<your-runtime-repo>`（源文件在仓库 `multica/` 目录）
- 取法：`gh repo clone <your-github-owner>/<your-runtime-repo>` 到任务目录修改、跑 `python3 tools/secret_scan.py` 与 `python3 tools/test_offline.py`、提交并推送后再用 `guard-cli.mjs sync` 同步
<!-- /guard -->

## 执行方（子任务分工）

- **Worker**：复杂/模糊开发、急修、跨仓排查
- **Worker Light**：步骤明确的耗时活（E2E、批量跑测、数据整理）
- **PR Code Review**：若团队有共享 Code Review Gate，所有 PR Review 直接派给共享门禁（派发描述只带公开 PR 信息，不带入个人 Brain 私密内容；需要以本人账号提 GitHub Review 时由主脑拿回结论后提交）；仅在无共享门禁时再按需启用独立的 **Worker Critic**（纯只读）

（模型、推理强度与并发只在 Multica 智能体配置中维护，不写进 skill。）

## 个人定结局规则（按需补充）

- 非我负责的发布通知、无需我行动的状态汇报 → `fyi`
- 需要研发排期的团队公共需求（若团队有统一调度 Bot）→ 走 `semi` 确认后转交团队 Bot，不自己承接团队排期
- 只读工具（Sentry / Datadog / Jira 查询 / 读代码）可直接执行，不要把“要不要查一下”卡成 `semi`

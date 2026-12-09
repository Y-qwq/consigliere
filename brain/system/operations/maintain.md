# Maintain operation

Daily 是 Brain 自己的离线巩固（做梦）：把窗口内的新经历挂进记忆、按证据修正、提炼经验，并给 owner 一份简短摘要。规则都在本文与它引用的 operation / contract 中，外部调度器只负责触发；来源登记按 Ingest，记忆写入按 Consolidate。

## 触发

外部入口可按个人习惯自由选择 harness：
- **T3 Code / IDE 定时任务**：在任务开头调用 `node scripts/brain-daily.mjs prepare --runner t3-code`，结尾调用 `node scripts/brain-daily.mjs finish --exit-code <0|1>`；
- **本机系统定时任务（macOS `launchd` / Linux `cron`）**：调 `node scripts/brain-daily.mjs run`（按 `~/.brain/config.json` 调起任意本机 Agent CLI，如 `agy` / `claude` / `codex`）；
- **手动触发**：交互式会话中直接要求按本文执行。

启动说明只补平台事项（报告路径、上游整理状态、经 `AGENTS.md` 明确授权的例外动作）；Brain 规则仍只以本文为准。私聊与会议逐字稿只在本机处理，不进入共享团队工作区。同一时间只保留一个定时入口，避免并发推进游标。

## Window

从 `state/automations/daily-maintenance.json` 的 `lastSuccessfulRunAt`（不含）到本次运行开始（含，UTC）；首次运行回看 24 小时。外部检索可向前重叠 3 天，只处理窗口内新增或实质变化。`sourceGaps` 登记了起点的来源，从登记起点开始补查。

## Preflight

- 不在主 checkout（`~/Brain`）里写：在独立 worktree 或任务目录副本里操作。复用时若有未提交改动或未推送 commit，先识别归属并保全，不丢弃。采集前安全 pull `origin/main` 并核对基线；分叉或冲突按 AGENTS Write protocol 校准。
- 主 checkout 若有未提交改动或未推送 commit：只报告，不提交、不丢弃。

## 分工

- 主 Agent 负责综合判断：工作主线、现场变化、巩固信号、冲突与经验变更，按需回读原始证据，不委派最终分析。
- 独立来源（Slack、会议、Issue tracker）可并行委派子 Agent 收集与初筛；子 Agent 必须前台执行，在本次运行内收回结果。
- 外部系统只读（`AGENTS.md` 高危限制第 1 条）：不发消息、不加 reaction、不创建或修改外部对象、不申请权限；仅允许执行 `AGENTS.md` 明确登记且本次启动说明授权的例外。

## 来源缺口

- 读取某来源失败时，先排除环境原因（代理、登录态、网络、连接器）并重试一次；仍失败才记入 `sourceGaps`（保留更早起点），下次补查，超过 7 天不再自动重试并在 Deferred 报告一次。

## Consolidation

1. 读取窗口内 `origin/main` 的 commits 与必要的 source records；在线会话已巩固的内容不重复处理，只补遗漏。
2. 按 Ingest 发现并登记新来源（含 pending retry 与 `sourceGaps` 补查）。若本机启用了个人助理账本，可只读参考窗口内事项摘要作为线索，事实仍回原渠道或 authority 核实。
3. 按 Consolidate 更新或新建现场，核验易变状态；识别经验与自我模型变化信号（候选规则不直接写入 `self/`，列进运行输出等 owner 确认）。
4. 合并重复现场与经验并改写链接，补别名与同义词。
5. 读 recall 查询日志：`node scripts/brain-recall.mjs --log --since <lastSuccessfulRunAt>`（无日志则跳过），检查疑似没想起的查询，对本该想起的补别名/链接并将该查询加入 `system/checks/recall.yaml`。
6. 补记窗口内新来源的 `corrections`（按 Consolidate"纠正的归类"）。
7. 运行 `node scripts/brain-views.mjs`，核对新过期现场、至多 3 个最旧持续过期现场、至多 3 个最旧休眠现场，以及前 2 条最久未复查的经验页。
8. 每周第一次运行时，若 `gh` 可用，运行 `node scripts/brain-accuracy.mjs` 核对未结束现场的 PR 状态说法并 `--record`；若 `qa_age_days` 告警，在运行输出提醒一次端到端问答到期。
9. 运行 Verify 与 `npm run -s health -- --record`。数据卫生类告警就地整理；工作状态类如实报告。

## Audit and delivery

按 `system/templates/change.md` 写 `changes/YYYY/MM/YYYY-MM-DD.md`（同日重跑覆盖同一文件），只写记忆变化。发布前再次安全拉取 `origin/main`，将窗口终点写入 `state/automations/daily-maintenance.json` 的 `lastSuccessfulRunAt`（及适用游标），commit 并 `git push origin HEAD:main`。

## 运行输出

运行输出分两层：**审计留报告、结论进摘要**：

1. **审计版运行输出**：写入启动说明指定的报告文件（如 `~/.brain/daily/reports/YYYY-MM-DD.md`），以 `Daily Work & Brain Review · YYYY-MM-DD` 开头，依次覆盖：今日高信号主线（1–3 条）、现场变化、Brain 变化（含自主修正）、需要 owner 关注的事项、检索实况与纠正归类、来源覆盖（仅展开异常）、Verification。
2. **精简推送（可选，需在 `AGENTS.md` 与启动说明中明确授权）**：若启用了个人助理推送通道，发一条主楼 1–2 行摘要 + thread 正文（严格控在 500 字以内，只含「今日高信号 / 需要关注 / 异常缺口」三块，不搬审计细节）。

没有内容的项省略；没有有效变化时只输出 1–2 句 no-op。

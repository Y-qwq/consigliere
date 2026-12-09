# Verify operation

## Executable checks

首次使用或 `package-lock.json` 变化后，在 Brain 根目录运行 `npm ci --ignore-scripts` 安装锁定依赖；普通编辑无需重复安装。

每次写入按 AGENTS Verification 运行 lint、health 与 diff check。Lint 检查结构契约：各单元的字段与取值、`brain.yaml` 实例配置、现场出处与 `parent`、同义词分组、record / artifact 对应、state / changes 格式、AGENTS 登记、recall 用例与 `[[链接]]`；具体规则以 `scripts/brain-lint.mjs` 为准。

脚本、依赖、`system/checks/` 或 `aliases.yaml` 变更时另运行 `npm test`：fixture 测试加真实 Brain 上的 recall 回归，门槛与 health 相同。测试不接触外部系统，也不改写真实内容。

## Acceptance

`npm run health` 按 `system/checks/acceptance.yaml` 输出验收报告：结构、检索质量、效率、新鲜度与数据卫生，各项指标与门槛以该文件为准。硬性项不满足时退出码为 1，验收不通过；软性项偏离只告警，由 Daily 报告并整理。新实例在 `recall.yaml` 的正/反例未达到 `min_cases` 前跳过对应检索率硬门槛，仅作展示，满额自动启用硬门槛；`lint_errors: 0` 始终为硬门槛。`--record` 把当天指标追加到 `state/automations/health-history.json`，Daily 每次运行都记录，用来看趋势。阈值的修改权限见 AGENTS Ownership。

回归用例衡量的是已知请求；真实效果看 recall 的查询日志：命令行每次查询追加一行到仓库外的 `~/.brain/recall-log.jsonl`（环境变量 `BRAIN_RECALL_LOG` 可改路径，设为 `off` 关闭；函数调用不记，所以 health 与测试不产生日志），`node scripts/brain-recall.mjs --log [--since <ISO 时间>]` 汇总直接记忆占比并列出疑似没想起的查询，由 Daily 按 Maintain 处理。日志只留本机，不入库。

## Semantic review

完成前逐项确认：

1. 易变状态是否仍查外部 authority；现场是否能看出证据日期与边界；有依据、范围明确且难以重建的稳定事实是否得以保留
2. owner 的判断与 Agent 推断是否分开
3. 内容是否放在正确的单元：进度在现场，跨任务规律在经验，Agent 行为规则在自我模型
4. `summary` 与 `when` 是否写出真实的检索场景，能被自然的线索想起
5. 出处是否足以回到 provenance
6. 删除或合并是否有替代 owner、Git 回滚与合理影响范围
7. 本次修改是否触碰 AGENTS 的高危限制，或新增、收紧了限制；若是，是否有 owner 明确确认
8. 现场是否把工作状态与证据新鲜度分开；沉默是否被错误解释为结束；休眠是否有核对依据并写明恢复条件

Lint finding 是待验证假设，不自动授权语义修复。

## Recall smoke

修改 Bootstrap、recall 或 `aliases.yaml`，或大范围重组现场 / 经验时执行：把受影响的代表性请求（含 cwd、repo 等上下文）交给独立 Agent，只让它按 Bootstrap 提取线索与意图并运行 recall，不提供预期答案；再对照实际想起的结果。失败时先补 `summary`、`when`、别名、同义词或链接，不新增第二套路由。新发现的典型请求追加到 `system/checks/recall.yaml`；"当时 / 后来 / 哪天"类问题标 `ability: temporal`，答案分散在几页里的标 `ability: multi` 并用 `expect_all` 列出每一页，health 按能力分别统计。独立 Agent 不可用时做人工检查并披露限制。

## 端到端问答（可选，按季度手动跑）

由 owner 手动、不定期触发，不建自动任务；Bootstrap、recall 机制大改之后值得跑一轮。检索指标量的是"找不找得到"，这里量的是"一个只靠 Brain 的 Agent 最后答没答对"。

题库 `system/checks/qa-bank.json` 带标准答案，分数记在 `state/automations/qa-history.json`。作答只在 `sandbox` 生成的副本里进行（副本不含题库和 Git 历史）：

1. 校验题库：`node scripts/brain-qa.mjs check` 列出依据已变或标了 `replace_next_round` 的题，对照页面重写或换题。
2. 作答：`node scripts/brain-qa.mjs sandbox <临时目录>` 生成副本，`node scripts/brain-qa.mjs questions` 取题。每题由独立子 Agent 只靠副本回答（`BRAIN_RECALL_LOG` 指到临时文件）。
3. 判分：`node scripts/brain-qa.mjs pack <回答目录> <输出文件>` 打包交独立评判 Agent 核对 `must_include` 与 `trap`，输出 `correct` / `partial` / `wrong`。
4. 记录：`node scripts/brain-qa.mjs record <判分结果.json> --model <作答模型>`。

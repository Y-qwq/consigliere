# Brain interface

## Bootstrap

Brain root 是当前所在的 Brain checkout（本机默认 `~/Brain`；在独立 worktree 中工作时以该 worktree 为根，脚本按自身位置定位）。本文相对路径均以 Brain root 为根。Brain 按人的记忆组织：一件事一个现场，经验从现场巩固而来，按线索想起，不按目录路由。

每个 session：

1. 读取 `self/core.md`：常驻的协作规则。
2. 从请求、cwd、repo、分支、链接和任务类型中提取**规范线索**（人名、feature、客户、单号 / PR 编号、报错、repo 名、任务类型），并判断**意图**：`continue` 接续一件事、`knowledge` 想起经验或规则、`history` 回顾发生过什么。然后运行：

   ```bash
   node scripts/brain-recall.mjs --intent <intent> "线索1, 线索2, ..."
   ```

   只展开需要的结果（`--limit N` 调整条数）。线索写法：
   - 3–6 个短的核心名词，不写长短语：`calendar`、`拖拽` 好于 `calendar card 展示问题`。
   - 编号原样写：`PROJ-101`、`#1804`。
   - 关键词同时给中英文常见说法，例如 `width, 宽度`、`whitelist, 开白`。
   - 加一个任务类型词（`bugfix`、`review`、`PR`、`文档`）：recall 会在末尾单独列出适用的 `self/` 规则页，按需读取它们。
   - 不论 recall 列没列出：编写、修改、重构或验证代码前读 `self/engineering.md`（若已启用）；自审、执行 code review 或处理 review 意见时同时读 `self/review.md`（若已启用）。
   - cwd 的 repo 名可以作为一个线索，但不能是唯一的具体线索。

   意图判断：在 repo 里修一个现象、推进一个 PR / 单号属于 `continue`；问做法、规则、边界、"怎么"属于 `knowledge`；问"当时、后来、发生过什么"属于 `history`。
3. 需要掌握全局时运行 `node scripts/brain-views.mjs`，读取生成的 `views/active.md`。

每条结果后面列出它命中的线索，据此判断是不是同一件事。若 `~/.brain/config.json` 配置了团队 brain 只读快照，recall 会在末尾单独列出一栏直接命中的团队页。recall 返回"仅关联"时，说明没有找到直接记忆：按输出里未命中的线索换个说法，或运行 `node scripts/brain-recall.mjs --index` 通览全部现场与经验的一行摘要后按语义判断，也可以直接 grep；仍没有就如实说明 Brain 里没有，不把关联内容当答案。发现本该想起却没想起时，按 Consolidate 当场补别名、同义词或链接。命令行的每次查询会记到仓库外的 `~/.brain/recall-log.jsonl`，Daily 据此找出没想起的查询（见 Verify）。

记忆是线索，不是事实。Filesystem 是 Brain 的 source of truth，跨 checkout 的同步以 Git `origin/main` 为准。进度、指标、权限与部署等易变状态，先从外部 authority 核验，再据此行动或更新现场；需要历史证据时用 `--intent history` 想起 source record，按 record 读取 artifact 或外部来源。各 Agent 的私有 memory 只作定位线索，不承载 Brain 知识。Authority 冲突按 `system/contracts/authority.md` 处理。

## Layout

根目录每个条目都必须在此登记；以 `.` 开头的工具配置（如 `.gitignore`）除外。

| 路径 | 职责 | 写入方式 |
|---|---|---|
| `AGENTS.md` · `CLAUDE.md` | Agent 入口；`CLAUDE.md` 是指向本文的 symlink | 高危限制一节需 owner 确认，其余自主维护、事后报告 |
| `brain.yaml` | 本实例配置（owner 名称与 attention 标记、scopes、live_source_types） | 随实例初始化确定，变动由 owner 确认 |
| `self/` | 自我模型：owner 的协作、工程、review、交付与文案规则；`always: true` 的页常驻 | 按 Consolidate；规则经 owner 表达、纠正或确认后写入 |
| `scenes/` | 现场：一件值得接续的事一个文件（bug、PR、讨论、feature、项目），用 `parent` 嵌套 | 按 Consolidate 自主创建与更新 |
| `notes/` | 经验：从现场巩固出的规律、被采纳的稳定事实、方法与判断 | 按 Consolidate 自主维护 |
| `sources/` | 出处：`records/` 为导航记录，`artifacts/` 为静态原文 | 按 Ingest 新增 |
| `aliases.yaml` | 同义词组，用于 recall 线索展开 | 按 Consolidate 自主维护 |
| `views/` | 生成的全局视图 | 由 `scripts/brain-views.mjs` 按需生成，不入库 |
| `changes/` | Daily 的记忆变化摘要（仅作历史增量索引，不作当前状态或待办依据；判断现状以 `scenes/` 原页与外部 authority 为准） | 按 Maintain 每日一文件 |
| `state/` | automation 运行游标与 retry 调度，不含来源正文 | 对应 automation 在 commit 与 push 成功后推进 |
| `system/` | contracts、operations、templates、验收阈值与 recall 回归用例 | 自主维护、事后报告；阈值与检查的放宽见 Ownership |
| `scripts/` · `package.json` · `package-lock.json` | recall、views、lint、tests 与锁定依赖 | 机制改进自主、事后报告；依赖与检查的放宽见 Ownership |
| `examples/` | 模板自带的可选参考规则与评测用例样例（不自动生效） | 只读参考，可在初始化完成后删除 |

## Operations

普通任务完成 Bootstrap 即可；实际进行下列操作时，才完整读取对应说明：

| 任务 | 唯一操作说明 |
|---|---|
| 导入或登记外部来源 | `system/operations/ingest.md` |
| 任务中或任务结束时巩固记忆：更新现场、提炼经验、修正自我模型、自主修正冲突 | `system/operations/consolidate.md` |
| 执行 Daily 定时增量整理与发布 | `system/operations/maintain.md` |
| 检查结构、recall 回归与语义自审 | `system/operations/verify.md` |

## Ownership

Agent 在真实工作证据支持下自主维护整个 Brain：记忆（`scenes/`、`notes/`、`sources/`、`aliases.yaml`）、机制（`scripts/`、`system/`）与本文，不等待逐项批准。机制改动在 `npm test` 与 health 通过后直接提交；机制与规则的改动在 commit message 写明改了什么与原因，事后在会话回复或 Daily 运行输出中说明。`self/` 的规则经 owner 表达、纠正或确认后写入，来源与候选规则见 Memory contract。

### 高危限制

限制只写在本节，其它文档引用本节、不另立限制。新增、收紧或放宽限制都需要 owner 明确确认。以下事项必须先有 owner 的明确授权；当前请求或既有明确授权已覆盖的，直接在其范围内执行，不重复请求。

1. **对外、撤不回的动作**：发消息、创建或修改外部系统对象。merge、生产发布与特殊分支的规则见 `self/delivery.md`（若已启用）与 owner 的全局指令。无人值守的 Daily 对外一律只读；若 owner 明确授予例外（例如经个人助理发汇总私聊、核销本机账本或同步团队 brain），必须在本节下方登记并附出处记录。
2. **Git 历史**：禁止 force push、`reset --hard`、改写已 push 的历史，不丢弃他人的改动。
3. **出处**：不覆盖、删除或改写已有 source artifact，不删除 source record。
4. **密钥与隐私**：不读取 owner 明确排除的私密频道/自 DM；密钥、凭据与他人的私密原文不写入仓库。
5. **不扩权、不绕检查**：不修改本节与 automation prompt 来扩大 Agent 的权限，不通过 `self/` 或其它文档为自己授权；删除或放宽 lint、health、测试中的检查，或降低验收阈值，需要 owner 确认；不为让验收通过而改写正确的记忆（判断见 Consolidate 的 Complete）；不自行修改依赖（`package.json` 与锁文件）。

<!-- instance: high-risk-exceptions
在自己的实例里，经 owner 明确确认的例外（如 Daily 汇总私聊、账本核销、排除的自 DM ID 等）登记于此并附上 source record 链接。
-->

会实质改变目标、作出新承诺或带来重大风险的决定，按 `self/core.md` 交回 owner。

记忆单元与 authority 由 `system/contracts/` 定义，写入时由对应 operation 加载；巩固的证据门槛见 Consolidate。`system/checks/recall.yaml` 的用例按真实请求维护：新增"本该想起却没想起"的请求，记忆增减后把不再成立的用例改标或删除。

## Write protocol

Brain 由多个 Agent 在多个 checkout 共用，`origin/main` 是唯一汇合点：

1. 写入前实时确认当前分支；工作区脏或有未推送 commit 时先识别归属并保全，不丢弃。写入前在实际工作副本安全 pull `origin/main` 并核对基线；每日 Brain 必须在采集前完成，发布前再次拉取最新。优先 fast-forward；分叉或冲突时按事实时间、来源与双方 intent 校准，能无歧义合并即自主完成，保留独立有价值改动，不盲目选 ours/theirs。事实冲突按 Authority contract 的冲突阶梯处理，其他可推进工作继续；没有安全方案时保全并报告具体分歧，不笼统停止。Git 历史的限制见 Ownership；不默认 rebase 已 push 的 commits。
2. 写入直接在 `main` 完成。Daily 在独立 worktree 中运行，发布规则相同（见 Maintain）。
3. 按 Verification 通过后立即 commit 并 push；不留下未提交改动或只在本地的 commit，避免其它 checkout 与 Daily 接手无法归因的状态。
4. 只提交本次任务的改动；遇到他人未提交的改动时不混入、不丢弃，交由其 owner 或 Maintain preflight 处理。
5. 演练或沙盒副本只在本地 commit，不 pull、不 push。

## Verification

首次使用或依赖锁变化时按 Verify 安装依赖。每次修改 Brain 后运行：

```bash
node scripts/brain-lint.mjs
npm run -s health
git diff --check
```

`health` 对照 `system/checks/acceptance.yaml` 检查结构与 recall 回归等硬性标准；普通内容写入也可能改变检索结果，所以每次都要跑。脚本或依赖变更时另运行 `npm test`。Lint 与 health 只证明结构与检索，语义按 Verify 自审。

## Source adapters

按当前环境可用的只读连接器读取外部来源（在自己的实例按需补充或删减，如 Slack、GitHub `gh`、Jira / Linear、会议工具、团队 brain 只读快照、指标看板等）。

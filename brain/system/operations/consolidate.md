# Consolidate operation

现场、经验、自我模型与同义词的唯一写入判断 seam。先读取 `system/contracts/{memory,authority}.md`。

## 何时巩固

- **在线**：任务中出现新事实、决定或下一步时，更新当前现场；任务结束时确认现场的状态、现状与下一步已反映本轮结果。没有对应现场且这件事值得之后接续的，新建一个（用 `system/templates/scene.md`）。
- **每日**：由 Maintain 对窗口内的新来源与新改动批量巩固。
- 想不起来却本该想起时：当场给目标现场或经验补 `aliases`、补链接，或向 `aliases.yaml` 增加同义词组。

## Evidence gate

至少存在一种真实信号才写入：

- owner 明确表达、纠正、保留或推翻判断（纠正 Agent 做法的，先按下方"纠正的归类"归类）
- review、revert 或返工证明原行为有误
- 测试、runtime、生产证据推翻既有假设
- 当前 external authority 与 Brain 冲突
- 同一行为问题在独立任务中复发
- 本轮调查从代码、runtime 或外部 authority 确认了新的稳定事实，且适用范围明确、重新调查成本高、直接证据可追溯
- 一件事有了新的进展、阻塞、决定或下一步（只更新现场）

Agent 旧总结、无证据反思、接口能力或理论可能性不构成信号。没有值得持久化的变化时保持 no-op。

## 更新现场

1. 用 recall（`--intent continue`）找到对应现场；同一事件跨多个渠道（Slack、会议、Issue tracker、Git）重复出现时合并为一个事实，保留最有价值的来源。
2. 易变状态先从外部 authority 或完整 source record 核验；不把 Agent 推断、机器人估时、未核实的 PR / Issue 状态或单次百分比进度写成现状。
3. 覆盖更新而不是追加：`## 现状` 写当前已核实的事实与证据边界，`## 下一步` 只留仍未完成、可验证的动作；过时的叙述删除，历史交给 Git。高频追加的现场（发布观察窗口、每日巡检、连续告警排查）在写入新窗口时顺手将已结束的旧窗口合并压缩为精炼摘要，保持单条 bullet ≤ 300 字、现场正文 ≤ 6000 字。
4. 同步 `status`、`owner`、`attention`、`due_at` 与出处；只有 authority 支持时才填写 deadline 或设为 `ended`。休眠按 Memory contract 的条件设置；给休眠现场写入新证据时同时恢复它的状态。外链出处带来新证据时更新 `last_evidence_at`。
5. 归属不确定时不强行挂 `parent`，单独建现场即可，之后再合并。
6. 现场里出现符合提炼规则的长期判断或方法时，另行提炼为经验，不把进度写进经验。
7. 新登记的 record 要么挂到现场 / 经验，要么审阅后标 `history_only: true`（见 Ingest）；health 的"近 30 天未巩固的出处"统计两者都没做的。

## 提炼经验与修正自我模型

1. **Durability**：是否跨任务有价值；一次性细节 no-op。稳定事实还要考虑重建成本，不因外部可查询直接否决。
2. **Authority**：来源是否有权决定该内容；冲突按下方"冲突"处理。
3. **Owner**：先 recall（`--intent knowledge`）已有经验，优先更新；共享 Skill / 仓库已有同一主题时只保存个人增量。
4. **提炼规则**：规律、方法需要至少两个现场支持；被采纳的可复用事实、owner 的明确判断或纠正，一次即可。
5. **归属**：正文分清 owner 的判断、已验证事实与 Agent 归纳；跨雇主仍成立的写 `scope: personal`。
6. **Action**：执行最小 add / update / delete / merge，同步修正过时或重复内容与指向它的链接。

自我模型（`self/`）的来源与候选规则按 Memory contract 的自我模型一节，写入时遵守 `budget_chars`。

## 纠正的归类

owner 纠正 Agent 的做法时（纠正事实或现场状态的按"冲突"与"更新现场"处理），先判断属于哪一类再修，结果记在这次来源的 source record 的 `corrections` 里。目的是分开"记得"和"用上"：只看想起率，看不到想起了却没照做的问题。

| `type` | 判断 | 修法 |
|---|---|---|
| `absent` | Brain 里没有对应的规则或经验 | 按上一节写入 |
| `not_recalled` | 有，但本次 recall 没列出它 | 补 `aliases`、`summary`、`when` 或同义词，并把这次请求加进 `system/checks/recall.yaml` |
| `not_applied` | recall 列出了它、它是常驻读入的页，或本会话读过它，却没照做；列出了但没读时加 `read: false`，读了没做时 `read: true` | 不重复写规则，按下面的阶梯升级 |
| `unknown` | 判断不了，例如事后才看到、又查不到当时的 recall | 只记录 |

- `not_recalled` 与 `not_applied` 必须用 `rule` 写明是哪一页（写法同链接，不带 `.md`），例如 `{type: not_applied, rule: self/engineering, read: true}`；一次对话里有几处纠正就记几条。
- 依据是本会话实际的 recall 输出与读过的文件。事后判断时用 `node scripts/brain-recall.mjs --log --session <会话 ID>` 看当时列出的页与规则页；没有日志可查时记 `unknown`，不猜。
- **没照做的升级**按同一页累计的 `not_applied` 次数（health 的"纠正归类"一节，或 `grep -rl "rule: <页>" sources/`）：
  1. 第一次：改写那条规则，写成"什么情况 → 做什么"，放到页面靠前，删掉"注意""尽量"这类模糊词。只改写法、不改意思；意思要变的按 Memory contract 交 owner 确认。
  2. 第二次：在 `self/core.md` 加一行精简版，让它常驻读入；超出 `budget_chars` 时提给 owner 取舍。
  3. 第三次，或规则本身是机械的（命令、格式、必跑的检查）：改成 lint、测试、脚本或 hook，不再依赖 Agent 记得。
- `read: false` 占多数时，问题在 Bootstrap 的说明或 recall 的输出方式，先改那里，不改规则。

## 冲突

按 `system/contracts/authority.md` 的阶梯自主修正：先查 authority，再按新旧、具体与一手判断，仍判定不了就采用最合理的解读并标明"推断"。修正后在 commit message 写"旧 → 新、依据"。需要 owner 本人判断的，按阶梯第 5 步在现场标注或当场提出。

## Complete

1. 运行 AGENTS Verification（lint、health、diff check）。health 的硬性项因内容变化失败时，先判断原因：Brain 确实多了相关记忆，就按 AGENTS 的例外更新回归用例；是新内容写错或放错单元，就修内容。不得为让测试通过而删改正确的记忆。
2. 按 Write protocol 留下语义化 commit 并 push；Daily 负责聚合人类可读的变化摘要。

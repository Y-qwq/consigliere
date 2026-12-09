# Authority contract

按问题类型选择唯一 owner：

| 问题 | Authority |
|---|---|
| 当前运行行为、易变配置、版本、状态 | 当前 repo、runtime、MCP 或外部权威系统 |
| 已验证、范围明确且重建昂贵的稳定事实 | 直接复用 `notes/` 中有依据的结论；范围变化或出现反证时核验外部 owner |
| 一件事当前做到哪、还差什么 | 外部 authority 是事实 owner；`scenes/` 是最近一次核验后的记忆，必须能看出证据日期与边界 |
| owner 的判断、偏好、决策动机 | owner 的明确表达；`self/` 与 `notes/` 是持久化载体 |
| 跨案例方法 | 已被真实工作支持的 `notes/` |
| 历史来源与 provenance | `sources/` record；有 artifact 时再读取原文 |
| Brain 的自治范围与高危限制 | `AGENTS.md` 的 Ownership |
| 过去讨论过什么 | 各 Agent 的私有 memory，仅用于定位后重新验证 |

## 冲突：默认自主修正

记忆之间、记忆与来源之间的冲突，默认由 Agent 按证据自主修正，不事先询问 owner；修正事后可审计、可回滚。按顺序判断：

1. **查 authority**：能从当前 authority（代码、runtime、Issue tracker / GitHub、原始来源全文）核验的，以核验结果为准，直接修正。
2. **同一 owner 新覆盖旧**：同一个人或同一系统前后说法不同，以更新、更明确的为准；owner 最新的明确表达覆盖更早的表达。
3. **具体覆盖笼统，一手覆盖转述**：针对该对象的说法优先于泛化说法；原话与系统记录优先于转述和 AI 总结；当事方确认优先于仅观察。任何有出处的说法都优先于 Agent 的推断。
4. **仍判定不了时，采用最合理的解读并标明**：在现状里写"推断"、依据与另一种说法，下一步加一条"下次接触相关人或系统时核对"；不阻塞，不提问。
5. **需要 owner 本人判断时不另设流程**：owner 自己的规则或判断前后矛盾、按先后也判断不了时，写明两种说法与暂行做法，在相关现场标 `attention`（值见 `brain.yaml`）或当场提出。需要外部 owner 决定的业务问题只复述 authority，写明待决定人，不替其拍板。

每次自主修正都在 commit message 写明"旧 → 新、依据"；Daily 运行时同时写进当天 changes 的 Updated 段"自主修正"。owner 推翻某次修正时，按 owner 的纠正处理（一次即可提炼），并检查同类修正。

## 边界

外部 source 可证明"发生过什么"，不能自动代写 owner 的判断。巩固的证据门槛见 `system/operations/consolidate.md`。

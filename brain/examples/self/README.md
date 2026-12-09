# 可选自我模型参考样例（`examples/self/`）

这些文件是供初始化（Setup）参考的候选规则，**不会自动生效**（recall 与 lint 只索引 `self/`）。

Setup 引导 Agent 时，按需逐条审阅以下样例，只把你本人明确认可的条款写入自己的 `self/`（并可按自己习惯删改或补充）：

- `core.md`：常驻协作规则（沟通语言、委托结果边界、先修设计、完成前自审、待确认项给例子和推荐）
- `engineering.md`：工程与架构规则（探索宽实现窄、Schema before caller、接口按语义设计、单一定义源、尊重契约 owner、防御先举证、追到实际行为）
- `review.md`：代码审查与定级规则（先看数据流、先验证 finding、按现实后果 × 触发条件定级、高风险 PR 查可观测与快速回滚）
- `delivery.md`：交付与文档规则（Spec = PRD、文档只写当前真相、首推开 draft PR、高风险 PR 附检测与回滚说明）

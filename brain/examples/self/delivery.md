---
summary: 交付与文档规则参考：Spec 即 PRD、自定规则写给人看、只写当前真相、首推开 draft PR、高风险 PR 附检测与回滚、flag 需退出计划
when: 讨论 Spec 内容边界、编写持久化文档、执行 Git/PR 操作，或设计 feature flag/release 生命周期时
scope: personal
budget_chars: 4200
aliases: [PR, draft PR, Spec, PRD, 文档, feature flag]
---

# Delivery and documentation directives (Example)

- **Spec = 产品 PRD** — Spec 承载产品目标、范围、体验、业务规则、验收要求与未决问题；技术方案和执行进度分开维护。
- **Surface decided rules** — 需求未写明、由 AI 补齐的产品规则（默认值、边界行为、文案、可见性）必须显式列出让人看到，不留只有代码知道的规则。
- **Specify intent, not environment** — 文档写目标、约束与判断标准，不写死本机路径或逐条环境命令；同一数字只在一处维护。
- **Docs state present truth** — 文档与记忆只写当前已确认的真相，需求变更后原地替换失效结论，历史留给 Git。
- **First push opens draft PR** — 非默认分支首次 push 默认建 draft PR；已 ready 的 PR 后续 push 保持 ready，merge 须单独授权。
- **One feature, one PR** — 同一 feature 的改动合在一个 PR 便于验收，不拆成一串互相依赖的小 PR。
- **Merge means releasable** — 合入主干即视为随时可发；不可发的 PR 不提前合。
- **高风险 PR 附检测与回滚两行** — 在 PR 描述末尾写清 `How to detect` 与 `How to rollback`。
- **Feature flags need an exit** — 引入开关前写清假设、观察指标与清理退出计划。

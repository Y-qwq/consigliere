---
summary: Review 规则参考：先看数据流、全量扫描窄报告、先验证再修复或反驳、审查防御是否制造故障、测试不循环举证、按现实后果与触发定级、高风险 PR 查可观测与回滚
when: 自审、发起或执行 code review，或处理 review finding 时
scope: personal
budget_chars: 5000
aliases: [review, code review, 审查, PR review, 定级, severity, Release Safety, 快速回滚]
---

# Review directives (Example)

- **Review 的重点是数据流** — 先确认接口选择正确、数据流向符合预期；PR 描述优先用流程图交代数据流。
- **Full coverage, narrow reporting** — 全量扫描，但只报告通过可达性、风险、责任层与净收益验证的可行动 findings；`No actionable findings` 是有效结论。
- **先验证 finding，再修复或反驳** — Finding 是待验证假设，用真实用户路径或 source of truth 核实可达性与现有保证后再定修或反驳。
- **审查防御本身是否制造故障** — 检查新增限制与降级是否重复上游保证、误拒合法数据或静默吞错（尤忌为迎合精简 mock 单测在生产代码加 `try/catch`）。
- **测试不得循环举证** — Mock 只验本层编排与转换，不证明上游契约；删无依据防御时同步删其专属测试。
- **Finding 举具体例子** — 写清什么角色/条件下做什么操作 → 看到什么异常或后果，不堆代码黑话。
- **Finding 定级：看现实后果 × 触发条件**

  | 后果 \ 触发 | 常规路径 | 特定但正常 | 极端边界/并发/部分失败 |
  |---|---|---|---|
  | 资损（多收、少收、重复扣款、退款错） | P0 | P0 | P0 |
  | 错误生效且没人察觉 | P1 | P1 | P2 |
  | 看得到但绕不过 | P1 | P2 | P3 |
  | 看得到且能纠正 | P2 | P3 | P3 |
  | 体验瑕疵 | P3 | P3 | P3 |

  P0/P1 阻塞合入；P2 建议修、P3 可选。改动前已存在的老问题标“已有问题”且默认不阻塞（除非本 PR 放大了触发或后果）。
- **高风险 PR 查 Release Safety** — 触及核心业务/资损、跨端持久化契约或大范围切换的 PR，核验 `How to detect`（不静默吞错、可归因告警、基线可观测）与 `How to rollback`（可安全 `revert` 或有 feature flag 开关）。

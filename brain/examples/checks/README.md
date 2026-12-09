# 评测题库格式样例（合成示例，不自动加载）

本目录提供 `system/checks/recall.yaml` 与 `system/checks/qa-bank.json` 的**虚构格式样例**，帮助你了解个人 Brain 积累一定记忆后如何建立回归评测。

> **注意**：这些样例里的项目名、现场路径与事实均为虚构，不会被 `brain-lint.mjs` 或 `brain-health.mjs` 自动执行。实际使用时，请对照你自己的真实记忆，按相同结构写入 `system/checks/`。

## 两个题库的分工

| 文件 | 测什么 | 何时维护 | 运行方式 |
|---|---|---|---|
| `system/checks/recall.yaml` | **检索命中率**：给规范线索，`brain-recall` 能否把目标页排进前 5、对没有记忆的问题能否正确判为“仅关联” | 每次发现“本该想起却没想起”时追加一条；记忆增删后同步更新 | `npm run -s health`（正例满 10 条、反例满 5 条自动启用硬门槛） |
| `system/checks/qa-bank.json` | **端到端问答准确率**：只靠 Brain 副本（无题库、无 Git 历史）作答的 Agent 能否答对具体事实、多页综合或时间线问题 | 记忆成规模后（例如 30+ 页）抽样建题；跑前先校验引文是否过期 | `node scripts/brain-qa.mjs check` / `sandbox` / `pack` / `record` |

## 使用步骤

1. 初始化新 Brain 时保持 `system/checks/recall.yaml` 为空（`cases: []`），让 `health` 以新实例模式通过。
2. 真实使用几周后，参照 [recall.example.yaml](recall.example.yaml) 把你遇到过的检索漏记、同义词检索与反例逐步追加到 `system/checks/recall.yaml`。
3. 需要评估整体问答效果时，参照 [qa-bank.example.json](qa-bank.example.json) 创建 `system/checks/qa-bank.json`，并按 `system/operations/verify.md` 跑端到端问答评测。

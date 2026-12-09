# Ingest operation

用于登记外部来源；记忆写入转交 Consolidate。

## Static source

写入：

```text
sources/<namespace>/<source-type>/records/<id>.md
sources/<namespace>/<source-type>/artifacts/<id>.md
```

Artifact 保存完整原文，写入后不可修改。Record 保存 title、时间、外部标识、完整性、artifact 路径与最小导航摘要。`completeness` 描述 Agent 实际读到的范围，静态与活来源通用：`complete`（完整读过原文；静态来源同时存了 artifact）、`partial`（读过但有缺口，缺口写在 record 里）、`reference`（只存外部引用，未读正文）、`observed`（只核到元数据）。

审阅后判断不需要进入任何现场或经验的 record（全员会、tech talk、空会、一次性交接，或已经结束、无需接续的工作），在 frontmatter 写 `history_only: true`：它仍可用 `--intent history` 想起，但不再计入 health 的"未巩固"。

粒度：一条 record 对应一个来源里的一件事；同一次对话或会议涉及多件互不相关的事时可以拆成多条，便于各自挂到现场。转述内容在 record 里写明转述人与未见原话。Record 是导航，可以编辑：其中的推断被后来的证据推翻时，改为指向当前记忆，不保留过时推断。

## Live source

`brain.yaml` 的 `live_source_types` 列出的活来源（如 `slack`、`jira`、`linear`、`feishu`、`notion`、`posthog`）只创建 record，保存稳定 ID、`external_ref`、查询信号与必要摘要；正文按需从 authority 实时读取，不复制到 artifact。

## Source discovery

### Slack Daily discovery（若启用）

- 用户身份、只读，覆盖窗口内 owner 发出、被提及或参与的 channel、thread、group DM 与 1:1 DM，完整翻页；有新消息的工作频道读窗口内全文，关键 thread 读完整。
- **排除私密自 DM**：若 `AGENTS.md` 高危限制排除了 owner 的自 DM 频道，按会话正向指定检索，结果里混入时丢弃。
- bot DM 只取与工作相关的大意；record 不复制邮箱、凭据、玩笑或其它无必要的私密原文。
- 聚焦决定、请求、阻塞、owner / deadline / 状态变化与未闭环事项；同一事件跨渠道重复出现时合并为一条事实。

### 会议纪要与逐字稿 Daily discovery（若启用）

- 按 Maintain 窗口发现已结束会议，核对 owner 确为组织者或参与者；Calendar 日程本身不算已发生会议。
- 会议判断需要读取可用的完整逐字稿；AI 总结可帮助定位，不单独证明 owner 的决策。缺少纪要或权限时只记录可核验元数据，并将 retry 信息记入 `state/automations/`，不猜测议题。
- **重试终止**：权限被拒时移出 pending 并在 Deferred 报告一次；逐字稿连续两次无变化或挂起超过 7 天时定稿为 `partial` 移出 pending。

### AI 工具记忆 Daily discovery（可选）

各个 AI CLI 工具可能把经验写进自己的本机记忆目录；Daily 可按增量窗口捞一遍，值得留下的核实后写入 Brain：

- **只读**：不修改、不删除工具自己的记忆文件。
- **窗口**：按 `state/automations/daily-maintenance.json` 的 `toolMemorySweptAt` 增量读取，成功后推进。
- **先筛后核**：每条先用 recall 看 Brain 是否已有；Brain 没有的回到原始出处核实，工具旧总结本身不直接构成 Consolidate 的巩固信号。

### 团队 Brain 只读对齐（可选）

若团队维护有共享团队 brain，并在 `~/.brain/config.json` 配置了 `teamBrains` 只读快照：

- **分工原则**：**换个人接手这件事，需不需要知道？** 需要的（团队进展、团队约定、团队事务决策）归团队 brain，个人 Brain 不重复搬运；只与本人有关的（个人协作偏好、`self/` 规则、个人项目、私聊/1:1）记个人 Brain。
- **绝不直接改团队 brain**：个人 Daily 对团队 brain 快照一律只读；若核实到团队 brain 漏记、写错或协作偏好变更，按 `AGENTS.md` 授权边界转告团队入口或列在运行输出等 owner 确认。

## Completion

1. 选择 `brain.yaml` 中允许的 `namespace`（如 `personal` 或 `work`）
2. 新增 record；静态来源同时新增 artifact
3. 来源属于某件正在进行的事时，按 `system/operations/consolidate.md` 挂到对应现场；包含真实巩固信号时转交 Consolidate
4. 按 AGENTS Verification 检查并提交

Routine ingest 不写经验、自我模型或 change log；没有长期变化是健康结果。Source record 不需要额外索引，recall 直接检索 record。

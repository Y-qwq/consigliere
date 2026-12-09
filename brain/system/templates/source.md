---
id: namespace.source-type.slug
namespace: personal|work
source_type: conversations|documents|clippings|slack|jira|linear|feishu|notion|posthog
title: "Source title"
occurred_at: "YYYY-MM-DD"
captured_at: YYYY-MM-DD
completeness: complete|partial|reference|observed
artifact: sources/<namespace>/<source-type>/artifacts/<id>.md
external_ref: https://...
corrections:                     # 可选：这次来源里 owner 纠正 Agent 做法的归类，见 consolidate.md"纠正的归类"
  - {type: not_applied, rule: self/engineering, read: true}
---

# Source title

保存 provenance、查询信号与最小导航摘要。`artifact` 仅用于本地静态原文；活来源（见 `brain.yaml` 的 `live_source_types`）只写 `external_ref`。

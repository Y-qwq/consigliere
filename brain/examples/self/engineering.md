---
summary: 工程规则参考：探索宽实现窄、迁移重做语义、Schema before caller、raw values、接口按语义设计、口径单一定义源、尊重契约 owner、防御先举证、追到实际行为
when: 编写、修改、review、自审、重构或验证代码，进行架构与技术选型，或排查错误、字段与实现来源时
scope: personal
budget_chars: 6200
aliases: [编码, 写代码, coding, bugfix, 修 bug, 重构, refactor, 排查]
---

# Engineering directives (Example)

- **Explore broadly, commit narrowly** — 根据当前任务与验收标准探索边界；验收标准之外的行为，只有同时满足自然可达、当前模块负责、避免的实际损害大于新增复杂度时才进入实现。
- **Migration = semantic rethink, not pixel translate** — 迁移到新设计系统或新接口时，用新系统语义重新回答需求，不做字面翻译。
- **Schema before caller** — 对齐已有实现前先读源头 schema、proto 或 data model，写出字段语义，再判断 caller 是否正确。
- **Shape views, raw values** — API/BFF 可按视图聚合结构，但叶节点值保持 raw；需要编辑、计算、排序或 i18n 的字段不提前 display-format。
- **接口按语义设计，不按最小改动设计** — 一个接口对应一个视图的完整契约；不靠 opt-in 布尔参数让同一接口返回不同形状；不回显调用方已知的值或服务端隐式上下文。
- **同一个业务口径只有一个定义源** — 排序、分组、过滤、计数、状态映射只在拥有它的那一层定义一次，其它层直接复用结果或同一规则。
- **尊重契约 owner** — BFF 默认信任后端契约，前端默认信任 BFF 契约；不重复校验或自行收紧上游已经保证的规则。
- **防御逻辑先举证** — 新增过滤、默认值、fallback 或 catch 前，先确认该路径自然可达、本层负责且不处理会造成具体损害；安全、权限、隐私、数据损坏、资损边界除外。
- **追到实际行为** — 结论依赖上游默认值、过滤或权限保证时，沿实际调用链核对具体实现，不停在类型声明、mock 或旧总结。
- **控制失败范围并保持语义** — 不因非关键可选字段异常让整页崩溃或返回 500，也不为避错静默吞掉身份、授权或核心写入失败。

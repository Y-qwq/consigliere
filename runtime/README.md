# Consigliere Runtime（Slack + Multica）

本目录是个人幕僚助理的运行时实现：以本机运行的 Slack Socket Mode Bridge + SQLite 账本连接 Multica 智能体。

## 目录结构

- [SPEC.md](SPEC.md)：产品定位、四档分流、安全红线与控制面体验规范
- [slack/ingress/LEDGER.md](slack/ingress/LEDGER.md)：账本状态机、`bridge.mjs` / `item-cli.mjs` / `slack-cli.mjs` / `guard-cli.mjs` 契约
- [slack/ingress/payload/](slack/ingress/payload/)：可安装至本机运行目录的全部 `.mjs` 脚本（Node 24+，零外部 npm 依赖，使用内置 `node:sqlite`）
- [slack/ingress/tests/](slack/ingress/tests/)：全隔离离线测试套件（145 项）
- [multica/](multica/)：通用 Multica Skill 模板、主脑与三类子 Worker 指令模板及 Guard 说明
- [templates/](templates/)：本机 `config.json` 与 `.env` 占位符模板
- [tools/](tools/)：`secret_scan.py`（凭据扫描）与 `test_offline.py`（隔离离线验证）

## 离线验证

在 `consigliere` 模板仓库根目录执行：

```bash
python3 runtime/tools/test_offline.py
```

在复制到私有运行时仓库根目录后执行：

```bash
python3 tools/test_offline.py
```

所有测试均在临时目录中使用合成 fixture 运行，不访问真实 Slack 或 Multica，也不写入 `$HOME`。

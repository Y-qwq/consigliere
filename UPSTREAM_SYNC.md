# 上游同步指南（实例 ↔ Consigliere）

`consigliere` 只维护通用机制（`brain/scripts/`、`brain/system/`、`runtime/slack/ingress/`、`runtime/multica/skills/assistant/`），个人数据与配置永远留在各人私有实例（`brain.yaml`、`self/`、`scenes/`、`notes/`、`sources/`、`config.json`、`personal` skill）。

## 1. 维护者：把私有实例的通用改进同步回 `consigliere`

在 `consigliere` 根目录运行 [tools/sync_upstream.py](tools/sync_upstream.py)（先 `--dry-run` 预看差异）：

```bash
python3 tools/sync_upstream.py \
  --brain ~/Brain \
  --runtime ~/Repos/my-runtime \
  --replace "<!-- guard: 只由 <YourName> 改 -->=<!-- guard: 只由 {{owner}} 改 -->" \
  --replace "<github-owner>/<private-repo>=example-owner/consigliere-instance" \
  --replace "<YourName>=Owner" \
  --replace "<YourCompany>=ExampleOrg" \
  --dry-run
```

去掉 `--dry-run` 写入后，脚本会自动运行 `python3 tools/test_all.py`：
1. `tools/leak_scan.py` 全仓防泄漏扫描（拦截密钥、真实 ID、本机路径与敏感词）；
2. `brain/` 单元测试 + `brain-lint` + 空实例 `health`；
3. `runtime/` 隔离离线测试 + 语法检查。

全绿后再 `git diff` 人工复核一遍即可提交推送。

## 2. 使用者：从 `consigliere` 拉取上游改进到自己的私有实例

- **Brain 机制升级**：将 `consigliere/brain/scripts/*.mjs` 复制覆盖到你私有 `~/Brain/scripts/`（不会碰你的 `brain.yaml`、`self/`、`scenes/`、`notes/`、`sources/`），运行 `npm test && node scripts/brain-lint.mjs && npm run -s health` 后提交。
- **Runtime 升级**：将 `consigliere/runtime/slack/ingress/payload/*.mjs` 与 `tests/*.mjs` 复制到你的私有运行时仓库，跑 `python3 tools/test_offline.py` 后提交推送，再经你确认后安装到本机运行目录并重启 Bridge。
- **通用 Skill 升级**：将 `consigliere/runtime/multica/skills/assistant/SKILL.md` 合入你私有仓库后，走 `guard-cli.mjs sync` 同步到线上（若触及受保护段会自动向 Bot DM 发 diff 审批卡）。

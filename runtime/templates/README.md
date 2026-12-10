# 本地配置占位模板

本目录仅保存不含真实凭据的配置结构模板，用于说明 Mac 本地 `~/.consigliere/slack-bridge/` 所需字段。请勿将填充真实值后的文件提交到仓库。

- `slack-bridge.config.json.example`：`config.json` 结构示例，涵盖 `owner`、`ledger`、`multica`、`routines`、`guard.targets` 与 `pausedChannels`。各字段语义见 [slack/ingress/LEDGER.md](../slack/ingress/LEDGER.md)。
- `slack-bridge.env.example`：Slack Socket Mode 与 API 所需环境变量 / `secrets.json` 键名示例（`SLACK_APP_TOKEN`、`SLACK_USER_TOKEN`、`SLACK_BOT_TOKEN`）。
- `slack-app-manifest.json`：按实际调用裁剪好的最小权限 Slack App Manifest，替换 `{{OWNER}}` / `{{ASSISTANT}}` 后即可在 Slack 后台导入。
- `bridge.launchagent.plist.example`：macOS `launchd` 常驻运行 `bridge.mjs` 的 LaunchAgent 模板（替换 `/Users/user` 和 Node 路径后安装到 `~/Library/LaunchAgents/`，永不提交到仓库）。

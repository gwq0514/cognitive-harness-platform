# Claude 适配器

Claude Desktop 与 Claude Code 直接复用平台中立的 stdio MCP Server：

`adapters/teleagent-mcp/dist/index.js`

目录名保留是为了兼容现有部署；该 Server 的工具、SDK、数据库和权限边界都不属于 TeleAgent。Claude 与 ChatGPT、TeleAgent、DSH 使用同一套 `LIVE_MEMORY_PROTOCOL`。

## 共享数据边界

- 数据库：`~/.local/share/cognitive-harness/cognitive-memory.sqlite`
- 用户：`local:gwen`
- 命名空间：`personal`
- Claude 实时消息导入：`sourceAgent: "claude"`
- 外部 Agent 可以读取、提出候选、更新或降权；不能物理删除正式记忆。

## Claude Code

使用 user scope 注册，确保在不同工程目录启动 Claude Code 时都能使用：

```bash
claude mcp add-json --scope user cognitive-memory '{
  "type": "stdio",
  "command": "/opt/homebrew/bin/node",
  "args": ["/Users/gwen/Desktop/vibe coding 项目/cognitive-harness-platform/adapters/teleagent-mcp/dist/index.js"],
  "env": {
    "COGNITIVE_USER_ID": "local:gwen",
    "COGNITIVE_NAMESPACE": "personal",
    "COGNITIVE_MEMORY_PATH": "/Users/gwen/.local/share/cognitive-harness/cognitive-memory.sqlite"
  }
}'
```

## Claude Desktop

本机 Local MCP 配置使用相同的 command、args 与 env。变更后需要完全退出并重新打开 Claude Desktop，才能重载本地 MCP Server。

## 对话协议

1. 每条真实用户消息先调用 `cognitive_context`；这只做动态路由，不代表回答必须个性化。
2. 仅使用返回的相关认知与 `learnedPolicies`，不维护硬编码主题清单。
3. 出现值得长期保留的新信息时，以 `sourceAgent: "claude"` 导入真实消息，再用返回的真实 `eventId` 调用 `cognitive_propose`。
4. 没有新认知时不写入；候选需在本机管理页审核。

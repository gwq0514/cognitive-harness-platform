# ChatGPT 适配器

当前已实现“历史导出初始化”适配器：

- 解析 ChatGPT 官方数据导出中的 `conversations.json`。
- 支持大型导出中的编号分片 JSON。
- 对有分支的会话只导入 `current_node` 所在的当前分支。
- 绑定 `userId + namespace`，经过共享 SDK 生成可审核候选。

本地管理台可直接上传官方 ZIP 或 JSON。

## 当前边界

历史导入与实时工具是两条独立接入路径。支持本地 MCP 的 ChatGPT 桌面版本可复用整合工程的 stdio 服务：

- 命令：Node.js 22.13 或以上的 node 可执行文件。
- 参数：本工程的 adapters/teleagent-mcp/dist/index.js（绝对路径）。
- 用户：local:gwen；命名空间：personal；数据库沿用默认固定路径。

该服务虽位于 teleagent-mcp 目录，工具是平台中立的。ChatGPT 导入本轮消息时 sourceAgent 使用 chatgpt。
工作流：cognitive_context → cognitive_import_history → cognitive_propose → 用户审核；
已确认记忆可通过 cognitive_update_memory 更新并保留版本。
首次导入返回的候选包含 eventId；事件 ID 规则为 sourceAgent:conversationId:messageId。
新推断必须使用用户证据，以自然语言描述用户；不可把助手猜测作为事实。

本地 MCP 支持情况取决于桌面版本、聊天模式及账号设置。工具调用由客户端模型触发；
本工程尚未验证 ChatGPT 每轮强制调用，也不监听或抓取其所有聊天记录。
官方说明：https://learn.chatgpt.com/docs/extend/mcp

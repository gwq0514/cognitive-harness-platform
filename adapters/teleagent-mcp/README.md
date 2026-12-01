# TeleAgent MCP adapter

这个 stdio MCP Server 只调用平台共享 SDK 和 SQLite 存储，不再维护独立 JSON 记忆库。

## 运行

Node.js 需要 22.13 或更高版本。在工程根目录完成 `npm install` 与 `npm run build` 后：

```bash
COGNITIVE_USER_ID="gwen" \
COGNITIVE_NAMESPACE="personal" \
COGNITIVE_MEMORY_PATH="$HOME/.local/share/cognitive-harness/cognitive-memory.sqlite" \
node adapters/teleagent-mcp/dist/index.js
```

- `COGNITIVE_USER_ID` 默认为本机用户名形成的 `local:<username>`。
- `COGNITIVE_NAMESPACE` 默认为 `personal`。
- `COGNITIVE_MEMORY_PATH` 默认为 `~/.local/share/cognitive-harness/cognitive-memory.sqlite`。

用户与命名空间在进程启动时绑定，不出现在 MCP 工具参数里，防止 Agent 通过修改参数访问其他用户的记忆。

## 已提供的工具

- 历史对话导入，仅用户消息会形成待审核候选。
- 候选列表、接受与拒绝。
- 记忆检索及一跳关联扩展。
- Markdown 或 system prompt 格式的认知摘要。
- 记忆更新、关联、降权和版本查询；不提供物理删除和批次回滚。
- cognitive_context：由核心层按当前消息语义返回相关认知与 learnedPolicies；调用策略来自历史对话归纳的 protocol/pragmatic 记忆，不在 TeleAgent 适配器写死。
- cognitive_propose：提交基于已导入对话证据的自然语言认知，去重后进入管理台待审核。

服务初始化会返回统一工作流指令。客户端需在回答前调用 context，在出现长期新信息时导入真实消息并 propose；不能保证客户端每一轮都会调用工具。既有记忆修改继续使用 update，保留版本。

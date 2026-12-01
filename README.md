# Cognitive Harness Platform

跨 Agent、跨模型的本地用户认知记忆平台。

这个目录是新的整合主线。现有 `认知 harness`、`cognitive-memory-hub` 与 TeleAgent 已部署 skill 均保持不动，直到新平台完成迁移验证。

当前已进入基础能力实现阶段。已完成：

- 跨平台会话事件协议与三轴记忆数据类型；
- 按 `userId + namespace` 隔离的 SQLite 基础存储；
- 历史记录规范化、角色过滤和幂等导入；
- “完整对话证据 → 模型综合理解 → 自然语言认知候选 → 人工确认后的结构化记忆”闭环；
- 来源证据追溯与按导入批次回滚；
- 按关键词、类型、生活域、scope、动态属性和置信度检索记忆；
- 生成有长度边界的认知摘要与 system prompt 注入文本；
- 记忆间一跳关联扩展；
- 记忆编辑、版本记录、降级和彻底遗忘；
- TeleAgent stdio MCP 适配器，与其他适配器共享同一 SDK 和数据库；
- Claude Desktop / Claude Code stdio MCP 适配与 `claude` 来源追溯，共享同一 SDK 和数据库；
- DSH / DeepSeek Harness Cordis 适配器，自动过滤非真人消息并注入认知摘要；
- ChatGPT 官方导出与 TeleAgent JSON/JSONL/ZIP 历史解析器；
- 可操作的本地管理台：记忆初始化、候选审核、记忆查看/遗忘与配置；
- OpenAI Responses API 及 OpenAI 兼容 Chat Completions 认知分析器，API Key 仅驻留当前运行进程；
- 独立后台初始化工作进程，前端刷新或管理台退出不会中断分析；
- SQLite 持久化初始化历史、分批进度、心跳时间、模型信息、产出数量与失败原因；
- 自动化测试、MCP 真实连接和 Claude / TeleAgent / DSH 同库互通验证。
- 基于 `BAAI/bge-small-zh-v1.5` 的本地 512 维语义路由，按内容与适用情境建立多向量索引；不再用短语窗口决定是否读取记忆；
- 固定 ONNX 转换版本与 SHA-256，模型文件和记忆向量均在本机，路由过程不消耗聊天模型 Token。

启动管理台：

```bash
npm install
npm run build
npm run ui
```

然后打开 `http://127.0.0.1:4317`。

## 本地语义模型

- 原始模型：`BAAI/bge-small-zh-v1.5`（MIT）；Node 运行时使用固定 revision 的 `Xenova/bge-small-zh-v1.5` ONNX q8 转换。
- 默认目录：`~/.local/share/cognitive-harness/models/local/Xenova/bge-small-zh-v1.5/`；首次缺失时可联网下载，下载后推理完全离线。
- 设置 `COGNITIVE_MODEL_LOCAL_ONLY=1` 可禁止任何远程模型请求；`COGNITIVE_MODEL_DIR` 可更换模型根目录。
- `npm run model:smoke` 会实际运行一次语义对照测试；管理台“配置”页显示模型是否完整安装及本地路径。

架构与迁移依据：

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- [`docs/MIGRATION-INVENTORY.md`](docs/MIGRATION-INVENTORY.md)

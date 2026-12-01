# 本地管理台

只绑定 `127.0.0.1`，提供历史导入、候选审核、记忆查看与配置页面。

```bash
npm run build
npm run ui
```

然后打开 `http://127.0.0.1:4317`。

支持 ChatGPT 官方导出 ZIP/`conversations.json`，以及 TeleAgent JSON、JSONL/NDJSON、会话数组或会话事件 ZIP。

历史对话会先作为证据存入本地，再由配置的 OpenAI Responses API 或 OpenAI 兼容模型综合上下文，生成自然语言用户认知。使用云端 Base URL 时，对话内容会发送给该模型服务；指向本地模型服务则可全本地处理。原始消息不会出现在审核页。API Key 只保存在 Gateway/工作进程的运行时内存中，不写入 `settings.json` 或 SQLite。

开始分析后，Gateway 会启动独立工作进程，并把初始化任务、分批进度和结果持久化到 SQLite。前端只读取状态；刷新、关闭页面，甚至 Gateway 退出都不会终止已启动的工作进程。管理台会长期显示初始化来源、会话/消息数、模型、进度、产出和错误。

服务不提供 CORS，并检查 Host 与 Origin。当前不允许远程绑定。

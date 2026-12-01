# DSH / DeepSeek Harness adapter

这是 Cordis 插件适配器。它调用整合平台的共享 SDK 与 SQLite，不再创建独立内存或 JSON 记忆库。

## 已接入的 DSH 生命周期

- 监听 `session/event`。
- 只接收 `user/message` 且 `source.kind === "user"` 的真实用户输入。
- 模型回复、工具结果、系统内容和插件注入不会生成记忆候选。
- 每次组装 system prompt 时动态读取最新认知摘要。
- 注册搜索、候选审核、记忆更新与遗忘工具。

## 运行配置

与 TeleAgent 适配器共用三个环境变量：

- `COGNITIVE_USER_ID`：默认 `local:<本机用户名>`。
- `COGNITIVE_NAMESPACE`：默认 `personal`。
- `COGNITIVE_MEMORY_PATH`：默认 `~/.local/share/cognitive-harness/cognitive-memory.sqlite`。

DSH profile 中加载包：

```yaml
- id: cognitive-memory-platform
  name: '@cognitive-harness/dsh'
```

当 TeleAgent 与 DSH 使用相同的三项配置时，它们会读写同一个用户记忆空间。

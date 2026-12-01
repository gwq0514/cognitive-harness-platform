# 架构决议：统一认知记忆平台

状态：已确认；基础存储、历史导入闭环、Claude/TeleAgent MCP 与 DSH Cordis 适配器已实现

## 目标

让 ChatGPT、Claude、TeleAgent、DeepSeek Harness（DSH）及未来可接入的 Agent/模型读取并更新同一位用户的本地认知记忆；平台本身不从属于任一 Agent 运行时。

## 已定原则

1. **唯一领域核心**：认知模型、记忆生命周期、摘要、检索与导入规则只实现一次，不依赖 Cordis、MCP 或 HTTP。
2. **唯一正式存储**：SQLite 是正式本地库；JSON 仅作为导入、导出、备份与人工审阅格式。
3. **平台以适配器接入**：Claude/TeleAgent MCP、DSH、HTTP 网关及 ChatGPT 接入均为适配器，不拥有独立记忆逻辑或独立数据库。
4. **以用户为边界**：所有数据必须带 `userId`，并以 `namespace` 区隔工作区/账号/环境；禁止把多人的数据写进同一默认库。
5. **可追溯且可撤销**：每条记忆保留来源、导入批次、证据和版本；导入先生成候选，再由规则或用户确认晋升。
6. **本地优先与默认安全**：服务默认仅绑定 loopback；远程模式必须显式开启并配置鉴权，不允许“未配置 token 即跳过鉴权”。
7. **语义路由不依赖聊天模型**：每轮只在本机运行固定版本的小型 embedding 模型；路由不维护话题短语清单，也不把用户消息发往模型托管方。

## 目标工程布局

```text
cognitive-harness-platform/
├── packages/
│   ├── core/                 # 领域类型、生命周期、服务接口（无平台依赖）
│   ├── storage-sqlite/       # SQLite schema、事务、迁移、备份
│   ├── import/               # 历史会话标准化、筛选、候选与去重
│   └── sdk/                  # 供所有适配器调用的稳定 API
├── adapters/
│   ├── dsh/                  # Cordis/DSH 插件
│   ├── teleagent-mcp/        # 平台中立的本地 stdio MCP server（供 TeleAgent/Claude 等复用）
│   └── chatgpt/              # 仅在目标环境支持的情况下实现
├── apps/
│   ├── gateway/              # 可选的 localhost HTTP API
│   └── cli/                  # 初始化、导入、审阅、导出、迁移
├── docs/
└── tests/
```

## 分层职责

| 层 | 负责 | 禁止负责 |
|---|---|---|
| `core` | 记忆模型、候选/确认状态、摘要策略、召回排序、冲突与衰减策略接口 | 文件、SQLite、MCP、Cordis、HTTP |
| `storage-sqlite` | 用户/命名空间隔离、持久化、事务、版本与来源记录 | 平台专用提示词、LLM 分类 |
| `import` | 解析器输出的标准化、角色过滤、批次、候选提炼、去重与审阅任务 | 直接把原始会话当最终记忆 |
| `sdk` | 面向适配器的稳定应用服务 | 任何 Agent 的运行时事件 |
| `adapters/*` | 将各运行时事件和工具调用映射到 SDK | 独立存储、独立分类规则 |

## 统一会话事件协议

历史导入与实时写入使用同一事件结构。`role`、`userId`、`namespace` 是必填字段。

```ts
type ConversationEvent = {
  eventId: string
  userId: string
  namespace: string
  sourceAgent: 'teleagent' | 'dsh' | 'chatgpt' | 'claude' | 'other'
  conversationId: string
  messageId: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  timestamp: string // ISO 8601，保留原始发生时间
  content: string
  importBatchId?: string
  provenance: { format: string; sourceRef?: string }
}
```

默认规则：`user` 与 `assistant` 消息均作为完整上下文证据保存，但只有模型基于至少一条 `user` 证据提炼出的自然语言认知，才会进入人工审核候选。任何原始消息都不得直接成为冷启动记忆；工具与系统消息默认排除。

## 冷启动导入流程

```text
平台历史记录 → 平台解析器 → ConversationEvent 证据层
→ 角色/隐私/重复过滤 → 模型跨轮综合理解
→ 自然语言认知候选 + 多事件证据链接 → 用户审阅
→ SQLite 记忆与认知摘要
```

导入是幂等的：同一 `sourceAgent + conversationId + messageId + content hash` 再次导入不得产生重复记忆。每个批次可撤销，撤销只影响该批次生成且未被后续独立证据确认的候选/记忆。

认知分析作为独立 Node.js 工作进程运行，不依赖浏览器连接或 Gateway 请求生命周期。`initialization_runs` 持久化来源批次、模型配置摘要、进度、工作进程 ID、产出和错误。每个模型请求有 180 秒超时上限；进程异常退出后，Gateway 会将运行中任务标记为可重试的“已中断”。

## 存储决议

- 正式路径由 CLI 初始化时创建，例如 `~/.local/share/cognitive-harness-platform/memory.sqlite`；允许用户显式指定。
- SQLite 不保存明文 API 密钥；密钥由宿主运行时或系统钥匙串管理。
- 提供 JSON 导出、JSON 备份和现有 JSON 记忆迁移，但不再让每个适配器自行维护 JSON 真相源。
- 数据表至少覆盖：`users`、`namespaces`、`conversation_events`、`memories`、`memory_versions`、`memory_associations`、`import_batches`、`memory_evidence`。

记忆路由使用 `BAAI/bge-small-zh-v1.5` 的 512 维语义表示。每条记忆的自然语言内容与 `scope` 分别编码成多个向量，写入 `memory_embedding_chunks`；原始证据不直接作为路由向量，避免一个导入批次中的宽泛证据污染多条记忆。查询先选出语义最集中的单个生活域，默认只读取该域；只有已审核联想和足够高的路由置信度才允许跨域扩展一跳。

## 适配器决议

- **DSH**：保留现有模式感知和 system prompt 注入思路，但改为调用 SDK；Cordis 仅管理 DSH 侧生命周期。
- **TeleAgent**：保留 stdio MCP 形态；工具改为调用 SDK，不再直写 JSON。
- **Claude**：Claude Desktop 与 Claude Code 复用平台中立的 stdio MCP；实时消息导入使用 `sourceAgent: claude`，与其他端共享同一 owner-bound SQLite。
- **Gateway**：只作为可选 localhost API，供不支持 stdio MCP 的运行时使用；必须鉴权。
- **ChatGPT**：已实现官方数据导出解析与本地初始化。ChatGPT 不能直接连接本机 stdio MCP；实时读写使用远程 MCP 或 Secure MCP Tunnel，必须先确定认证、用户契约与隐私边界。

## 非目标（第一轮）

- 不把原始聊天记录自动提升为高置信度人格结论。
- 不在未确认平台能力前承诺 ChatGPT 历史记录的自动抓取。
- 不迁移或删除旧工程的数据；先实现可重复、可回滚的迁移。

## 第一版验收门槛

1. 同一用户从 Claude、TeleAgent 和 DSH 写入后，能从同一 SQLite 库检索到记忆。
2. 不同 `userId` 或 `namespace` 的记忆无法互相检索。
3. 导入包含 assistant/tool 消息的对话时，审核页只显示模型综合生成的用户认知，不显示原话；每条认知至少引用一条 user 证据。
4. 同一导入批次重复执行不会增加事件或记忆。
5. 用户能查看导入候选的来源、拒绝候选并撤销整个导入批次。

当前自动化验证已覆盖以上五项，包括使用两个独立 SQLite 连接验证 TeleAgent 写入后 DSH 可召回，以及 DSH 写入后 TeleAgent 可召回。真实宿主 profile 的部署验证不在自动化测试内。

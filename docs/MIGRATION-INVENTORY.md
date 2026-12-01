# 迁移盘点与取舍

状态：第一轮代码盘点完成；不对旧工程做修改。

## 来源 A：`认知 harness`

| 组件 | 处置 | 原因 |
|---|---|---|
| `packages/cognitive-harness/core` | 迁入候选 | 已有七类记忆、生活域、抽象深度、关联等领域类型；需清除 DSH 假设并补齐用户/命名空间。 |
| `plugin-memory-engine` | 拆分迁入候选 | `store`、`summary`、`recall`、`ingest` 有可复用算法；目前 JSON 存储和平台逻辑耦合，需拆开。 |
| `plugin-mode-sense` | 保留为 DSH 适配器候选 | 这是 DSH 会话运行时能力，不应成为跨平台 core。 |
| `bundle` | 保留为 DSH 适配器候选 | 当前只加载 memory-engine、mode-sense 两个插件。 |
| `plugin-persona`、`plugin-consolidation`、`plugin-intent-restore` | 不迁移代码 | 当前目录没有源文件；仅按 PRD 作为未来需求。 |
| 自动化测试 | 迁入并重写 | 测试设计有价值，但当前根项目缺失 `tsx`，不可作为当前可复现验收依据。 |

## 来源 B：`认知 harness/cognitive-harness-mcp`

| 组件 | 处置 | 原因 |
|---|---|---|
| MCP server 入口、工具 schema、registry | 迁入 TeleAgent MCP 适配器候选 | MCP 是适合 TeleAgent 的协议边界。 |
| `MemoryService` | 拆分迁入候选 | 可保留工具层 API 设计；必须改为调用 SDK，不可再管理独立 JSON 库。 |
| `src/core/*` | 不直接迁入 | 与来源 A 的 core 重复，已产生分叉。 |
| `cognitive_ingest` 批量摄取 | 重写后迁入 | 有批量导入雏形，但没有 `role`、`userId`、`namespace`，不能安全导入原始完整对话。 |
| `dist/` 和 TeleAgent skill 副本 | 不迁入 | 均是构建/部署产物；新工程建立单一发布流程。 |

注意：此 MCP 项目存在未提交的源码和构建产物改动，迁移时必须以明确提交或快照为输入，不能默默覆盖。

## 来源 C：`cognitive-memory-hub`

| 组件 | 处置 | 原因 |
|---|---|---|
| SQLite schema/存储方向 | 作为设计参考 | 其“统一数据库 + 网关”的方向正确。 |
| `gateway/src/store.js` | 重写 | 当前数据模型与来源 A/B 不一致，且不能运行于当前 Node ABI。 |
| HTTP API 路由 | 作为 Gateway 参考 | 路由覆盖较全，但默认可跳过鉴权、CORS 宽松，不可直接沿用。 |
| TeleAgent remote adapter | 作为远程适配器参考 | 只支持 TeleAgent，且与本地 MCP 版本重复。 |
| config 中的 DSH/ChatGPT 开关 | 不迁入 | 只有配置声明，没有对应适配器实现。 |

## 已识别的必须修复项

1. 增加 `userId` 与 `namespace`，解决多人/多环境串库。
2. 增加 `role`，禁止将 assistant/tool/system 内容误写为用户记忆。
3. SQLite 使用受支持的 Node LTS 版本与可重复安装的原生依赖构建流程。
4. gateway 默认强制认证；远程绑定和跨域访问必须显式配置。
5. 增加导入批次、内容哈希、来源证据和回滚语义。
6. 建立 core、SQLite、import、MCP、DSH 各层的可复现测试。

## 迁移顺序

1. ✅ 创建 monorepo 骨架及统一类型（不迁移功能）。
2. ✅ 实现 SQLite 基础存储和用户隔离。
3. ✅ 实现会话事件协议、导入批次、安全候选管线、人工确认与批次回滚。
4. 🟡 迁入摘要/检索等纯领域逻辑并补测（确定性检索、摘要最小版、记忆版本与遗忘、一跳关联扩展已完成；语义检索与自动关联提取待开发）。
5. 🟡 接入 TeleAgent MCP。
6. 🟡 接入 DSH（Cordis 服务、真实用户事件过滤、摘要和工具已实现；待在真实 DSH profile 中部署验证）。
7. 🟡 ChatGPT 官方导出解析、用户绑定导入与本地页面已实现；实时连接需要远程 MCP 或 Secure MCP Tunnel，待认证和暴露边界确定后实施。
8. 🟡 本地管理台已实现历史导入、候选审核、记忆查看/遗忘与基础配置；记忆编辑及导入批次管理页待完善。

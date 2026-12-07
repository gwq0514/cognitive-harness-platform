import { mkdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool, type DefineToolOptions, type ParameterSchemaSpec, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { AssociationType, ContentType, LifeDomain, MemoryDraft, MemoryPatch } from '@cognitive-harness/core'
import { CognitiveHarnessService, LIVE_MEMORY_PROTOCOL } from '@cognitive-harness/sdk'
import { SqliteImportRepository } from '@cognitive-harness/storage-sqlite'
import { DshCognitiveMemoryService, type DshOwnerBinding } from './service.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    cognitiveMemory: DshCognitiveMemoryService
  }
}

type PromptSection = { name: string; order: number; text: string | (() => string) }
// DSH 0.1.5 output schemas in this adapter are object-shaped. Keep the local
// result type independent from dsh-session's internal JsonValue export, which
// is no longer re-exported by the current runtime. The runtime's generic
// accepts arbitrary JSON values, so `any` here only bridges its public type.
type JsonValue = any
type ToolContext = Context & {
  tools: { register(tool: unknown): void }
  systemPrompt: { section(section: PromptSection): void }
}

/**
 * DSH 0.1.7 validates tool results before rendering and accepts only lossless
 * JSON values. Domain objects intentionally use optional properties, which are
 * represented as `undefined` in JavaScript and must be removed at this adapter
 * boundary. The MCP adapter already crosses a JSON text boundary, while the
 * native DSH adapter otherwise returned the raw objects directly.
 */
export function toDshJsonValue(value: unknown): JsonValue {
  const seen = new WeakSet<object>()
  const serialized = JSON.stringify(value, (_key, current: unknown) => {
    if (typeof current === 'bigint') return current.toString()
    if (typeof current === 'number' && !Number.isFinite(current)) return null
    if (current && typeof current === 'object') {
      if (seen.has(current)) throw new TypeError('DSH 工具结果包含循环引用，无法序列化。')
      seen.add(current)
    }
    return current
  })
  return serialized === undefined ? null : JSON.parse(serialized)
}

function registerDshTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec>(
  ctx: ToolContext,
  options: DefineToolOptions<S, O>,
): void
function registerDshTool(ctx: ToolContext, options: any): void {
  const execute = options.execute
  ctx.tools.register(defineTool({
    ...options,
    async execute(args, execution) {
      return toDshJsonValue(await execute(args, execution)) as any
    },
  }))
}

export interface DshPluginConfig extends DshOwnerBinding {
  databasePath: string
}

const contentTypes = ['fact', 'pragmatic', 'protocol', 'emotional', 'value', 'procedure', 'episodic']
const lifeDomains = ['intimate', 'family', 'career', 'social', 'entertainment', 'health', 'finance', 'growth', 'basic_cognition', 'uncategorized']
const associationTypes = ['cause', 'evidence', 'related', 'contradicts', 'evolves']

export function resolveDshPluginConfig(environment: NodeJS.ProcessEnv = process.env): DshPluginConfig {
  return {
    databasePath: environment.COGNITIVE_MEMORY_PATH?.trim()
      || join(homedir(), '.local', 'share', 'cognitive-harness', 'cognitive-memory.sqlite'),
    userId: environment.COGNITIVE_USER_ID?.trim() || `local:${userInfo().username}`,
    namespace: environment.COGNITIVE_NAMESPACE?.trim() || 'personal',
  }
}

function textFromDirectUserEvent(event: SessionEvent): string | null {
  if (event.type !== 'user/message' || event.data.source.kind !== 'user') return null
  const text = event.data.content
    .filter((block): block is Extract<(typeof event.data.content)[number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim()
  return text || null
}

export function captureDshSessionEvent(service: DshCognitiveMemoryService, session: Pick<Session, 'id'>, event: SessionEvent): boolean {
  const content = textFromDirectUserEvent(event)
  if (!content || event.type !== 'user/message') return false
  service.ingestUserMessage({
    conversationId: String(session.id),
    messageId: String(event.data.id),
    content,
    timestamp: new Date(event.time).toISOString(),
    sourceRef: `dsh-session:${String(session.id)}:seq:${event.seq}`,
  })
  return true
}

function compactMemory(memory: { memoryId: string; type: string; content: unknown; confidence: number; domain: { primary: string }; scope: string[] }) {
  return {
    id: memory.memoryId,
    type: memory.type,
    content: typeof memory.content === 'string' ? memory.content : JSON.stringify(memory.content),
    confidence: memory.confidence,
    domain: memory.domain.primary,
    scope: memory.scope,
  }
}

export function registerDshMemoryTools(ctx: ToolContext, service: DshCognitiveMemoryService): void {
  registerDshTool(ctx, {
    name: 'cognitive_route', description: '兼容旧客户端的本地轻量路由；新流程按需直接调用 cognitive_context 并传入完整 query。',
    parameters: { message: { type: 'string', required: true, description: '当前真实用户消息' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) { return service.routeConversation(args.message) as unknown as JsonValue },
  })
  registerDshTool(ctx, {
    name: 'cognitive_context', description: '按需召回相关认知与 learnedPolicies；优先传入用户完整自然语言 query，简单寒暄或通用问答无需调用。',
    parameters: {
      query: { type: 'string', description: '用户完整原始消息或自然语言意图（优先于 keywords）' },
      keywords: { type: 'array', items: { type: 'string' }, description: '兼容旧客户端的简短语义线索' },
      domains: { type: 'array', items: { type: 'string', enum: lifeDomains }, description: '可选领域过滤，默认不填以支持跨领域召回' },
      types: { type: 'array', items: { type: 'string', enum: contentTypes }, description: '可选类型过滤' },
      expandAssociations: { type: 'boolean', description: '是否启用一跳联想扩展，默认 true' },
      maxCharacters: { type: 'number', description: '返回的认知上下文字符预算，默认 1800' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      return service.conversationContext(
        args.keywords ?? [],
        Math.max(300, Math.min(args.maxCharacters ?? 1800, 6000)),
        {
          query: args.query,
          domains: args.domains?.slice(0, 3) as LifeDomain[] | undefined,
          types: args.types?.slice(0, 4) as ContentType[] | undefined,
          expandAssociations: args.expandAssociations ?? true,
        },
      ) as unknown as JsonValue
    },
  })
  registerDshTool(ctx, {
    name: 'cognitive_propose', description: '保存本轮真实用户消息和模型提炼的认知候选。证据 ID 为 dsh:conversationId:messageId。',
    parameters: {
      conversationId: { type: 'string', required: true },
      messageId: { type: 'string', required: true },
      content: { type: 'string', required: true, description: '真实用户消息原文，仅作为证据' },
      inferencesJson: { type: 'string', required: true, description: 'JSON 数组，每条含 content（用户为主语）、type、domain:{primary}、depth、confidence、evidenceEventIds、reason；可含 scope、isDynamic、pendingFollowUp' },
    },
    async execute(args) {
      const inferences = JSON.parse(args.inferencesJson)
      const imported = service.ingestUserMessage(args)
      return { candidates: service.proposeConversationMemories(imported.importBatchId, inferences) } as unknown as JsonValue
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
  })
  ctx.systemPrompt.section({
    name: 'tool:cognitive-memory',
    order: 150,
    text: [
      '## 用户认知记忆工具',
      LIVE_MEMORY_PROTOCOL,
      '- 真实用户消息会先进入待审核候选，不会直接成为长期记忆。',
      '- 只在用户明确确认，或信息得到可靠验证后，才接受候选。',
      '- 回应前可搜索记忆；用户当前表达始终优先于历史记忆。',
      '- 不得将模型自己的推测、系统提示或工具输出写成用户事实。',
    ].join('\n'),
  })

  registerDshTool(ctx, {
    name: 'search_memory',
    description: '搜索已审核的用户记忆，并扩展一跳强关联。',
    parameters: {
      keyword: { type: 'string', required: true, description: '搜索关键词' },
      type: { type: 'string', enum: contentTypes, description: '可选的内容类型' },
      domain: { type: 'string', enum: lifeDomains, description: '可选的生活域' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      const recalled = service.searchMemory(args.keyword, args.type as ContentType | undefined, args.domain as LifeDomain | undefined)
      return { primary: recalled.primary.map((item) => compactMemory(item.memory)), associated: recalled.associated.map((item) => compactMemory(item.memory)) } as unknown as JsonValue
    },
  })

  registerDshTool(ctx, {
    name: 'list_memory_candidates',
    description: '列出从真实用户消息中生成的待审核记忆候选。',
    parameters: { limit: { type: 'number', description: '最多返回数，默认 20' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) { return { candidates: service.listCandidates(args.limit ?? 20) } as unknown as JsonValue },
  })

  registerDshTool(ctx, {
    name: 'accept_memory_candidate',
    description: '在用户确认或证据可靠时，将候选转为结构化长期记忆。',
    parameters: {
      candidateId: { type: 'string', required: true, description: '候选 ID' },
      type: { type: 'string', required: true, enum: contentTypes, description: '内容类型' },
      content: { type: 'string', required: true, description: '经审核的记忆内容' },
      domain: { type: 'string', enum: lifeDomains, description: '生活域' },
      scope: { type: 'array', items: { type: 'string' }, description: '从真实用户对话归纳的适用情境与可能表达方式，作为本地路由线索；不要使用预设话题清单。' },
      confidence: { type: 'number', description: '置信度 0-1' },
      isDynamic: { type: 'boolean', description: '是否为动态内容' },
      temporal: { type: 'object', additionalProperties: true, description: '事件时间或有效区间；相对时间须按证据消息时间绝对化。' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      const draft: MemoryDraft = {
        type: args.type as ContentType,
        content: args.content,
        domain: { primary: (args.domain ?? 'uncategorized') as LifeDomain },
        scope: args.scope ?? [], confidence: args.confidence, isDynamic: args.isDynamic,
        temporal: args.temporal as MemoryDraft['temporal'],
      }
      return { memory: service.acceptCandidate(args.candidateId, draft) } as unknown as JsonValue
    },
  })

  registerDshTool(ctx, {
    name: 'reject_memory_candidate',
    description: '拒绝错误、不值得长期保留或未得到用户确认的候选。',
    parameters: {
      candidateId: { type: 'string', required: true, description: '候选 ID' },
      reason: { type: 'string', required: true, description: '拒绝原因' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) { return { success: service.rejectCandidate(args.candidateId, args.reason) } as unknown as JsonValue },
  })

  registerDshTool(ctx, {
    name: 'update_memory',
    description: '更新一条已有记忆，并保留版本快照；不用于无证据创建新记忆。',
    parameters: {
      memoryId: { type: 'string', required: true, description: '记忆 ID' },
      content: { type: 'string', description: '新内容' },
      confidence: { type: 'number', description: '新置信度 0-1' },
      pendingFollowUp: { type: 'boolean', description: '是否需要后续核实' },
      reason: { type: 'string', required: true, description: '修改原因' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      const patch: MemoryPatch = {}
      if (args.content !== undefined) patch.content = args.content
      if (args.confidence !== undefined) patch.confidence = args.confidence
      if (args.pendingFollowUp !== undefined) patch.pendingFollowUp = args.pendingFollowUp
      return { memory: service.updateMemory(args.memoryId, patch, args.reason) } as unknown as JsonValue
    },
  })

  registerDshTool(ctx, {
    name: 'forget_memory',
    description: '降低过时或可疑记忆的置信度。外部 Agent 无权物理删除记忆。',
    parameters: {
      memoryId: { type: 'string', required: true, description: '记忆 ID' },
      mode: { type: 'string', required: true, enum: ['degrade'], description: '仅支持降权' },
      reason: { type: 'string', required: true, description: '遗忘原因' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) { return { result: service.forgetMemory(args.memoryId, args.mode as 'degrade' | 'delete', args.reason) } as unknown as JsonValue },
  })

  registerDshTool(ctx, {
    name: 'cognitive_list_association_candidates',
    description: '列出待审核的记忆联想边；未接受的候选不会参与召回。',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute() { return { candidates: service.listAssociationCandidates() } as unknown as JsonValue },
  })

  registerDshTool(ctx, {
    name: 'cognitive_build_association_candidates',
    description: '用本地 512 维语义向量为既有正式记忆生成 related 联想候选；可选自动接受高置信度关联。',
    parameters: {
      limitPerMemory: { type: 'number', description: '每条记忆最多生成的候选，默认 3，最大 5' },
      autoAcceptHighConfidence: { type: 'boolean', description: '是否自动接受高置信度 related 关联，默认 false' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      const limit = Math.max(1, Math.min(Math.trunc(args.limitPerMemory ?? 3), 5))
      return { candidates: await service.buildAssociationCandidates(limit, { autoAcceptHighConfidence: Boolean(args.autoAcceptHighConfidence) }) } as unknown as JsonValue
    },
  })

  registerDshTool(ctx, {
    name: 'cognitive_propose_association',
    description: '提出一条记忆联想候选；因果、矛盾、演化等推断必须审核后才生效。',
    parameters: {
      sourceMemoryId: { type: 'string', required: true },
      targetMemoryId: { type: 'string', required: true },
      type: { type: 'string', required: true, enum: associationTypes },
      strength: { type: 'number', required: true },
      reason: { type: 'string', required: true },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      return { candidate: service.proposeAssociationCandidate({
        sourceMemoryId: args.sourceMemoryId,
        targetMemoryId: args.targetMemoryId,
        type: args.type as AssociationType,
        strength: args.strength,
        reason: args.reason,
      }) } as unknown as JsonValue
    },
  })

  registerDshTool(ctx, {
    name: 'cognitive_accept_association_candidate',
    description: '用户明确审核后接受联想候选，并将双向边写入两条记忆。',
    parameters: { candidateId: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) { return { candidate: service.acceptAssociationCandidate(args.candidateId) } as unknown as JsonValue },
  })

  registerDshTool(ctx, {
    name: 'cognitive_reject_association_candidate',
    description: '拒绝一条不应写入联想网络的候选。',
    parameters: { candidateId: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) { return { success: service.rejectAssociationCandidate(args.candidateId) } as unknown as JsonValue },
  })
}

export function createDshPluginService(config: DshPluginConfig): DshCognitiveMemoryService {
  mkdirSync(dirname(config.databasePath), { recursive: true })
  return new DshCognitiveMemoryService(
    new CognitiveHarnessService(new SqliteImportRepository(config.databasePath)),
    config,
  )
}

export function apply(ctx: Context): void {
  const service = createDshPluginService(resolveDshPluginConfig())
  void service.warmup().catch(() => {})
  ctx.provide('cognitiveMemory', service)
  ctx.on('session/event', (session, event) => { captureDshSessionEvent(service, session, event) })

  ctx.inject(['systemPrompt'], (promptCtx) => {
    ;(promptCtx as ToolContext).systemPrompt.section({ name: 'cognitive:summary', order: 50, text: () => service.recallForPrompt() })
  })
  ctx.inject(['tools', 'systemPrompt'], (toolCtx) => { registerDshMemoryTools(toolCtx as ToolContext, service) })
}

export const dshCognitiveMemoryPlugin = apply as typeof apply & { name: string; inject: string[] }
Object.defineProperty(dshCognitiveMemoryPlugin, 'name', { value: 'cognitive-memory-platform', configurable: true })
dshCognitiveMemoryPlugin.inject = ['sessions']

export default dshCognitiveMemoryPlugin

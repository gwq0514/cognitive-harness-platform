import type {
  AgentSource,
  AssociationType,
  ContentType,
  LifeDomain,
  MemoryAssociation,
  MemoryDraft,
  MemoryPatch,
  MemorySearchQuery,
  Tool,
} from './types.js'
import type { CognitiveHarnessService } from '../../../packages/sdk/dist/index.js'

export interface OwnerBinding {
  userId: string
  namespace: string
}

const contentTypes = ['fact', 'pragmatic', 'protocol', 'emotional', 'value', 'procedure', 'episodic'] as const
const lifeDomains = ['intimate', 'family', 'career', 'social', 'entertainment', 'health', 'finance', 'growth', 'basic_cognition', 'uncategorized'] as const
const depths = ['D1', 'D2', 'D3', 'D4'] as const
const ruleStatuses = ['candidate', 'confirmed', 'degraded', 'retired'] as const
const associationTypes = ['cause', 'evidence', 'related', 'contradicts', 'evolves'] as const

const searchProperties = {
  keyword: { type: 'string', description: '关键词；留空则按其他筛选条件查询。' },
  type: { type: 'string', enum: contentTypes },
  domain: { type: 'string', enum: lifeDomains },
  scope: { type: 'array', items: { type: 'string' }, description: '从真实用户对话归纳的适用情境与可能表达方式，作为本地路由线索；不要使用预设话题清单。' },
  includeDynamic: { type: 'boolean', default: true },
  minConfidence: { type: 'number', minimum: 0, maximum: 1 },
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
} as const

const memoryDraftProperties = {
  type: { type: 'string', enum: contentTypes },
  content: { description: '结构化内容，可为字符串、对象或数组。' },
  domain: {
    type: 'object',
    properties: {
      primary: { type: 'string', enum: lifeDomains },
      secondary: {
        type: 'array',
        items: {
          type: 'object',
          properties: { domain: { type: 'string', enum: lifeDomains }, weight: { type: 'number', minimum: 0, maximum: 1 } },
          required: ['domain', 'weight'],
          additionalProperties: false,
        },
      },
    },
    required: ['primary'],
    additionalProperties: false,
  },
  depth: { type: 'string', enum: depths },
  scope: { type: 'array', items: { type: 'string' } },
  confidence: { type: 'number', minimum: 0, maximum: 1 },
  isDynamic: { type: 'boolean' },
  pendingFollowUp: { type: 'boolean' },
  temporal: { type: 'object', description: '事件时间或有效区间；相对时间须按证据消息时间绝对化。', additionalProperties: true },
} as const

export const TELEAGENT_TOOLS: Tool[] = [
  {
    name: 'cognitive_route',
    description: '兼容旧客户端的本地轻量路由；新流程按需直接调用 cognitive_context 并传入完整 query，无需先调此工具。',
    inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string', minLength: 1, maxLength: 12000 } }, additionalProperties: false },
  },
  {
    name: 'cognitive_context',
    description: '按需召回用户相关认知与 learnedPolicies。简单寒暄或通用问答无需调用；需要个人背景、过往经历或细粒度偏好时调用，并在 query 中传入用户完整原始消息或自然语言意图。',
    inputSchema: { type: 'object', properties: {
      query: { type: 'string', description: '优先传入用户完整自然语言消息或意图（比零散关键词命中率更高）' },
      keywords: { type: 'array', items: { type: 'string' }, description: '兼容旧客户端的语义线索数组；若提供 query 则优先使用 query' },
      domains: { type: 'array', items: { type: 'string', enum: lifeDomains }, maxItems: 3 },
      types: { type: 'array', items: { type: 'string', enum: contentTypes }, maxItems: 4 },
      expandAssociations: { type: 'boolean', default: true },
      maxCharacters: { type: 'integer', minimum: 300, maximum: 6000, default: 1800 },
    }, additionalProperties: false },
  },
  {
    name: 'cognitive_remember',
    description: '一键记录本轮对话中出现的新长期认知（合并导入证据+提交候选为单次调用）。当用户明确表达长期偏好、交互规则、重要近况/决定或纠正 AI 时优先调用；内部自动留存原话证据并进入管理台待审核队列。',
    inputSchema: {
      type: 'object',
      required: ['userMessage', 'content'],
      properties: {
        userMessage: { type: 'string', minLength: 1, description: '本轮真实用户原话（仅作为证据留存）' },
        content: { type: 'string', minLength: 1, maxLength: 4000, description: '以“用户”为主语提炼的自然语言认知（不要直接照抄原话）' },
        type: { type: 'string', enum: contentTypes, default: 'fact' },
        domain: { type: 'string', enum: lifeDomains, default: 'basic_cognition' },
        depth: { type: 'string', enum: depths, default: 'D2' },
        scope: { type: 'array', items: { type: 'string' }, description: '2-6 个适用情境或用户可能说出的同义表达' },
        confidence: { type: 'number', minimum: 0.6, maximum: 1, default: 0.85 },
        isDynamic: { type: 'boolean', default: false },
        reason: { type: 'string', description: '一句话说明证据如何支持该认知' },
        sourceAgent: { type: 'string', enum: ['teleagent', 'dsh', 'chatgpt', 'claude', 'antigravity', 'other'], default: 'antigravity' },
        conversationId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cognitive_propose',
    description: '导入本轮真实对话后，提交新的自然语言认知供用户审核。只引用该批次用户证据，不直接摘录原话；相同批次重复内容不重复创建。',
    inputSchema: { type: 'object', required: ['importBatchId', 'inferences'], properties: {
      importBatchId: { type: 'string' },
      inferences: { type: 'array', maxItems: 20, items: { type: 'object',
        properties: { ...memoryDraftProperties, confidence: { type: 'number', minimum: 0.6, maximum: 1 }, content: { type: 'string', description: '描述用户的自然语言认知，允许虚构测试标注；不能仅摘抄原话' }, evidenceEventIds: { type: 'array', minItems: 1, items: { type: 'string' }, description: '逐字使用导入结果 evidenceEvents 中的 eventId，至少一条 user；不能填 candidateId 或 messageId' }, reason: { type: 'string' } },
        required: ['content','type','domain','depth','confidence','evidenceEventIds','reason'], additionalProperties: false } },
    }, additionalProperties: false },
  },
  {
    name: 'cognitive_import_history',
    description: '导入历史或本轮真实对话。只有 user 角色会生成待审核记忆候选，导入不会直接写成长期记忆；Claude 客户端使用 sourceAgent=claude。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceAgent: { type: 'string', enum: ['teleagent', 'dsh', 'chatgpt', 'claude', 'antigravity', 'other'] },
        format: { type: 'string' },
        messages: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              conversationId: { type: 'string' }, messageId: { type: 'string' },
              role: { type: 'string', enum: ['user', 'assistant', 'tool', 'system'] },
              content: { type: 'string' }, timestamp: { type: 'string' }, sourceRef: { type: 'string' },
            },
            required: ['conversationId', 'messageId', 'role', 'content', 'timestamp'],
            additionalProperties: false,
          },
        },
      },
      required: ['sourceAgent', 'format', 'messages'],
      additionalProperties: false,
    },
  },
  {
    name: 'cognitive_list_candidates',
    description: '列出待人工或可信适配器审核的记忆候选。',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 } }, additionalProperties: false },
  },
  {
    name: 'cognitive_accept_candidate',
    description: '将一条候选审核为结构化长期记忆。',
    inputSchema: {
      type: 'object',
      properties: { candidateId: { type: 'string' }, ...memoryDraftProperties },
      required: ['candidateId', 'type', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'cognitive_reject_candidate',
    description: '拒绝一条不应成为长期记忆的候选。',
    inputSchema: {
      type: 'object', properties: { candidateId: { type: 'string' }, reason: { type: 'string' } },
      required: ['candidateId', 'reason'], additionalProperties: false,
    },
  },
  {
    name: 'cognitive_recall',
    description: '按条件检索记忆，并可将强关联记忆扩展一跳。',
    inputSchema: {
      type: 'object',
      properties: {
        ...searchProperties,
        associationTypes: { type: 'array', items: { type: 'string', enum: associationTypes } },
        minAssociationStrength: { type: 'number', minimum: 0, maximum: 1 },
        associationLimit: { type: 'integer', minimum: 0, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cognitive_summary',
    description: '生成有边界的用户认知摘要，可直接用于 system prompt 注入。',
    inputSchema: {
      type: 'object', properties: { format: { type: 'string', enum: ['markdown', 'system_prompt'], default: 'markdown' } }, additionalProperties: false,
    },
  },
  {
    name: 'cognitive_update_memory',
    description: '更新记忆并保留版本快照。',
    inputSchema: {
      type: 'object',
      properties: {
        memoryId: { type: 'string' }, reason: { type: 'string' }, ...memoryDraftProperties,
        ruleStatus: { anyOf: [{ type: 'string', enum: ruleStatuses }, { type: 'null' }] },
      },
      required: ['memoryId', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'cognitive_add_association',
    description: '在两条属于同一用户与命名空间的记忆之间建立关联。',
    inputSchema: {
      type: 'object',
      properties: {
        memoryId: { type: 'string' }, targetMemoryId: { type: 'string' },
        type: { type: 'string', enum: associationTypes }, strength: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['memoryId', 'targetMemoryId', 'type', 'strength'],
      additionalProperties: false,
    },
  },
  {
    name: 'cognitive_forget_memory',
    description: '降低过时或可疑记忆的置信度。外部 Agent 无权物理删除记忆。',
    inputSchema: {
      type: 'object',
      properties: { memoryId: { type: 'string' }, mode: { type: 'string', enum: ['degrade'] }, reason: { type: 'string' } },
      required: ['memoryId', 'mode', 'reason'], additionalProperties: false,
    },
  },
  {
    name: 'cognitive_memory_versions',
    description: '查看记忆的历史版本快照。',
    inputSchema: { type: 'object', properties: { memoryId: { type: 'string' } }, required: ['memoryId'], additionalProperties: false },
  },
  {
    name: 'cognitive_list_association_candidates',
    description: '列出本地语义筛选或模型提出的待审核联想边。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cognitive_build_association_candidates',
    description: '使用本地 512 维语义向量为既有正式记忆批量生成 related 联想候选；可选自动接受高置信度关联。',
    inputSchema: { type: 'object', properties: {
      limitPerMemory: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
      autoAcceptHighConfidence: { type: 'boolean', default: false },
    }, additionalProperties: false },
  },
  {
    name: 'cognitive_propose_association',
    description: '提出一条记忆联想候选。cause/contradicts/evolves 等推断不会自动生效，必须审核。',
    inputSchema: { type: 'object', required: ['sourceMemoryId','targetMemoryId','type','strength','reason'], properties: {
      sourceMemoryId: { type: 'string' }, targetMemoryId: { type: 'string' },
      type: { type: 'string', enum: associationTypes }, strength: { type: 'number', minimum: 0, maximum: 1 }, reason: { type: 'string' },
    }, additionalProperties: false },
  },
  {
    name: 'cognitive_accept_association_candidate',
    description: '经用户明确审核后接受联想候选，并以双向边写入两条记忆。',
    inputSchema: { type: 'object', required: ['candidateId'], properties: { candidateId: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'cognitive_reject_association_candidate',
    description: '拒绝一条联想候选。',
    inputSchema: { type: 'object', required: ['candidateId'], properties: { candidateId: { type: 'string' } }, additionalProperties: false },
  },
]

function objectArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('工具参数必须是对象。')
  return value as Record<string, unknown>
}

function stringArg(args: Record<string, unknown>, name: string): string {
  const value = args[name]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 必须是非空字符串。`)
  return value
}

function searchQuery(args: Record<string, unknown>): MemorySearchQuery {
  return {
    keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
    type: args.type as ContentType | undefined,
    domain: args.domain as LifeDomain | undefined,
    scope: args.scope as string[] | undefined,
    includeDynamic: args.includeDynamic as boolean | undefined,
    minConfidence: args.minConfidence as number | undefined,
    limit: args.limit as number | undefined,
  }
}

function memoryDraft(args: Record<string, unknown>): MemoryDraft {
  return {
    type: args.type as ContentType,
    content: args.content,
    domain: args.domain as MemoryDraft['domain'],
    depth: args.depth as MemoryDraft['depth'],
    scope: args.scope as string[] | undefined,
    confidence: args.confidence as number | undefined,
    isDynamic: args.isDynamic as boolean | undefined,
    pendingFollowUp: args.pendingFollowUp as boolean | undefined,
    temporal: args.temporal as MemoryDraft['temporal'],
  }
}

/** Owner-bound application facade. Tool inputs can never select a different user or namespace. */
export class TeleAgentToolExecutor {
  constructor(private readonly service: CognitiveHarnessService, private readonly owner: OwnerBinding) {
    if (!owner.userId.trim() || !owner.namespace.trim()) throw new Error('userId 和 namespace 不能为空。')
  }

  execute(name: string, rawArguments: unknown): unknown {
    const args = objectArgs(rawArguments ?? {})
    const { userId, namespace } = this.owner

    switch (name) {
      case 'cognitive_route':
        return this.service.routeConversationMemory(userId, namespace, stringArg(args, 'message'))
      case 'cognitive_context':
        return this.service.conversationContext(userId, namespace, (args.keywords as string[] | undefined) ?? [], args.maxCharacters as number | undefined, {
          query: typeof args.query === 'string' ? args.query : undefined,
          domains: args.domains as LifeDomain[] | undefined,
          types: args.types as ContentType[] | undefined,
          expandAssociations: args.expandAssociations as boolean | undefined,
        })
      case 'cognitive_remember':
        return this.service.rememberConversationMemory(userId, namespace, {
          userMessage: stringArg(args, 'userMessage'),
          content: stringArg(args, 'content'),
          type: args.type as ContentType | undefined,
          domain: args.domain as LifeDomain | undefined,
          depth: args.depth as MemoryDraft['depth'] | undefined,
          scope: Array.isArray(args.scope) ? args.scope as string[] : undefined,
          confidence: typeof args.confidence === 'number' ? args.confidence : undefined,
          isDynamic: typeof args.isDynamic === 'boolean' ? args.isDynamic : undefined,
          reason: typeof args.reason === 'string' ? args.reason : undefined,
          sourceAgent: typeof args.sourceAgent === 'string' ? args.sourceAgent as AgentSource : 'antigravity',
          conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
        })
      case 'cognitive_propose':
        return this.service.proposeConversationMemories(stringArg(args, 'importBatchId'), userId, namespace, args.inferences as Parameters<CognitiveHarnessService['proposeConversationMemories']>[3])
      case 'cognitive_import_history':
        if (!Array.isArray(args.messages)) throw new Error('messages 必须是数组。')
        return this.service.importHistory({
          userId, namespace,
          sourceAgent: stringArg(args, 'sourceAgent') as AgentSource,
          format: stringArg(args, 'format'),
          messages: args.messages as Parameters<CognitiveHarnessService['importHistory']>[0]['messages'],
        })
      case 'cognitive_list_candidates': {
        const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(args.limit, 100)) : 20
        return this.service.listPendingCandidates(userId, namespace).slice(0, limit)
      }
      case 'cognitive_accept_candidate':
        return this.service.acceptCandidate(stringArg(args, 'candidateId'), userId, namespace, memoryDraft(args))
      case 'cognitive_reject_candidate':
        return this.service.rejectCandidate(stringArg(args, 'candidateId'), userId, namespace, stringArg(args, 'reason'))
      case 'cognitive_recall':
        return this.service.recallMemories(userId, namespace, searchQuery(args), {
          types: args.associationTypes as AssociationType[] | undefined,
          minStrength: args.minAssociationStrength as number | undefined,
          limit: args.associationLimit as number | undefined,
        })
      case 'cognitive_summary':
        return this.service.getCognitiveSummary(userId, namespace, args.format === 'system_prompt' ? 'system_prompt' : 'markdown')
      case 'cognitive_update_memory': {
        const patch = memoryDraft(args) as MemoryPatch
        if (args.type === undefined) delete patch.type
        if (args.content === undefined) delete patch.content
        patch.ruleStatus = args.ruleStatus as MemoryPatch['ruleStatus']
        if (args.ruleStatus === undefined) delete patch.ruleStatus
        for (const key of ['domain', 'depth', 'scope', 'confidence', 'isDynamic', 'pendingFollowUp', 'temporal'] as const) {
          if (args[key] === undefined) delete patch[key]
        }
        return this.service.updateMemory(stringArg(args, 'memoryId'), userId, namespace, patch, stringArg(args, 'reason'))
      }
      case 'cognitive_add_association': {
        const association: MemoryAssociation = {
          targetMemoryId: stringArg(args, 'targetMemoryId'),
          type: stringArg(args, 'type') as AssociationType,
          strength: args.strength as number,
        }
        return this.service.addMemoryAssociation(stringArg(args, 'memoryId'), userId, namespace, association)
      }
      case 'cognitive_forget_memory':
        if (stringArg(args, 'mode') !== 'degrade') throw new Error('外部 Agent 无权物理删除记忆，只能请求降权。')
        return this.service.forgetMemory(
          stringArg(args, 'memoryId'), userId, namespace,
          'degrade', stringArg(args, 'reason'),
        )
      case 'cognitive_memory_versions':
        return this.service.listMemoryVersions(stringArg(args, 'memoryId'), userId, namespace)
      case 'cognitive_list_association_candidates':
        return this.service.listAssociationCandidates(userId, namespace)
      case 'cognitive_build_association_candidates':
        return this.service.buildAssociationCandidates(
          userId,
          namespace,
          typeof args.limitPerMemory === 'number' ? Math.max(1, Math.min(5, Math.trunc(args.limitPerMemory))) : 3,
          { autoAcceptHighConfidence: Boolean(args.autoAcceptHighConfidence) },
        )
      case 'cognitive_propose_association':
        return this.service.proposeAssociationCandidate(userId, namespace, {
          sourceMemoryId: stringArg(args, 'sourceMemoryId'), targetMemoryId: stringArg(args, 'targetMemoryId'),
          type: stringArg(args, 'type') as AssociationType, strength: args.strength as number,
          reason: stringArg(args, 'reason'),
        })
      case 'cognitive_accept_association_candidate':
        return this.service.acceptAssociationCandidate(stringArg(args, 'candidateId'), userId, namespace)
      case 'cognitive_reject_association_candidate':
        return this.service.rejectAssociationCandidate(stringArg(args, 'candidateId'), userId, namespace)
      default:
        throw new Error(`未知工具: ${name}`)
    }
  }
}

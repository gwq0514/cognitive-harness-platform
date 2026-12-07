import type { AgentSource, ConversationEvent, ConversationRole } from '../../core/dist/index.js'

export interface HistoryMessage {
  conversationId: string
  messageId: string
  role: string
  content: string
  timestamp: string
  sourceRef?: string
}

export interface ImportContext {
  userId: string
  namespace: string
  sourceAgent: AgentSource
  format: string
}

export interface NormalizationResult {
  events: ConversationEvent[]
  rejected: Array<{ messageId?: string; reason: string }>
}

const roles = new Set<ConversationRole>(['user', 'assistant', 'tool', 'system'])

/**
 * Normalizes a platform parser's output into the single cross-platform event
 * contract. A parser may not supply user identity or namespace itself.
 */
export function normalizeHistory(messages: HistoryMessage[], context: ImportContext): NormalizationResult {
  const events: ConversationEvent[] = []
  const rejected: NormalizationResult['rejected'] = []

  for (const message of messages) {
    if (!message.conversationId || !message.messageId) {
      rejected.push({ messageId: message.messageId, reason: 'conversationId and messageId are required' })
      continue
    }
    if (!roles.has(message.role as ConversationRole)) {
      rejected.push({ messageId: message.messageId, reason: `unsupported role: ${message.role}` })
      continue
    }
    if (typeof message.content !== 'string') {
      rejected.push({ messageId: message.messageId, reason: 'content must be a string' })
      continue
    }
    if (Number.isNaN(Date.parse(message.timestamp))) {
      rejected.push({ messageId: message.messageId, reason: 'timestamp must be ISO-8601 compatible' })
      continue
    }
    events.push({
      eventId: `${context.sourceAgent}:${message.conversationId}:${message.messageId}`,
      userId: context.userId,
      namespace: context.namespace,
      sourceAgent: context.sourceAgent,
      conversationId: message.conversationId,
      messageId: message.messageId,
      role: message.role as ConversationRole,
      timestamp: new Date(message.timestamp).toISOString(),
      content: message.content,
      provenance: { format: context.format, sourceRef: message.sourceRef },
    })
  }
  return { events, rejected }
}

export { parseAntigravityTranscript, parseChatGptExport, parseTeleAgentHistory } from './parsers.js'
export type { ParsedHistory } from './parsers.js'

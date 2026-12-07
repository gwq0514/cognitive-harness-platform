/** A platform-neutral record of one message in a source conversation. */
export type ConversationRole = 'user' | 'assistant' | 'tool' | 'system'

export type AgentSource = 'teleagent' | 'dsh' | 'chatgpt' | 'claude' | 'antigravity' | 'other'

export interface ConversationEvent {
  eventId: string
  userId: string
  namespace: string
  sourceAgent: AgentSource
  conversationId: string
  messageId: string
  role: ConversationRole
  /** Original event time, serialized as ISO 8601. */
  timestamp: string
  content: string
  importBatchId?: string
  provenance: {
    format: string
    sourceRef?: string
  }
}

/** A candidate is evidence under review, not an established user memory. */
export interface MemoryCandidate {
  candidateId: string
  userId: string
  namespace: string
  eventId: string
  content: string
  createdAt: string
  status: 'pending_review' | 'accepted' | 'rejected'
  reason: string
  /** Raw messages are evidence only; model summaries are eligible for human review. */
  derivationKind?: 'raw_message' | 'model_summary'
  /** All conversation events supporting this inference, including assistant context. */
  evidenceEventIds?: string[]
  /** Structured values suggested by the analyzing model for the review form. */
  suggestedDraft?: import('./memory.js').MemoryDraft
}

/** A deterministic, non-cryptographic content fingerprint for import idempotency. */
export function contentFingerprint(content: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function importDeduplicationKey(event: ConversationEvent): string {
  return [event.sourceAgent, event.conversationId, event.messageId, contentFingerprint(event.content)].join(':')
}

/**
 * The core's first safety gate. Only a user's own messages can form a memory
 * candidate; other roles may later be referenced as context, never as a
 * statement about the user.
 */
export function canCreateMemoryCandidate(event: ConversationEvent): boolean {
  return event.role === 'user' && event.content.trim().length > 0
}

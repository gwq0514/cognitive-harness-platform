import type {
  AssociationType,
  ContentType,
  LifeDomain,
  MemoryAssociationCandidate,
  MemoryCandidate,
  MemoryDraft,
  MemoryPatch,
  MemoryRecallResult,
  MemoryRecord,
  MemoryVersion,
} from '@cognitive-harness/core'
import type { CognitiveHarnessService, ImportHistoryResult } from '@cognitive-harness/sdk'

export interface DshOwnerBinding {
  userId: string
  namespace: string
}

export interface DshUserMessage {
  conversationId: string
  messageId: string
  content: string
  timestamp?: string
  sourceRef?: string
}

/** DSH-facing facade. Identity is bound once and never accepted from model-controlled arguments. */
export class DshCognitiveMemoryService {
  constructor(private readonly platform: CognitiveHarnessService, private readonly owner: DshOwnerBinding) {
    if (!owner.userId.trim() || !owner.namespace.trim()) throw new Error('userId 和 namespace 不能为空。')
  }

  ingestUserMessage(message: DshUserMessage): ImportHistoryResult {
    return this.platform.importHistory({
      ...this.owner,
      sourceAgent: 'dsh',
      format: 'dsh-session-event-v1',
      messages: [{
        conversationId: message.conversationId,
        messageId: message.messageId,
        role: 'user',
        content: message.content,
        timestamp: message.timestamp ?? new Date().toISOString(),
        sourceRef: message.sourceRef,
      }],
    })
  }

  listCandidates(limit = 20): MemoryCandidate[] {
    return this.platform.listPendingCandidates(this.owner.userId, this.owner.namespace).slice(0, Math.max(1, Math.min(limit, 100)))
  }

  conversationContext(keywords: string[], maxCharacters = 1800, options: {
    query?: string
    domains?: LifeDomain[]
    types?: ContentType[]
    expandAssociations?: boolean
  } = {}) {
    return this.platform.conversationContext(this.owner.userId, this.owner.namespace, keywords, maxCharacters, options)
  }

  warmup(): Promise<void> {
    return this.platform.warmup(this.owner.userId, this.owner.namespace)
  }

  routeConversation(message: string) {
    return this.platform.routeConversationMemory(this.owner.userId, this.owner.namespace, message)
  }

  proposeConversationMemories(importBatchId: string, inferences: Parameters<CognitiveHarnessService['proposeConversationMemories']>[3]) {
    return this.platform.proposeConversationMemories(importBatchId, this.owner.userId, this.owner.namespace, inferences)
  }

  acceptCandidate(candidateId: string, draft: MemoryDraft): MemoryRecord | null {
    return this.platform.acceptCandidate(candidateId, this.owner.userId, this.owner.namespace, draft)
  }

  rejectCandidate(candidateId: string, reason: string): boolean {
    return this.platform.rejectCandidate(candidateId, this.owner.userId, this.owner.namespace, reason)
  }

  searchMemory(keyword: string, type?: ContentType, domain?: LifeDomain): MemoryRecallResult {
    return this.platform.recallMemories(this.owner.userId, this.owner.namespace, { keyword, type, domain })
  }

  recallForPrompt(): string {
    return this.platform.getCognitiveSummary(this.owner.userId, this.owner.namespace, 'system_prompt')
  }

  updateMemory(memoryId: string, patch: MemoryPatch, reason: string): MemoryRecord | null {
    return this.platform.updateMemory(memoryId, this.owner.userId, this.owner.namespace, patch, reason)
  }

  forgetMemory(memoryId: string, mode: 'degrade' | 'delete', reason: string): MemoryRecord | boolean | null {
    if (mode === 'delete') throw new Error('外部 Agent 无权物理删除记忆，只能请求降权。')
    return this.platform.forgetMemory(memoryId, this.owner.userId, this.owner.namespace, mode, reason)
  }

  listVersions(memoryId: string): MemoryVersion[] {
    return this.platform.listMemoryVersions(memoryId, this.owner.userId, this.owner.namespace)
  }

  listAssociationCandidates(): MemoryAssociationCandidate[] {
    return this.platform.listAssociationCandidates(this.owner.userId, this.owner.namespace)
  }

  buildAssociationCandidates(limitPerMemory = 3, options: { autoAcceptHighConfidence?: boolean } = {}): Promise<MemoryAssociationCandidate[]> {
    return this.platform.buildAssociationCandidates(this.owner.userId, this.owner.namespace, limitPerMemory, options)
  }

  proposeAssociationCandidate(input: {
    sourceMemoryId: string
    targetMemoryId: string
    type: AssociationType
    strength: number
    reason: string
  }): MemoryAssociationCandidate | null {
    return this.platform.proposeAssociationCandidate(this.owner.userId, this.owner.namespace, input)
  }

  acceptAssociationCandidate(candidateId: string): MemoryAssociationCandidate | null {
    return this.platform.acceptAssociationCandidate(candidateId, this.owner.userId, this.owner.namespace)
  }

  rejectAssociationCandidate(candidateId: string): boolean {
    return this.platform.rejectAssociationCandidate(candidateId, this.owner.userId, this.owner.namespace)
  }
}

import type { ConversationEvent } from './events.js'

/** PRD §4.1: seven kinds of information the platform may retain. */
export type ContentType =
  | 'fact'
  | 'pragmatic'
  | 'protocol'
  | 'emotional'
  | 'value'
  | 'procedure'
  | 'episodic'

/** PRD §4.1: eight seed life domains plus two system domains. */
export type LifeDomain =
  | 'intimate'
  | 'family'
  | 'career'
  | 'social'
  | 'entertainment'
  | 'health'
  | 'finance'
  | 'growth'
  | 'basic_cognition'
  | 'uncategorized'

export type AbstractionDepth = 'D1' | 'D2' | 'D3' | 'D4'
export type RuleStatus = 'candidate' | 'confirmed' | 'degraded' | 'retired'
export type AssociationType = 'cause' | 'evidence' | 'related' | 'contradicts' | 'evolves'
export type TemporalKind = 'timeless' | 'state' | 'event'
export type TemporalStatus = 'current' | 'ended' | 'planned' | 'occurred' | 'cancelled' | 'uncertain'
export type TemporalPrecision = 'instant' | 'day' | 'month' | 'year' | 'approximate' | 'unknown'

/** Time described by a memory, separate from database creation/update time. */
export interface MemoryTemporal {
  kind: TemporalKind
  status: TemporalStatus
  /** Time of the source statement used to resolve words such as “最近”. */
  observedAt: string
  /** Absolute anchor used when the source contained a relative expression. */
  anchorAt?: string
  /** Absolute event/validity interval. Open intervals may omit one endpoint. */
  startAt?: string
  endAt?: string
  precision: TemporalPrecision
  originalExpression?: string
}

export interface DomainWeight {
  domain: LifeDomain
  weight: number
}

export type AssociationDirection = 'outgoing' | 'incoming' | 'bidirectional'

export interface MemoryAssociation {
  targetMemoryId: string
  type: AssociationType
  strength: number
  direction?: AssociationDirection
}

export type AssociationCandidateStatus = 'pending_review' | 'accepted' | 'rejected'

export interface MemoryAssociationCandidate {
  candidateId: string
  userId: string
  namespace: string
  sourceMemoryId: string
  targetMemoryId: string
  type: AssociationType
  strength: number
  reason: string
  status: AssociationCandidateStatus
  createdAt: string
  decidedAt?: string
}

/** Platform-neutral long-term memory record. */
export interface MemoryRecord {
  memoryId: string
  userId: string
  namespace: string
  type: ContentType
  content: unknown
  domain: { primary: LifeDomain; secondary: DomainWeight[] }
  depth: AbstractionDepth
  scope: string[]
  evidenceEventIds: string[]
  temporal?: MemoryTemporal
  confidence: number
  ruleStatus: RuleStatus | null
  associations: MemoryAssociation[]
  isDynamic: boolean
  pendingFollowUp: boolean
  version: number
  predecessorMemoryId?: string
  createdAt: string
  lastVerifiedAt: string
}

/** Explicit human or adapter-reviewed promotion data for a candidate. */
export interface MemoryDraft {
  type: ContentType
  content: unknown
  domain?: { primary: LifeDomain; secondary?: DomainWeight[] }
  depth?: AbstractionDepth
  scope?: string[]
  confidence?: number
  isDynamic?: boolean
  pendingFollowUp?: boolean
  temporal?: MemoryTemporal
}

/** A model-generated understanding of the user, grounded in conversation events. */
export interface CognitiveInference extends MemoryDraft {
  content: string
  evidenceEventIds: string[]
  reason: string
}

export interface MemoryPatch {
  type?: ContentType
  content?: unknown
  domain?: { primary: LifeDomain; secondary?: DomainWeight[] }
  depth?: AbstractionDepth
  scope?: string[]
  confidence?: number
  ruleStatus?: RuleStatus | null
  associations?: MemoryAssociation[]
  isDynamic?: boolean
  pendingFollowUp?: boolean
  temporal?: MemoryTemporal
}

export interface MemoryVersion {
  memoryId: string
  version: number
  snapshot: MemoryRecord
  reason: string
  createdAt: string
}

export interface ImportBatch {
  importBatchId: string
  userId: string
  namespace: string
  sourceAgent: ConversationEvent['sourceAgent']
  createdAt: string
  status: 'open' | 'review_ready' | 'completed' | 'reverted'
}

export type InitializationRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted'

/** Durable status for one history-to-cognition initialization run. */
export interface InitializationRun {
  runId: string
  importBatchId: string
  userId: string
  namespace: string
  sourceAgent: ConversationEvent['sourceAgent']
  status: InitializationRunStatus
  eventCount: number
  conversationCount: number
  completedChunks: number
  totalChunks: number
  producedCandidates: number
  message: string
  error?: string
  modelProvider: string
  modelBaseUrl: string
  modelName: string
  workerPid?: number
  createdAt: string
  startedAt?: string
  updatedAt: string
  completedAt?: string
}

export interface CandidateDecision {
  candidateId: string
  status: 'pending_review' | 'accepted' | 'rejected'
  decidedAt?: string
  reason?: string
}

export function isRuleType(type: ContentType): boolean {
  return type === 'protocol' || type === 'pragmatic'
}

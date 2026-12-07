import type { AssociationType, ContentType, LifeDomain, MemoryRecord } from './memory.js'
import { temporalRecallWeight } from './temporal.js'

export interface MemorySearchQuery {
  keyword?: string
  type?: ContentType
  domain?: LifeDomain
  scope?: string[]
  includeDynamic?: boolean
  minConfidence?: number
  limit?: number
}

export interface RankedMemory {
  memory: MemoryRecord
  score: number
}

export interface AssociationExpansionOptions {
  types?: AssociationType[]
  minStrength?: number
  limit?: number
}

export interface MemoryRecallResult {
  primary: RankedMemory[]
  associated: RankedMemory[]
  all: RankedMemory[]
}

function searchableText(memory: MemoryRecord): string {
  return `${typeof memory.content === 'string' ? memory.content : JSON.stringify(memory.content)} ${memory.scope.join(' ')}`.toLowerCase()
}

/** Deterministic first-stage recall; semantic/vector recall can be added behind the same contract. */
export function searchMemories(memories: MemoryRecord[], query: MemorySearchQuery): RankedMemory[] {
  const phrase = query.keyword?.trim().toLowerCase()
  const terms = phrase?.split(/\s+/u).filter(Boolean) ?? []
  const limit = Math.max(1, Math.min(query.limit ?? 20, 100))

  return memories
    .filter((memory) => !query.type || memory.type === query.type)
    .filter((memory) => !query.domain || memory.domain.primary === query.domain)
    .filter((memory) => query.includeDynamic !== false || !memory.isDynamic)
    .filter((memory) => memory.confidence >= (query.minConfidence ?? 0))
    .filter((memory) => !query.scope?.length || memory.scope.some((item) => query.scope?.includes(item)))
    .map((memory) => {
      const text = searchableText(memory)
      const matchedTerms = terms.filter((term) => text.includes(term))
      if (phrase && matchedTerms.length === 0) return null
      let score = memory.confidence
      if (phrase && text.includes(phrase)) score += 4
      if (terms.length > 0) {
        score += matchedTerms.length * 1.2 + (matchedTerms.length / terms.length) * 2
      }
      if (memory.ruleStatus === 'confirmed') score += 1
      if (memory.depth === 'D4') score += 0.8
      else if (memory.depth === 'D3') score += 0.5
      // Recency changes prominence, not the stored confidence/truth value.
      score += temporalRecallWeight(memory).salience * 0.25
      return { memory, score }
    })
    .filter((item): item is RankedMemory => item !== null)
    .sort((left, right) => right.score - left.score || right.memory.lastVerifiedAt.localeCompare(left.memory.lastVerifiedAt))
    .slice(0, limit)
}

/** PRD §4.2.7: expand only one hop and never let associations cross the supplied owner-scoped set. */
export function expandMemoryAssociations(
  ownerMemories: MemoryRecord[],
  primary: RankedMemory[],
  options: AssociationExpansionOptions = {},
): MemoryRecallResult {
  const types = new Set(options.types ?? ['related', 'cause'])
  const minStrength = options.minStrength ?? 0.3
  const limit = Math.max(0, Math.min(options.limit ?? 20, 100))
  const byId = new Map(ownerMemories.map((memory) => [memory.memoryId, memory]))
  const primaryIds = new Set(primary.map((item) => item.memory.memoryId))
  const strengths = new Map<string, number>()

  for (const item of primary) {
    for (const association of item.memory.associations) {
      if (!types.has(association.type) || association.strength < minStrength) continue
      if (primaryIds.has(association.targetMemoryId) || !byId.has(association.targetMemoryId)) continue
      strengths.set(association.targetMemoryId, Math.max(strengths.get(association.targetMemoryId) ?? 0, association.strength))
    }
  }

  const associated = [...strengths.entries()]
    .map(([memoryId, strength]) => ({ memory: byId.get(memoryId)!, score: strength }))
    .sort((left, right) => right.score - left.score || right.memory.confidence - left.memory.confidence)
    .slice(0, limit)
  return { primary, associated, all: [...primary, ...associated] }
}

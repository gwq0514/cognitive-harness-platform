import type { ContentType, LifeDomain, MemoryRecord } from './memory.js'
import { cosineSimilarity } from './semantic.js'

/** Shared semantic floor calibrated for bge-small-zh-v1.5 (q8) between colloquial queries and abstract cognition. */
export const SEMANTIC_MATCH_THRESHOLD = 0.48
/** Lower floor allowed when multiple direct memories corroborate a domain. */
export const SEMANTIC_CLUSTER_THRESHOLD = 0.42
/** Minimum dense semantic score required before lexical cue overlap may provide a bounded hybrid boost. */
export const SEMANTIC_HYBRID_FLOOR = 0.36
/** Minimum route confidence required to activate one-hop association expansion. */
export const ASSOCIATION_EXPANSION_THRESHOLD = 0.48

export interface MemoryRoute {
  useMemory: boolean
  domains: LifeDomain[]
  types: ContentType[]
  confidence: number
  matchedPolicyIds: string[]
  matchedMemoryIds: string[]
  allowAssociationExpansion: boolean
  reasons: string[]
  strategy: 'local_embedding'
  modelId: string
  matches: Array<{ memoryId: string; score: number }>
}

function normalizedText(value: unknown): string {
  return (typeof value === 'string' ? value : JSON.stringify(value)).normalize('NFKC').toLowerCase()
}

function features(text: string): Map<string, number> {
  const value = normalizedText(text).replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  const result = new Map<string, number>()
  const add = (token: string, weight = 1) => token && result.set(token, (result.get(token) ?? 0) + weight)
  for (const token of value.split(' ')) {
    add(token, 2)
    const chars = [...token]
    for (let index = 0; index < chars.length - 1; index += 1) add(chars.slice(index, index + 2).join(''))
    // Individual CJK characters are too ambiguous for routing (for example,
    // “我想” used to make unrelated policies match “我想死”). Keep only a
    // tiny backoff weight; phrase/bigram cues carry the decision.
    for (const char of chars) add(char, 0.05)
  }
  return result
}

const lowInformationUnits = new Set([
  '什么', '怎么', '这个', '那个', '现在', '可以', '需要', '觉得', '一个', '一些',
  '没有', '不是', '就是', '还是', '如果', '因为', '所以', '但是', '然后', '今天',
  '用户', '问题', '时候', '我想', '我要', '我是', '我有', '我的', '你说', '想要',
])

function lexicalUnits(text: string): Set<string> {
  const result = new Set<string>()
  const value = normalizedText(text)
  for (const word of value.match(/[a-z0-9][a-z0-9_-]+/gu) ?? []) result.add(word)
  for (const sequence of value.match(/[\p{Script=Han}]+/gu) ?? []) {
    const chars = [...sequence]
    for (let index = 0; index < chars.length - 1; index += 1) {
      const unit = chars.slice(index, index + 2).join('')
      if (!lowInformationUnits.has(unit)) result.add(unit)
    }
  }
  return result
}

function routingFragments(text: string): string[] {
  const segments = normalizedText(text).split(/[\s,，。！？!?；;、:：()（）\[\]【】]+/u).filter(Boolean)
  const fragments = new Set(segments)
  for (const segment of segments) {
    const chars = [...segment]
    if (chars.length <= 4) continue
    for (let size = 4; size <= Math.min(12, chars.length); size += 4) {
      for (let start = 0; start + size <= chars.length; start += Math.max(2, Math.floor(size / 2))) {
        fragments.add(chars.slice(start, start + size).join(''))
      }
      fragments.add(chars.slice(chars.length - size).join(''))
    }
  }
  return [...fragments]
}

/**
 * Asymmetric local cue matching for short user phrases against longer learned
 * scopes/evidence. The cues come from reviewed memories; this function does not
 * contain a topic or crisis keyword list.
 */
export function localRoutingCueSimilarity(message: string, cue: string): number {
  const cueUnits = lexicalUnits(cue)
  if (!cueUnits.size) return localSemanticSimilarity(message, cue)
  let best = localSemanticSimilarity(message, cue)
  for (const fragment of routingFragments(message)) {
    const units = lexicalUnits(fragment)
    if (!units.size) continue
    let shared = 0
    for (const unit of units) if (cueUnits.has(unit)) shared += 1
    if (!shared) continue
    best = Math.max(best, (shared / units.size) * 0.72)
  }
  return Math.min(1, best)
}

export function localSemanticSimilarity(left: string, right: string): number {
  const a = features(left)
  const b = features(right)
  let dot = 0
  let normA = 0
  let normB = 0
  for (const value of a.values()) normA += value * value
  for (const value of b.values()) normB += value * value
  for (const [token, value] of a) dot += value * (b.get(token) ?? 0)
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0
}

function memoryText(memory: MemoryRecord): string {
  return `${normalizedText(memory.content)} ${memory.scope.join(' ')}`
}

export interface SemanticMemoryScore {
  memoryId: string
  score: number
}

/**
 * Combines dense embedding similarity with a bounded lexical cue boost so
 * concrete entity/term matches can rescue abstract cognitions whose dense
 * similarity sits slightly below the primary threshold.
 */
export function computeHybridScore(semanticScore: number, message: string, memory: MemoryRecord): number {
  const clamped = Math.max(-1, Math.min(1, semanticScore))
  if (!message.trim() || clamped < SEMANTIC_HYBRID_FLOOR) return clamped
  const cues = [
    typeof memory.content === 'string' ? memory.content : JSON.stringify(memory.content),
    ...memory.scope,
  ].filter((value) => value.trim().length > 0)
  let lexical = 0
  for (const cue of cues) {
    lexical = Math.max(lexical, localRoutingCueSimilarity(message, cue))
  }
  if (lexical < 0.25) return clamped
  const boost = Math.min(0.12, (lexical - 0.2) * 0.22)
  return Math.min(1, clamped + boost)
}

/**
 * Turn already-computed embedding scores into a routing decision, optionally
 * enhanced by bounded hybrid lexical fusion when a natural-language message is provided.
 */
export function routeMemoryFromSemanticScores(
  memories: MemoryRecord[],
  semanticScores: readonly SemanticMemoryScore[],
  modelId: string,
  message = '',
): MemoryRoute {
  const active = memories.filter(memory => memory.confidence >= 0.6 && memory.ruleStatus !== 'retired' && memory.ruleStatus !== 'degraded')
  const scoreById = new Map(semanticScores.map(item => [item.memoryId, Math.max(-1, Math.min(1, item.score))]))
  const ranked = active.map(memory => {
    const rawScore = scoreById.get(memory.memoryId) ?? -1
    const score = message.trim() ? computeHybridScore(rawScore, message, memory) : rawScore
    return { memory, score, rawScore }
  })
    .sort((a, b) => b.score - a.score)
  const top = ranked[0]
  const competingDomainScore = top
    ? ranked.find(item => item.memory.domain.primary !== top.memory.domain.primary)?.score ?? -1
    : -1
  const domainMargin = top ? top.score - competingDomainScore : 0
  const policyCandidates = ranked.filter(item => item.memory.type === 'protocol' || item.memory.type === 'pragmatic')
  const qualifiedPolicies = policyCandidates
    .filter(item => item.score >= SEMANTIC_MATCH_THRESHOLD)
    .slice(0, 4)
  const directCandidates = ranked.filter(item => item.memory.type !== 'protocol' && item.memory.type !== 'pragmatic')
  const directClusterCounts = directCandidates
    .filter(item => item.score >= SEMANTIC_CLUSTER_THRESHOLD)
    .reduce((counts, item) => counts.set(item.memory.domain.primary, (counts.get(item.memory.domain.primary) ?? 0) + 1), new Map<LifeDomain, number>())
  const corroboratedDomains = new Set([...directClusterCounts]
    .filter(([, count]) => count >= 2)
    .map(([domain]) => domain))
  const qualifiedDirect = directCandidates
    .filter(item => item.score >= SEMANTIC_MATCH_THRESHOLD || (
      item.score >= SEMANTIC_CLUSTER_THRESHOLD && corroboratedDomains.has(item.memory.domain.primary)
    ))
    .slice(0, 4)
  const gateScore = Math.max(qualifiedPolicies[0]?.score ?? -1, qualifiedDirect[0]?.score ?? -1)
  const passesGate = qualifiedPolicies.length > 0 || qualifiedDirect.length > 0
  const qualifiedDirectIds = new Set(qualifiedDirect.map(item => item.memory.memoryId))
  const relevant = passesGate
    ? ranked.filter(item => item.score >= SEMANTIC_MATCH_THRESHOLD || qualifiedDirectIds.has(item.memory.memoryId))
    : []
  const confidence = Math.max(0, passesGate ? gateScore : top?.score ?? 0)
  const domains = [...new Set(relevant.slice(0, 6).map(item => item.memory.domain.primary))].slice(0, 3)
  const types = [...new Set(relevant.slice(0, 6).map(item => item.memory.type))].slice(0, 4)
  const useMemory = relevant.length > 0
  return {
    useMemory,
    domains,
    types,
    confidence: Number(confidence.toFixed(3)),
    matchedPolicyIds: qualifiedPolicies.map(item => item.memory.memoryId),
    matchedMemoryIds: relevant.slice(0, 8).map(item => item.memory.memoryId),
    allowAssociationExpansion: useMemory && confidence >= ASSOCIATION_EXPANSION_THRESHOLD,
    reasons: useMemory ? [
      ...(qualifiedPolicies.length
        ? ['本地向量模型命中且通过适用范围校验的调用策略']
        : [qualifiedDirect.some(item => item.score < SEMANTIC_MATCH_THRESHOLD)
          ? '本地向量模型命中同领域直接认知簇'
          : '本地向量模型命中直接认知']),
      ...(domains.length ? [`相关领域：${domains.join('、')}`] : []),
      `最高语义相似度 ${confidence.toFixed(3)}，跨领域区分度 ${domainMargin.toFixed(3)}`,
    ] : [top && top.score >= SEMANTIC_MATCH_THRESHOLD
      ? `存在相似认知，但没有可用认知通过匹配校验（最高 ${confidence.toFixed(3)}）`
      : `本地向量模型未发现达到可信阈值的相关认知（最高 ${confidence.toFixed(3)}）`],
    strategy: 'local_embedding',
    modelId,
    matches: ranked.slice(0, 8).map(item => ({ memoryId: item.memory.memoryId, score: Number(Math.max(0, item.score).toFixed(3)) })),
  }
}

export function discoverRelatedMemories(source: MemoryRecord, memories: MemoryRecord[], limit = 5) {
  return memories.filter(memory => memory.memoryId !== source.memoryId)
    .map(memory => ({ memory, score: Math.max(
      localSemanticSimilarity(memoryText(source), memoryText(memory)),
      ...source.scope.flatMap(left => memory.scope.map(right => localSemanticSimilarity(left, right))),
    ) }))
    .filter(item => item.score >= 0.18)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, Math.min(limit, 20)))
}

export interface EmbeddingRelatedOptions {
  limit?: number
  minScore?: number
}

/**
 * Discover semantically related memories using real dense embedding vectors
 * (content/profile/scope chunks) instead of surface character bigrams.
 */
export function discoverRelatedMemoriesByEmbeddings(
  source: MemoryRecord,
  vectorsByMemoryId: ReadonlyMap<string, readonly (readonly number[])[]>,
  memories: readonly MemoryRecord[],
  options: EmbeddingRelatedOptions = {},
): Array<{ memory: MemoryRecord; score: number }> {
  const sourceVectors = vectorsByMemoryId.get(source.memoryId)
  if (!sourceVectors?.length) return []
  const minScore = options.minScore ?? 0.52
  const limit = Math.max(0, Math.min(options.limit ?? 5, 20))
  const results: Array<{ memory: MemoryRecord; score: number }> = []
  for (const candidate of memories) {
    if (candidate.memoryId === source.memoryId) continue
    const targetVectors = vectorsByMemoryId.get(candidate.memoryId)
    if (!targetVectors?.length) continue
    let best = -1
    for (const left of sourceVectors) {
      for (const right of targetVectors) {
        const sim = cosineSimilarity(left, right)
        if (sim > best) best = sim
      }
    }
    if (best >= minScore) {
      results.push({ memory: candidate, score: Number(best.toFixed(4)) })
    }
  }
  return results.sort((a, b) => b.score - a.score).slice(0, limit)
}

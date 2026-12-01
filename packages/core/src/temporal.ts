import type { MemoryRecord } from './memory.js'

export interface AbsolutizedTemporalContent {
  content: string
  anchorAt: string
  originalExpression: string
  impliesState: boolean
}

/** Conservatively anchor legacy Chinese relative-time wording to record creation time. */
export function absolutizeLegacyRelativeTime(content: unknown, createdAt: string): AbsolutizedTemporalContent | null {
  if (typeof content !== 'string' || !content.trim()) return null
  if (/^截至\d{4}年\d{1,2}月（以记忆写入时间为锚点）/u.test(content)) return null
  const anchor = new Date(createdAt)
  if (Number.isNaN(anchor.getTime())) return null
  const year = anchor.getUTCFullYear()
  const month = anchor.getUTCMonth() + 1
  const expressions = content.match(/最近几年|近几年|这几年|过去几年|近期|最近|今年|去年|上个月|这个月|本月|前段时间|这段时间|当前|目前|现阶段|现在|年底|正在/gu) ?? []
  if (!expressions.length) return null

  let normalized = content
    .replace(/今年/gu, `${year}年`)
    .replace(/去年/gu, `${year - 1}年`)
    .replace(/(?<!\d{4}年)年底/gu, `${year}年底`)
  const needsAnchor = /最近几年|近几年|这几年|过去几年|近期|最近|上个月|这个月|本月|前段时间|这段时间|当前|目前|现阶段|现在|正在/gu.test(normalized)
  if (needsAnchor) normalized = `截至${year}年${month}月（以记忆写入时间为锚点），${normalized}`
  if (normalized === content) return null
  return {
    content: normalized,
    anchorAt: createdAt,
    originalExpression: [...new Set(expressions)].join('、'),
    impliesState: expressions.some((value) => /近期|最近|当前|目前|现阶段|现在|正在|年底/u.test(value)),
  }
}

export interface TemporalRecallWeight {
  /** Evidence confidence is never changed merely because time passed. */
  truthConfidence: number
  /** Current retrieval prominence; independent from whether the memory is true. */
  salience: number
  ageDays: number
  halfLifeDays: number | null
}

/** Current applicability, separate from both truth and retrieval prominence. */
export function temporalValidity(memory: MemoryRecord, now: Date = new Date()): number {
  const temporal = memory.temporal
  if (!temporal || temporal.kind === 'timeless') return 1
  if (temporal.status === 'cancelled' || temporal.status === 'ended') return 0
  if (temporal.status === 'uncertain') return 0.7
  const end = parsedTime(temporal.endAt)
  if (temporal.kind === 'state' && end !== null && end < now.getTime()) return 0
  return 1
}

function parsedTime(value?: string): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Time affects retrieval prominence, never historical truth. Stable memories do
 * not decay. Dynamic states fade quickly; completed episodes fade only toward a
 * non-zero floor and remain available whenever semantic relevance is strong.
 */
export function temporalRecallWeight(memory: MemoryRecord, now: Date = new Date()): TemporalRecallWeight {
  const temporal = memory.temporal
  const isDynamicState = memory.isDynamic || temporal?.kind === 'state'
  const isEpisode = memory.type === 'episodic' || temporal?.kind === 'event'
  if (!isDynamicState && !isEpisode) {
    return { truthConfidence: memory.confidence, salience: 1, ageDays: 0, halfLifeDays: null }
  }

  const reference = parsedTime(temporal?.endAt)
    ?? parsedTime(temporal?.startAt)
    ?? parsedTime(memory.lastVerifiedAt)
    ?? parsedTime(temporal?.anchorAt)
    ?? parsedTime(temporal?.observedAt)
  if (reference === null) {
    return { truthConfidence: memory.confidence, salience: 1, ageDays: 0, halfLifeDays: null }
  }

  const ageDays = Math.max(0, (now.getTime() - reference) / 86_400_000)
  const halfLifeDays = isDynamicState ? 90 : 365
  const floor = isDynamicState ? 0.2 : 0.35
  const salience = floor + (1 - floor) * 2 ** (-ageDays / halfLifeDays)
  return {
    truthConfidence: memory.confidence,
    salience: Number(salience.toFixed(6)),
    ageDays: Number(ageDays.toFixed(3)),
    halfLifeDays,
  }
}

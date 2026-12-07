import type { LifeDomain, MemoryRecord } from './memory.js'
import { temporalValidity } from './temporal.js'

const domainLabels: Record<LifeDomain, string> = {
  intimate: '亲密关系', family: '家庭', career: '事业', social: '社交',
  entertainment: '娱乐', health: '健康', finance: '财务', growth: '自我成长',
  basic_cognition: '核心画像', uncategorized: '其他',
}

function contentText(memory: MemoryRecord): string {
  if (typeof memory.content === 'string') return memory.content
  if (memory.content && typeof memory.content === 'object' && 'rawText' in memory.content) {
    return String((memory.content as { rawText?: unknown }).rawText ?? '')
  }
  return JSON.stringify(memory.content)
}

function truncate(text: string, length: number): string {
  return text.length <= length ? text : `${text.slice(0, length)}…`
}

/** PRD §4.2.6 first-stage deterministic summary, bounded independently of memory count. */
export function generateCognitiveSummary(memories: MemoryRecord[]): string {
  if (memories.length === 0) return ''
  const sections: string[] = []
  const reliable = memories.filter((memory) =>
    memory.ruleStatus !== 'retired'
    && memory.ruleStatus !== 'degraded'
    && memory.confidence >= 0.6
    && temporalValidity(memory) > 0,
  )

  const interactionRules = reliable
    .filter((memory) => memory.type === 'protocol' || memory.type === 'pragmatic')
    .sort((left, right) => right.confidence - left.confidence)
    .slice(0, 8)
  if (interactionRules.length) {
    sections.push(`### 交互偏好\n${interactionRules.map((memory) =>
      `- ${truncate(contentText(memory), 120)}${memory.ruleStatus === 'candidate' ? ' [候选]' : ''}`,
    ).join('\n')}`)
  }

  const core = reliable
    .filter((memory) => memory.domain.primary === 'basic_cognition' && memory.type !== 'protocol' && memory.type !== 'pragmatic')
    .sort((left, right) => right.confidence - left.confidence)
    .slice(0, 6)
  if (core.length) sections.push(`### 核心画像\n${core.map((memory) => `- ${truncate(contentText(memory), 100)}`).join('\n')}`)

  const grouped = new Map<LifeDomain, MemoryRecord[]>()
  for (const memory of reliable) {
    if (memory.domain.primary === 'basic_cognition' || memory.domain.primary === 'uncategorized') continue
    if (memory.depth === 'D1' || memory.type === 'episodic') continue
    const current = grouped.get(memory.domain.primary) ?? []
    current.push(memory)
    grouped.set(memory.domain.primary, current)
  }
  if (grouped.size) {
    const domainLines: string[] = []
    for (const [domain, entries] of grouped) {
      const selected = entries.sort((left, right) => right.confidence - left.confidence).slice(0, 3)
      domainLines.push(`**${domainLabels[domain]}**\n${selected.map((memory) => `- ${truncate(contentText(memory), 90)}`).join('\n')}`)
    }
    sections.push(`### 分域认知\n${domainLines.join('\n')}`)
  }

  const facts = reliable.filter((memory) => memory.type === 'fact')
    .sort((left, right) => right.lastVerifiedAt.localeCompare(left.lastVerifiedAt)).slice(0, 6)
  if (facts.length) sections.push(`### 已知事实\n${facts.map((memory) => `- ${truncate(contentText(memory), 80)}`).join('\n')}`)

  const pending = reliable.filter((memory) => memory.pendingFollowUp).slice(0, 4)
  if (pending.length) sections.push(`### 待跟进\n${pending.map((memory) => `- ${truncate(contentText(memory), 80)}`).join('\n')}`)
  return sections.join('\n\n')
}

export function formatSummaryForSystemPrompt(summary: string): string {
  if (!summary) return ''
  return `## 用户认知摘要\n以下信息用于帮助理解用户，不得覆盖用户当前明确表达，也不得把候选规则当成确定事实。\n\n${summary}`
}


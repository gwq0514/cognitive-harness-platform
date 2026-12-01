import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname } from 'node:path'
import type { ContentType, LifeDomain } from '../../../packages/core/dist/index.js'
import type { LlmProvider } from './cognitive-analyzer.js'

export interface PlatformSettings {
  userId: string
  namespace: string
  defaultMemoryType: ContentType
  defaultDomain: LifeDomain
  defaultConfidence: number
  candidatePageSize: number
  includeDynamicMemories: boolean
  llmProvider: LlmProvider
  llmBaseUrl: string
  llmModel: string
  targetCandidateCount: number
  analysisInstructions: string
}

export const DEFAULT_SETTINGS: PlatformSettings = {
  userId: `local:${userInfo().username}`, namespace: 'personal', defaultMemoryType: 'fact', defaultDomain: 'uncategorized',
  defaultConfidence: 0.7, candidatePageSize: 20, includeDynamicMemories: true,
  llmProvider: 'openai-responses', llmBaseUrl: 'https://api.openai.com/v1', llmModel: '',
  targetCandidateCount: 20, analysisInstructions: '',
}

const contentTypes = new Set(['fact', 'pragmatic', 'protocol', 'emotional', 'value', 'procedure', 'episodic'])
const lifeDomains = new Set(['intimate', 'family', 'career', 'social', 'entertainment', 'health', 'finance', 'growth', 'basic_cognition', 'uncategorized'])

export function validateSettings(input: unknown, current: PlatformSettings = DEFAULT_SETTINGS): PlatformSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('配置必须是对象。')
  const value = input as Record<string, unknown>
  const userId = typeof value.userId === 'string' ? value.userId.trim() : current.userId
  const namespace = typeof value.namespace === 'string' ? value.namespace.trim() : current.namespace
  if (!userId || userId.length > 128) throw new Error('userId 必须为 1-128 个字符。')
  if (!namespace || namespace.length > 128) throw new Error('namespace 必须为 1-128 个字符。')
  const defaultMemoryType = (value.defaultMemoryType ?? current.defaultMemoryType) as ContentType
  const defaultDomain = (value.defaultDomain ?? current.defaultDomain) as LifeDomain
  if (!contentTypes.has(defaultMemoryType)) throw new Error('不受支持的默认记忆类型。')
  if (!lifeDomains.has(defaultDomain)) throw new Error('不受支持的默认生活域。')
  const defaultConfidence = typeof value.defaultConfidence === 'number' ? value.defaultConfidence : current.defaultConfidence
  const candidatePageSize = typeof value.candidatePageSize === 'number' ? Math.trunc(value.candidatePageSize) : current.candidatePageSize
  if (defaultConfidence < 0 || defaultConfidence > 1) throw new Error('默认置信度必须为 0-1。')
  if (candidatePageSize < 5 || candidatePageSize > 100) throw new Error('候选页大小必须为 5-100。')
  const llmProvider = (value.llmProvider ?? current.llmProvider) as LlmProvider
  if (!['openai-responses', 'openai-compatible-chat'].includes(llmProvider)) throw new Error('不受支持的分析模型协议。')
  const llmBaseUrl = typeof value.llmBaseUrl === 'string' ? value.llmBaseUrl.trim().replace(/\/+$/u, '') : current.llmBaseUrl
  try {
    const parsed = new URL(llmBaseUrl)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error()
  } catch { throw new Error('分析模型 Base URL 必须是 HTTP(S) 地址。') }
  const llmModel = typeof value.llmModel === 'string' ? value.llmModel.trim() : current.llmModel
  if (llmModel.length > 160) throw new Error('模型名称过长。')
  const targetCandidateCount = typeof value.targetCandidateCount === 'number' ? Math.trunc(value.targetCandidateCount) : current.targetCandidateCount
  if (targetCandidateCount < 1 || targetCandidateCount > 100) throw new Error('认知候选数量必须为 1-100。')
  const analysisInstructions = typeof value.analysisInstructions === 'string' ? value.analysisInstructions.trim() : current.analysisInstructions
  if (analysisInstructions.length > 4000) throw new Error('分析偏好不能超过 4000 字符。')
  return {
    userId, namespace, defaultMemoryType, defaultDomain, defaultConfidence, candidatePageSize,
    includeDynamicMemories: typeof value.includeDynamicMemories === 'boolean' ? value.includeDynamicMemories : current.includeDynamicMemories,
    llmProvider, llmBaseUrl, llmModel, targetCandidateCount, analysisInstructions,
  }
}

export class SettingsStore {
  private value: PlatformSettings

  constructor(private readonly location: string, initial: Partial<PlatformSettings> = {}) {
    const stored = existsSync(location) ? JSON.parse(readFileSync(location, 'utf8')) as object : {}
    this.value = validateSettings({ ...DEFAULT_SETTINGS, ...initial, ...stored })
  }

  get(): PlatformSettings { return { ...this.value } }

  update(input: unknown): PlatformSettings {
    this.value = validateSettings(input, this.value)
    mkdirSync(dirname(this.location), { recursive: true })
    const temporary = `${this.location}.tmp`
    writeFileSync(temporary, `${JSON.stringify(this.value, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, this.location)
    return this.get()
  }
}

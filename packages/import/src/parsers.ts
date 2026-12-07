import type { HistoryMessage } from './index.js'

export interface ParsedHistory {
  messages: HistoryMessage[]
  conversationCount: number
  rejected: Array<{ reference?: string; reason: string }>
}

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function timestamp(value: unknown, fallback?: unknown): string {
  const candidate = value ?? fallback
  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    return new Date(candidate < 10_000_000_000 ? candidate * 1000 : candidate).toISOString()
  }
  if (typeof candidate === 'string' && !Number.isNaN(Date.parse(candidate))) return new Date(candidate).toISOString()
  return new Date(0).toISOString()
}

function textFromParts(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textFromParts).filter(Boolean).join('\n')
  if (!isObject(value)) return ''
  if (typeof value.text === 'string') return value.text
  if (typeof value.content === 'string') return value.content
  if (Array.isArray(value.parts)) return textFromParts(value.parts)
  if (Array.isArray(value.content)) return textFromParts(value.content)
  return ''
}

function role(value: unknown): HistoryMessage['role'] | null {
  if (value === 'user' || value === 'assistant' || value === 'system' || value === 'tool') return value
  return null
}

function genericMessages(conversation: JsonObject, fallbackId: string, rejected: ParsedHistory['rejected']): HistoryMessage[] {
  const conversationId = asString(conversation.id) ?? asString(conversation.conversationId) ?? asString(conversation.sessionID) ?? fallbackId
  const rawMessages = Array.isArray(conversation.messages) ? conversation.messages : []
  return rawMessages.flatMap((raw, index) => {
    if (!isObject(raw)) return []
    const rawRole = role(raw.role ?? (isObject(raw.author) ? raw.author.role : undefined) ?? (isObject(raw.info) ? raw.info.role : undefined))
    const messageId = asString(raw.id) ?? asString(raw.messageId) ?? (isObject(raw.info) ? asString(raw.info.id) : undefined) ?? `${conversationId}:${index}`
    if (!rawRole) {
      rejected.push({ reference: messageId, reason: '消息角色缺失或不受支持' })
      return []
    }
    const content = textFromParts(raw.content ?? raw.parts ?? raw.text)
    if (!content.trim()) return []
    return [{
      conversationId,
      messageId,
      role: rawRole,
      content,
      timestamp: timestamp(raw.timestamp ?? raw.create_time ?? raw.createdAt, conversation.create_time ?? conversation.createdAt),
      sourceRef: asString(raw.sourceRef),
    }]
  })
}

/** Parse the `conversations.json` shape produced by ChatGPT data export. */
export function parseChatGptExport(input: unknown): ParsedHistory {
  const rejected: ParsedHistory['rejected'] = []
  const conversations = Array.isArray(input)
    ? input
    : isObject(input) && Array.isArray(input.conversations) ? input.conversations : []
  const messages: HistoryMessage[] = []
  let conversationCount = 0

  for (const [conversationIndex, rawConversation] of conversations.entries()) {
    if (!isObject(rawConversation)) continue
    const conversationId = asString(rawConversation.id) ?? asString(rawConversation.conversation_id) ?? `chatgpt:${conversationIndex}`
    if (!isObject(rawConversation.mapping)) {
      const generic = genericMessages(rawConversation, conversationId, rejected)
      if (generic.length) conversationCount += 1
      messages.push(...generic)
      continue
    }

    const mapping = rawConversation.mapping as Record<string, unknown>
    const orderedNodeIds: string[] = []
    const currentNode = asString(rawConversation.current_node)
    if (currentNode && mapping[currentNode]) {
      const seen = new Set<string>()
      let nodeId: string | undefined = currentNode
      while (nodeId && !seen.has(nodeId)) {
        seen.add(nodeId)
        orderedNodeIds.unshift(nodeId)
        const node: unknown = mapping[nodeId]
        nodeId = isObject(node) ? asString(node.parent) : undefined
      }
    } else {
      orderedNodeIds.push(...Object.keys(mapping).sort((left, right) => {
        const leftNode = mapping[left]
        const rightNode = mapping[right]
        const leftTime = isObject(leftNode) && isObject(leftNode.message) ? Number(leftNode.message.create_time ?? 0) : 0
        const rightTime = isObject(rightNode) && isObject(rightNode.message) ? Number(rightNode.message.create_time ?? 0) : 0
        return leftTime - rightTime
      }))
    }

    let acceptedInConversation = 0
    for (const nodeId of orderedNodeIds) {
      const node = mapping[nodeId]
      if (!isObject(node) || !isObject(node.message)) continue
      const rawMessage = node.message
      const rawRole = isObject(rawMessage.author) ? role(rawMessage.author.role) : null
      if (!rawRole) continue
      const content = textFromParts(rawMessage.content)
      if (!content.trim()) continue
      messages.push({
        conversationId,
        messageId: asString(rawMessage.id) ?? nodeId,
        role: rawRole,
        content,
        timestamp: timestamp(rawMessage.create_time, rawConversation.create_time),
        sourceRef: `chatgpt-export:${conversationId}:${nodeId}`,
      })
      acceptedInConversation += 1
    }
    if (acceptedInConversation) conversationCount += 1
  }

  if (!Array.isArray(input) && !(isObject(input) && Array.isArray(input.conversations))) {
    rejected.push({ reason: '未找到 ChatGPT conversations.json 数组' })
  }
  return { messages, conversationCount, rejected }
}

function parseJsonOrJsonLines(input: unknown): unknown {
  if (typeof input !== 'string') return input
  try { return JSON.parse(input) } catch {
    const values = input.split(/\r?\n/u).filter((line) => line.trim()).map((line) => JSON.parse(line))
    return values
  }
}

function teleAgentEventMessage(event: JsonObject, fallbackConversationId: string): HistoryMessage | null {
  const eventType = asString(event.type)
  if (!eventType || !isObject(event.data)) return null
  const data = event.data
  let message: JsonObject | null = null
  let eventRole: HistoryMessage['role'] | null = null
  if (eventType === 'user/message') { message = data; eventRole = 'user' }
  else if (eventType === 'assistant/message' && isObject(data.message)) { message = data.message; eventRole = 'assistant' }
  else if (eventType === 'tool/result' && isObject(data.message)) { message = data.message; eventRole = 'tool' }
  if (!message || !eventRole) return null
  const content = textFromParts(message.content)
  if (!content.trim()) return null
  return {
    conversationId: asString(event.sessionId) ?? asString(event.conversationId) ?? fallbackConversationId,
    messageId: asString(message.id) ?? `${fallbackConversationId}:${String(event.seq ?? Math.random())}`,
    role: eventRole,
    content,
    timestamp: timestamp(event.time),
    sourceRef: `teleagent-event:${String(event.seq ?? '')}`,
  }
}

/** Parse common TeleAgent/OpenCode exports: conversations, sessions, flat messages, JSON, or JSONL events. */
export function parseTeleAgentHistory(rawInput: unknown): ParsedHistory {
  const input = parseJsonOrJsonLines(rawInput)
  const rejected: ParsedHistory['rejected'] = []
  const messages: HistoryMessage[] = []
  const conversationIds = new Set<string>()

  const rootItems = Array.isArray(input)
    ? input
    : isObject(input) && Array.isArray(input.sessions) ? input.sessions
      : isObject(input) && Array.isArray(input.conversations) ? input.conversations
        : isObject(input) && Array.isArray(input.messages) ? [{ id: input.id ?? 'teleagent-import', messages: input.messages }] : []

  for (const [index, item] of rootItems.entries()) {
    if (!isObject(item)) continue
    const fallbackId = asString(item.id) ?? asString(item.sessionId) ?? asString(item.conversationId) ?? `teleagent:${index}`
    const event = teleAgentEventMessage(item, fallbackId)
    if (event) {
      messages.push(event)
      conversationIds.add(event.conversationId)
      continue
    }
    if (Array.isArray(item.events)) {
      for (const rawEvent of item.events) {
        if (!isObject(rawEvent)) continue
        const parsed = teleAgentEventMessage({ ...rawEvent, sessionId: fallbackId }, fallbackId)
        if (parsed) { messages.push(parsed); conversationIds.add(parsed.conversationId) }
      }
      continue
    }
    if (Array.isArray(item.messages)) {
      const parsed = genericMessages(item, fallbackId, rejected)
      messages.push(...parsed)
      if (parsed.length) conversationIds.add(fallbackId)
      continue
    }
    if ('role' in item || 'info' in item) {
      const conversationId = asString(item.conversationId) ?? asString(item.sessionID)
        ?? (isObject(item.info) ? asString(item.info.sessionID) : undefined) ?? fallbackId
      const parsed = genericMessages({ id: conversationId, messages: [item] }, conversationId, rejected)
      messages.push(...parsed)
      if (parsed.length) conversationIds.add(conversationId)
    }
  }

  if (!rootItems.length) rejected.push({ reason: '未找到 TeleAgent 会话、消息或事件数组' })
  return { messages, conversationCount: conversationIds.size, rejected }
}

function cleanAntigravityUserText(raw: string): string {
  const matches = [...raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gu)]
  if (matches.length) {
    return matches.map((m) => m[1].trim()).filter(Boolean).join('\n\n')
  }
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gu, '')
    .trim()
}

/**
 * Parse Antigravity conversation transcripts (`transcript.jsonl` / `transcript_full.jsonl`).
 * Keeps explicit user inputs and non-empty planner responses while skipping tool outputs.
 */
export function parseAntigravityTranscript(rawInput: unknown, fallbackConversationId = 'antigravity-session'): ParsedHistory {
  const rejected: ParsedHistory['rejected'] = []
  let items: unknown[] = []
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed)
        items = Array.isArray(parsed) ? parsed : [parsed]
      } catch {
        for (const [lineIndex, line] of trimmed.split(/\r?\n/u).entries()) {
          if (!line.trim()) continue
          try {
            items.push(JSON.parse(line))
          } catch {
            rejected.push({ reference: `line:${lineIndex + 1}`, reason: '无法解析 JSONL 行' })
          }
        }
      }
    }
  } else if (Array.isArray(rawInput)) {
    items = rawInput
  }

  const messages: HistoryMessage[] = []
  const conversationIds = new Set<string>()
  for (const [index, entry] of items.entries()) {
    if (!isObject(entry)) continue
    const type = asString(entry.type)
    const source = asString(entry.source)
    const stepIndex = typeof entry.step_index === 'number' && Number.isFinite(entry.step_index) ? entry.step_index : index
    const conversationId = asString(entry.conversation_id) ?? asString(entry.conversationId) ?? fallbackConversationId

    if (type === 'USER_INPUT' && (!source || source === 'USER_EXPLICIT')) {
      const rawContent = typeof entry.content === 'string' ? entry.content : textFromParts(entry.content)
      const content = cleanAntigravityUserText(rawContent)
      if (!content) continue
      messages.push({
        conversationId,
        messageId: `${conversationId}:step:${stepIndex}`,
        role: 'user',
        content,
        timestamp: timestamp(entry.created_at),
        sourceRef: `antigravity:${conversationId}:step:${stepIndex}`,
      })
      conversationIds.add(conversationId)
    } else if (type === 'PLANNER_RESPONSE' && (!source || source === 'MODEL')) {
      const content = typeof entry.content === 'string' ? entry.content.trim() : ''
      if (!content) continue
      messages.push({
        conversationId,
        messageId: `${conversationId}:step:${stepIndex}`,
        role: 'assistant',
        content,
        timestamp: timestamp(entry.created_at),
        sourceRef: `antigravity:${conversationId}:step:${stepIndex}`,
      })
      conversationIds.add(conversationId)
    }
  }

  if (!messages.length && !rejected.length) {
    rejected.push({ reason: '未找到有效的 Antigravity 对话消息' })
  }
  return { messages, conversationCount: conversationIds.size, rejected }
}

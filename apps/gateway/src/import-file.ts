import { strFromU8, unzipSync } from 'fflate'
import { parseChatGptExport, parseTeleAgentHistory, type HistoryMessage, type ParsedHistory } from '../../../packages/import/dist/index.js'

export type ImportPlatform = 'chatgpt' | 'teleagent'

function parseJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return text }
}

function combine(parts: ParsedHistory[]): ParsedHistory {
  const messages: HistoryMessage[] = []
  const rejected: ParsedHistory['rejected'] = []
  let conversationCount = 0
  for (const part of parts) {
    messages.push(...part.messages)
    rejected.push(...part.rejected)
    conversationCount += part.conversationCount
  }
  return { messages, rejected, conversationCount }
}

export function parseHistoryFile(platform: ImportPlatform, filename: string, bytes: Uint8Array): ParsedHistory {
  const parser = platform === 'chatgpt' ? parseChatGptExport : parseTeleAgentHistory
  if (!filename.toLowerCase().endsWith('.zip')) return parser(parseJson(strFromU8(bytes)))

  const archive = unzipSync(bytes)
  const parsed: ParsedHistory[] = []
  for (const [path, fileBytes] of Object.entries(archive)) {
    const basename = path.split('/').pop() ?? path
    const lower = basename.toLowerCase()
    const matches = platform === 'chatgpt'
      ? /^conversations(?:[-_]\d+)?\.json$/u.test(lower)
      : /\.(?:json|jsonl|ndjson)$/u.test(lower)
    if (matches) parsed.push(parser(parseJson(strFromU8(fileBytes))))
  }
  if (!parsed.length) return { messages: [], conversationCount: 0, rejected: [{ reason: `ZIP 中未找到 ${platform} 历史 JSON 文件` }] }
  return combine(parsed)
}

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import { parseAntigravityTranscript, parseChatGptExport, parseTeleAgentHistory, type HistoryMessage, type ParsedHistory } from '../../../packages/import/dist/index.js'

export type ImportPlatform = 'chatgpt' | 'teleagent' | 'antigravity'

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
  const parser = platform === 'chatgpt'
    ? parseChatGptExport
    : platform === 'antigravity'
      ? (input: unknown) => parseAntigravityTranscript(input, filename.replace(/\.[^.]+$/u, '') || 'antigravity-upload')
      : parseTeleAgentHistory
  if (!filename.toLowerCase().endsWith('.zip')) {
    const raw = strFromU8(bytes)
    return parser(platform === 'antigravity' ? raw : parseJson(raw))
  }

  const archive = unzipSync(bytes)
  const parsed: ParsedHistory[] = []
  for (const [path, fileBytes] of Object.entries(archive)) {
    const basename = path.split('/').pop() ?? path
    const lower = basename.toLowerCase()
    const matches = platform === 'chatgpt'
      ? /^conversations(?:[-_]\d+)?\.json$/u.test(lower)
      : /\.(?:json|jsonl|ndjson)$/u.test(lower)
    if (matches) {
      const raw = strFromU8(fileBytes)
      parsed.push(platform === 'antigravity'
        ? parseAntigravityTranscript(raw, path.split('/').slice(-3, -2)[0] || basename)
        : parser(parseJson(raw)))
    }
  }
  if (!parsed.length) return { messages: [], conversationCount: 0, rejected: [{ reason: `ZIP 中未找到 ${platform} 历史 JSON 文件` }] }
  return combine(parsed)
}

export function scanLocalAntigravityTranscripts(
  brainDirectory = process.env.ANTIGRAVITY_BRAIN_DIR?.trim() || join(homedir(), '.gemini', 'antigravity', 'brain'),
  maxSessions = 30,
): ParsedHistory & { scannedFiles: number; brainDirectory: string } {
  if (!existsSync(brainDirectory)) {
    return {
      messages: [],
      conversationCount: 0,
      rejected: [{ reason: `未找到 Antigravity 本地会话目录：${brainDirectory}` }],
      scannedFiles: 0,
      brainDirectory,
    }
  }
  const candidates: Array<{ conversationId: string; path: string; mtimeMs: number }> = []
  for (const entry of readdirSync(brainDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const transcriptPath = join(brainDirectory, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
    if (!existsSync(transcriptPath)) continue
    try {
      const stat = statSync(transcriptPath)
      if (stat.isFile() && stat.size > 0) {
        candidates.push({ conversationId: entry.name, path: transcriptPath, mtimeMs: stat.mtimeMs })
      }
    } catch {
      // Ignore unreadable directories
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const selected = candidates.slice(0, Math.max(1, Math.min(200, Math.trunc(maxSessions))))
  const parts = selected.map((item) => parseAntigravityTranscript(readFileSync(item.path, 'utf8'), item.conversationId))
  return { ...combine(parts), scannedFiles: selected.length, brainDirectory }
}

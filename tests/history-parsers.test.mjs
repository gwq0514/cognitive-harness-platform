import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { ChatGptHistoryAdapter } from '../adapters/chatgpt/dist/index.js'
import { parseHistoryFile } from '../apps/gateway/dist/import-file.js'
import { parseChatGptExport, parseTeleAgentHistory } from '../packages/import/dist/index.js'
import { CognitiveHarnessService } from '../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'

test('parses the active branch from a ChatGPT conversations.json export', () => {
  const parsed = parseChatGptExport([{
    id: 'chat-1', title: 'Preferences', create_time: 1_700_000_000, current_node: 'assistant-new',
    mapping: {
      root: { id: 'root', parent: null, message: null, children: ['user'] },
      user: { id: 'user', parent: 'root', children: ['assistant-old', 'assistant-new'], message: {
        id: 'message-user', author: { role: 'user' }, create_time: 1_700_000_001,
        content: { content_type: 'text', parts: ['我喜欢先讨论再执行'] },
      } },
      'assistant-old': { id: 'assistant-old', parent: 'user', children: [], message: {
        id: 'old', author: { role: 'assistant' }, create_time: 1_700_000_002,
        content: { content_type: 'text', parts: ['被放弃的分支'] },
      } },
      'assistant-new': { id: 'assistant-new', parent: 'user', children: [], message: {
        id: 'new', author: { role: 'assistant' }, create_time: 1_700_000_003,
        content: { content_type: 'text', parts: ['当前分支'] },
      } },
    },
  }])

  assert.equal(parsed.conversationCount, 1)
  assert.deepEqual(parsed.messages.map((message) => message.messageId), ['message-user', 'new'])
  assert.equal(parsed.messages[0].role, 'user')
  assert.equal(parsed.messages[0].timestamp, '2023-11-14T22:13:21.000Z')
})

test('parses TeleAgent conversation arrays and JSONL session events', () => {
  const conversations = parseTeleAgentHistory({ sessions: [{
    id: 'session-a',
    messages: [
      { id: 'u1', role: 'user', content: '我在学习法语', timestamp: '2026-09-20T00:00:00Z' },
      { id: 'a1', role: 'assistant', content: '好的', timestamp: '2026-09-20T00:00:01Z' },
    ],
  }] })
  assert.equal(conversations.conversationCount, 1)
  assert.equal(conversations.messages.length, 2)

  const jsonl = [
    JSON.stringify({ type: 'user/message', sessionId: 'session-b', seq: 1, time: 1_700_000_000_000, data: { id: 'u2', content: [{ type: 'text', text: '用户文本' }] } }),
    JSON.stringify({ type: 'assistant/message', sessionId: 'session-b', seq: 2, time: 1_700_000_001_000, data: { message: { id: 'a2', content: [{ type: 'text', text: '助手文本' }] } } }),
  ].join('\n')
  const events = parseTeleAgentHistory(jsonl)
  assert.equal(events.conversationCount, 1)
  assert.deepEqual(events.messages.map((message) => message.role), ['user', 'assistant'])
})

test('reports unsupported export roots without inventing messages', () => {
  const chatgpt = parseChatGptExport({ something: true })
  const teleagent = parseTeleAgentHistory({ something: true })
  assert.equal(chatgpt.messages.length, 0)
  assert.equal(teleagent.messages.length, 0)
  assert.equal(chatgpt.rejected.length, 1)
  assert.equal(teleagent.rejected.length, 1)
})

test('imports ChatGPT export through an owner-bound adapter', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cognitive-harness-chatgpt-'))
  const platform = new CognitiveHarnessService(new SqliteImportRepository(join(directory, 'memory.sqlite')))
  const adapter = new ChatGptHistoryAdapter(platform, { userId: 'chatgpt-owner', namespace: 'personal' })
  const result = adapter.importExport([{ id: 'chat', messages: [{ id: 'u', role: 'user', content: '用户喜欢步行', timestamp: '2026-09-20T00:00:00Z' }] }])
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0].userId, 'chatgpt-owner')
  assert.equal(platform.listPendingCandidates('someone-else', 'personal').length, 0)
})

test('reads numbered ChatGPT conversation files directly from the official ZIP shape', () => {
  const conversation = [{ id: 'zip-chat', messages: [{ id: 'u', role: 'user', content: '来自 ZIP 的对话', timestamp: '2026-09-20T00:00:00Z' }] }]
  const archive = zipSync({
    'export/conversations_1.json': strToU8(JSON.stringify(conversation)),
    'export/account.json': strToU8(JSON.stringify({ email: 'not-imported@example.com' })),
  })
  const parsed = parseHistoryFile('chatgpt', 'chatgpt-export.zip', archive)
  assert.equal(parsed.conversationCount, 1)
  assert.equal(parsed.messages.length, 1)
  assert.equal(parsed.messages[0].content, '来自 ZIP 的对话')
})

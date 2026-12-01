import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DshCognitiveMemoryService } from '../adapters/dsh/dist/index.js'
import { TeleAgentToolExecutor } from '../adapters/teleagent-mcp/dist/tools.js'
import { CognitiveHarnessService } from '../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'

test('TeleAgent and DSH share one owner-scoped SQLite memory space', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cognitive-harness-cross-adapter-'))
  const databasePath = join(directory, 'memory.sqlite')
  const owner = { userId: 'shared-user', namespace: 'personal' }
  const teleagent = new TeleAgentToolExecutor(
    new CognitiveHarnessService(new SqliteImportRepository(databasePath)), owner,
  )
  const dsh = new DshCognitiveMemoryService(
    new CognitiveHarnessService(new SqliteImportRepository(databasePath)), owner,
  )

  const teleagentImport = teleagent.execute('cognitive_import_history', {
    sourceAgent: 'teleagent', format: 'test',
    messages: [{
      conversationId: 'teleagent-conversation', messageId: 'teleagent-message', role: 'user',
      content: '用户喜欢手冲咖啡', timestamp: '2026-09-20T08:00:00Z',
    }],
  })
  teleagent.execute('cognitive_accept_candidate', {
    candidateId: teleagentImport.candidates[0].candidateId,
    type: 'fact', content: '用户喜欢手冲咖啡', domain: { primary: 'entertainment' }, confidence: 0.9,
  })
  assert.equal(dsh.searchMemory('手冲咖啡').primary.length, 1)

  const dshImport = dsh.ingestUserMessage({
    conversationId: 'dsh-conversation', messageId: 'dsh-message',
    content: '用户正在学习西班牙语', timestamp: '2026-09-20T08:01:00Z',
  })
  dsh.acceptCandidate(dshImport.candidates[0].candidateId, {
    type: 'fact', content: '用户正在学习西班牙语', domain: { primary: 'growth' }, confidence: 0.95,
  })
  assert.equal(teleagent.execute('cognitive_recall', { keyword: '西班牙语' }).primary.length, 1)
})

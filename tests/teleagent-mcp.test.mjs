import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { TeleAgentToolExecutor, TELEAGENT_TOOLS } from '../adapters/teleagent-mcp/dist/tools.js'
import { CognitiveHarnessService } from '../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'

function harness(owner = { userId: 'owner-a', namespace: 'personal' }) {
  const directory = mkdtempSync(join(tmpdir(), 'cognitive-harness-mcp-'))
  const repository = new SqliteImportRepository(join(directory, 'memory.sqlite'))
  const service = new CognitiveHarnessService(repository)
  return { repository, service, executor: new TeleAgentToolExecutor(service, owner) }
}

test('publishes the owner-bound TeleAgent memory workflow', () => {
  assert.deepEqual(
    TELEAGENT_TOOLS.map((tool) => tool.name),
    [
      'cognitive_route', 'cognitive_context', 'cognitive_remember', 'cognitive_propose',
      'cognitive_import_history', 'cognitive_list_candidates', 'cognitive_accept_candidate',
      'cognitive_reject_candidate', 'cognitive_recall', 'cognitive_summary',
      'cognitive_update_memory', 'cognitive_add_association', 'cognitive_forget_memory',
      'cognitive_memory_versions', 'cognitive_list_association_candidates', 'cognitive_build_association_candidates',
      'cognitive_propose_association', 'cognitive_accept_association_candidate',
      'cognitive_reject_association_candidate',
    ],
  )
  assert.ok(TELEAGENT_TOOLS.every((tool) => !Object.hasOwn(tool.inputSchema.properties ?? {}, 'userId')))
  assert.ok(TELEAGENT_TOOLS.every((tool) => !Object.hasOwn(tool.inputSchema.properties ?? {}, 'namespace')))
  const importTool = TELEAGENT_TOOLS.find((tool) => tool.name === 'cognitive_import_history')
  assert.ok(importTool.inputSchema.properties.sourceAgent.enum.includes('claude'))
})

test('accepts Claude as a traceable conversation source', () => {
  const { executor } = harness()
  const imported = executor.execute('cognitive_import_history', {
    sourceAgent: 'claude', format: 'claude-live-v1',
    messages: [{
      conversationId: 'claude-conversation', messageId: 'claude-user-message', role: 'user',
      content: '复杂项目请先说明方案和权衡', timestamp: '2026-11-19T09:00:00Z',
    }],
  })
  assert.equal(imported.evidenceEvents[0].eventId, 'claude:claude-conversation:claude-user-message')
  assert.equal(imported.candidates.length, 1)
})

test('imports, reviews and recalls memory through MCP tools without accepting assistant text', () => {
  const { executor } = harness()
  const imported = executor.execute('cognitive_import_history', {
    sourceAgent: 'teleagent',
    format: 'teleagent-export-v1',
    messages: [
      { conversationId: 'conversation-1', messageId: 'user-1', role: 'user', content: '我每周三晚上跑步', timestamp: '2026-09-01T12:00:00Z' },
      { conversationId: 'conversation-1', messageId: 'assistant-1', role: 'assistant', content: '你是一名马拉松运动员', timestamp: '2026-09-01T12:00:01Z' },
    ],
  })

  assert.equal(imported.insertedEvents, 2)
  assert.equal(imported.candidates.length, 1)
  const candidates = executor.execute('cognitive_list_candidates', {})
  assert.equal(candidates.length, 1)

  const accepted = executor.execute('cognitive_accept_candidate', {
    candidateId: candidates[0].candidateId,
    type: 'fact',
    content: '用户每周三晚上跑步',
    domain: { primary: 'health' },
    depth: 'D1',
    scope: ['exercise'],
    confidence: 0.9,
  })
  assert.equal(accepted.userId, 'owner-a')

  const recalled = executor.execute('cognitive_recall', { keyword: '跑步' })
  assert.equal(recalled.primary.length, 1)
  assert.equal(recalled.primary[0].memory.memoryId, accepted.memoryId)
  assert.match(executor.execute('cognitive_summary', { format: 'system_prompt' }), /不得覆盖用户当前明确表达/)
})

test('cannot reach records outside the process owner binding', () => {
  const { repository, service, executor } = harness()
  const otherImport = service.importHistory({
    userId: 'owner-b', namespace: 'personal', sourceAgent: 'chatgpt', format: 'test',
    messages: [{ conversationId: 'c', messageId: 'm', role: 'user', content: '另一个用户的秘密', timestamp: '2026-09-01T00:00:00Z' }],
  })
  service.acceptCandidate(otherImport.candidates[0].candidateId, 'owner-b', 'personal', {
    type: 'fact', content: '另一个用户的秘密', domain: { primary: 'basic_cognition' }, confidence: 1,
  })

  assert.equal(executor.execute('cognitive_recall', { keyword: '秘密' }).primary.length, 0)
  assert.throws(() => executor.execute('cognitive_revert_import', { importBatchId: otherImport.importBatchId }), /未知工具/)
  assert.throws(() => executor.execute('cognitive_forget_memory', {
    memoryId: 'any-memory', mode: 'delete', reason: 'external delete attempt',
  }), /无权物理删除/)
  assert.equal(repository.listMemories('owner-b', 'personal').length, 1)
})

test('rejects unknown tools and empty owner identity', () => {
  const { service, executor } = harness()
  assert.throws(() => executor.execute('unknown_tool', {}), /未知工具/)
  assert.throws(() => new TeleAgentToolExecutor(service, { userId: '', namespace: 'personal' }), /userId/)
})

test('completes a real MCP stdio handshake and tool call', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cognitive-harness-mcp-e2e-'))
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), 'adapters/teleagent-mcp/dist/index.js')],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      COGNITIVE_USER_ID: 'mcp-e2e-user',
      COGNITIVE_NAMESPACE: 'test',
      COGNITIVE_MEMORY_PATH: join(directory, 'memory.sqlite'),
    },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'cognitive-harness-test', version: '0.1.0' })
  try {
    await client.connect(transport)
    const listed = await client.listTools()
    assert.equal(listed.tools.length, 19)
    const result = await client.callTool({ name: 'cognitive_list_candidates', arguments: {} })
    assert.equal(result.isError, undefined)
    assert.deepEqual(JSON.parse(result.content[0].text), [])
  } finally {
    await client.close()
  }
})

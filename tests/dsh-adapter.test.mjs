import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DshCognitiveMemoryService,
  captureDshSessionEvent,
  registerDshMemoryTools,
  toDshJsonValue,
} from '../adapters/dsh/dist/index.js'
import { CognitiveHarnessService } from '../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'
import { testEmbeddingModel } from './test-embedding.mjs'

function harness(owner = { userId: 'dsh-owner', namespace: 'personal' }) {
  const directory = mkdtempSync(join(tmpdir(), 'cognitive-harness-dsh-'))
  const repository = new SqliteImportRepository(join(directory, 'memory.sqlite'))
  const platform = new CognitiveHarnessService(repository, testEmbeddingModel())
  return { repository, platform, service: new DshCognitiveMemoryService(platform, owner) }
}

function userEvent(overrides = {}) {
  return {
    type: 'user/message',
    seq: 4,
    time: Date.parse('2026-09-20T08:00:00Z'),
    data: {
      id: 'message-1',
      role: 'user',
      content: [{ type: 'text', text: '我习惯先讨论再动手' }],
      source: { kind: 'user' },
    },
    ...overrides,
  }
}

test('captures only direct DSH user messages and imports them idempotently', () => {
  const { service } = harness()
  const session = { id: 'session-1' }

  assert.equal(captureDshSessionEvent(service, session, userEvent()), true)
  assert.equal(captureDshSessionEvent(service, session, userEvent()), true)
  assert.equal(service.listCandidates().length, 1)
  assert.equal(service.listCandidates()[0].content, '我习惯先讨论再动手')

  assert.equal(captureDshSessionEvent(service, session, userEvent({
    seq: 5,
    data: { ...userEvent().data, id: 'plugin-1', source: { kind: 'plugin', plugin: 'skills' } },
  })), false)
  assert.equal(captureDshSessionEvent(service, session, {
    type: 'assistant/message', seq: 6, time: Date.now(),
    data: { turn: 1, step: 1, message: { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: '模型的猜测' }], source: { kind: 'model', provider: 'test', model: 'test' } } },
  }), false)
  assert.equal(service.listCandidates().length, 1)
})

test('registers DSH tools and keeps candidate review in the write path', async () => {
  const { service } = harness()
  captureDshSessionEvent(service, { id: 'session-2' }, userEvent())
  const tools = []
  const sections = []
  registerDshMemoryTools({
    tools: { register: (tool) => tools.push(tool) },
    systemPrompt: { section: (section) => sections.push(section) },
  }, service)

  assert.deepEqual(tools.map((tool) => tool.name), [
    'cognitive_route', 'cognitive_context', 'cognitive_propose',
    'search_memory', 'list_memory_candidates', 'accept_memory_candidate',
    'reject_memory_candidate', 'update_memory', 'forget_memory',
    'cognitive_list_association_candidates', 'cognitive_build_association_candidates',
    'cognitive_propose_association', 'cognitive_accept_association_candidate',
    'cognitive_reject_association_candidate',
  ])
  const forgetTool = tools.find((tool) => tool.name === 'forget_memory')
  assert.match(forgetTool.description, /无权物理删除/)
  assert.match(sections[0].text, /真实用户消息会先进入待审核候选/)

  const listTool = tools.find((tool) => tool.name === 'list_memory_candidates')
  const listed = await listTool.execute({ limit: 10 })
  assert.equal(listed.candidates.length, 1)
  assert.equal(Object.hasOwn(listed.candidates[0], 'suggestedDraft'), false)
  assert.deepEqual(listed, JSON.parse(JSON.stringify(listed)))

  const acceptTool = tools.find((tool) => tool.name === 'accept_memory_candidate')
  const accepted = await acceptTool.execute({
    candidateId: listed.candidates[0].candidateId,
    type: 'protocol', content: '用户希望先讨论思路再执行', domain: 'career', confidence: 0.95,
  })
  assert.equal(accepted.memory.userId, 'dsh-owner')
  await assert.rejects(() => forgetTool.execute({
    memoryId: accepted.memory.memoryId, mode: 'delete', reason: 'external delete attempt',
  }), /must be one of \["degrade"\]/)

  const searchTool = tools.find((tool) => tool.name === 'search_memory')
  const recalled = await searchTool.execute({ keyword: '讨论' })
  assert.equal(recalled.primary.length, 1)
  assert.equal(recalled.primary[0].id, accepted.memory.memoryId)

  const routeTool = tools.find((tool) => tool.name === 'cognitive_route')
  const route = await routeTool.execute({ message: '用户希望先讨论思路再执行' })
  assert.equal(route.useMemory, true)
  const contextTool = tools.find((tool) => tool.name === 'cognitive_context')
  const context = await contextTool.execute({
    keywords: ['用户希望先讨论思路再执行'],
    domains: ['career'],
    types: ['protocol'],
    expandAssociations: false,
    maxCharacters: 900,
  })
  assert.deepEqual(context.memoryIds, [accepted.memory.memoryId])
  assert.ok(context.context.length <= 900)
  assert.match(service.recallForPrompt(), /不得覆盖用户当前明确表达/)
})

test('normalizes optional fields into lossless JSON before DSH validates tool output', () => {
  assert.deepEqual(toDshJsonValue({ present: true, omitted: undefined, nested: [undefined, 2] }), {
    present: true,
    nested: [null, 2],
  })
})

test('DSH service cannot access another owner through ids', () => {
  const { platform, service } = harness()
  const imported = platform.importHistory({
    userId: 'other-owner', namespace: 'personal', sourceAgent: 'dsh', format: 'test',
    messages: [{ conversationId: 'other', messageId: 'other-1', role: 'user', content: '其他用户的内容', timestamp: '2026-09-20T00:00:00Z' }],
  })
  const memory = platform.acceptCandidate(imported.candidates[0].candidateId, 'other-owner', 'personal', {
    type: 'fact', content: '其他用户的内容', domain: { primary: 'basic_cognition' }, confidence: 1,
  })

  assert.equal(service.searchMemory('其他用户').primary.length, 0)
  assert.equal(service.updateMemory(memory.memoryId, { confidence: 0 }, 'malicious cross-owner update'), null)
  assert.throws(() => service.forgetMemory(memory.memoryId, 'delete', 'external delete attempt'), /无权物理删除/)
})

test('rejects an empty DSH owner binding', () => {
  const { platform } = harness()
  assert.throws(() => new DshCognitiveMemoryService(platform, { userId: '', namespace: 'personal' }), /userId/)
})

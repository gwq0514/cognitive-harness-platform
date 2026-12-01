import assert from 'node:assert/strict'
import test from 'node:test'
import { CognitiveHarnessService } from '../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'
import { TeleAgentToolExecutor } from '../adapters/teleagent-mcp/dist/tools.js'
import { testEmbeddingModel } from './test-embedding.mjs'

test('live conversation proposals require user evidence, deduplicate and enter review before recall', async () => {
  const repository = new SqliteImportRepository(':memory:')
  try {
    const service = new CognitiveHarnessService(repository, testEmbeddingModel())
    const tools = new TeleAgentToolExecutor(service, { userId: 'a', namespace: 'personal' })
    const request = { sourceAgent: 'chatgpt', format: 'live', messages: [
      { conversationId: 'c', messageId: 'u', role: 'user', content: '我长期习惯先讨论方案再执行', timestamp: '2026-09-21T00:00:00Z' },
      { conversationId: 'c', messageId: 'a', role: 'assistant', content: '我猜你喜欢跑步', timestamp: '2026-09-21T00:00:01Z' },
    ] }
    const imported = tools.execute('cognitive_import_history', request)
    const inference = { content: '用户偏好先讨论方案再执行。', type: 'protocol', domain: { primary: 'career' }, depth: 'D2', confidence: 0.9, evidenceEventIds: ['chatgpt:c:u'], reason: '用户明确表达了协作顺序。' }
    const propose = (batch, item) => tools.execute('cognitive_propose', { importBatchId: batch, inferences: [item] })
    assert.throws(() => propose(imported.importBatchId, { ...inference, evidenceEventIds: ['chatgpt:c:a'] }), /真实用户证据/)
    assert.throws(() => propose(imported.importBatchId, { ...inference, evidenceEventIds: ['invented'] }), /真实用户证据/)
    const candidates = propose(imported.importBatchId, inference)
    assert.equal(candidates.length, 1)
    assert.equal((await tools.execute('cognitive_context', { keywords: ['方案'] })).memoryIds.length, 0)
    assert.equal(propose(imported.importBatchId, inference).length, 0)
    const repeated = tools.execute('cognitive_import_history', request)
    assert.equal(propose(repeated.importBatchId, inference).length, 0)
    assert.deepEqual(repeated.evidenceEvents.map(e => e.eventId), ['chatgpt:c:u', 'chatgpt:c:a'])
    assert.throws(() => propose(imported.importBatchId, { ...inference, confidence: 0.5 }), /confidence/)
    assert.throws(() => propose(imported.importBatchId, { ...inference, domain: 'career' }), /domain/)
    const labeled = propose(imported.importBatchId, { ...inference, content: '【虚构测试】用户偏好将演示项目命名为紫色灯塔。' })
    assert.equal(labeled.length, 1)
    const memory = service.acceptCandidate(candidates[0].candidateId, 'a', 'personal', candidates[0].suggestedDraft)
    const route = await tools.execute('cognitive_route', { message: '这个复杂项目应该先怎么讨论方案再开始执行？' })
    assert.equal(route.useMemory, true)
    assert.ok(route.domains.includes('career'))
    const context = await tools.execute('cognitive_context', { keywords: ['方案'], maxCharacters: 500 })
    assert.deepEqual(context.memoryIds, [memory.memoryId])
    assert.deepEqual(context.learnedPolicies.map(policy => policy.memoryId), [memory.memoryId])
    assert.deepEqual(context.learnedPolicies[0].scope, [])
    assert.ok(context.context.length <= 500)
    assert.equal((await service.conversationContext('b', 'personal', ['方案'])).memoryIds.length, 0)
    service.updateMemory(memory.memoryId, 'a', 'personal', { content: '用户在复杂项目中偏好先讨论方案。' }, '用户澄清适用范围')
    assert.equal(service.listMemoryVersions(memory.memoryId, 'a', 'personal').length, 1)
    tools.execute('cognitive_forget_memory', { memoryId: memory.memoryId, mode: 'degrade', reason: '已不适用' })
    assert.equal((await tools.execute('cognitive_context', { keywords: ['方案'] })).memoryIds.length, 0)
  } finally { repository.close() }
})

test('new memories create reviewable association candidates before one-hop expansion', () => {
  const repository = new SqliteImportRepository(':memory:')
  try {
    const service = new CognitiveHarnessService(repository, testEmbeddingModel())
    const firstImport = service.importHistory({ userId: 'a', namespace: 'personal', sourceAgent: 'chatgpt', format: 'live', messages: [
      { conversationId: 'c1', messageId: 'u1', role: 'user', content: '复杂项目要先讨论整体方案再执行', timestamp: '2026-09-21T00:00:00Z' },
    ] })
    const first = service.acceptCandidate(firstImport.candidates[0].candidateId, 'a', 'personal', {
      type: 'protocol', content: '用户在复杂项目中偏好先讨论整体方案再执行。', domain: { primary: 'career' }, scope: ['复杂项目', '方案讨论'], confidence: 0.9,
    })
    const secondImport = service.importHistory({ userId: 'a', namespace: 'personal', sourceAgent: 'chatgpt', format: 'live', messages: [
      { conversationId: 'c2', messageId: 'u2', role: 'user', content: '工作方案需要先确认再动手', timestamp: '2026-09-21T00:01:00Z' },
    ] })
    const second = service.acceptCandidate(secondImport.candidates[0].candidateId, 'a', 'personal', {
      type: 'procedure', content: '用户处理工作方案时习惯先确认方案再动手。', domain: { primary: 'career' }, scope: ['工作方案', '执行前确认'], confidence: 0.9,
    })
    const candidates = service.listAssociationCandidates('a', 'personal')
    assert.ok(candidates.some(candidate => new Set([candidate.sourceMemoryId, candidate.targetMemoryId]).has(first.memoryId)
      && new Set([candidate.sourceMemoryId, candidate.targetMemoryId]).has(second.memoryId)))
    assert.equal(service.listMemories('a', 'personal').every(memory => memory.associations.length === 0), true)
    const accepted = service.acceptAssociationCandidate(candidates[0].candidateId, 'a', 'personal')
    assert.equal(accepted.status, 'accepted')
    assert.equal(service.listMemories('a', 'personal').filter(memory => memory.associations.length === 1).length, 2)
  } finally { repository.close() }
})

test('routes short paraphrases through reviewed memory evidence without hard-coded topics', async () => {
  const repository = new SqliteImportRepository(':memory:')
  try {
    const service = new CognitiveHarnessService(repository, testEmbeddingModel())
    const imported = service.importHistory({ userId: 'a', namespace: 'personal', sourceAgent: 'chatgpt', format: 'live', messages: [
      { conversationId: 'c', messageId: 'u', role: 'user', content: '我不知道为什么要活着，有时会想不想死的问题。', timestamp: '2026-09-28T00:00:00Z' },
    ] })
    const candidate = service.replaceImportCandidatesWithModelSummaries(imported.importBatchId, 'a', 'personal', [{
      content: '用户讨论生命意义和存在感时希望结合其既有认知深入回应。', type: 'protocol', domain: { primary: 'basic_cognition' },
      depth: 'D3', scope: ['生命意义', '存在感'], confidence: 0.95, evidenceEventIds: [imported.evidenceEvents[0].eventId],
      reason: '用户明确描述了适用情境。',
    }])[0]
    const memory = service.acceptCandidate(candidate.candidateId, 'a', 'personal', candidate.suggestedDraft)

    for (const message of ['我想死', '活着到底有什么意义', '我最近觉得活着很没意思，甚至有点想死']) {
      const route = await service.routeConversationMemory('a', 'personal', message)
      assert.equal(route.useMemory, true, message)
      assert.ok(route.matchedMemoryIds.includes(memory.memoryId), message)
      const context = await service.conversationContext('a', 'personal', [message], 1200, { domains: route.domains, types: route.types })
      assert.ok(context.memoryIds.includes(memory.memoryId), message)
      assert.doesNotMatch(context.context, /想不想死/)
    }
    assert.equal((await service.routeConversationMemory('a', 'personal', '把按钮改成蓝色')).useMemory, false)
  } finally { repository.close() }
})

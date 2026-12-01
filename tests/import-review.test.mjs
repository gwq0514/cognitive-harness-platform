import assert from 'node:assert/strict'
import { rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'
import { CognitiveHarnessService } from '../packages/sdk/dist/index.js'

function withService(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cognitive-harness-platform-'))
  const repository = new SqliteImportRepository(join(directory, 'memory.sqlite'))
  try {
    return run(new CognitiveHarnessService(repository))
  } finally {
    repository.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

const context = { userId: 'user-a', namespace: 'personal', sourceAgent: 'teleagent', format: 'fixture' }

test('imports all valid events but creates candidates only from user messages', () => withService((service) => {
  const result = service.importHistory({
    ...context,
    messages: [
      { conversationId: 'c1', messageId: 'u1', role: 'user', content: '我偏好先讨论。', timestamp: '2026-09-14T00:00:00Z' },
      { conversationId: 'c1', messageId: 'a1', role: 'assistant', content: '明白。', timestamp: '2026-09-14T00:00:01Z' },
      { conversationId: 'c1', messageId: 't1', role: 'tool', content: 'tool output', timestamp: '2026-09-14T00:00:02Z' },
    ],
  })
  assert.equal(result.insertedEvents, 3)
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0].content, '我偏好先讨论。')
}))

test('rejects invalid roles and does not duplicate an imported event', () => withService((service) => {
  const message = { conversationId: 'c1', messageId: 'u1', role: 'user', content: '同一条消息', timestamp: '2026-09-14T00:00:00Z' }
  const first = service.importHistory({ ...context, messages: [message, { ...message, messageId: 'x1', role: 'robot' }] })
  const second = service.importHistory({ ...context, messages: [message] })
  assert.equal(first.rejected.length, 1)
  assert.equal(second.insertedEvents, 0)
  assert.equal(second.skippedDuplicates, 1)
}))

test('promotes a reviewed candidate into a user-isolated structured memory', () => withService((service) => {
  const imported = service.importHistory({ ...context, messages: [
    { conversationId: 'c1', messageId: 'u1', role: 'user', content: '我喜欢先讨论。', timestamp: '2026-09-14T00:00:00Z' },
  ] })
  const memory = service.acceptCandidate(imported.candidates[0].candidateId, 'user-a', 'personal', {
    type: 'protocol', content: '用户偏好先讨论。', domain: { primary: 'career' }, depth: 'D3', confidence: 0.8,
  })
  assert.equal(memory?.ruleStatus, 'candidate')
  assert.deepEqual(service.listMemories('user-a', 'personal')[0].evidenceEventIds, ['teleagent:c1:u1'])
  assert.equal(service.listMemories('other-user', 'personal').length, 0)
}))

test('replaces raw message candidates with model-derived cognition and preserves multi-message evidence', () => withService((service) => {
  const imported = service.importHistory({ ...context, messages: [
    { conversationId: 'c1', messageId: 'u1', role: 'user', content: '先别开始做，我想先把思路聊清楚。', timestamp: '2026-09-14T00:00:00Z' },
    { conversationId: 'c1', messageId: 'a1', role: 'assistant', content: '好的，我们先澄清方案。', timestamp: '2026-09-14T00:00:01Z' },
    { conversationId: 'c1', messageId: 'u2', role: 'user', content: '先告诉我几种方案的取舍。', timestamp: '2026-09-14T00:00:02Z' },
  ] })
  assert.equal(service.listPendingCognitiveCandidates('user-a', 'personal').length, 0)
  const events = service.getImportBatchEvents(imported.importBatchId, 'user-a', 'personal')
  const candidates = service.replaceImportCandidatesWithModelSummaries(imported.importBatchId, 'user-a', 'personal', [{
    content: '用户在复杂任务中更希望先理解可选方案及其权衡，再进入执行。',
    type: 'protocol', domain: { primary: 'basic_cognition' }, depth: 'D3', scope: ['复杂任务'], confidence: 0.92,
    isDynamic: false, pendingFollowUp: false, reason: '多次明确要求先澄清再执行。',
    evidenceEventIds: events.map((event) => event.eventId),
  }])
  assert.equal(candidates.length, 1)
  assert.notEqual(candidates[0].content, '先别开始做，我想先把思路聊清楚。')
  assert.equal(service.listPendingCognitiveCandidates('user-a', 'personal').length, 1)
  const memory = service.acceptCandidate(candidates[0].candidateId, 'user-a', 'personal', candidates[0].suggestedDraft)
  assert.deepEqual(new Set(memory?.evidenceEventIds), new Set(events.map((event) => event.eventId)))
}))

test('a repeated import remains analyzable without overwriting an existing memory', () => withService((service) => {
  const request = { ...context, messages: [
    { conversationId: 'repeat', messageId: 'u1', role: 'user', content: '我希望先看权衡再决定。', timestamp: '2026-09-14T00:00:00Z' },
    { conversationId: 'repeat', messageId: 'a1', role: 'assistant', content: '我先列出取舍。', timestamp: '2026-09-14T00:00:01Z' },
  ] }
  const first = service.importHistory(request)
  const existing = service.acceptCandidate(first.candidates[0].candidateId, 'user-a', 'personal', {
    type: 'protocol', content: '用户希望先理解权衡。', confidence: 0.8,
  })
  const repeated = service.importHistory(request)
  assert.equal(repeated.insertedEvents, 0)
  assert.equal(repeated.skippedDuplicates, 2)
  const events = service.getImportBatchEvents(repeated.importBatchId, 'user-a', 'personal')
  assert.equal(events.length, 2)
  service.replaceImportCandidatesWithModelSummaries(repeated.importBatchId, 'user-a', 'personal', [{
    type: 'protocol', content: '用户做决策时偏好先理解不同方案的权衡。', domain: { primary: 'basic_cognition' },
    depth: 'D3', scope: ['决策'], confidence: 0.9, isDynamic: false, pendingFollowUp: false,
    evidenceEventIds: events.map((event) => event.eventId), reason: '用户明确提出了决策顺序偏好。',
  }])
  assert.equal(service.listPendingCognitiveCandidates('user-a', 'personal').length, 1)
  assert.equal(service.listMemories('user-a', 'personal')[0].memoryId, existing?.memoryId)
}))

test('reverts one import batch without crossing the user boundary', () => withService((service) => {
  const imported = service.importHistory({ ...context, messages: [
    { conversationId: 'c1', messageId: 'u1', role: 'user', content: '临时导入', timestamp: '2026-09-14T00:00:00Z' },
  ] })
  service.acceptCandidate(imported.candidates[0].candidateId, 'user-a', 'personal', {
    type: 'episodic', content: '临时导入', confidence: 0.5,
  })
  assert.equal(service.revertImportBatch(imported.importBatchId, 'other-user', 'personal'), false)
  assert.equal(service.revertImportBatch(imported.importBatchId, 'user-a', 'personal'), true)
  assert.equal(service.listMemories('user-a', 'personal').length, 0)
}))

test('searches structured memories and builds a bounded system-prompt summary', () => withService((service) => {
  const imported = service.importHistory({ ...context, messages: [
    { conversationId: 'c1', messageId: 'u1', role: 'user', content: '讨论方案时先聊思路，不要直接动手。', timestamp: '2026-09-14T00:00:00Z' },
    { conversationId: 'c1', messageId: 'u2', role: 'user', content: '我正在做认知记忆项目。', timestamp: '2026-09-14T00:00:01Z' },
  ] })
  service.acceptCandidate(imported.candidates[0].candidateId, 'user-a', 'personal', {
    type: 'protocol', content: '讨论方案时先聊思路，不要直接动手。', domain: { primary: 'career' }, depth: 'D3', confidence: 0.9,
  })
  service.acceptCandidate(imported.candidates[1].candidateId, 'user-a', 'personal', {
    type: 'fact', content: '用户正在做认知记忆项目。', domain: { primary: 'career' }, confidence: 0.8,
  })
  const results = service.searchMemories('user-a', 'personal', { keyword: '先聊思路', domain: 'career' })
  assert.equal(results.length, 1)
  assert.equal(results[0].memory.type, 'protocol')
  const prompt = service.getCognitiveSummary('user-a', 'personal', 'system_prompt')
  assert.match(prompt, /用户认知摘要/)
  assert.match(prompt, /先聊思路/)
  assert.match(prompt, /认知记忆项目/)
}))

test('updates, versions, degrades, and deletes memory within its owner boundary', () => withService((service) => {
  const imported = service.importHistory({ ...context, messages: [
    { conversationId: 'c1', messageId: 'u1', role: 'user', content: '我喜欢简短回复。', timestamp: '2026-09-14T00:00:00Z' },
  ] })
  const created = service.acceptCandidate(imported.candidates[0].candidateId, 'user-a', 'personal', {
    type: 'protocol', content: '用户喜欢简短回复。', confidence: 0.8,
  })
  assert.ok(created)
  assert.equal(service.updateMemory(created.memoryId, 'other-user', 'personal', { confidence: 0.9 }), null)
  const updated = service.updateMemory(created.memoryId, 'user-a', 'personal', { content: '用户喜欢简洁但完整的回复。' }, 'user clarification')
  assert.equal(updated?.version, 2)
  assert.equal(service.listMemoryVersions(created.memoryId, 'user-a', 'personal').length, 1)
  const degraded = service.forgetMemory(created.memoryId, 'user-a', 'personal', 'degrade', 'contradicting evidence')
  assert.equal(typeof degraded, 'object')
  assert.equal(degraded?.ruleStatus, 'degraded')
  assert.equal(degraded?.version, 3)
  assert.equal(service.forgetMemory(created.memoryId, 'other-user', 'personal', 'delete', 'wrong owner'), false)
  assert.equal(service.forgetMemory(created.memoryId, 'user-a', 'personal', 'delete', 'user requested deletion'), true)
  assert.equal(service.listMemories('user-a', 'personal').length, 0)
}))

test('expands recall by one-hop associations without crossing owner boundaries', () => withService((service) => {
  const imported = service.importHistory({ ...context, messages: [
    { conversationId: 'c1', messageId: 'u1', role: 'user', content: '先讨论再执行。', timestamp: '2026-09-14T00:00:00Z' },
    { conversationId: 'c1', messageId: 'u2', role: 'user', content: '我做方案习惯先搭骨架。', timestamp: '2026-09-14T00:00:01Z' },
  ] })
  const preference = service.acceptCandidate(imported.candidates[0].candidateId, 'user-a', 'personal', {
    type: 'protocol', content: '先讨论再执行。', domain: { primary: 'career' }, depth: 'D3', confidence: 0.9,
  })
  const workflow = service.acceptCandidate(imported.candidates[1].candidateId, 'user-a', 'personal', {
    type: 'procedure', content: '做方案时先搭骨架。', domain: { primary: 'career' }, depth: 'D2', confidence: 0.8,
  })
  assert.ok(preference && workflow)
  service.addMemoryAssociation(preference.memoryId, 'user-a', 'personal', {
    targetMemoryId: workflow.memoryId, type: 'related', strength: 0.7,
  })
  const recalled = service.recallMemories('user-a', 'personal', { keyword: '先讨论' })
  assert.deepEqual(recalled.primary.map((item) => item.memory.memoryId), [preference.memoryId])
  assert.deepEqual(recalled.associated.map((item) => item.memory.memoryId), [workflow.memoryId])
  assert.throws(() => service.addMemoryAssociation(preference.memoryId, 'user-a', 'personal', {
    targetMemoryId: 'memory-from-another-user', type: 'related', strength: 0.8,
  }), /same user and namespace/)
}))

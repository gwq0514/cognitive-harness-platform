import assert from 'node:assert/strict'
import test from 'node:test'

import { absolutizeLegacyRelativeTime, temporalRecallWeight, temporalValidity } from '../packages/core/dist/index.js'
import { CognitiveHarnessService } from '../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'
import { testEmbeddingModel } from './test-embedding.mjs'

function memory(overrides = {}) {
  return {
    memoryId: 'm', userId: 'u', namespace: 'personal', type: 'fact', content: '事实',
    domain: { primary: 'family', secondary: [] }, depth: 'D1', scope: [], evidenceEventIds: [],
    confidence: 0.95, ruleStatus: null, associations: [], isDynamic: false, pendingFollowUp: false,
    version: 1, createdAt: '2024-01-01T00:00:00.000Z', lastVerifiedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('time changes retrieval salience without changing historical truth confidence', () => {
  const now = new Date('2027-05-01T00:00:00.000Z')
  const stable = temporalRecallWeight(memory(), now)
  assert.equal(stable.truthConfidence, 0.95)
  assert.equal(stable.salience, 1)

  const episode = temporalRecallWeight(memory({
    type: 'episodic', temporal: {
      kind: 'event', status: 'occurred', observedAt: '2026-05-02T00:00:00.000Z',
      startAt: '2026-05-01T00:00:00.000Z', precision: 'day', originalExpression: '今年五一',
    },
  }), now)
  assert.equal(episode.truthConfidence, 0.95)
  assert.ok(episode.salience >= 0.35 && episode.salience < 1)

  const dynamic = temporalRecallWeight(memory({
    isDynamic: true, temporal: { kind: 'state', status: 'ended', observedAt: '2026-05-01T00:00:00.000Z', endAt: '2026-05-01T00:00:00.000Z', precision: 'day' },
  }), now)
  assert.equal(dynamic.truthConfidence, 0.95)
  assert.ok(dynamic.salience >= 0.2 && dynamic.salience < episode.salience)
  assert.equal(temporalValidity(memory({ temporal: { kind: 'state', status: 'ended', observedAt: '2026-01-01T00:00:00.000Z', precision: 'day' } }), now), 0)
  assert.equal(temporalValidity(memory({ temporal: { kind: 'event', status: 'occurred', observedAt: '2026-01-01T00:00:00.000Z', precision: 'day' } }), now), 1)

  const legacy = temporalRecallWeight(memory({
    isDynamic: true,
    lastVerifiedAt: '2027-04-30T00:00:00.000Z',
    temporal: { kind: 'state', status: 'current', observedAt: '1970-01-01T00:00:00.000Z', anchorAt: '1970-01-01T00:00:00.000Z', precision: 'unknown' },
  }), now)
  assert.ok(legacy.salience > 0.99)
})

test('legacy relative time is anchored to memory creation time without false precision', () => {
  const anchored = absolutizeLegacyRelativeTime(
    '用户近期正在学习提示词工程，并准备年底跳槽。',
    '2026-09-20T14:31:15.897Z',
  )
  assert.equal(anchored.content, '截至2026年9月（以记忆写入时间为锚点），用户近期正在学习提示词工程，并准备2026年底跳槽。')
  assert.equal(anchored.anchorAt, '2026-09-20T14:31:15.897Z')
  assert.match(anchored.originalExpression, /近期/)
  assert.equal(absolutizeLegacyRelativeTime(anchored.content, anchored.anchorAt), null)
})

test('accepted memories persist absolute event time independently from record time', async () => {
  const repository = new SqliteImportRepository(':memory:')
  try {
    const service = new CognitiveHarnessService(repository, testEmbeddingModel())
    const imported = service.importHistory({ userId: 'u', namespace: 'personal', sourceAgent: 'chatgpt', format: 'live', messages: [{
      conversationId: 'c', messageId: 'u1', role: 'user', content: '今年五一我和父母出去旅游了。', timestamp: '2026-05-06T08:00:00.000Z',
    }] })
    const stored = service.acceptCandidate(imported.candidates[0].candidateId, 'u', 'personal', {
      type: 'episodic', content: '用户在2026年五一和父母出去旅游。', domain: { primary: 'family' }, confidence: 0.95,
      temporal: { kind: 'event', status: 'occurred', observedAt: '2026-05-06T08:00:00.000Z', anchorAt: '2026-05-06T08:00:00.000Z', startAt: '2026-05-01T00:00:00.000Z', precision: 'day', originalExpression: '今年五一' },
    })
    assert.equal(stored.temporal.startAt, '2026-05-01T00:00:00.000Z')
    assert.equal(service.listMemories('u', 'personal')[0].temporal.status, 'occurred')
    const [withoutQuery] = await service.inspectMemoryMetrics('u', 'personal')
    assert.equal(withoutQuery.metrics.relevance, null)
    const [withQuery] = await service.inspectMemoryMetrics('u', 'personal', '父母旅游')
    assert.equal(typeof withQuery.metrics.relevance, 'number')
    assert.equal(withQuery.metrics.effectiveRecall,
      Number((withQuery.metrics.confidence * withQuery.metrics.validity * withQuery.metrics.salience * withQuery.metrics.relevance).toFixed(6)))
  } finally { repository.close() }
})

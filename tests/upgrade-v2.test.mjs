import assert from 'node:assert/strict'
import test from 'node:test'
import { generateCognitiveSummary, searchMemories } from '../packages/core/dist/index.js'
import { parseAntigravityTranscript } from '../packages/import/dist/index.js'
import { CognitiveHarnessService } from '../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'
import { TeleAgentToolExecutor } from '../adapters/teleagent-mcp/dist/tools.js'
import { CognitiveAnalyzer } from '../apps/gateway/dist/cognitive-analyzer.js'

function mockVectorModel(vectorMap) {
  let warmupCalls = 0
  return {
    get warmupCalls() { return warmupCalls },
    info: {
      modelId: 'mock-embedding@v2',
      sourceModelId: 'mock/bge',
      revision: 'v2',
      dimensions: 4,
      cacheDirectory: '/tmp/mock',
      localOnly: true,
    },
    async warmup() { warmupCalls += 1 },
    async embed(texts) {
      return texts.map((text) => {
        for (const [needle, vec] of Object.entries(vectorMap)) {
          if (text.includes(needle)) return [...vec]
        }
        return [0, 0, 0, 1]
      })
    },
  }
}

test('cognitive_context accepts full natural-language query and auto-expands confirmed associations', async () => {
  const repository = new SqliteImportRepository(':memory:')
  try {
    const model = mockVectorModel({
      '高压': [1, 0, 0, 0],
      '失眠': [0.95, 0.31, 0, 0],
      '徒步': [0.2, 0.98, 0, 0],
    })
    const service = new CognitiveHarnessService(repository, model)
    const tools = new TeleAgentToolExecutor(service, { userId: 'u1', namespace: 'personal' })

    const imp1 = service.importHistory({
      userId: 'u1', namespace: 'personal', sourceAgent: 'claude', format: 'live',
      messages: [{ conversationId: 'c1', messageId: 'm1', role: 'user', content: '最近工作高压容易失眠', timestamp: '2026-10-01T00:00:00Z' }],
    })
    const mem1 = service.acceptCandidate(imp1.candidates[0].candidateId, 'u1', 'personal', {
      type: 'emotional', content: '用户在工作高压阶段容易出现睡眠变差和失眠。', domain: { primary: 'health' }, scope: ['工作高压', '失眠'], confidence: 0.9,
    })

    const imp2 = service.importHistory({
      userId: 'u1', namespace: 'personal', sourceAgent: 'claude', format: 'live',
      messages: [{ conversationId: 'c2', messageId: 'm2', role: 'user', content: '周末喜欢去郊外徒步解压', timestamp: '2026-10-02T00:00:00Z' }],
    })
    const mem2 = service.acceptCandidate(imp2.candidates[0].candidateId, 'u1', 'personal', {
      type: 'procedure', content: '用户周末偏好去郊外徒步作为主要减压方式。', domain: { primary: 'entertainment' }, scope: ['郊外徒步', '减压'], confidence: 0.9,
    })

    const proposed = service.proposeAssociationCandidate('u1', 'personal', {
      sourceMemoryId: mem1.memoryId,
      targetMemoryId: mem2.memoryId,
      type: 'cause',
      strength: 0.85,
      reason: '高压失眠促使周末通过徒步减压。',
    })
    assert.ok(proposed)
    const accepted = service.acceptAssociationCandidate(proposed.candidateId, 'u1', 'personal')
    assert.equal(accepted?.status, 'accepted')

    // Verify directed edges preserved
    const memories = service.listMemories('u1', 'personal')
    const stored1 = memories.find(m => m.memoryId === mem1.memoryId)
    const stored2 = memories.find(m => m.memoryId === mem2.memoryId)
    assert.equal(stored1?.associations[0]?.direction, 'outgoing')
    assert.equal(stored2?.associations[0]?.direction, 'incoming')

    // Verify overview deduplicates directed edge
    const overview = service.getAssociationOverview('u1', 'personal')
    assert.equal(overview.stats.confirmedEdges, 1)
    assert.equal(overview.edges[0].sourceMemoryId, mem1.memoryId)
    assert.equal(overview.edges[0].targetMemoryId, mem2.memoryId)

    // Warmup populates model and cache
    await service.warmup('u1', 'personal')
    assert.equal(model.warmupCalls, 1)

    // Query via full natural-language `query` automatically expands 1-hop association
    const ctx = await tools.execute('cognitive_context', { query: '这周工作高压得让人喘不过气' })
    assert.ok(ctx.memoryIds.includes(mem1.memoryId))
    assert.ok(ctx.memoryIds.includes(mem2.memoryId))
  } finally {
    repository.close()
  }
})

test('buildAssociationCandidates uses dense embeddings and supports autoAcceptHighConfidence', async () => {
  const repository = new SqliteImportRepository(':memory:')
  try {
    // Two memories with zero lexical overlap, but very high embedding similarity
    const model = mockVectorModel({
      '噪音': [0.98, 0.2, 0, 0],
      '图书馆': [0.97, 0.24, 0, 0],
    })
    const service = new CognitiveHarnessService(repository, model)
    const imp = service.importHistory({
      userId: 'u1', namespace: 'personal', sourceAgent: 'claude', format: 'live',
      messages: [
        { conversationId: 'c1', messageId: 'm1', role: 'user', content: '我对环境噪音很敏感', timestamp: '2026-10-01T00:00:00Z' },
        { conversationId: 'c1', messageId: 'm2', role: 'user', content: '周末常去图书馆安静看书', timestamp: '2026-10-01T00:01:00Z' },
      ],
    })
    service.acceptCandidate(imp.candidates[0].candidateId, 'u1', 'personal', {
      type: 'fact', content: '用户对环境噪音敏感。', domain: { primary: 'health' }, scope: ['噪音'], confidence: 0.9,
    })
    service.acceptCandidate(imp.candidates[1].candidateId, 'u1', 'personal', {
      type: 'procedure', content: '用户周末常去图书馆独处。', domain: { primary: 'health' }, scope: ['图书馆'], confidence: 0.9,
    })

    const built = await service.buildAssociationCandidates('u1', 'personal', 3, { autoAcceptHighConfidence: true })
    assert.equal(built.length, 1)
    assert.equal(built[0].status, 'accepted')
    const overview = service.getAssociationOverview('u1', 'personal')
    assert.equal(overview.stats.confirmedEdges, 1)
  } finally {
    repository.close()
  }
})

test('searchMemories supports partial multi-word matching and summary filters ended states', () => {
  const active = {
    memoryId: 'm1', userId: 'u', namespace: 'p', type: 'fact', content: '用户正在准备后端架构师面试。',
    domain: { primary: 'career', secondary: [] }, depth: 'D2', scope: ['面试'], evidenceEventIds: [],
    confidence: 0.9, ruleStatus: null, associations: [], isDynamic: true, pendingFollowUp: false,
    version: 1, createdAt: '2026-10-01T00:00:00Z', lastVerifiedAt: '2026-10-01T00:00:00Z',
    temporal: { kind: 'state', status: 'current', observedAt: '2026-10-01T00:00:00Z', precision: 'month' },
  }
  const ended = {
    ...active, memoryId: 'm2', content: '用户去年已结束考研复习。',
    temporal: { kind: 'state', status: 'ended', observedAt: '2025-10-01T00:00:00Z', precision: 'year' },
  }
  const hits = searchMemories([active, ended], { keyword: '架构师 跳槽' })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].memory.memoryId, 'm1')

  const summary = generateCognitiveSummary([active, ended])
  assert.match(summary, /架构师面试/)
  assert.doesNotMatch(summary, /考研复习/)
})

test('CognitiveAnalyzer.analyzeAssociations parses valid LLM-inferred directed edges', async () => {
  const analyzer = new CognitiveAnalyzer(async () => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            associations: [
              { sourceMemoryId: 'm1', targetMemoryId: 'm2', type: 'cause', strength: 0.84, reason: '长期压力引发了周末独处放松的习惯。' },
              { sourceMemoryId: 'm1', targetMemoryId: 'unknown', type: 'related', strength: 0.9, reason: 'invalid target should be filtered' },
            ],
          }),
        },
      }],
    }),
  }))
  const memories = [
    { memoryId: 'm1', type: 'emotional', content: '工作压力大', domain: { primary: 'career', secondary: [] }, depth: 'D2', confidence: 0.9, ruleStatus: null },
    { memoryId: 'm2', type: 'procedure', content: '周末喜欢独处放松', domain: { primary: 'health', secondary: [] }, depth: 'D2', confidence: 0.9, ruleStatus: null },
  ]
  const edges = await analyzer.analyzeAssociations(memories, {
    llmProvider: 'openai-compatible-chat',
    llmBaseUrl: 'http://127.0.0.1:8080/v1',
    llmModel: 'mock-model',
    targetCandidateCount: 10,
    analysisInstructions: '',
  }, '')
  assert.equal(edges.length, 1)
  assert.equal(edges[0].type, 'cause')
  assert.equal(edges[0].sourceMemoryId, 'm1')
  assert.equal(edges[0].targetMemoryId, 'm2')
})

test('cognitive_remember stores evidence and creates a deduplicated review candidate in one step', () => {
  const repository = new SqliteImportRepository(':memory:')
  try {
    const service = new CognitiveHarnessService(repository, mockVectorModel({}))
    const tools = new TeleAgentToolExecutor(service, { userId: 'u1', namespace: 'personal' })
    const first = tools.execute('cognitive_remember', {
      userMessage: '以后代码评审都先给风险点再给改进建议',
      content: '用户希望代码评审时先列出核心风险点，再给出具体改进建议。',
      type: 'protocol',
      domain: 'career',
      scope: ['代码评审', '风险优先'],
      reason: '用户明确指定了代码评审的输出顺序偏好。',
    })
    assert.equal(first.deduplicated, false)
    assert.equal(first.candidates.length, 1)
    assert.ok(first.eventId.startsWith('antigravity:'))
    assert.equal(service.listPendingCognitiveCandidates('u1', 'personal').length, 1)

    // Calling again with identical cognition deduplicates cleanly
    const second = tools.execute('cognitive_remember', {
      userMessage: '以后代码评审都先给风险点再给改进建议',
      content: '用户希望代码评审时先列出核心风险点，再给出具体改进建议。',
      type: 'protocol',
      domain: 'career',
    })
    assert.equal(second.deduplicated, true)
    assert.equal(service.listPendingCognitiveCandidates('u1', 'personal').length, 1)
  } finally {
    repository.close()
  }
})

test('parseAntigravityTranscript extracts clean user requests and assistant replies while skipping tool dumps', () => {
  const jsonl = [
    JSON.stringify({
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z',
      content: '<USER_REQUEST>\n我最近打算重点深耕 Agent 记忆系统\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:02Z',
      tool_calls: [{ name: 'read_file' }],
    }),
    JSON.stringify({
      step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-01T10:00:03Z',
      content: 'file dump should be ignored',
    }),
    JSON.stringify({
      step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:05Z',
      content: '我们可以从召回率和联想图谱两个方向切入。',
    }),
  ].join('\n')

  const parsed = parseAntigravityTranscript(jsonl, 'conv-abc')
  assert.equal(parsed.conversationCount, 1)
  assert.equal(parsed.messages.length, 2)
  assert.equal(parsed.messages[0].role, 'user')
  assert.equal(parsed.messages[0].content, '我最近打算重点深耕 Agent 记忆系统')
  assert.equal(parsed.messages[1].role, 'assistant')
  assert.equal(parsed.messages[1].content, '我们可以从召回率和联想图谱两个方向切入。')
})

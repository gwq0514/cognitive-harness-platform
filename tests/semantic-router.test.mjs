import assert from 'node:assert/strict'
import test from 'node:test'
import { routeMemoryFromSemanticScores } from '../packages/core/dist/index.js'

function memory(memoryId, domain, type = 'fact') {
  return {
    memoryId, userId: 'a', namespace: 'personal', type, content: memoryId,
    domain: { primary: domain, secondary: [] }, depth: 'D2', scope: [], evidenceEventIds: [],
    confidence: 0.9, ruleStatus: 'confirmed', associations: [], isDynamic: false,
    pendingFollowUp: false, version: 1, createdAt: '', lastVerifiedAt: '',
  }
}

function policy(memoryId, scope) {
  return { ...memory(memoryId, 'basic_cognition', 'protocol'), scope, content: `调用策略 ${scope.join(' ')}` }
}

const memories = [memory('life', 'basic_cognition', 'protocol'), memory('work', 'career'), memory('ui', 'entertainment')]

test('semantic router rejects a clearly separated paraphrase below the 0.48 floor', () => {
  const route = routeMemoryFromSemanticScores(memories, [
    { memoryId: 'life', score: 0.47 }, { memoryId: 'work', score: 0.35 }, { memoryId: 'ui', score: 0.37 },
  ], 'test-model')
  assert.equal(route.useMemory, false)
  assert.deepEqual(route.matchedMemoryIds, [])
  assert.equal(route.strategy, 'local_embedding')
})

test('semantic router accepts a score exactly on the 0.48 floor', () => {
  const route = routeMemoryFromSemanticScores(memories, [
    { memoryId: 'life', score: 0.48 }, { memoryId: 'work', score: 0.35 }, { memoryId: 'ui', score: 0.37 },
  ], 'test-model')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedMemoryIds, ['life'])
})

test('semantic router rejects results below the semantic floor', () => {
  const route = routeMemoryFromSemanticScores(memories, [
    { memoryId: 'life', score: 0.41 }, { memoryId: 'work', score: 0.40 }, { memoryId: 'ui', score: 0.39 },
  ], 'test-model')
  assert.equal(route.useMemory, false)
  assert.deepEqual(route.matchedMemoryIds, [])
})

test('semantic router keeps relevant cross-domain memories available', () => {
  const route = routeMemoryFromSemanticScores(memories, [
    { memoryId: 'life', score: 0.6 }, { memoryId: 'work', score: 0.57 }, { memoryId: 'ui', score: 0.4 },
  ], 'test-model')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedMemoryIds, ['life', 'work'])
  assert.deepEqual(route.domains, ['basic_cognition', 'career'])
})

test('semantic router accepts all reviewed memories at or above the 0.55 semantic floor', () => {
  const items = [
    policy('image-editing', ['图像生成', '照片修图', 'PPT配图']),
    policy('complex-development', ['软件开发', '复杂任务', '架构设计', '协作流程']),
    memory('generic-feature', 'growth'),
  ]
  const route = routeMemoryFromSemanticScores(items, [
    { memoryId: 'image-editing', score: 0.609 },
    { memoryId: 'generic-feature', score: 0.567 },
    { memoryId: 'complex-development', score: 0.554 },
  ], 'test-model', '讨论一下开发小程序的功能')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedPolicyIds, ['image-editing', 'complex-development'])
  assert.deepEqual(route.matchedMemoryIds, ['image-editing', 'generic-feature', 'complex-development'])
})

test('semantic router allows a moderate policy hit when learned scope has specific support', () => {
  const items = [policy('complex-development', ['软件开发', '复杂任务', '架构设计', '协作流程'])]
  const route = routeMemoryFromSemanticScores(items, [
    { memoryId: 'complex-development', score: 0.554 },
  ], 'test-model', '这个复杂软件开发项目先做架构设计')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedPolicyIds, ['complex-development'])
})

test('semantic router keeps a semantically strong paraphrase with one learned scope cue', () => {
  const items = [policy('life-meaning', ['生命意义', '存在感'])]
  const route = routeMemoryFromSemanticScores(items, [
    { memoryId: 'life-meaning', score: 0.589 },
  ], 'test-model', '活着到底有什么意义')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedPolicyIds, ['life-meaning'])
})

test('semantic router allows a high-confidence paraphrase without literal scope overlap', () => {
  const items = [policy('low-mood', ['生命意义', '存在感'])]
  const route = routeMemoryFromSemanticScores(items, [
    { memoryId: 'low-mood', score: 0.648 },
  ], 'test-model', '最近觉得日子没有盼头')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedPolicyIds, ['low-mood'])
})

test('semantic router lets a strong relevant memory bridge to a reviewed policy', () => {
  const emotional = { ...memory('emotional-evidence', 'health', 'emotional'), scope: ['死亡愿望', '生命意义'] }
  const items = [emotional, policy('support-policy', ['人生意义', '支持方式'])]
  const route = routeMemoryFromSemanticScores(items, [
    { memoryId: 'emotional-evidence', score: 0.648 },
    { memoryId: 'support-policy', score: 0.555 },
  ], 'test-model', '最近觉得日子没有盼头')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedPolicyIds, ['support-policy'])
})

test('semantic router recalls direct cognition with learned scope support but no policy', () => {
  const career = { ...memory('career-plan', 'career', 'fact'), scope: ['职业发展', '跳槽准备', '人生规划'] }
  const route = routeMemoryFromSemanticScores([career], [
    { memoryId: 'career-plan', score: 0.569 },
  ], 'test-model', '我最近准备跳槽，需要怎么规划？')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedPolicyIds, [])
  assert.deepEqual(route.matchedMemoryIds, ['career-plan'])
  assert.match(route.reasons[0], /直接认知/)
})

test('semantic router authorizes a direct hit at or above 0.55 without a second hidden gate', () => {
  const unrelated = { ...memory('unrelated', 'growth', 'procedure'), scope: ['工具调研', '技术介绍'] }
  const route = routeMemoryFromSemanticScores([unrelated], [
    { memoryId: 'unrelated', score: 0.571 },
  ], 'test-model', '讨论一下开发小程序的功能')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedMemoryIds, ['unrelated'])
})

test('semantic router rescues two corroborating direct memories in one domain above 0.42', () => {
  const familyHistory = { ...memory('family-history', 'family', 'episodic'), scope: ['童年家庭体验'] }
  const familyBoundary = { ...memory('family-boundary', 'family', 'episodic'), scope: ['父母相处', '边界与距离'] }
  const route = routeMemoryFromSemanticScores([familyHistory, familyBoundary], [
    { memoryId: 'family-history', score: 0.46 },
    { memoryId: 'family-boundary', score: 0.44 },
  ], 'test-model', '我和家里人的问题又来了')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedMemoryIds, ['family-history', 'family-boundary'])
  assert.match(route.reasons[0], /认知簇/)
})

test('semantic router does not rescue dispersed sub-threshold memories across domains', () => {
  const route = routeMemoryFromSemanticScores([
    memory('tool', 'growth', 'procedure'),
    memory('career', 'career', 'fact'),
    memory('reflection', 'basic_cognition', 'value'),
  ], [
    { memoryId: 'tool', score: 0.45 },
    { memoryId: 'career', score: 0.44 },
    { memoryId: 'reflection', score: 0.43 },
  ], 'test-model', '讨论一下开发小程序的功能')
  assert.equal(route.useMemory, false)
  assert.deepEqual(route.matchedMemoryIds, [])
})

test('semantic router boosts moderate dense score when concrete lexical cue matches', () => {
  const career = { ...memory('career-plan', 'career', 'fact'), content: '用户计划今年重点准备架构师面试和跳槽规划。', scope: ['跳槽规划', '架构师面试'] }
  const route = routeMemoryFromSemanticScores([career], [
    { memoryId: 'career-plan', score: 0.44 },
  ], 'test-model', '帮我看看跳槽规划怎么安排')
  assert.equal(route.useMemory, true)
  assert.deepEqual(route.matchedMemoryIds, ['career-plan'])
})

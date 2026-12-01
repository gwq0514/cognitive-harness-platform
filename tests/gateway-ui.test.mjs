import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

async function availablePort() {
  return await new Promise((resolve, reject) => {
    const server = createNetServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(address.port))
    })
  })
}

async function startGateway(modelBaseUrl) {
  const directory = mkdtempSync(join(tmpdir(), 'cognitive-harness-gateway-'))
  const databasePath = join(directory, 'memory.sqlite')
  const port = await availablePort()
  const child = spawn(process.execPath, [join(process.cwd(), 'apps/gateway/dist/index.js')], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      COGNITIVE_UI_PORT: String(port),
      COGNITIVE_MEMORY_PATH: databasePath,
      COGNITIVE_SETTINGS_PATH: join(directory, 'settings.json'),
      COGNITIVE_USER_ID: 'gateway-test-user',
      COGNITIVE_NAMESPACE: 'test',
      COGNITIVE_LLM_API_KEY: 'test-key',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('gateway start timeout')), 5000)
    child.once('error', reject)
    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('管理台')) { clearTimeout(timer); resolve() }
    })
  })
  return { child, base: `http://127.0.0.1:${port}`, databasePath }
}

test('serves the management UI and completes ChatGPT initialization through HTTP', async () => {
  const modelPort = await availablePort()
  const modelServer = createHttpServer(async (request, response) => {
    for await (const _chunk of request) { /* consume request */ }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ memories: [{
      content: '用户倾向在早晨的安静环境中进行写作。', type: 'procedure', domain: 'growth', depth: 'D2',
      scope: ['写作'], confidence: 0.9, isDynamic: false, pendingFollowUp: false,
      evidenceEventIds: ['chatgpt:chat-1:user-message'], reason: '基于用户对时间与环境的明确偏好。',
    }] }) } }] }))
  })
  await new Promise((resolve) => modelServer.listen(modelPort, '127.0.0.1', resolve))
  const { child, base } = await startGateway(`http://127.0.0.1:${modelPort}/v1`)
  try {
    const page = await fetch(base)
    assert.equal(page.status, 200)
    const pageHtml = await page.text()
    assert.match(pageHtml, /记忆初始化/)
    assert.equal((pageHtml.match(/type="button"[^>]*data-review-close/gu) ?? []).length, 2)

    const state = await (await fetch(`${base}/api/state`)).json()
    assert.equal(state.config.userId, 'gateway-test-user')
    assert.deepEqual(state.counts, { memories: 0, candidates: 0 })

    const exportData = [{
      id: 'chat-1', current_node: 'user-node', mapping: {
        'user-node': { id: 'user-node', parent: null, message: {
          id: 'user-message', author: { role: 'user' }, create_time: 1_700_000_000,
          content: { content_type: 'text', parts: ['我喜欢早上安静地写作'] },
        } },
      },
    }]
    const importedResponse = await fetch(`${base}/api/import/chatgpt`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-file-name': 'conversations.json' },
      body: JSON.stringify(exportData),
    })
    assert.equal(importedResponse.status, 200)
    const imported = await importedResponse.json()
    assert.equal(imported.parsedConversations, 1)
    assert.equal(imported.candidates.length, 1)

    await fetch(`${base}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ llmProvider: 'openai-compatible-chat', llmBaseUrl: `http://127.0.0.1:${modelPort}/v1`, llmModel: 'fixture-model' }),
    })
    const beforeAnalysis = await (await fetch(`${base}/api/candidates`)).json()
    assert.deepEqual(beforeAnalysis.candidates, [])
    const analyzedResponse = await fetch(`${base}/api/initialization/jobs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ importBatchId: imported.importBatchId }),
    })
    assert.equal(analyzedResponse.status, 202)
    let { job } = await analyzedResponse.json()
    assert.ok(['queued', 'running'].includes(job.status))
    for (let attempt = 0; attempt < 30 && !['completed', 'failed'].includes(job.status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      job = (await (await fetch(`${base}/api/initialization/jobs/${job.jobId}`)).json()).job
    }
    assert.equal(job.status, 'completed')
    assert.equal(job.completedChunks, job.totalChunks)
    const afterAnalysis = await (await fetch(`${base}/api/candidates`)).json()
    assert.equal(afterAnalysis.candidates[0].content, '用户倾向在早晨的安静环境中进行写作。')
    assert.equal(afterAnalysis.candidates[0].derivationKind, 'model_summary')

    const candidate = afterAnalysis.candidates[0]
    const acceptedResponse = await fetch(`${base}/api/candidates/${candidate.candidateId}/accept`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'procedure', domain: 'growth', content: '用户喜欢早上安静写作', confidence: 0.9 }),
    })
    assert.equal(acceptedResponse.status, 200)
    const memories = await (await fetch(`${base}/api/memories?keyword=${encodeURIComponent('写作')}`)).json()
    assert.equal(memories.memories.length, 1)
    const editedResponse = await fetch(`${base}/api/memories/${memories.memories[0].memoryId}/update`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        patch: { type: 'fact', domain: { primary: 'family', secondary: [] }, depth: 'D2' },
        reason: '用户在本机管理页编辑分类标签',
      }),
    })
    assert.equal(editedResponse.status, 200)
    const edited = (await editedResponse.json()).memory
    assert.equal(edited.type, 'fact')
    assert.equal(edited.domain.primary, 'family')
    assert.equal(edited.depth, 'D2')
    assert.equal(edited.version, 2)

    const exportedResponse = await fetch(`${base}/api/memories/export`)
    assert.equal(exportedResponse.status, 200)
    assert.match(exportedResponse.headers.get('content-disposition'), /cognitive-memory-test-/)
    const exported = await exportedResponse.json()
    assert.equal(exported.hierarchy, 'lifeDomain/type/memories')
    assert.equal(exported.memoryCount, 1)
    assert.match(exported.domains.family.types.fact[0].memoryId, /^memory_/)
    assert.equal(exported.domains.family.types.fact[0].content, '用户喜欢早上安静写作')

    const configured = await (await fetch(`${base}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: 'work', candidatePageSize: 30, includeDynamicMemories: false }),
    })).json()
    assert.equal(configured.config.namespace, 'work')
    assert.equal(configured.config.candidatePageSize, 30)
  } finally {
    child.kill('SIGTERM')
    await new Promise((resolve) => child.once('exit', resolve))
    await new Promise((resolve) => modelServer.close(resolve))
  }
})

test('durable initialization worker completes after the gateway process exits', async () => {
  const modelPort = await availablePort()
  const modelServer = createHttpServer(async (request, response) => {
    for await (const _chunk of request) { /* consume request */ }
    await new Promise((resolve) => setTimeout(resolve, 150))
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ memories: [{
      content: '用户倾向先理解方案再执行。', type: 'protocol', domain: 'basic_cognition', depth: 'D3', scope: [],
      confidence: 0.9, isDynamic: false, pendingFollowUp: false, evidenceEventIds: ['chatgpt:chat-bg:user-bg'],
      reason: '用户明确表达了执行顺序偏好。',
    }] }) } }] }))
  })
  await new Promise((resolve) => modelServer.listen(modelPort, '127.0.0.1', resolve))
  const { child, base, databasePath } = await startGateway()
  try {
    const exportData = [{ id: 'chat-bg', current_node: 'user-bg', mapping: {
      'user-bg': { id: 'user-bg', parent: null, message: {
        id: 'user-bg', author: { role: 'user' }, create_time: 1_700_000_000,
        content: { content_type: 'text', parts: ['先给我看方案，暂时不要执行。'] },
      } },
    } }]
    const imported = await (await fetch(`${base}/api/import/chatgpt`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-file-name': 'conversations.json' },
      body: JSON.stringify(exportData),
    })).json()
    await fetch(`${base}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ llmProvider: 'openai-compatible-chat', llmBaseUrl: `http://127.0.0.1:${modelPort}/v1`, llmModel: 'fixture-model' }),
    })
    const started = await (await fetch(`${base}/api/initialization/jobs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ importBatchId: imported.importBatchId }),
    })).json()
    assert.ok(started.job.workerPid)
    child.kill('SIGTERM')
    if (child.exitCode === null) await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ])

    let status = 'queued'
    for (let attempt = 0; attempt < 80 && status !== 'completed'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      const database = new DatabaseSync(databasePath, { readOnly: true })
      try {
        database.exec('PRAGMA busy_timeout = 1000;')
        status = String(database.prepare(`SELECT status FROM initialization_runs WHERE run_id = ?`).get(started.job.runId)?.status)
      } catch (error) {
        if (!String(error).includes('database is locked')) throw error
      } finally {
        database.close()
      }
    }
    const database = new DatabaseSync(databasePath, { readOnly: true })
    database.exec('PRAGMA busy_timeout = 5000;')
    const run = database.prepare(`SELECT status, produced_candidates FROM initialization_runs WHERE run_id = ?`).get(started.job.runId)
    const cognitiveCandidates = database.prepare(`SELECT COUNT(*) count FROM memory_candidates WHERE derivation_kind = 'model_summary'`).get()
    database.close()
    assert.equal(run.status, 'completed')
    assert.equal(run.produced_candidates, 1)
    assert.equal(cognitiveCandidates.count, 1)
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM')
    modelServer.closeAllConnections()
    modelServer.close()
  }
})

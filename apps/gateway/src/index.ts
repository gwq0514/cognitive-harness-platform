#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SEMANTIC_MATCH_THRESHOLD, type InitializationRun, type MemoryPatch, type MemoryRecord } from '../../../packages/core/dist/index.js'
import { CognitiveHarnessService } from '../../../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../../../packages/storage-sqlite/dist/index.js'
import { parseHistoryFile, scanLocalAntigravityTranscripts, type ImportPlatform } from './import-file.js'
import { CognitiveAnalyzer } from './cognitive-analyzer.js'
import { SettingsStore } from './settings.js'

const host = '127.0.0.1'
const port = Number.parseInt(process.env.COGNITIVE_UI_PORT ?? '4317', 10)
const dataDirectory = process.env.COGNITIVE_DATA_DIR?.trim() || join(homedir(), '.local', 'share', 'cognitive-harness')
const databasePath = process.env.COGNITIVE_MEMORY_PATH?.trim() || join(dataDirectory, 'cognitive-memory.sqlite')
const settingsPath = process.env.COGNITIVE_SETTINGS_PATH?.trim() || join(dataDirectory, 'settings.json')
const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url))
const analysisWorkerPath = fileURLToPath(new URL('./analysis-worker.js', import.meta.url))
const maxBodyBytes = 256 * 1024 * 1024

mkdirSync(dirname(databasePath), { recursive: true })
const service = new CognitiveHarnessService(new SqliteImportRepository(databasePath))
const initial: Record<string, string> = {}
if (process.env.COGNITIVE_USER_ID?.trim()) initial.userId = process.env.COGNITIVE_USER_ID.trim()
if (process.env.COGNITIVE_NAMESPACE?.trim()) initial.namespace = process.env.COGNITIVE_NAMESPACE.trim()
const settings = new SettingsStore(settingsPath, initial)
const analyzer = new CognitiveAnalyzer()
let llmApiKey = process.env.COGNITIVE_LLM_API_KEY?.trim() ?? ''

function publicJob(run: InitializationRun) { return { ...run, jobId: run.runId } }

function batchEvents(importBatchId: string, userId: string, namespace: string) {
  let events = service.getImportBatchEvents(importBatchId, userId, namespace)
  if (!events.length) {
    service.recoverEmptyDuplicateImportBatch(importBatchId, userId, namespace)
    events = service.getImportBatchEvents(importBatchId, userId, namespace)
  }
  return events
}

function isProcessAlive(pid: number | undefined): boolean {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

function durableRuns(userId: string, namespace: string): InitializationRun[] {
  const runs = service.listInitializationRuns(userId, namespace, 100)
  for (const run of runs) {
    const queuedTooLong = run.status === 'queued' && Date.now() - Date.parse(run.createdAt) > 30_000
    const heartbeatStale = run.status === 'running' && Date.now() - Date.parse(run.updatedAt) > 240_000
    if (((run.status === 'running' || queuedTooLong) && !isProcessAlive(run.workerPid)) || heartbeatStale) {
      service.updateInitializationRun(run.runId, userId, namespace, {
        status: 'interrupted', error: '后台工作进程已退出，可以重试该任务。', message: '初始化已中断。',
        completedAt: new Date().toISOString(),
      })
    }
  }
  return service.listInitializationRuns(userId, namespace, 100)
}

function launchAnalysisWorker(run: InitializationRun, config: ReturnType<SettingsStore['get']>, apiKey: string): void {
  const child = spawn(process.execPath, [analysisWorkerPath], {
    detached: true,
    stdio: 'ignore',
    env: {
      PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '',
      COGNITIVE_RUN_ID: run.runId, COGNITIVE_IMPORT_BATCH_ID: run.importBatchId,
      COGNITIVE_RUN_USER_ID: run.userId, COGNITIVE_RUN_NAMESPACE: run.namespace,
      COGNITIVE_MEMORY_PATH: databasePath, COGNITIVE_LLM_API_KEY: apiKey,
      COGNITIVE_ANALYSIS_CONFIG: JSON.stringify({
        llmProvider: config.llmProvider, llmBaseUrl: config.llmBaseUrl, llmModel: config.llmModel,
        targetCandidateCount: config.targetCandidateCount, analysisInstructions: config.analysisInstructions,
      }),
    },
  })
  if (child.pid) service.updateInitializationRun(run.runId, run.userId, run.namespace, {
    workerPid: child.pid, message: '独立后台进程已启动。',
  })
  child.once('error', (error) => {
    service.updateInitializationRun(run.runId, run.userId, run.namespace, {
      status: 'failed', error: error.message, message: '无法启动后台工作进程。', completedAt: new Date().toISOString(),
    })
  })
  child.unref()
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

function sendJsonDownload(response: ServerResponse, filename: string, value: unknown): void {
  const body = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'cache-control': 'no-store',
  })
  response.end(body)
}

function layeredMemoryExport(memories: MemoryRecord[], userId: string, namespace: string): object {
  const domains: Record<string, { count: number; types: Record<string, MemoryRecord[]> }> = {}
  for (const memory of memories) {
    const domain = memory.domain.primary
    domains[domain] ??= { count: 0, types: {} }
    domains[domain].count += 1
    domains[domain].types[memory.type] ??= []
    domains[domain].types[memory.type].push(memory)
  }
  return {
    format: 'cognitive-harness-memory-export', formatVersion: 1,
    exportedAt: new Date().toISOString(), owner: { userId, namespace },
    memoryCount: memories.length, hierarchy: 'lifeDomain/type/memories', domains,
  }
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > maxBodyBytes) throw new Error('上传文件超过 256 MB 限制。')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(request.headers['content-type'] ?? '').startsWith('application/json')) throw new Error('请求必须使用 application/json。')
  const parsed = JSON.parse((await readBody(request)).toString('utf8') || '{}')
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象。')
  return parsed as Record<string, unknown>
}

function assertLocalRequest(request: IncomingMessage): void {
  const requestHost = request.headers.host ?? ''
  const hostname = requestHost.split(':')[0]
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') throw new Error('管理台只接受本机 Host。')
  const origin = request.headers.origin
  if (origin && origin !== `http://${requestHost}`) throw new Error('拒绝跨站请求。')
}

function currentOwner(): { userId: string; namespace: string } {
  const value = settings.get()
  return { userId: value.userId, namespace: value.namespace }
}

function serveStatic(pathname: string, response: ServerResponse): void {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const fullPath = normalize(join(publicDirectory, requested))
  if (!fullPath.startsWith(publicDirectory) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
    sendJson(response, 404, { error: '页面不存在' })
    return
  }
  const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' }
  response.writeHead(200, { 'content-type': mime[extname(fullPath)] ?? 'application/octet-stream', 'cache-control': 'no-cache' })
  response.end(readFileSync(fullPath))
}

async function handleApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/api/')) return false
  assertLocalRequest(request)
  const owner = currentOwner()

  if (request.method === 'GET' && url.pathname === '/api/state') {
    const config = settings.get()
    const runs = durableRuns(config.userId, config.namespace)
    sendJson(response, 200, {
      config,
      counts: {
        memories: service.listMemories(config.userId, config.namespace).length,
        candidates: service.listPendingCognitiveCandidates(config.userId, config.namespace).length,
        associationCandidates: service.listAssociationCandidates(config.userId, config.namespace).length,
      },
      databasePath,
      embeddingModel: service.getEmbeddingModelInfo(),
      llmConfigured: Boolean(config.llmModel && (llmApiKey || config.llmBaseUrl.startsWith('http://127.0.0.1') || config.llmBaseUrl.startsWith('http://localhost'))),
      pendingInitialization: service.getLatestPendingInitializationBatch(config.userId, config.namespace),
      analysisJob: runs[0] ? publicJob(runs[0]) : null,
    })
    return true
  }
  if (request.method === 'GET' && url.pathname === '/api/memories') {
    const config = settings.get()
    const keyword = url.searchParams.get('keyword')?.trim()
    const inspected = await service.inspectMemoryMetrics(config.userId, config.namespace, keyword ?? '')
    const memories = inspected
      .filter(({ memory }) => config.includeDynamicMemories || !memory.isDynamic)
      .filter(({ memory, metrics }) => {
        if (!keyword) return true
        const searchable = `${typeof memory.content === 'string' ? memory.content : JSON.stringify(memory.content)} ${memory.scope.join(' ')}`
        return searchable.includes(keyword) || (metrics.relevance ?? 0) >= SEMANTIC_MATCH_THRESHOLD
      })
      .sort((left, right) => keyword ? (right.metrics.effectiveRecall ?? 0) - (left.metrics.effectiveRecall ?? 0) : 0)
      .slice(0, 100)
      .map(({ memory, metrics }) => ({ ...memory, metrics }))
    sendJson(response, 200, { memories })
    return true
  }
  if (request.method === 'GET' && url.pathname === '/api/memories/export') {
    const config = settings.get()
    const memories = service.listMemories(config.userId, config.namespace)
    const day = new Date().toISOString().slice(0, 10)
    const safeNamespace = config.namespace.replace(/[^\p{L}\p{N}._-]+/gu, '-')
    sendJsonDownload(response, `cognitive-memory-${safeNamespace}-${day}.json`, layeredMemoryExport(memories, config.userId, config.namespace))
    return true
  }
  if (request.method === 'GET' && url.pathname === '/api/candidates') {
    const config = settings.get()
    sendJson(response, 200, { candidates: service.listPendingCognitiveCandidates(config.userId, config.namespace).slice(0, config.candidatePageSize) })
    return true
  }
  if (request.method === 'GET' && url.pathname === '/api/summary') {
    sendJson(response, 200, { summary: service.getCognitiveSummary(owner.userId, owner.namespace, 'markdown') })
    return true
  }
  if (request.method === 'GET' && url.pathname === '/api/associations') {
    sendJson(response, 200, service.getAssociationOverview(owner.userId, owner.namespace))
    return true
  }
  if (request.method === 'POST' && url.pathname === '/api/associations/build') {
    const input = await readJson(request)
    const mode = input.mode === 'llm' ? 'llm' : 'embedding'
    const config = settings.get()
    if (mode === 'llm') {
      const memories = service.listMemories(config.userId, config.namespace)
      const proposals = await analyzer.analyzeAssociations(memories, config, llmApiKey)
      const created = proposals
        .map(item => service.proposeAssociationCandidate(config.userId, config.namespace, item))
        .filter((item): item is NonNullable<typeof item> => item !== null)
      sendJson(response, 200, { mode: 'llm', createdCount: created.length, autoAcceptedCount: 0, candidates: created })
    } else {
      const limit = typeof input.limitPerMemory === 'number' ? Math.max(1, Math.min(5, Math.trunc(input.limitPerMemory))) : 3
      const autoAcceptHighConfidence = Boolean(input.autoAcceptHighConfidence)
      const created = await service.buildAssociationCandidates(config.userId, config.namespace, limit, { autoAcceptHighConfidence })
      const autoAcceptedCount = created.filter(item => item.status === 'accepted').length
      sendJson(response, 200, { mode: 'embedding', createdCount: created.length, autoAcceptedCount, candidates: created })
    }
    return true
  }
  const assocCandidateMatch = url.pathname.match(/^\/api\/associations\/candidates\/([^/]+)\/(accept|reject)$/u)
  if (request.method === 'POST' && assocCandidateMatch) {
    const candidateId = decodeURIComponent(assocCandidateMatch[1])
    if (assocCandidateMatch[2] === 'accept') {
      const accepted = service.acceptAssociationCandidate(candidateId, owner.userId, owner.namespace)
      sendJson(response, accepted ? 200 : 404, { candidate: accepted })
    } else {
      const success = service.rejectAssociationCandidate(candidateId, owner.userId, owner.namespace)
      sendJson(response, 200, { success })
    }
    return true
  }
  if (request.method === 'PUT' && url.pathname === '/api/config') {
    sendJson(response, 200, { config: settings.update(await readJson(request)) })
    return true
  }
  if (request.method === 'PUT' && url.pathname === '/api/llm-secret') {
    const input = await readJson(request)
    if (typeof input.apiKey !== 'string' || input.apiKey.length > 4096) throw new Error('API Key 格式不正确。')
    llmApiKey = input.apiKey.trim()
    sendJson(response, 200, { configured: Boolean(llmApiKey) })
    return true
  }

  if (request.method === 'POST' && url.pathname === '/api/initialization/analyze') {
    const input = await readJson(request)
    const importBatchId = typeof input.importBatchId === 'string' ? input.importBatchId : ''
    if (!importBatchId) throw new Error('缺少导入批次 ID。')
    const config = settings.get()
    let events = service.getImportBatchEvents(importBatchId, config.userId, config.namespace)
    if (!events.length) {
      service.recoverEmptyDuplicateImportBatch(importBatchId, config.userId, config.namespace)
      events = service.getImportBatchEvents(importBatchId, config.userId, config.namespace)
    }
    if (!events.length) throw new Error('未找到该导入批次，或它不属于当前记忆空间。')
    const inferences = await analyzer.analyze(events, config, llmApiKey)
    const candidates = service.replaceImportCandidatesWithModelSummaries(importBatchId, config.userId, config.namespace, inferences)
    sendJson(response, 200, {
      candidates, analyzedEvents: events.length,
      analyzedConversations: new Set(events.map((event) => event.conversationId)).size,
    })
    return true
  }

  if (request.method === 'POST' && url.pathname === '/api/initialization/jobs') {
    const input = await readJson(request)
    const importBatchId = typeof input.importBatchId === 'string' ? input.importBatchId : ''
    if (!importBatchId) throw new Error('缺少导入批次 ID。')
    const config = settings.get()
    const events = batchEvents(importBatchId, config.userId, config.namespace)
    if (!events.length) throw new Error('未找到该导入批次，或它不属于当前记忆空间。')
    const active = durableRuns(config.userId, config.namespace).find((run) => run.importBatchId === importBatchId
      && (run.status === 'queued' || run.status === 'running'))
    if (active) { sendJson(response, 202, { job: publicJob(active) }); return true }
    const run = service.createInitializationRun({
      importBatchId, userId: config.userId, namespace: config.namespace, modelProvider: config.llmProvider,
      modelBaseUrl: config.llmBaseUrl, modelName: config.llmModel,
    })
    launchAnalysisWorker(run, config, llmApiKey)
    sendJson(response, 202, { job: publicJob(service.getInitializationRun(run.runId, config.userId, config.namespace) ?? run) })
    return true
  }

  if (request.method === 'GET' && url.pathname === '/api/initialization/runs') {
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '50', 10)
    sendJson(response, 200, { runs: durableRuns(owner.userId, owner.namespace).slice(0, Number.isFinite(limit) ? limit : 50) })
    return true
  }

  const analysisJobMatch = url.pathname.match(/^\/api\/initialization\/jobs\/([^/]+)$/u)
  if (request.method === 'GET' && analysisJobMatch) {
    durableRuns(owner.userId, owner.namespace)
    const run = service.getInitializationRun(decodeURIComponent(analysisJobMatch[1]), owner.userId, owner.namespace)
    if (!run) {
      sendJson(response, 404, { error: '分析任务不存在。' })
    } else sendJson(response, 200, { job: publicJob(run) })
    return true
  }

  if (request.method === 'POST' && url.pathname === '/api/import/antigravity/sync') {
    const input = await readJson(request)
    const maxSessions = typeof input.maxSessions === 'number' ? Math.max(1, Math.min(100, Math.trunc(input.maxSessions))) : 30
    const parsed = scanLocalAntigravityTranscripts(undefined, maxSessions)
    if (!parsed.messages.length) {
      sendJson(response, 422, { error: '未在本机 Antigravity 会话目录中扫描到可导入对话。', parse: parsed })
      return true
    }
    const imported = service.importHistory({
      ...owner,
      sourceAgent: 'antigravity',
      format: 'antigravity-local-transcript',
      messages: parsed.messages,
    })
    sendJson(response, 200, {
      ...imported,
      scannedFiles: parsed.scannedFiles,
      parsedConversations: parsed.conversationCount,
      parsedMessages: parsed.messages.length,
      parserRejected: parsed.rejected,
    })
    return true
  }

  const importMatch = url.pathname.match(/^\/api\/import\/(chatgpt|teleagent|antigravity)$/u)
  if (request.method === 'POST' && importMatch) {
    const platform = importMatch[1] as ImportPlatform
    const filename = decodeURIComponent(request.headers['x-file-name']?.toString() || `${platform}.json`)
    const parsed = parseHistoryFile(platform, filename, await readBody(request))
    if (!parsed.messages.length) {
      sendJson(response, 422, { error: '未从文件中解析出可导入消息。', parse: parsed })
      return true
    }
    const imported = service.importHistory({ ...owner, sourceAgent: platform, format: `${platform}-history-export`, messages: parsed.messages })
    sendJson(response, 200, {
      ...imported,
      parsedConversations: parsed.conversationCount,
      parsedMessages: parsed.messages.length,
      parserRejected: parsed.rejected,
    })
    return true
  }

  const candidateMatch = url.pathname.match(/^\/api\/candidates\/([^/]+)\/(accept|reject)$/u)
  if (request.method === 'POST' && candidateMatch) {
    const input = await readJson(request)
    const candidateId = decodeURIComponent(candidateMatch[1])
    if (candidateMatch[2] === 'accept') {
      const config = settings.get()
      const suggested = service.listPendingCognitiveCandidates(config.userId, config.namespace)
        .find((candidate) => candidate.candidateId === candidateId)?.suggestedDraft
      const memory = service.acceptCandidate(candidateId, config.userId, config.namespace, {
        type: (input.type ?? config.defaultMemoryType) as never,
        content: input.content,
        domain: { primary: (input.domain ?? config.defaultDomain) as never },
        depth: input.depth as never,
        scope: Array.isArray(input.scope) ? input.scope as string[] : [],
        confidence: typeof input.confidence === 'number' ? input.confidence : config.defaultConfidence,
        isDynamic: Boolean(input.isDynamic),
        pendingFollowUp: Boolean(input.pendingFollowUp),
        temporal: input.temporal as never ?? suggested?.temporal,
      })
      sendJson(response, memory ? 200 : 404, { memory })
    } else {
      const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason : '用户在管理台拒绝'
      sendJson(response, 200, { success: service.rejectCandidate(candidateId, owner.userId, owner.namespace, reason) })
    }
    return true
  }

  const memoryMatch = url.pathname.match(/^\/api\/memories\/([^/]+)\/(update|forget)$/u)
  if (request.method === 'POST' && memoryMatch) {
    const input = await readJson(request)
    const memoryId = decodeURIComponent(memoryMatch[1])
    if (memoryMatch[2] === 'update') {
      const patch = input.patch && typeof input.patch === 'object' && !Array.isArray(input.patch) ? input.patch as MemoryPatch : {}
      const reason = typeof input.reason === 'string' ? input.reason : '用户在管理台修改'
      sendJson(response, 200, { memory: service.updateMemory(memoryId, owner.userId, owner.namespace, patch, reason) })
    } else {
      const mode = input.mode === 'delete' ? 'delete' : 'degrade'
      const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason : '用户在管理台执行遗忘'
      sendJson(response, 200, { result: service.forgetMemory(memoryId, owner.userId, owner.namespace, mode, reason) })
    }
    return true
  }

  sendJson(response, 404, { error: 'API 不存在' })
  return true
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? `${host}:${port}`}`)
    if (await handleApi(request, response, url)) return
    if (request.method !== 'GET' && request.method !== 'HEAD') { sendJson(response, 405, { error: '方法不允许' }); return }
    serveStatic(url.pathname, response)
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
  }
})

server.listen(port, host, () => {
  console.log(`Cognitive Harness 管理台: http://${host}:${port}`)
  console.log(`记忆库: ${databasePath}`)
  const owner = currentOwner()
  void service.warmup(owner.userId, owner.namespace).catch(() => {})
})

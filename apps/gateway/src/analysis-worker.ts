#!/usr/bin/env node
import { CognitiveHarnessService } from '../../../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../../../packages/storage-sqlite/dist/index.js'
import { CognitiveAnalyzer, type CognitiveAnalyzerSettings } from './cognitive-analyzer.js'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing worker setting: ${name}`)
  return value
}

const runId = required('COGNITIVE_RUN_ID')
const importBatchId = required('COGNITIVE_IMPORT_BATCH_ID')
const userId = required('COGNITIVE_RUN_USER_ID')
const namespace = required('COGNITIVE_RUN_NAMESPACE')
const databasePath = required('COGNITIVE_MEMORY_PATH')
const apiKey = process.env.COGNITIVE_LLM_API_KEY ?? ''
const config = JSON.parse(required('COGNITIVE_ANALYSIS_CONFIG')) as CognitiveAnalyzerSettings
const repository = new SqliteImportRepository(databasePath)
const service = new CognitiveHarnessService(repository)

async function main(): Promise<void> {
  const startedAt = new Date().toISOString()
  service.updateInitializationRun(runId, userId, namespace, {
    status: 'running', workerPid: process.pid, startedAt, message: '独立后台进程已启动，正在准备对话。',
  })
  let events = service.getImportBatchEvents(importBatchId, userId, namespace)
  if (!events.length) {
    service.recoverEmptyDuplicateImportBatch(importBatchId, userId, namespace)
    events = service.getImportBatchEvents(importBatchId, userId, namespace)
  }
  if (!events.length) throw new Error('初始化批次中没有可分析的对话事件。')
  const analyzer = new CognitiveAnalyzer()
  const inferences = await analyzer.analyze(events, config, apiKey, (progress) => {
    service.updateInitializationRun(runId, userId, namespace, {
      status: 'running', completedChunks: progress.completedChunks, totalChunks: progress.totalChunks,
      producedCandidates: progress.producedCandidates, message: progress.message,
    })
  })
  service.updateInitializationRun(runId, userId, namespace, {
    status: 'running', message: '正在把认知候选保存到本地记忆库。',
  })
  const candidates = service.replaceImportCandidatesWithModelSummaries(importBatchId, userId, namespace, inferences)
  service.updateInitializationRun(runId, userId, namespace, {
    status: 'completed', completedChunks: Math.max(1, service.getInitializationRun(runId, userId, namespace)?.totalChunks ?? 1),
    producedCandidates: candidates.length, message: `初始化完成，已提炼 ${candidates.length} 条认知候选。`,
    completedAt: new Date().toISOString(),
  })
}

try {
  await main()
} catch (error) {
  const message = error instanceof Error
    ? (error.name === 'TimeoutError' ? '模型接口超过 180 秒未响应。' : error.message)
    : String(error)
  service.updateInitializationRun(runId, userId, namespace, {
    status: 'failed', error: message, message: '初始化失败。', completedAt: new Date().toISOString(),
  })
  process.exitCode = 1
} finally {
  repository.close()
}

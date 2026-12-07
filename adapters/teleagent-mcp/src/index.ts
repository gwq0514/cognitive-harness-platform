#!/usr/bin/env node
import { mkdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { CognitiveHarnessService, LIVE_MEMORY_PROTOCOL } from '../../../packages/sdk/dist/index.js'
import { SqliteImportRepository } from '../../../packages/storage-sqlite/dist/index.js'
import { TELEAGENT_TOOLS, TeleAgentToolExecutor } from './tools.js'

function runtimeConfig(): { databasePath: string; userId: string; namespace: string } {
  return {
    databasePath: process.env.COGNITIVE_MEMORY_PATH?.trim()
      || join(homedir(), '.local', 'share', 'cognitive-harness', 'cognitive-memory.sqlite'),
    userId: process.env.COGNITIVE_USER_ID?.trim() || `local:${userInfo().username}`,
    namespace: process.env.COGNITIVE_NAMESPACE?.trim() || 'personal',
  }
}

async function main(): Promise<void> {
  const config = runtimeConfig()
  mkdirSync(dirname(config.databasePath), { recursive: true })
  const repository = new SqliteImportRepository(config.databasePath)
  const service = new CognitiveHarnessService(repository)
  const executor = new TeleAgentToolExecutor(service, config)
  const summaryPrompt = service.getCognitiveSummary(config.userId, config.namespace, 'system_prompt')
  const instructions = summaryPrompt ? `${LIVE_MEMORY_PROTOCOL}\n\n${summaryPrompt}` : LIVE_MEMORY_PROTOCOL
  const server = new Server(
    { name: 'cognitive-harness-platform', version: '0.1.0' },
    {
      capabilities: { tools: {} },
      instructions,
    },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TELEAGENT_TOOLS }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await executor.execute(request.params.name, request.params.arguments ?? {})
      return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { isError: true, content: [{ type: 'text', text: `工具调用失败: ${message}` }] }
    }
  })

  await server.connect(new StdioServerTransport())
  void service.warmup(config.userId, config.namespace).catch(() => {})
  console.error(`[cognitive-harness] MCP 已启动; user=${config.userId}; namespace=${config.namespace}; database=${config.databasePath}`)
}

main().catch((error) => {
  console.error('[cognitive-harness] MCP 启动失败:', error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})

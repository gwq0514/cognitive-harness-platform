import { parseChatGptExport, type ParsedHistory } from '../../../packages/import/dist/index.js'
import type { CognitiveHarnessService, ImportHistoryResult } from '../../../packages/sdk/dist/index.js'

export interface ChatGptOwnerBinding { userId: string; namespace: string }
export interface ChatGptImportResult extends ImportHistoryResult { parsed: ParsedHistory }

/** Owner-bound ChatGPT data-export adapter. It never reads ChatGPT credentials or browser state. */
export class ChatGptHistoryAdapter {
  constructor(private readonly service: CognitiveHarnessService, private readonly owner: ChatGptOwnerBinding) {
    if (!owner.userId.trim() || !owner.namespace.trim()) throw new Error('userId 和 namespace 不能为空。')
  }

  importExport(input: unknown): ChatGptImportResult {
    const parsed = parseChatGptExport(input)
    if (!parsed.messages.length) throw new Error('未从 ChatGPT 导出中解析出可导入消息。')
    const imported = this.service.importHistory({
      ...this.owner,
      sourceAgent: 'chatgpt',
      format: 'chatgpt-data-export',
      messages: parsed.messages,
    })
    return { ...imported, parsed }
  }
}

export { parseChatGptExport }
export type { ParsedHistory }

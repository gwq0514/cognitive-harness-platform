import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { EmbeddingPurpose, LocalEmbeddingModelInfo, TextEmbeddingModel } from '../../core/dist/index.js'

export const BGE_SMALL_ZH_MANIFEST = Object.freeze({
  sourceModelId: 'BAAI/bge-small-zh-v1.5',
  runtimeModelId: 'Xenova/bge-small-zh-v1.5',
  revision: '75c43b069aac4d136ba6bc1122f995fedcfd2781',
  dimensions: 512,
  license: 'MIT',
  queryInstruction: '为这个句子生成表示以用于检索相关文章：',
  files: {
    'onnx/model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
    'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  },
})

export interface LocalBgeOptions {
  cacheDirectory?: string
  allowRemoteModels?: boolean
  remoteHost?: string
}

type FeatureExtractor = (texts: string[], options: {
  pooling: 'mean'
  normalize: boolean
}) => Promise<{ tolist(): number[][] }>

/**
 * Lazy local ONNX runtime. It downloads the pinned conversion once, then uses
 * only the application model cache. Conversation text is never sent to the
 * model host; inference runs through ONNX Runtime inside this Node process.
 */
export class LocalBgeSmallZhModel implements TextEmbeddingModel {
  readonly info: LocalEmbeddingModelInfo
  private extractorPromise?: Promise<FeatureExtractor>
  private readonly memoryCache = new Map<string, number[]>()
  private readonly allowRemoteModels: boolean
  private readonly remoteHost?: string

  constructor(options: LocalBgeOptions = {}) {
    this.allowRemoteModels = options.allowRemoteModels ?? process.env.COGNITIVE_MODEL_LOCAL_ONLY !== '1'
    this.remoteHost = options.remoteHost ?? (process.env.COGNITIVE_MODEL_ENDPOINT?.trim() || undefined)
    this.info = {
      modelId: `${BGE_SMALL_ZH_MANIFEST.runtimeModelId}@${BGE_SMALL_ZH_MANIFEST.revision}`,
      sourceModelId: BGE_SMALL_ZH_MANIFEST.sourceModelId,
      revision: BGE_SMALL_ZH_MANIFEST.revision,
      dimensions: BGE_SMALL_ZH_MANIFEST.dimensions,
      cacheDirectory: options.cacheDirectory
        ?? process.env.COGNITIVE_MODEL_DIR?.trim()
        ?? join(homedir(), '.local', 'share', 'cognitive-harness', 'models'),
      localOnly: !this.allowRemoteModels,
    }
  }

  async warmup(): Promise<void> {
    await this.getExtractor()
  }

  async embed(texts: readonly string[], purpose: EmbeddingPurpose): Promise<number[][]> {
    if (!texts.length) return []
    const normalized = texts.map(text => text.normalize('NFKC').trim())
    if (normalized.some(text => !text)) throw new Error('不能为纯空白文本生成语义向量。')
    const keys = normalized.map(text => `${purpose}\0${text}`)
    const missing = [...new Set(keys.filter(key => !this.memoryCache.has(key)))]
    if (missing.length) {
      const extractor = await this.getExtractor()
      const inputs = missing.map(key => {
        const text = key.slice(key.indexOf('\0') + 1)
        return purpose === 'query' ? `${BGE_SMALL_ZH_MANIFEST.queryInstruction}${text}` : text
      })
      const vectors = (await extractor(inputs, { pooling: 'mean', normalize: true })).tolist()
      if (vectors.length !== missing.length || vectors.some(vector => vector.length !== BGE_SMALL_ZH_MANIFEST.dimensions)) {
        throw new Error('本地向量模型返回了意外的向量维度。')
      }
      missing.forEach((key, index) => this.remember(key, vectors[index]))
    }
    return keys.map(key => [...this.memoryCache.get(key)!])
  }

  private async getExtractor(): Promise<FeatureExtractor> {
    this.extractorPromise ??= (async () => {
      const transformers = await import('@huggingface/transformers')
      transformers.env.cacheDir = this.info.cacheDirectory
      transformers.env.localModelPath = join(this.info.cacheDirectory, 'local')
      verifyLocalModelFiles(this.info.cacheDirectory)
      transformers.env.allowLocalModels = true
      transformers.env.allowRemoteModels = this.allowRemoteModels
      if (this.remoteHost) transformers.env.remoteHost = this.remoteHost.replace(/\/+$/u, '') + '/'
      const extractor = await transformers.pipeline('feature-extraction', BGE_SMALL_ZH_MANIFEST.runtimeModelId, {
        revision: BGE_SMALL_ZH_MANIFEST.revision,
        dtype: 'q8',
      })
      return extractor as unknown as FeatureExtractor
    })()
    try {
      return await this.extractorPromise
    } catch (error) {
      this.extractorPromise = undefined
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`本地语义模型尚未就绪：${message}`)
    }
  }

  private remember(key: string, vector: number[]): void {
    this.memoryCache.set(key, vector)
    while (this.memoryCache.size > 256) this.memoryCache.delete(this.memoryCache.keys().next().value as string)
  }
}

export function inspectLocalEmbeddingModel(cacheDirectory = join(homedir(), '.local', 'share', 'cognitive-harness', 'models')) {
  const modelDirectory = join(cacheDirectory, 'local', BGE_SMALL_ZH_MANIFEST.runtimeModelId)
  const files = Object.entries(BGE_SMALL_ZH_MANIFEST.files).map(([relativePath, expectedSha256]) => {
    const path = join(modelDirectory, relativePath)
    return { relativePath, path, expectedSha256, exists: existsSync(path), bytes: existsSync(path) ? statSync(path).size : 0 }
  })
  return { modelDirectory, installed: files.every(file => file.exists), files }
}

function verifyLocalModelFiles(cacheDirectory: string): void {
  const status = inspectLocalEmbeddingModel(cacheDirectory)
  if (!status.installed) return
  for (const file of status.files) {
    const actual = createHash('sha256').update(readFileSync(file.path)).digest('hex')
    if (actual !== file.expectedSha256) throw new Error(`本地模型文件校验失败：${file.relativePath}`)
  }
}

export function createLocalEmbeddingModel(options: LocalBgeOptions = {}): TextEmbeddingModel {
  return new LocalBgeSmallZhModel(options)
}

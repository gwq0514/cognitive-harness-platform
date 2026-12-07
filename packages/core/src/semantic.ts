export type EmbeddingPurpose = 'query' | 'document'

export interface LocalEmbeddingModelInfo {
  modelId: string
  sourceModelId: string
  revision: string
  dimensions: number
  cacheDirectory: string
  localOnly: boolean
}

/** Platform-neutral contract implemented by the local ONNX embedding runtime. */
export interface TextEmbeddingModel {
  readonly info: LocalEmbeddingModelInfo
  embed(texts: readonly string[], purpose: EmbeddingPurpose): Promise<number[][]>
  warmup?(): Promise<void>
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (!left.length || left.length !== right.length) return -1
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index]
    leftNorm += left[index] * left[index]
    rightNorm += right[index] * right[index]
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : -1
}

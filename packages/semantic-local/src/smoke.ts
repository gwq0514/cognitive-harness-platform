import { cosineSimilarity } from '../../core/dist/index.js'
import { createLocalEmbeddingModel } from './index.js'

const model = createLocalEmbeddingModel()
const query = '每天都没有盼头，我不知道为什么还要继续。'
const documents = [
  '用户讨论生命意义、存在感或死亡念头时，希望结合其既有认知深入回应。',
  '用户偏好把产品界面的主要按钮设置成蓝色。',
]

const [[queryVector], documentVectors] = await Promise.all([
  model.embed([query], 'query'),
  model.embed(documents, 'document'),
])
console.log(JSON.stringify({
  model: model.info,
  query,
  scores: documents.map((document, index) => ({
    document,
    score: Number(cosineSimilarity(queryVector, documentVectors[index]).toFixed(4)),
  })),
}, null, 2))

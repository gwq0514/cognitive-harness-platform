function normalized(vector) {
  const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1
  return vector.map(value => value / length)
}

function concepts(text) {
  const vector = [0, 0, 0, 0]
  if (/活着|生命|存在|想死|盼头|意义/u.test(text)) vector[0] = 1
  if (/方案|讨论|执行|动手|项目|思路/u.test(text)) vector[1] = 1
  if (/按钮|蓝色|界面/u.test(text)) vector[2] = 1
  if (/跑步|健康|运动/u.test(text)) vector[3] = 1
  return vector.some(Boolean) ? normalized(vector) : normalized([0.1, 0.1, 0.1, 0.1])
}

export function testEmbeddingModel() {
  return {
    info: {
      modelId: 'test/semantic-embedding@1', sourceModelId: 'test/semantic-embedding', revision: '1',
      dimensions: 4, cacheDirectory: ':memory:', localOnly: true,
    },
    async embed(texts) { return texts.map(concepts) },
  }
}

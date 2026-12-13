import test from 'node:test'
import assert from 'node:assert/strict'

const previousToken = process.env.DANDY_LMSTUDIO_API_KEY
process.env.DANDY_LMSTUDIO_API_KEY = 'unit-test-token'
const { generateStrategy, resolveLmStudioModel } = await import('./gateway.js?gateway-test')
if (previousToken === undefined) delete process.env.DANDY_LMSTUDIO_API_KEY
else process.env.DANDY_LMSTUDIO_API_KEY = previousToken

test('résout un modèle depuis la liste REST native LM Studio', async (t) => {
  const originalFetch = global.fetch
  t.after(() => { global.fetch = originalFetch })
  global.fetch = async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:1234/api/v1/models')
    assert.equal(options.headers.Authorization, 'Bearer unit-test-token')
    return new Response(JSON.stringify({ models: [
      { type: 'llm', key: 'qwen/qwen4-35b-a3b', loaded_instances: [] },
      { type: 'embedding', key: 'nomic-embed', loaded_instances: [] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  assert.equal(await resolveLmStudioModel(), 'qwen/qwen4-35b-a3b')
})

test('génère via POST /api/v1/chat et lit la réponse native', async (t) => {
  const originalFetch = global.fetch
  t.after(() => { global.fetch = originalFetch })
  global.fetch = async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:1234/api/v1/chat')
    assert.equal(options.headers.Authorization, 'Bearer unit-test-token')
    const body = JSON.parse(options.body)
    assert.equal(body.model, 'qwen/qwen4-35b-a3b')
    assert.equal(body.input, 'Question de test')
    assert.equal(body.store, false)
    return new Response(JSON.stringify({
      output: [{ type: 'message', content: 'Réponse locale' }],
      stats: { input_tokens: 12, total_output_tokens: 4 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const result = await generateStrategy('lmstudio:qwen/qwen4-35b-a3b', 'Question de test')
  assert.equal(result.text, 'Réponse locale')
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 4 })
})

test('une erreur d’auth LM Studio bloque sans pouvoir compter comme réponse', async (t) => {
  const originalFetch = global.fetch
  t.after(() => { global.fetch = originalFetch })
  global.fetch = async () => new Response('{}', { status: 401 })
  await assert.rejects(resolveLmStudioModel(), (error) => {
    assert.equal(error.code, 'LMSTUDIO_AUTH_REQUIRED')
    assert.equal(error.retryable, false)
    return true
  })
})

test('une réponse 200 qui signale un endpoint inattendu est bloquée', async (t) => {
  const originalFetch = global.fetch
  t.after(() => { global.fetch = originalFetch })
  global.fetch = async () => new Response(JSON.stringify({ message: 'Unexpected endpoint or method' }), { status: 200 })
  await assert.rejects(generateStrategy('lmstudio:qwen/qwen4-35b-a3b', 'Question de test'), (error) => {
    assert.equal(error.code, 'LMSTUDIO_INVALID_RESPONSE')
    assert.equal(error.retryable, false)
    return true
  })
})

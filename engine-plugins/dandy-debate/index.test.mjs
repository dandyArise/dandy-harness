import test from 'node:test'
import assert from 'node:assert/strict'
import { recoverDebateState } from './index.js'

const internal = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

test('reconstruit un débat depuis la synthèse conservée après redémarrage', () => {
  const state = recoverDebateState([internal('[Débat · Synthèse]\nTexte')], { provider: 'lmstudio', model: 'qwen' })
  assert.deepEqual(state.po, { provider: 'lmstudio', model: 'qwen' })
  assert.equal(state.architect.model, 'claude')
})

test('ne crée pas de débat à partir d’une séance sans synthèse', () => {
  assert.equal(recoverDebateState([internal('Bonjour')], { provider: 'lmstudio', model: 'qwen' }), undefined)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { decideTurnPriority, orchestrate } from './strategies.js'

test('priorité de tour : débat et orchestration active bloquent les autres modes', () => {
  assert.equal(decideTurnPriority({ debating: true, strategy: 'swarm', groupOn: true }), 'debate')
  assert.equal(decideTurnPriority({ orchestrationRunning: true, strategy: 'loop', groupOn: true }), 'busy')
})

test('une stratégie garde la priorité sur Tous, une demande explicite force le groupe', () => {
  assert.equal(decideTurnPriority({ strategy: 'vote', groupOn: true, explicitToAll: true }), 'group')
  assert.equal(decideTurnPriority({ strategy: 'vote', groupOn: true }), 'strategy')
  assert.equal(decideTurnPriority({ strategy: 'vote', groupOn: false }), 'strategy')
  assert.equal(decideTurnPriority({ strategy: 'solo', groupOn: true }), 'group')
  assert.equal(decideTurnPriority({ strategy: 'solo', explicitToAll: true }), 'group')
})

test('Chronologie et outils gardent la priorité sur les stratégies', () => {
  assert.equal(decideTurnPriority({ strategy: 'swarm', groupOn: true, timeline: true }), 'timeline')
})

const participantList = [{ model: 'main' }, { model: 'aux' }, { model: 'third' }]
const fake = (answers) => {
  const calls = []
  return { calls, generate: async (request) => { calls.push(request); return { text: answers.shift() } } }
}

test('solo compte le brouillon comme son seul appel', async () => {
  const f = fake([])
  const out = await orchestrate({ strategy: 'solo', draft: 'Réponse', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Réponse')
  assert.equal(f.calls.length, 0)
  assert.equal(f.calls.length + 1, 1)
})

test('loop relit et retourne directement le texte final', async () => {
  const f = fake(['Texte corrigé'])
  const out = await orchestrate({ strategy: 'loop', draft: 'Brouillon', userRequest: 'Question', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Texte corrigé')
  assert.equal(f.calls.length + 1, 2)
})

test('swarm ne valide le brouillon qu’après accord unanime', async () => {
  const ok = '{"decision":"APPROVE"}'
  const f = fake([ok, '{"decision":"REVISE","reasons":"Préciser le sujet."}', ok, 'Réponse précisée', ok, ok, ok])
  const out = await orchestrate({ strategy: 'swarm', draft: 'Réponse initiale', userRequest: 'Question', participants: participantList, generate: f.generate, limits: { retryDelayMs: 1 } })
  assert.equal(out.finalText, 'Réponse précisée')
  assert.equal(out.status, 'ok')
  assert.equal(out.rounds, 2)
  assert.equal(out.calls, 7)
})

test('vote attend l’approbation de tous les modèles distincts', async () => {
  const ok = '{"decision":"APPROVE"}'
  const f = fake([ok, ok, ok])
  const out = await orchestrate({ strategy: 'vote', draft: 'Réponse proposée', userRequest: 'Question', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Réponse proposée')
  assert.equal(out.status, 'ok')
  assert.deepEqual(out.warnings, [])
  assert.equal(out.calls, 3)
})

test('vote ne compte jamais une erreur de génération comme un accord', async () => {
  const ok = '{"decision":"APPROVE"}'
  let failed = false
  let calls = 0
  const out = await orchestrate({ strategy: 'vote', draft: 'Réponse', userRequest: 'Question', participants: participantList,
    limits: { retryDelayMs: 1 }, generate: async ({ model }) => {
      calls++
      if (model === 'aux' && !failed) { failed = true; throw new Error('panne temporaire') }
      return { text: ok }
    } })
  assert.equal(out.status, 'ok')
  assert.equal(out.finalText, 'Réponse')
  assert.equal(out.calls, 4)
  assert.equal(calls, 4)
})

test('une approbation noyée dans de la prose est refusée', async () => {
  let malformed = true
  const out = await orchestrate({ strategy: 'vote', draft: 'Réponse', userRequest: 'Question', participants: participantList,
    limits: { retryDelayMs: 1 }, generate: async ({ model }) => {
      if (model === 'aux' && malformed) { malformed = false; return { text: 'APPROVE — ça semble bon.' } }
      return { text: '{"decision":"APPROVE"}' }
    } })
  assert.equal(out.status, 'ok')
  assert.equal(out.rounds, 2)
  assert.ok(out.steps.some((step) => step.errorCode === 'INVALID_VALIDATION'))
})

test('vérifier OK fait deux appels, sans correction', async () => {
  const f = fake(['{"status":"OK","reasons":""}'])
  const out = await orchestrate({ strategy: 'verifier', draft: 'Brouillon', userRequest: 'Question', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Brouillon')
  assert.equal(f.calls.length + 1, 2)
})

test('vérifier PROBLEME fait trois appels', async () => {
  const f = fake(['{"status":"PROBLEME","reasons":"manque une précision"}', 'Version corrigée'])
  const out = await orchestrate({ strategy: 'verifier', draft: 'Brouillon', userRequest: 'Question', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Version corrigée')
  assert.equal(f.calls.length + 1, 3)
})

test('vérifier corrige si la sortie du contrôle est mal formée', async () => {
  const f = fake(['pas du JSON', 'Version corrigée'])
  const out = await orchestrate({ strategy: 'verifier', draft: 'Brouillon', userRequest: 'Question', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Version corrigée')
  assert.equal(f.calls.length + 1, 3)
})

test('Vote s’arrête sans résultat validé sur une erreur permanente d’authentification', async () => {
  const out = await orchestrate({ strategy: 'vote', draft: 'Réponse', userRequest: 'Question', participants: participantList,
    generate: async () => { throw Object.assign(new Error('auth requise'), { code: 'LMSTUDIO_AUTH_REQUIRED', retryable: false }) } })
  assert.equal(out.finalText, undefined)
  assert.equal(out.status, 'blocked')
  assert.ok(out.warnings[0].includes('LMSTUDIO_AUTH_REQUIRED'))
})

test('les doublons ne comptent qu’une fois dans le consensus', async () => {
  const participants = [{ provider: 'local', model: 'même' }, { provider: 'local', model: 'lmstudio:même' }, { provider: 'claude', model: 'claude' }]
  const f = fake(['{"decision":"APPROVE"}', '{"decision":"APPROVE"}'])
  const out = await orchestrate({ strategy: 'swarm', draft: 'Réponse', userRequest: 'Question', participants, generate: f.generate })
  assert.equal(out.status, 'ok')
  assert.equal(out.calls, 2)
})

test('stop pendant un appel renvoie cancelled sans résultat validé', async () => {
  const controller = new AbortController()
  let calls = 0
  const out = await orchestrate({ strategy: 'swarm', draft: 'Principal', userRequest: 'Question', participants: participantList,
    signal: controller.signal, generate: async () => { calls++; controller.abort(); return { text: 'Tardif' } } })
  assert.equal(out.status, 'cancelled')
  assert.equal(out.finalText, undefined)
  assert.equal(calls + 1, 2)
})

test('stop interrompt aussi l’attente entre deux cycles', async () => {
  const controller = new AbortController()
  const objection = '{"decision":"REVISE","reasons":"À corriger."}'
  const started = Date.now()
  const out = await orchestrate({ strategy: 'swarm', draft: 'Réponse', userRequest: 'Question', participants: participantList,
    signal: controller.signal, limits: { retryDelayMs: 100 }, generate: async ({ role }) => {
      if (role.startsWith('validation-')) return { text: objection }
      setTimeout(() => controller.abort(), 10)
      return { text: 'Réponse' }
    } })
  assert.equal(out.status, 'cancelled')
  assert.equal(out.finalText, undefined)
  assert.ok(Date.now() - started < 500)
})

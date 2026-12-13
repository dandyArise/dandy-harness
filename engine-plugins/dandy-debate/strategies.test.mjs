import test from 'node:test'
import assert from 'node:assert/strict'
import { decideTurnPriority, orchestrate } from './strategies.js'

test('priorité de tour : débat et orchestration active bloquent les autres modes', () => {
  assert.equal(decideTurnPriority({ debating: true, strategy: 'swarm', groupOn: true }), 'debate')
  assert.equal(decideTurnPriority({ orchestrationRunning: true, strategy: 'loop', groupOn: true }), 'busy')
})

test('stratégie non Solo remplace Tous et les demandes explicites au groupe', () => {
  assert.equal(decideTurnPriority({ strategy: 'vote', groupOn: true, explicitToAll: true }), 'strategy')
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

test('swarm collecte en parallèle puis synthétise', async () => {
  const f = fake(['Avis B', 'Avis C', 'Synthèse'])
  const out = await orchestrate({ strategy: 'swarm', draft: 'Avis A', userRequest: 'Question', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Synthèse')
  assert.equal(f.calls.length + 1, 4)
  assert.equal(out.steps.length, 3)
})

test('vote choisit la majorité normalisée sans arbitrage', async () => {
  const f = fake(['avis !', 'AVIS.'])
  const out = await orchestrate({ strategy: 'vote', draft: 'Avis', userRequest: 'Question', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Avis')
  assert.deepEqual(out.warnings, [])
  assert.equal(f.calls.length + 1, 3)
})

test('vote en égalité retient le principal et signale l’absence de consensus', async () => {
  const f = fake(['Autre réponse', 'Encore autre'])
  const out = await orchestrate({ strategy: 'vote', draft: 'Réponse principale', userRequest: 'Question', participants: participantList, generate: f.generate })
  assert.equal(out.finalText, 'Réponse principale')
  assert.ok(out.warnings.includes('absence de consensus'))
  assert.equal(f.calls.length + 1, 3)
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

test('swarm synthétise malgré l’échec d’un participant', async () => {
  let call = 0
  const out = await orchestrate({ strategy: 'swarm', draft: 'Avis A', userRequest: 'Question', participants: participantList,
    generate: async () => { call++; if (call === 1) throw new Error('indisponible'); return { text: call === 2 ? 'Avis C' : 'Synthèse' } } })
  assert.equal(out.finalText, 'Synthèse')
  assert.equal(call + 1, 4)
  assert.equal(out.status, 'partial')
})

test('stop avant synthèse renvoie cancelled et aucun appel de synthèse', async () => {
  const controller = new AbortController()
  let calls = 0
  const out = await orchestrate({ strategy: 'swarm', draft: 'Principal', userRequest: 'Question', participants: participantList,
    signal: controller.signal, generate: async () => { calls++; controller.abort(); return { text: 'Tardif' } } })
  assert.equal(out.status, 'cancelled')
  assert.equal(out.finalText, undefined)
  assert.equal(calls + 1, 2)
})

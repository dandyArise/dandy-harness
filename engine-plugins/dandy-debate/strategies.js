const STRATEGIES = new Set(['solo', 'loop', 'swarm', 'vote', 'verifier'])

/** Décide quel orchestrateur peut traiter un tour, sans dépendre du moteur. */
export function decideTurnPriority({ debating = false, orchestrationRunning = false, strategy = 'solo', groupOn = false, explicitToAll = false, timeline = false } = {}) {
  if (debating) return 'debate'
  if (orchestrationRunning) return 'busy'
  if (timeline) return 'timeline'
  if (strategy !== 'solo') return 'strategy'
  if (groupOn || explicitToAll) return 'group'
  return 'solo'
}

const cancelled = (signal) => signal?.aborted === true
const normalize = (text) => String(text ?? '').trim().toLocaleLowerCase('fr').replace(/\s+/g, ' ').replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '')

async function call(generate, role, model, prompt, steps, signal) {
  if (cancelled(signal)) return undefined
  const step = { stepId: `${role}-${steps.length + 1}`, role, model, status: 'ok' }
  steps.push(step)
  try {
    const result = await generate({ role, model, prompt, signal })
    if (cancelled(signal)) { step.status = 'cancelled'; return undefined }
    step.text = String(result?.text ?? '').trim()
    step.usage = result?.usage
    if (!step.text) { step.status = 'error'; step.errorCode = 'EMPTY_RESPONSE'; return undefined }
    return step.text
  } catch (error) {
    step.status = cancelled(signal) ? 'cancelled' : error?.name === 'TimeoutError' ? 'timeout' : 'error'
    step.errorCode = cancelled(signal) ? 'ABORTED' : error?.name === 'TimeoutError' ? 'TIMEOUT' : error?.code ?? 'GENERATION_FAILED'
    return undefined
  }
}

function result(strategy, steps, finalText, warnings = [], status = 'ok') {
  return { strategy, status, ...(finalText ? { finalText } : {}), steps, warnings }
}

/** Orchestrateur pur : `generate` est injecté pour garder les tests sans fournisseur réel. */
export async function orchestrate({ strategy, userRequest, draft, participants = [], generate, signal, limits = {} }) {
  if (!STRATEGIES.has(strategy)) throw new TypeError(`Stratégie inconnue : ${strategy}`)
  if (typeof generate !== 'function') throw new TypeError('Un adaptateur generate est requis')
  const steps = []
  const warnings = []
  const main = participants[0] ?? { model: 'principal', name: 'principal' }
  // La durée s'applique à chaque appel et se combine au signal d'arrêt du tour.
  const callWithTimeout = (request) => {
    const timeout = AbortSignal.timeout(Number.isFinite(limits.callTimeoutMs) ? limits.callTimeoutMs : 5 * 60_000)
    return generate({ ...request, signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout })
  }
  const text = String(draft ?? '').trim()
  if (strategy === 'solo') return result(strategy, steps, text || undefined, text ? [] : ['Le brouillon est vide.'], text ? 'ok' : 'error')
  if (cancelled(signal)) return result(strategy, steps, undefined, [], 'cancelled')
  if (!text) return result(strategy, steps, undefined, ['Le brouillon est vide.'], 'error')

  if (strategy === 'loop') {
    const reviewer = participants[1] ?? main
    if (reviewer.model === main.model) warnings.push('relecture par le même modèle')
    const reviewed = await call(callWithTimeout, 'relecture-correction', reviewer.model,
      `Relis la demande et le brouillon. Corrige erreurs, omissions, contradictions et ambiguïtés en conservant ce qui est juste. Rends uniquement la réponse finale.\n\nDemande :\n${userRequest}\n\nBrouillon :\n${text}`, steps, signal)
    return result(strategy, steps, reviewed ?? text, reviewed ? warnings : [...warnings, 'relecture incomplète'], cancelled(signal) ? 'cancelled' : reviewed ? 'ok' : 'partial')
  }

  if (strategy === 'swarm' || strategy === 'vote') {
    const peers = [main, ...participants.slice(1, 3)]
    while (peers.length < 3) { peers.push(main); warnings.push('participant remplacé par le modèle principal ; avis non indépendant') }
    const replies = await Promise.all(peers.map((peer, i) => i === 0
      ? Promise.resolve({ text, model: peer.model, role: 'principal' })
      : call(callWithTimeout, `participant-${i + 1}`, peer.model,
        `Réponds indépendamment à la demande. N'invente pas de faits.\n\n${userRequest}`, steps, signal).then((t) => ({ text: t, model: peer.model, role: `participant-${i + 1}` }))))
    if (cancelled(signal)) return result(strategy, steps, undefined, warnings, 'cancelled')
    const available = replies.filter((x) => x.text)
    if (strategy === 'vote') {
      if (!available.length) return result(strategy, steps, undefined, warnings, 'error')
      const groups = new Map()
      for (const reply of available) {
        const key = normalize(reply.text)
        groups.set(key, [...(groups.get(key) ?? []), reply])
      }
      const winner = [...groups.values()].sort((a, b) => b.length - a.length)[0]
      const majority = winner.length > available.length / 2
      const chosen = majority ? winner[0] : available.find((x) => x.role === 'principal') ?? available[0]
      if (!majority) warnings.push('absence de consensus')
      if (available.length === 1) warnings.push('une seule réponse disponible')
      return result(strategy, steps, chosen.text, warnings, available.length < 3 ? 'partial' : 'ok')
    }
    if (available.length < 2) return result(strategy, steps, available.find((x) => x.role === 'principal')?.text ?? available[0]?.text,
      [...warnings, 'moins de deux participants disponibles'], available.length ? 'partial' : 'error')
    const synthesisModel = limits.synthesisModel ?? main.model
    const synthesized = await call(callWithTimeout, 'synthese', synthesisModel,
      `Synthétise les réponses en répondant à la demande. Signale les désaccords significatifs sans inventer de consensus.\n\nDemande :\n${userRequest}\n\n${available.map((x, i) => `Réponse ${i + 1} (${x.role}) :\n${x.text}`).join('\n\n')}`, steps, signal)
    if (!synthesized) warnings.push('synthèse indisponible')
    if (available.length < 3) warnings.push('participant manquant')
    return result(strategy, steps, synthesized ?? (available.find((x) => x.role === 'principal')?.text ?? available[0].text), warnings,
      cancelled(signal) ? 'cancelled' : synthesized && available.length === 3 ? 'ok' : 'partial')
  }

  const verifier = participants[1] ?? main
  if (verifier.model === main.model) warnings.push('vérification par le même modèle')
  const check = await call(callWithTimeout, 'verification', verifier.model,
    `Vérifie le brouillon au regard de la demande. Réponds STRICTEMENT par JSON : {"status":"OK" ou "PROBLEME","reasons":"motifs précis"}.\n\nDemande :\n${userRequest}\n\nBrouillon :\n${text}`, steps, signal)
  let parsed
  try { parsed = JSON.parse(check) } catch {}
  if (parsed?.status === 'OK') return result(strategy, steps, text, warnings)
  const reasons = parsed?.reasons || 'Résultat du vérificateur mal formé ou ambigu.'
  const corrected = await call(callWithTimeout, 'correction', main.model,
    `Corrige le brouillon selon ces motifs, sans prétendre garantir l'exactitude. Rends uniquement la réponse finale.\nDemande : ${userRequest}\nBrouillon : ${text}\nMotifs : ${reasons}`, steps, signal)
  if (corrected) return result(strategy, steps, corrected, [...warnings, 'réponse corrigée'])
  return result(strategy, steps, text, [...warnings, 'vérification incomplète'], cancelled(signal) ? 'cancelled' : 'partial')
}

export const strategyNames = Object.freeze({ solo: 'Solo', loop: 'Loop', swarm: 'Swarm', vote: 'Vote', verifier: 'Vérifier' })

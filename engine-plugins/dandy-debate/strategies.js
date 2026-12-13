const STRATEGIES = new Set(['solo', 'loop', 'swarm', 'vote', 'verifier'])

/** Décide quel orchestrateur peut traiter un tour, sans dépendre du moteur. */
export function decideTurnPriority({ debating = false, orchestrationRunning = false, strategy = 'solo', groupOn = false, explicitToAll = false, timeline = false } = {}) {
  if (debating) return 'debate'
  if (orchestrationRunning) return 'busy'
  if (timeline) return 'timeline'
  if (explicitToAll) return 'group'
  if (strategy !== 'solo') return 'strategy'
  if (groupOn) return 'group'
  return 'solo'
}

const cancelled = (signal) => signal?.aborted === true

async function call(generate, role, model, prompt, steps, signal) {
  if (cancelled(signal)) return undefined
  const step = { stepId: `${role}-${steps.length + 1}`, role, model, status: 'ok' }
  steps.push(step)
  if (steps.length > 40) steps.shift()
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
    step.errorMessage = cancelled(signal) ? undefined : String(error?.message ?? 'Erreur de génération').slice(0, 240)
    step.retryable = cancelled(signal) ? false : error?.retryable !== false
    return undefined
  }
}

function result(strategy, steps, finalText, warnings = [], status = 'ok', metadata = {}) {
  return { strategy, status, ...(finalText ? { finalText } : {}), steps, warnings, ...metadata }
}

function parseDecision(text) {
  try {
    const json = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    const parsed = JSON.parse(json)
    if (parsed?.decision === 'APPROVE' && Object.keys(parsed).length === 1) return { decision: 'APPROVE' }
    if (parsed?.decision === 'REVISE' && Object.keys(parsed).length === 2 && typeof parsed.reasons === 'string' && parsed.reasons.trim()) {
      return { decision: 'REVISE', reasons: parsed.reasons.trim() }
    }
  } catch {}
  return undefined
}

function participantKey(participant) {
  const model = String(participant?.model ?? '').replace(/^lmstudio:/, '')
  return `${participant?.provider ?? 'model'}:${model}`.toLocaleLowerCase('en')
}

function waitForRetry(signal, delayMs) {
  return new Promise((resolve) => {
    if (cancelled(signal)) return resolve()
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, delayMs)
    signal?.addEventListener('abort', finish, { once: true })
  })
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
    const peers = [...new Map(participants.map((participant) => [participantKey(participant), participant])).values()]
    if (peers.length < 2) return result(strategy, steps, undefined, ['Au moins deux modèles distincts sont requis.'], 'blocked')
    const approved = new Set()
    const reasons = new Map()
    const stats = { rounds: 0, calls: 0 }
    let candidate = text
    let retryCount = 0

    while (!cancelled(signal)) {
      stats.rounds++
      const pending = peers.filter((peer) => !approved.has(participantKey(peer)))
      const reviews = await Promise.all(pending.map(async (peer, index) => {
        const role = `validation-${stats.rounds}-${index + 1}`
        const review = await call(callWithTimeout, role, peer.model,
          `Évalue la même réponse proposée au regard de la demande. APPROUVE uniquement si elle répond correctement, sans erreur factuelle importante, omission bloquante ni contradiction. Sinon, demande une correction précise. Réponds uniquement en JSON strict : {"decision":"APPROVE"} ou {"decision":"REVISE","reasons":"motifs précis"}.\n\nDemande :\n${userRequest}\n\nRéponse à valider :\n${candidate}`,
          steps, signal)
        stats.calls++
        return { peer, role, review }
      }))
      if (cancelled(signal)) return result(strategy, steps, undefined, warnings, 'cancelled', stats)

      let madeProgress = false
      let permanentFailure
      for (const { peer, role, review } of reviews) {
        if (!review) {
          const failedStep = [...steps].reverse().find((step) => step.role === role && step.model === peer.model)
          if (failedStep?.retryable === false) permanentFailure ??= failedStep
          continue
        }
        const decision = parseDecision(review)
        if (!decision) {
          const failedStep = [...steps].reverse().find((step) => step.role === role && step.model === peer.model)
          if (failedStep) { failedStep.status = 'error'; failedStep.errorCode = 'INVALID_VALIDATION' }
          continue
        }
        if (decision.decision === 'APPROVE') {
          approved.add(participantKey(peer))
          reasons.delete(participantKey(peer))
          madeProgress = true
        } else {
          reasons.set(participantKey(peer), decision.reasons)
        }
      }

      if (permanentFailure) {
        return result(strategy, steps, undefined,
          [`Consensus bloqué : ${permanentFailure.errorCode}. ${permanentFailure.errorMessage ?? 'Corrige la configuration puis relance la stratégie.'}`],
          'blocked', stats)
      }
      if (approved.size === peers.length) {
        return result(strategy, steps, candidate, [], 'ok', stats)
      }

      if (reasons.size) {
        const synthesisModel = limits.synthesisModel ?? main.model
        const revised = await call(callWithTimeout, `correction-${stats.rounds}`, synthesisModel,
          `Révise la réponse pour traiter les objections des modèles évaluateurs. Ne prétends pas qu'il existe un consensus avant la nouvelle validation unanime. Rends uniquement la réponse révisée.\n\nDemande :\n${userRequest}\n\nRéponse actuelle :\n${candidate}\n\nObjections :\n${[...reasons.values()].map((reason) => `- ${reason}`).join('\n')}`,
          steps, signal)
        stats.calls++
        if (cancelled(signal)) return result(strategy, steps, undefined, warnings, 'cancelled', stats)
        if (revised && revised !== candidate) {
          candidate = revised
          approved.clear()
          reasons.clear()
          madeProgress = true
        }
        const correctionStep = [...steps].reverse().find((step) => step.role === `correction-${stats.rounds}`)
        if (!revised && correctionStep?.retryable === false) {
          return result(strategy, steps, undefined,
            [`Consensus bloqué : ${correctionStep.errorCode}. ${correctionStep.errorMessage ?? 'Le modèle de correction ne répond pas.'}`],
            'blocked', stats)
        }
      }

      retryCount = madeProgress ? 0 : retryCount + 1
      const baseDelay = Number.isFinite(limits.retryDelayMs) ? limits.retryDelayMs : 1000
      const delay = Math.min(30_000, baseDelay * (2 ** Math.min(retryCount, 5)))
      await waitForRetry(signal, delay)
    }
    return result(strategy, steps, undefined, warnings, 'cancelled', stats)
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

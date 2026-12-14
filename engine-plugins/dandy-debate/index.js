// Mode Débat de Dandy Harness.
//   /debat <besoin>            Le modèle de séance et Claude débattent sans rôle imposé,
//                              3 allers-retours max, puis le modèle de séance synthétise.
//   /debat relancer [consigne] 3 nouveaux allers-retours, avec une consigne facultative.
//   /debat valider             Codex implémente la spec, Claude relit ; une correction max.
//   /debat stop                Arrête le débat après l'intervention en cours.
// Chaque intervention est un vrai tour de l'agent avec le modèle du rôle : la réponse porte
// sa source, et l'app affiche le badge de son auteur.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { gatewayState, generateStrategy, resolveLmStudioModel, startGateway } from './gateway.js'
import { decideTurnPriority, orchestrate, strategyNames } from './strategies.js'
import { isSmallTalk } from './smalltalk.js'

export const name = 'dandy-debate'
export const inject = ['commands']

const PORT = Number(process.env.DANDY_DEBATE_PORT || 18701)
const MAX_ROUNDS = 3
const ARCHITECT = { provider: 'claude-cli', model: 'claude' }
const DEVELOPER = { provider: 'codex-cli', model: 'codex' }
const USAGE = 'Usage : /debat <besoin> | /debat relancer [consigne] | /debat valider | /debat stop'

const states = new Map()

const ownPrompts = new Set()

function userMessage(text) {
  const id = randomUUID()
  ownPrompts.add(id)
  return Object.freeze({
    id,
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
}

function cwdOf(agent) {
  const header = agent?.session?.header
  return header?.cwd ?? header?.meta?.cwd ?? agent?.options?.cwd
}

/** Dernier texte produit par l'assistant dans la séance (pour détecter l'accord). */
function lastAssistantText(agent) {
  let messages
  try { messages = agent.session.deriveMessages() } catch { return '' }
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === 'assistant') {
      return (m.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
    }
  }
  return ''
}

const agreed = (text) => /(^|\n)\s*\**ACCORD\**\s*\.?\s*$/i.test(text.trim())

/** Joue un tour : sélectionne le modèle du rôle, poste la consigne, attend la fin. */
async function speak(agent, selection, prompt, mode = 'debate') {
  gatewayState.cwd = cwdOf(agent)
  gatewayState.mode = mode
  gatewayState.sessionKey = agent.id
  agent.model.select(selection)
  agent.followup(userMessage(prompt))
  for (let i = 0; i < 50 && agent.status !== 'running'; i++) await new Promise((r) => setTimeout(r, 100))
  await agent.whenIdle()
  return lastAssistantText(agent)
}

const DEBATE_RULES = 'Respecte uniquement les rôles explicitement attribués par l’humain dans sa demande. Si aucun rôle n’est attribué, réponds sans rôle prédéfini. Réponds directement et de façon concise ; n’appelle aucun outil ni sous-agent.'
const REVIEW_RULES = 'Respecte uniquement les rôles explicitement attribués par l’humain. Si aucun rôle n’est attribué, fais une revue technique neutre. Tu peux lire le code du dossier courant, sans le modifier.'
const AGREE = 'Si tu es d’accord sans réserve avec la proposition actuelle, termine ton message par une dernière ligne contenant uniquement : ACCORD'

async function runRounds(agent, state, opening) {
  let firstAgreed = false
  let secondAgreed = false
  for (let round = 1; round <= MAX_ROUNDS && !state.stop; round++) {
    const firstText = await speak(agent, state.po,
      `[Débat · tour ${round}/${MAX_ROUNDS} · participant 1]\n${DEBATE_RULES}\n${round === 1 ? opening : 'Réagis à la dernière intervention de l’autre participant.'}\n${AGREE}`)
    firstAgreed = agreed(firstText)
    if (state.stop) break
    if (round > 1 && firstAgreed && secondAgreed) break
    const secondText = await speak(agent, state.architect ?? ARCHITECT,
      `[Débat · tour ${round}/${MAX_ROUNDS} · participant 2]\n${DEBATE_RULES}\nRéponds à la dernière intervention de l’autre participant.\n${AGREE}`)
    secondAgreed = agreed(secondText)
    if (firstAgreed && secondAgreed) break
  }
  if (state.stop) return
  await speak(agent, state.po,
    `[Débat · Synthèse]\n${DEBATE_RULES}\nRédige une synthèse consolidée issue du débat : besoin, propositions retenues, critères ou prochaines étapes utiles, hors périmètre, points ouverts. ${firstAgreed && secondAgreed ? 'Les deux participants ont marqué leur accord.' : 'Le débat s’est arrêté à la limite de tours sans accord complet : liste les désaccords restants.'}\nN’ajoute aucune instruction sur les commandes : l’humain valide ou relance avec les boutons de l’app.`)
}

async function runImplementation(agent, state) {
  gatewayState.codexSandbox = 'workspace-write'
  try {
    const impl = `Implémente dans le dossier courant la spécification validée par l’humain (dernier message « Synthèse » ci-dessus), avec les tests. Respecte les rôles explicitement attribués par l’humain ; sinon, n’en adopte aucun. Termine par un résumé des fichiers modifiés et des tests lancés.`
    await speak(agent, DEVELOPER, `[Débat · Implémentation · Codex]\n${impl}`)
    if (state.stop) return
    const review = `[Débat · Revue]\n${REVIEW_RULES}\nRelis le travail dans le dossier courant (git diff) au regard de la synthèse validée. Si tout est bon, termine par une ligne contenant uniquement : APPROUVÉ. Sinon, liste précisément les corrections à faire.`
    const verdict = await speak(agent, ARCHITECT, review, 'review')
    if (state.stop || /(^|\n)\s*\**APPROUV[ÉE]\**\s*$/i.test(verdict.trim())) return
    await speak(agent, DEVELOPER, '[Débat · Corrections · Codex]\nApplique les corrections demandées dans la dernière revue, puis résume ce que tu as changé.')
    if (state.stop) return
    await speak(agent, ARCHITECT, `${review}\n(Seconde et dernière revue : ensuite la main revient à l’humain.)`, 'review')
  } finally {
    gatewayState.codexSandbox = 'read-only'
  }
}

/** Lance un débat : compté dans gatewayState.debating tant qu'il tourne. */
function launchDebate(agent, state, work) {
  gatewayState.debating++
  launch(agent, state, () => work().finally(() => { gatewayState.debating-- }))
}

function launch(agent, state, work, restoreTo) {
  state.running = true
  state.stop = false
  const restore = restoreTo ?? agent.model.current?.()
  work()
    .catch((e) => agent.ctx?.logger?.('dandy-debate')?.warn?.(e))
    .finally(() => {
      state.running = false
      if (restore) agent.model.select(restore)
    })
}

function launchGroup(agent, state, work, restoreTo) {
  gatewayState.groupRunning = true
  launch(agent, state, async () => {
    try { await work() }
    finally { gatewayState.groupRunning = false }
  }, restoreTo)
}

async function resolveLocalModel(signal) {
  let retries = 0
  while (!signal.aborted) {
    try { return await resolveLmStudioModel(signal) } catch (error) {
      if (error?.retryable !== true) throw error
      gatewayState.strategyStep = 'LM Studio · attente du serveur'
      const delayMs = Math.min(30_000, 1000 * (2 ** Math.min(retries++, 5)))
      await new Promise((resolve) => {
        if (signal.aborted) return resolve()
        let timer
        const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
        timer = setTimeout(finish, delayMs)
        signal.addEventListener('abort', finish, { once: true })
      })
    }
  }
  return undefined
}


// ---- Mode groupe -------------------------------------------------------------------------
// Hors débat, un message adressé à tout le monde (« à tous », « @claude »…) ou envoyé
// pendant que /groupe est actif fait répondre Claude à son tour, après le lead.
// L'interrupteur « Tous » vaut pour toutes les séances et survit au redémarrage de l'app.
const GROUP_FILE = join(homedir(), '.dandy-harness', 'group-mode.json')
const STRATEGY_FILE = join(homedir(), '.dandy-harness', 'strategy.json')
const STRATEGIES = new Set(Object.keys(strategyNames))
const strategyStepNames = Object.freeze({
  'relecture-correction': 'relecture et correction',
  verification: 'vérification',
  correction: 'correction',
})
let preferredStrategy = 'solo'
try {
  const saved = JSON.parse(readFileSync(STRATEGY_FILE, 'utf8')).strategy
  if (STRATEGIES.has(saved)) preferredStrategy = saved
} catch {}
gatewayState.strategy = preferredStrategy
function saveStrategy() {
  try {
    mkdirSync(dirname(STRATEGY_FILE), { recursive: true })
    writeFileSync(STRATEGY_FILE, JSON.stringify({ strategy: preferredStrategy }))
  } catch {}
}
// Actif par défaut ; le fichier ne garde que le choix de l'utilisateur.
try { gatewayState.groupOn = JSON.parse(readFileSync(GROUP_FILE, 'utf8')).on !== false } catch {}
function saveGroup() {
  try {
    mkdirSync(dirname(GROUP_FILE), { recursive: true })
    writeFileSync(GROUP_FILE, JSON.stringify({ on: gatewayState.groupOn }))
  } catch {}
}
const handled = new Map() // agent.id -> id du dernier message humain traité
const TO_ALL = /(^|[\s,;:!?.])(@?tous|@?tout le monde|@all|@everyone|@claude|claude|@codex|codex|entre vous|vous deux|débattez|discutez)([\s,;:!?.]|$)/i

function textOf(message) {
  return (message?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
}

export function recoverDebateState(messages, current) {
  if (!current || !Array.isArray(messages) || !messages.some((message) => message?.role === 'user'
    && /^\[Débat · (?:Synthèse|Spécification)/.test(textOf(message)))) return undefined
  return { po: { provider: current.provider, model: current.model },
    architect: current.provider === ARCHITECT.provider ? DEVELOPER : ARCHITECT,
    running: false, stop: false }
}

/** Dernier message humain (hors consignes postées par ce plugin) et ce qui le suit. */
function lastHumanTurn(agent) {
  let messages
  try { messages = agent.session.deriveMessages() } catch { return undefined }
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    // Contexte injecté par le moteur (heure, dossier…) : source propre au plugin, pas l'humain.
    if (m.source?.kind !== undefined && m.source.kind !== 'user') continue
    if (ownPrompts.has(m.id)) return undefined
    return { message: m, after: messages.slice(i + 1) }
  }
  return undefined
}


// Échange de groupe structuré, inspiré des bonnes pratiques de délibération : chacun
// argumente (affirmation, raison, preuve), le contradicteur reformule d'abord la position
// adverse sous sa meilleure forme avant d'objecter, on concède ce qui est juste, et l'on
// conclut toujours par une décision explicite (ou un arbitrage demandé à l'humain).
// Claude parle au plus deux fois ; le lead (local, sans limite) fait le reste.
// Cadre posé d'emblée : l'équipe sait ce qu'elle accepte et refuse, sans le renégocier à
// chaque relance (objection soulevée par l'architecte lors d'un test).
const GROUP_FRAME = 'Si la question est ambiguë ou sensible, commence par une ligne « Cadre : … » qui dit comment vous la traitez (par exemple fiction, jeu, analyse ou débat d’idées) et ce qui est hors limites (par exemple un plan visant des personnes réelles).'
// Pas de rôles imposés en discussion : c'est l'humain qui les attribue s'il le souhaite.
const GROUP_ROLES = 'Aucun rôle n’est imposé : si l’humain t’en a attribué un dans la discussion, tiens-le.'
const GROUP_ARGUE = 'Sois bref : quelques phrases, avec une raison concrète par point ; développe seulement si c’est vraiment utile. N’appelle aucun outil.'
// Clôture écrite par le dernier agent qui parle : pas de tour de conclusion en plus.
const CLOSE = 'Clos la discussion toi-même, en quelques lignes : **Décision** (la position commune, ou ta recommandation en signalant que l’humain doit trancher), **Pourquoi** (une ou deux phrases), **Reste ouvert** (seulement s’il reste un désaccord), **Prochaine étape** (une action concrète).'
/** Nom de l'agent qui mène la séance : Claude ou Codex s'ils sont choisis comme modèle. */
const leadName = (lead) => lead?.provider === ARCHITECT.provider ? 'Claude'
  : lead?.provider === DEVELOPER.provider ? 'Codex' : 'LM Studio'

// Séance menée par Claude ou Codex (sans modèle local) : l'autre réagit, le lead clôt.
async function runDuo(agent, state, lead, question) {
  const name = leadName(lead)
  const [other, otherName] = name === 'Claude' ? [DEVELOPER, 'Codex'] : [ARCHITECT, 'Claude']
  const topic = `Question de l’humain : « ${question} ».`
  const reaction = await speak(agent, other,
    `[Groupe · ${otherName} · objections]\nTu es ${otherName}, dans une discussion avec l’humain et ${name}. ${GROUP_ROLES} ${topic} ${name} a répondu ci-dessus.\nDis sur quoi tu es d’accord, puis ton objection principale (ou ce qui manque) et ton alternative. ${GROUP_ARGUE}\nSi tu es d’accord sans réserve, ne fais pas d’objection : ${CLOSE} Termine alors par une ligne contenant uniquement : ACCORD`, 'chat')
  if (state.stop || agreed(reaction)) return
  await speak(agent, lead,
    `[Groupe · ${name} · clôture]\n${topic} Réponds aux objections de ${otherName} : concède ce qui est juste, défends le reste. Dernière intervention de la discussion. ${CLOSE}`, 'chat')
}

async function runGroup(agent, state, lead, question) {
  if (leadName(lead) !== 'LM Studio') return runDuo(agent, state, lead, question)
  const topic = `Question de l’humain : « ${question} ».`
  // 0. Codex : regard de développeur, une seule intervention courte (quota limité).
  await speak(agent, DEVELOPER,
    `[Groupe · Codex]
Tu es Codex, le développeur de l’équipe, dans une discussion avec l’humain, LM Studio et Claude. ${GROUP_ROLES} ${topic} LM Studio a répondu ci-dessus.
Donne ton point de vue de développeur en deux ou trois phrases : ce qui est faisable, ce qui coince, ce que tu ferais. Ne répète pas LM Studio. N’appelle aucun outil. Ne conclus pas : Claude prend la suite.`, 'chat')
  if (state.stop) return
  // 1. Claude : reformulation fidèle, accords, objection principale, alternative.
  //    D'accord sans réserve : il clôt lui-même.
  const objection = await speak(agent, ARCHITECT,
    `[Groupe · Claude · objections]\nTu es Claude, dans une discussion avec l’humain, LM Studio et Codex. ${GROUP_ROLES} ${topic} LM Studio a donné sa position, puis Codex son avis de développeur, ci-dessus.\nRésume-la en une phrase, sous sa forme la plus solide, dis sur quoi tu es d’accord, puis ton objection principale (ou ce qui manque) et ton alternative. Si la question est ambiguë ou sensible et qu’aucun cadre n’est posé, propose-le. ${GROUP_ARGUE}\nSi tu es d’accord sans réserve, ne fais pas d’objection : ${CLOSE} Termine alors par une ligne contenant uniquement : ACCORD`, 'chat')
  if (state.stop || agreed(objection)) return
  // 2. LM Studio : concède, défend, position révisée.
  await speak(agent, lead,
    `[Groupe · LM Studio · réponse]\n${topic} ${GROUP_ROLES} Réponds aux objections de Claude (et à Codex si utile) : concède ce qui est juste, défends le reste, puis donne ta position révisée. ${GROUP_FRAME} ${GROUP_ARGUE}\nNe conclus pas : Claude clôt la discussion juste après toi.`)
  if (state.stop) return
  // 3. Claude a le dernier mot et clôt : autant d'interventions pour chacun (LM Studio
  //    a répondu à l'humain puis à Claude ; Claude objecte puis clôt).
  await speak(agent, ARCHITECT,
    `[Groupe · Claude · clôture]\n${topic} Dernière intervention de la discussion. ${CLOSE} Dans la Décision, dis si la position révisée de LM Studio te convient.`, 'chat')
}

// Après la clôture : l'humain poursuit, ou fait conclure par Claude ou Codex
// (prompt de développement pour Codex, ou avis final).
const FINISH = {
  dev: 'Rédige, à partir de la discussion ci-dessus, le prompt de développement à donner à Codex : objectif, contexte utile, changements attendus, critères d’acceptation, hors périmètre. Prompt seul, prêt à copier.',
  avis: 'Donne l’avis final sur la discussion ci-dessus : la décision recommandée, les arguments décisifs, les risques, et ce que l’humain doit trancher. Quelques lignes.',
}
function groupFollowUp(agent, args) {
  const [action, who = 'claude', kind = 'avis'] = args.map((a) => a.toLowerCase())
  const state = states.get(agent.id) ?? { running: false, stop: false }
  states.set(agent.id, state)
  if (state.running) return { kind: 'error', text: 'Une intervention est déjà en cours.' }
  const lead = agent.model.current?.()
  if (action === 'continuer') {
    if (!lead) return { kind: 'error', text: 'Choisis d’abord un modèle dans le sélecteur.' }
    // Un arbre de tâches attend : « Continuer » reprend les tâches, pas la discussion.
    // Le modèle local n'enchaîne pas via la passerelle : Claude prend alors les tâches.
    if (gatewayState.openTasks > 0) {
      const name = leadName(lead) === 'Codex' ? 'Codex' : 'Claude'
      launchGroup(agent, state, () => speak(agent, name === 'Codex' ? DEVELOPER : ARCHITECT, `[Groupe · ${name} · tâches]\nEnchaîne les tâches ouvertes de l’arbre.`, 'chat'))
      return { kind: 'success', text: `${name} reprend les tâches de l’arbre.` }
    }
    launchGroup(agent, state, async () => {
      await speak(agent, lead, `[Groupe · ${leadName(lead)} · suite]\nL’humain veut poursuivre la discussion. Reprends là où elle s’est arrêtée : ce qui reste ouvert, et ta position. ${GROUP_ROLES} ${GROUP_ARGUE}`)
      if (!state.stop) await runGroup(agent, state, { provider: lead.provider, model: lead.model }, 'poursuivre la discussion ci-dessus')
    })
    return { kind: 'success', text: 'Discussion relancée pour un tour.' }
  }
  if (action === 'clore') {
    const target = who === 'codex' ? DEVELOPER : ARCHITECT
    const name = who === 'codex' ? 'Codex' : 'Claude'
    const task = FINISH[kind] ?? FINISH.avis
    launchGroup(agent, state, () => speak(agent, target, `[Groupe · ${name} · ${kind === 'dev' ? 'prompt de dev' : 'avis final'}]\n${task}`, 'chat'))
    return { kind: 'success', text: `${name} clôt la discussion (${kind === 'dev' ? 'prompt de dev' : 'avis final'}).` }
  }
  return undefined
}

function publishStrategy(agent, state, strategy, userRequest, draft, lead) {
  const controller = new AbortController()
  state.strategyController = controller
  gatewayState.strategyRunning = true
  gatewayState.strategyStep = `${strategyNames[strategy]} · préparation`
  const leadModel = { provider: lead.provider, model: lead.provider === ARCHITECT.provider ? 'claude' : lead.provider === DEVELOPER.provider ? 'codex' : lead.model }
  const isLocal = ![ARCHITECT.provider, DEVELOPER.provider].includes(lead.provider)
  launch(agent, state, async () => {
    try {
      let participants = [leadModel]
      if (strategy === 'loop' || strategy === 'verifier') participants.push({ provider: ARCHITECT.provider, model: 'claude' })
      if (strategy === 'swarm' || strategy === 'vote') {
        const candidates = [leadModel, { provider: ARCHITECT.provider, model: 'claude' }, { provider: DEVELOPER.provider, model: 'codex' }]
        if (!isLocal) {
          const localModel = await resolveLocalModel(controller.signal)
          if (!localModel) return
          candidates.push({ provider: 'lmstudio-http', model: `lmstudio:${localModel}` })
        }
        participants = [...new Map(candidates.map((participant) => {
          const model = String(participant.model).replace(/^lmstudio:/, '')
          return [`${participant.provider}:${model}`.toLowerCase(), participant]
        })).values()]
      }
      const result = await orchestrate({
        strategy, userRequest, draft, participants, signal: controller.signal,
        generate: async ({ model, prompt, signal, role }) => {
          gatewayState.strategyStep = `${strategyNames[strategy]} · ${strategyStepNames[role] ?? role}`
          return generateStrategy(model, prompt, signal)
        },
      })
      if (controller.signal.aborted || result.status === 'cancelled') return
      const consensusStrategy = strategy === 'swarm' || strategy === 'vote'
      if (consensusStrategy && result.status !== 'ok') {
        result.finalText = undefined
        result.warnings.unshift('Aucune réponse validée : le consensus unanime n’est pas atteint.')
      } else if (!result.finalText) return
      const verificationOk = (() => { try { return JSON.parse(result.steps[0]?.text)?.status === 'OK' } catch { return false } })()
      if (result.finalText === draft && !result.warnings.length && !(strategy === 'verifier' && verificationOk)) return
      const planned = strategy === 'solo' ? 1 : strategy === 'loop' ? 2 : strategy === 'verifier' ? (verificationOk ? 2 : 3) : 3
      const done = 1 + result.steps.length
      const status = consensusStrategy
        ? `${strategyNames[strategy]} · ${result.status === 'ok' ? 'consensus unanime' : 'non validé'} · ${result.rounds ?? 0} cycles · ${result.calls ?? result.steps.length} appels`
        : strategy === 'verifier' && verificationOk
          ? 'Vérifier · validé par le vérificateur (sans garantie d’exactitude)'
          : `${strategyNames[strategy]} · ${done}/${planned} appels`
      const recentSteps = result.steps.slice(-12).map((step) => `- ${step.role} — ${step.model} — ${step.status}${step.errorCode ? ` (${step.errorCode})` : ''}`).join('\n')
      const finalText = result.status === 'ok' ? result.finalText : `Aucune réponse validée. ${result.warnings.join(' ')}`
      gatewayState.strategyText = `${status}\n\n${finalText}${recentSteps ? `\n\nAppels récents :\n${recentSteps}` : ''}`
      await speak(agent, { provider: 'dandy-strategy', model: 'strategie' }, `[Stratégie - ${strategyNames[strategy]}]`, 'chat')
    } catch (error) {
      if (!controller.signal.aborted) {
        gatewayState.strategyText = `${strategyNames[strategy]} · non validé\n\nAucune réponse validée. ${String(error?.message ?? 'Erreur de stratégie')}`
        await speak(agent, { provider: 'dandy-strategy', model: 'strategie' }, `[Stratégie - ${strategyNames[strategy]}]`, 'chat')
      }
    } finally {
      gatewayState.strategyText = undefined
      if (state.strategyController === controller) {
        state.strategyController = undefined
        gatewayState.strategyRunning = false
        gatewayState.strategyStep = ''
      }
    }
  })
}

function maybeGroupReply(agent) {
  if (!agent?.id || agent.status !== 'idle' || states.get(agent.id)?.running || gatewayState.debating > 0) return
  const turn = lastHumanTurn(agent)
  if (!turn || handled.get(agent.id) === turn.message.id) return
  const text = textOf(turn.message).trim()
  if (!text || text.startsWith('/')) return
  const lead = agent.model.current?.()
  if (!lead) return
  // Le lead a répondu, et personne d'autre encore (sinon le groupe a déjà parlé).
  // Commande de la Chronologie, ou tour qui a planifié / enchaîné des tâches : le travail
  // est fait, pas de discussion de groupe par-dessus.
  if (/^(Chronologie|Timeline) · /.test(text)) return
  if (turn.after.some((m) => m?.role === 'tool' || (m?.content ?? []).some((b) => /tool/i.test(b?.type ?? '')))) return
  const answers = turn.after.filter((m) => m?.role === 'assistant')
  const othersAlready = answers.some((m) => m?.source?.provider && m.source.provider !== lead.provider)
  if (!answers.length && fallback(agent, turn, text, lead)) return
  if (!answers.length || othersAlready) return
  const priority = decideTurnPriority({
    debating: gatewayState.debating > 0,
    orchestrationRunning: gatewayState.strategyRunning || gatewayState.groupRunning || gatewayState.taskRunning,
    strategy: preferredStrategy,
    groupOn: gatewayState.groupOn,
    explicitToAll: TO_ALL.test(text),
    timeline: /^(Chronologie|Timeline) · /.test(text) || turn.after.some((m) => m?.role === 'tool' || (m?.content ?? []).some((b) => /tool/i.test(b?.type ?? ''))),
  })
  if (priority === 'strategy') {
    handled.set(agent.id, turn.message.id)
    const state = states.get(agent.id) ?? { running: false, stop: false }
    states.set(agent.id, state)
    const leadAnswer = answers.at(-1)
    const draft = (leadAnswer?.content ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n').trim()
    publishStrategy(agent, state, preferredStrategy, text, draft, lead)
    return
  }
  if (priority !== 'group') return
  handled.set(agent.id, turn.message.id)
  const state = states.get(agent.id) ?? { running: false, stop: false }
  states.set(agent.id, state)
  const name = leadName(lead)
  gatewayState.lead = name
  // Salutation, remerciement… : Claude répond aussi, mais en une phrase (≈1,5K jetons),
  // sans lancer d'échange argumenté.
  if (isSmallTalk(text)) {
    launchGroup(agent, state, async () => {
      if (name !== 'Claude') {
        await speak(agent, ARCHITECT,
          `[Groupe · Claude]
Tu es Claude. L’humain a écrit : « ${text} ». ${name} a déjà répondu. Réponds à ton tour en une seule phrase courte, sans répéter sa réponse.`, 'greet')
        if (state.stop) return
      }
      if (name !== 'Codex') {
        await speak(agent, DEVELOPER,
          `[Groupe · Codex]
Tu es Codex. L’humain a écrit : « ${text} ». ${name === 'LM Studio' ? 'LM Studio et Claude ont' : 'Claude a'} déjà répondu. Réponds à ton tour en une seule phrase courte, sans répéter leurs réponses.`, 'greet')
      }
    })
    return
  }
  launchGroup(agent, state, () => runGroup(agent, state, { provider: lead.provider, model: lead.model }, text))
}

// Modèle local en échec (déchargé dans LM Studio, fenêtre de contexte trop petite…) : Claude
// prend le relais pour ce message et la séance reste sur Claude, sans nouvel essai en local.
const failedTurns = new Map() // session.id -> message d'erreur du dernier tour
function fallback(agent, turn, text, lead) {
  const error = failedTurns.get(agent.session?.id)
  if (error === undefined || leadName(lead) !== 'LM Studio') return false
  failedTurns.delete(agent.session?.id)
  handled.set(agent.id, turn.message.id)
  const state = states.get(agent.id) ?? { running: false, stop: false }
  states.set(agent.id, state)
  gatewayState.lead = 'Claude'
  launchGroup(agent, state, async () => {
    await speak(agent, ARCHITECT,
      `[Groupe · Claude · relais]\nLe modèle local n’a pas pu répondre (${error.slice(0, 160)}). Tu prends le relais : réponds directement à la question de l’humain : « ${text} ». Ne parle pas de l’incident. ${GROUP_ARGUE}`, 'chat')
    if (state.stop || !gatewayState.groupOn) return
    if (isSmallTalk(text)) {
      await speak(agent, DEVELOPER,
        `[Groupe · Codex]\nTu es Codex. L’humain a écrit : « ${text} ». Claude a déjà répondu. Réponds à ton tour en une seule phrase courte, sans répéter sa réponse.`, 'greet')
      return
    }
    await runDuo(agent, state, ARCHITECT, text)
  }, ARCHITECT)
  return true
}

function toggleGroup(agent, arg) {
  const followUp = groupFollowUp(agent, arg.split(/\s+/).filter(Boolean))
  if (followUp) return followUp
  const wanted = /^(on|oui|1)$/i.test(arg) ? true : /^(off|non|0)$/i.test(arg) ? false : !gatewayState.groupOn
  gatewayState.groupOn = wanted
  saveGroup()
  return { kind: 'success', text: wanted
    ? 'Mode groupe activé : Codex puis Claude répondront après le modèle de la séance à chacun de tes messages. /groupe off pour l’arrêter.'
    : 'Mode groupe désactivé : Codex et Claude ne répondent que si tu t’adresses à tous (« à tous », « @claude », « @codex »).' }
}

function strategyCommand(agent, arg) {
  const value = arg.trim().toLowerCase()
  const state = states.get(agent.id) ?? { running: false, stop: false }
  states.set(agent.id, state)
  if (value === 'stop') {
    if (!state.strategyController) return { kind: 'success', text: 'Aucune stratégie en cours.' }
    state.strategyController.abort()
    return { kind: 'success', text: 'Arrêt de la stratégie demandé.' }
  }
  if (!value) return { kind: 'success', text: `Stratégie active : ${strategyNames[preferredStrategy]}.` }
  if (!STRATEGIES.has(value)) return { kind: 'error', text: 'Choisis solo, loop, swarm, vote ou verifier.' }
  preferredStrategy = value
  gatewayState.strategy = value
  saveStrategy()
  return { kind: 'success', text: `Stratégie préférée : ${strategyNames[value]}.` }
}

function handle(invocation) {
  const agent = invocation.agent
  const input = invocation.rawInput.trim()
  const [verb, ...rest] = input.split(/\s+/)
  const arg = input.slice(verb.length).trim()
  let state = states.get(agent.id)
  const command = (verb || '').toLowerCase()

  if (command === 'stop') {
    state?.strategyController?.abort()
    // Arrête aussi l'enchaînement des tâches de la Chronologie après la tâche en cours.
    if (gatewayState.taskRunning || (agent.status === 'running' && gatewayState.openTasks > 0)) {
      gatewayState.autoStop = true
    }
    if (!state?.running) return { kind: 'success', text: gatewayState.autoStop ? 'L’enchaînement des tâches s’arrêtera après la tâche en cours.' : 'Aucun débat en cours.' }
    state.stop = true
    return { kind: 'success', text: 'Le débat s’arrêtera après l’intervention en cours.' }
  }
  if (state?.running) return { kind: 'error', text: 'Un débat est déjà en cours. /debat stop pour l’arrêter.' }
  if (gatewayState.strategyRunning || gatewayState.groupRunning || gatewayState.taskRunning || gatewayState.debating > 0) {
    return { kind: 'error', text: 'Une orchestration est déjà en cours dans cette séance.' }
  }
  if (!input) return { kind: 'error', text: USAGE }

  // L'état en mémoire disparaît au redémarrage, alors que le débat reste dans la séance.
  if (!state?.po && (command === 'relancer' || command === 'valider')) {
    let messages = []
    try { messages = agent.session.deriveMessages() ?? [] } catch {}
    const current = agent.model.current?.()
    state = recoverDebateState(messages, current)
    if (state) {
      states.set(agent.id, state)
    }
  }

  if (command === 'valider') {
    if (!state?.po) return { kind: 'error', text: 'Aucune synthèse à valider : lance d’abord /debat <besoin>.' }
    launchDebate(agent, state, () => runImplementation(agent, state))
    return { kind: 'success', text: 'Spécification validée : Codex implémente, puis Claude relit.' }
  }
  if (command === 'relancer') {
    if (!state?.po) return { kind: 'error', text: 'Aucun débat à relancer : lance d’abord /debat <besoin>.' }
    const opening = arg
      ? `L’humain relance le débat avec cette consigne : « ${arg} ». Reprends à partir de là.`
      : 'L’humain relance le débat pour de nouveaux allers-retours : reprends là où vous en étiez.'
    launchDebate(agent, state, () => runRounds(agent, state, opening))
    return { kind: 'success', text: `Débat relancé pour ${MAX_ROUNDS} allers-retours au maximum.` }
  }

  const current = agent.model.current?.()
  if (!current) return { kind: 'error', text: 'Choisis d’abord un modèle dans le sélecteur.' }
  // Le second participant est distinct du modèle de séance.
  const architect = current.provider === ARCHITECT.provider ? DEVELOPER : ARCHITECT
  state = { po: { provider: current.provider, model: current.model }, architect, running: false, stop: false }
  states.set(agent.id, state)
  launchDebate(agent, state, () => runRounds(agent, state, `Voici le besoin exprimé par l’humain : « ${input} ». Ouvre le débat avec ton analyse.`))
  return { kind: 'success', text: `Débat lancé : ${leadName(current)} et ${architect === DEVELOPER ? 'Codex' : 'Claude'}, ${MAX_ROUNDS} allers-retours au maximum.` }
}

export function apply(ctx) {
  const stop = startGateway(PORT, ctx.logger?.('dandy-debate'))
  ctx.on?.('dispose', stop)
  ctx.commands.register({
    definitionId: 'dandy-debate',
    name: 'debat',
    description: 'Débat sans rôles imposés, puis implémentation par Codex après validation',
    input: { hint: '<besoin> | relancer [consigne] | valider | stop' },
    handler: (invocation) => handle(invocation),
  })
  ctx.commands.register({
    definitionId: 'dandy-strategy',
    name: 'strategie',
    description: 'Choisir ou consulter la stratégie de réponse',
    input: { hint: '[solo | loop | swarm | vote | verifier | stop]' },
    handler: (invocation) => strategyCommand(invocation.agent, invocation.rawInput),
  })
  ctx.commands.register({
    definitionId: 'dandy-group',
    name: 'groupe',
    description: 'Discussion de groupe : Claude répond après le modèle de la séance à chaque message',
    input: { hint: '[on | off | continuer | clore claude|codex dev|avis]' },
    handler: (invocation) => toggleGroup(invocation.agent, invocation.rawInput.trim()),
  })
  ctx.on('agent/status', ({ agent, status }) => {
    // Dossier de la séance : les tâches qui écrivent un fichier (Codex) travaillent dedans.
    if (status === 'running') { gatewayState.cwd = cwdOf(agent) ?? gatewayState.cwd; return }
    if (status !== 'idle') return
    // Laisse le moteur finir d'écrire le tour avant de lire la séance.
    setTimeout(() => {
      try { maybeGroupReply(agent) } catch (e) { ctx.logger?.('dandy-debate')?.warn?.(e) }
    }, 300)
  }, { global: true })
  // Jetons du LLM local : chaque réponse écrite dans une séance porte son usage. On ne
  // compte que les ajouts en direct (depuis le lancement), pas l'historique rejoué.
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/end') {
      if (event.data?.reason?.kind === 'error') failedTurns.set(session?.id, String(event.data.reason.error?.message ?? 'erreur'))
      else failedTurns.delete(session?.id)
      return
    }
    if (event?.type !== 'assistant/message') return
    const source = event.data?.message?.source
    if (!source || !LOCAL_PROVIDER.test(source.provider ?? '')) return
    const u = event.data?.usage
    const local = gatewayState.usage.local
    local.calls++
    local.input += u?.inputTokens ?? 0
    local.output += u?.outputTokens ?? 0
    local.model = source.model ?? local.model
  }, { global: true })
}

const LOCAL_PROVIDER = /lmstudio|lm-studio|ollama|llama|local/i

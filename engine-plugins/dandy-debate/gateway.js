// Passerelle locale compatible OpenAI (/v1/chat/completions) qui fait répondre les CLI
// installées : `claude -p` (abonnement Claude Code) et `codex exec` (abonnement ChatGPT).
// Le moteur les voit comme deux fournisseurs ordinaires, donc chaque réponse est un vrai
// message de la conversation, avec sa source (et son badge).
//
// Politique de contexte (Claude et Codex sont limités, LM Studio ne l'est pas) :
// - aucune consigne système/développeur du moteur (date, dossier, outils…) n'est transmise ;
// - en discussion, le prompt contient la demande, les dernières réponses du tour et jusqu'à
//   six messages antérieurs en extraits ; aucun résumé local n'est produit dans ce mode ;
// - en débat/revue, les trois derniers messages sont repris et les précédents sont résumés
//   par le modèle local configuré dans LM Studio (Qwen par défaut) ;
// - `claude -p` tourne avec un prompt système court, sans MCP, sans skills, et sans outils
//   hors débat ou revue.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const MODELS = [
  { id: 'claude', owned_by: 'claude-code-cli' },
  { id: 'codex', owned_by: 'codex-cli' },
  { id: 'strategie', owned_by: 'dandy-debate' },
]

const LMSTUDIO = (process.env.DANDY_LMSTUDIO_URL || 'http://127.0.0.1:1234').replace(/\/$/, '')
const SUMMARY_MODEL = process.env.DANDY_SUMMARY_MODEL || 'qwen/qwen4-35b-a3b'
const LMSTUDIO_API_KEY = process.env.DANDY_LMSTUDIO_API_KEY || process.env.LMSTUDIO_API_KEY || process.env.LM_API_TOKEN || ''
const KEEP_RECENT = 3 // débat/revue : messages récents repris avant la consigne
const RECENT_MAX_CHARS = 6000 // limite par section de message, pas une limite de taille totale du prompt
const HISTORY_TURNS = 6 // discussion : messages antérieurs individuels, pas des échanges complets
const HISTORY_MAX_CHARS = 300 // longueur max des anciens messages hors demandes humaines retenues
const HUMAN_WHOLE = 2 // deux demandes humaines antérieures, chacune limitée à 6000 caractères
const CLAUDE_SYSTEM = 'You are Claude, taking part in a conversation with a human and other AI agents. Follow the instruction in the user message. Take on a role only if the human or the instruction gives you one; never ask for a role. Answer in French, directly and concisely. Do not mention the date, time or working directory unless the task needs them.'

/** Contexte partagé avec la commande /debat (même processus). */
export const gatewayState = {
  cwd: undefined,
  /** chat : aucun outil ; debate : lecture du code ; review : lecture + git diff. */
  mode: 'chat',
  codexModel: process.env.DANDY_CODEX_MODEL || 'gpt-6-luna',
  codexSandbox: 'read-only',
  /** Agent qui mène la séance (LM Studio, ou Claude / Codex choisis comme modèle). */
  lead: 'LM Studio',
  /** Enchaînement des tâches : arrêt demandé (/debat stop), tâches ouvertes de l'arbre. */
  autoStop: false,
  /** Débats en cours (/debat, relancer, valider), lu par l'app pour colorer « Débattre ». */
  debating: 0,
  strategyRunning: false,
  strategyStep: '',
  taskRunning: false,
  groupRunning: false,
  openTasks: 0,
  /** Interrupteur « Tous » (mode groupe), lu par l'app. */
  groupOn: true,
  strategyText: undefined,
  usage: {
    claude: { calls: 0, input: 0, output: 0 },
    codex: { calls: 0, input: 0, output: 0 },
    /** LLM local de la séance (LM Studio…), compté par le plugin ; model = dernier modèle vu. */
    local: { calls: 0, input: 0, output: 0, model: '' },
  },
}

/** Génération auxiliaire de stratégie, sans outils ni ajout au fil de la séance. */
export async function generateStrategy(model, prompt, signal) {
  if (signal?.aborted) throw Object.assign(new Error('Annulé'), { code: 'ABORTED' })
  const lmModel = model.startsWith('lmstudio:') ? model.slice('lmstudio:'.length) : model
  let output
  if (model === 'claude') output = await askClaude(prompt, undefined, undefined, signal, 'chat')
  else if (model === 'codex') output = await askCodex(prompt, undefined, signal, 'chat', 'read-only')
  else {
    const response = await fetch(`${LMSTUDIO}/api/v1/chat`, {
      method: 'POST', headers: lmStudioHeaders(),
      body: JSON.stringify({ model: lmModel, input: prompt, store: false }), signal,
    })
    if (!response.ok) throw lmStudioHttpError(response.status, 'chat')
    const data = await response.json()
    if (!Array.isArray(data?.output)) {
      const detail = String(data?.error?.message ?? data?.error ?? data?.message ?? '').slice(0, 180)
      if (detail) throw Object.assign(new Error(`Réponse LM Studio inattendue : ${detail}`), { code: 'LMSTUDIO_INVALID_RESPONSE', retryable: false })
    }
    output = {
      text: String(data?.output?.filter((item) => item?.type === 'message').map((item) => item.content ?? '').join('\n') ?? '').trim(),
      input: data?.stats?.input_tokens ?? 0,
      output: data?.stats?.total_output_tokens ?? 0,
    }
    if (!output.text) throw Object.assign(new Error('LM Studio /api/v1/chat a retourné une réponse vide.'), { code: 'LMSTUDIO_EMPTY_RESPONSE', retryable: true })
  }
  const who = model === 'claude' ? 'claude' : model === 'codex' ? 'codex' : 'local'
  addUsage(who, output)
  if (who === 'local') gatewayState.usage.local.model = lmModel
  return { text: output.text, usage: { inputTokens: output.input, outputTokens: output.output } }
}

function lmStudioHeaders() {
  return {
    'Content-Type': 'application/json',
    ...(LMSTUDIO_API_KEY ? { Authorization: `Bearer ${LMSTUDIO_API_KEY}` } : {}),
  }
}

function lmStudioHttpError(status, endpoint) {
  const code = status === 401 || status === 403 ? 'LMSTUDIO_AUTH_REQUIRED'
    : status === 404 || status === 405 ? 'LMSTUDIO_ENDPOINT_UNSUPPORTED'
      : status >= 400 && status < 500 && status !== 408 && status !== 429 ? 'LMSTUDIO_REQUEST_REJECTED'
        : 'LMSTUDIO_UNAVAILABLE'
  const message = code === 'LMSTUDIO_AUTH_REQUIRED'
    ? `LM Studio refuse l'authentification (${status}). Configure DANDY_LMSTUDIO_API_KEY, LMSTUDIO_API_KEY ou LM_API_TOKEN dans l'environnement du moteur.`
    : `LM Studio ${endpoint} indisponible (${status}).`
  return Object.assign(new Error(message), { code, retryable: code === 'LMSTUDIO_UNAVAILABLE' })
}

/** Choisit un identifiant réel de modèle retourné par l'API native LM Studio. */
export async function resolveLmStudioModel(signal) {
  const timeout = AbortSignal.timeout(10_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetch(`${LMSTUDIO}/api/v1/models`, {
      method: 'GET', headers: lmStudioHeaders(), signal: requestSignal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw Object.assign(new Error('LM Studio ne répond pas à GET /api/v1/models.'), { code: 'LMSTUDIO_UNAVAILABLE', retryable: true, cause: error })
  }
  if (!response.ok) throw lmStudioHttpError(response.status, 'models')
  const data = await response.json()
  const models = Array.isArray(data?.models) ? data.models.filter((item) => item?.type === 'llm' && typeof item.key === 'string') : []
  if (!models.length) throw Object.assign(new Error('LM Studio ne retourne aucun modèle LLM utilisable.'), { code: 'LMSTUDIO_NO_MODELS', retryable: false })
  const configured = process.env.DANDY_SUMMARY_MODEL || SUMMARY_MODEL
  const preferred = models.find((item) => item.key === configured)
  if (preferred) return preferred.key
  const loaded = models.filter((item) => Array.isArray(item.loaded_instances) && item.loaded_instances.length > 0)
  if (loaded.length === 1) return loaded[0].key
  if (models.length === 1) return models[0].key
  throw Object.assign(new Error(`Plusieurs modèles LM Studio sont disponibles ; configure DANDY_SUMMARY_MODEL avec un identifiant de la liste /api/v1/models (modèle conseillé : ${configured}).`), { code: 'LMSTUDIO_MODEL_AMBIGUOUS', retryable: false })
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (part?.type === 'text' ? part.text : part?.text ?? '')).filter(Boolean).join('\n')
}

const LABEL = { user: 'HUMAIN / MODÉRATEUR', assistant: 'AUTRE AGENT', tool: 'RÉSULTAT D’OUTIL' }
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}\n[…tronqué]` : text)

/** Résumé du début du fil par le modèle local ; vide si LM Studio ne répond pas. */
async function summarize(lines) {
  if (!lines.length) return ''
  try {
    const r = await fetch(`${LMSTUDIO}/api/v1/chat`, {
      method: 'POST',
      headers: lmStudioHeaders(),
      body: JSON.stringify({
        model: SUMMARY_MODEL,
        system_prompt: 'Résume en français, en 120 mots au plus, les faits, décisions et questions ouvertes de cette discussion d’équipe. Pas de préambule.',
        input: clip(lines.join('\n\n'), 60000),
        max_output_tokens: 400,
        store: false,
      }),
      signal: AbortSignal.timeout(120_000),
    })
    if (!r.ok) return ''
    const data = await r.json()
    return String(data?.output?.filter((item) => item?.type === 'message').map((item) => item.content ?? '').join('\n') || '').trim()
  } catch {
    return ''
  }
}

/** Prompt minimal : résumé du début du fil + derniers messages + consigne. */
const WORD_BUDGET = { greet: 30, chat: 80, debate: 300, review: 500 }
const budget = () => process.env.DANDY_WORD_BUDGET === '0' ? '' : `\n(Longueur : ${WORD_BUDGET[gatewayState.mode] ?? WORD_BUDGET.chat} mots au plus.)`

/** Messages utiles du fil : ni consignes système, ni contexte injecté par le moteur. */
function cleanTurns(messages) {
  return (messages || [])
    .filter((m) => m.role !== 'system' && m.role !== 'developer')
    .map((m) => ({ role: m.role, text: textOf(m.content).trim() }))
    // Notes du moteur : heure, changement de modèle (« [model changed: … »).
    .filter((m) => m.text && !/^(Time sampled while preparing turn|\[model changed:|Current Timeline plan|Task progress checkpoint|<system-reminder>)/.test(m.text))
}

/** Suite d'une session Claude reprise : seulement les messages arrivés depuis son dernier tour. */
function deltaPrompt(turns) {
  const parts = turns.slice(0, -1).map((m) => `### ${LABEL[m.role] || m.role.toUpperCase()}\n${clip(m.text, RECENT_MAX_CHARS)}`)
  parts.push(`### CONSIGNE\n${turns[turns.length - 1].text}${budget()}`)
  return parts.join('\n\n')
}

/** Auteur d'une consigne postée par le plugin : « [Groupe · Claude · …] » → Claude. */
function speakerOf(instruction) {
  const m = /^\[(?:Groupe|Débat)[^\]]*?·\s*(Claude|Codex|LM Studio)/.exec(instruction)
  return m?.[1]
}

/** Discussion : demande humaine actuelle, dernière réponse de chaque autre agent du tour,
 * et extraits bornés des messages antérieurs. `self` : l'agent appelé, exclu. */
function chatPrompt(messages, self) {
  const turns = cleanTurns(messages)
  const instruction = turns.pop()
  if (!instruction) return ''
  const own = (m) => m.role === 'user' && /^\[(Groupe|Débat)/.test(m.text)
  // Réponse directe à l'humain (Claude ou Codex choisi comme modèle) : la consigne est son message.
  const direct = instruction.role === 'user' && !own(instruction)
  let start = turns.length
  if (!direct) for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === 'user' && !own(turns[i])) { start = i; break }
  const last = new Map() // agent -> dernier texte
  let speaker = gatewayState.lead || 'LM Studio' // le modèle de la séance répond le premier à l'humain
  for (const m of turns.slice(start + 1)) {
    if (own(m)) speaker = speakerOf(m.text) ?? speaker
    else if (m.role === 'assistant') last.set(speaker, m.text)
  }
  last.delete(self)
  // Historique court : jusqu'à six messages individuels avant la demande humaine actuelle,
  // sans les consignes du plugin ni les résultats d'outils. Les deux demandes humaines
  // antérieures les plus récentes sont gardées jusqu'à 6000 caractères ; les autres extraits
  // sont limités à 300 caractères.
  const kept = turns.slice(0, Math.max(start, 0)).filter((m) => !own(m) && m.role !== 'tool').slice(-HISTORY_TURNS)
  let whole = HUMAN_WHOLE
  for (let i = kept.length - 1; i >= 0; i--) if (kept[i].role === 'user' && whole-- > 0) kept[i].whole = true
  const history = kept.map((m) => m.whole
    ? `- Humain : ${clip(m.text, RECENT_MAX_CHARS)}`
    : `- ${m.role === 'user' ? 'Humain' : 'Agent'} : ${clip(m.text.replace(/\s+/g, ' '), HISTORY_MAX_CHARS)}`)
  const parts = []
  if (history.length) parts.push(`### ÉCHANGES PRÉCÉDENTS (extraits)\n${history.join('\n')}`)
  // Demande qui porte sur le travail de l'arbre (rapport, synthèse, résultats…) : les
  // résultats des tâches faites sont repris, sinon les agents disent ne pas les avoir.
  const asked = direct ? instruction.text : turns[start]?.text ?? ''
  if (ABOUT_RESULTS.test(`${asked}\n${instruction.text}`)) {
    const done = pastResults(messages).slice(-AUTO_RESULTS)
    if (done.length) parts.push(`### RÉSULTATS DES TÂCHES DE LA CHRONOLOGIE\n${done.map((r) => `#### ${r.title}\n${clip(r.text, RESULT_MAX_CHARS)}`).join('\n\n')}`)
  }
  // Seul le bloc HUMAIN est coupé ici. La consigne du plugin est ajoutée entière et peut
  // répéter la question : ces plafonds ne limitent donc pas la taille totale du prompt.
  if (!direct && start < turns.length) parts.push(`### HUMAIN\n${clip(turns[start].text, RECENT_MAX_CHARS)}`)
  for (const [agent, text] of last) parts.push(`### ${agent.toUpperCase()}\n${clip(text, RECENT_MAX_CHARS)}`)
  parts.push(`### CONSIGNE\n${instruction.text}${budget()}${direct ? toolHint : ''}`)
  return parts.join('\n\n')
}

// ---- Arbre de tâches (Chronologie) --------------------------------------------------------
// Claude et Codex passent par des CLI qui n'ont pas les outils du moteur. Pour qu'un travail
// en plusieurs étapes crée quand même son arbre, la passerelle leur décrit en quelques lignes
// les deux outils Timeline et convertit leurs lignes « TOOL … » en appels d'outils OpenAI,
// que le moteur exécute. Les autres outils du moteur ne sont pas exposés (jetons).
const TIMELINE_TOOLS = ['timeline_tree', 'timeline_tasks']
let toolHint = ''
const TOOL_HINT = `

(Chronologie) Si la demande est un travail en plusieurs étapes, planifie-le dans la Chronologie : écris, au début de ta réponse, une ligne par appel, puis ta réponse normale. Compte comme travail en plusieurs étapes toute demande d'étude, d'analyse, de recherche, de comparaison, de rapport, de plan ou de livrable, même formulée en une phrase ; seule une question simple, une salutation ou une précision sur l'échange en cours n'en est pas un. S'il existe déjà un arbre pour ce sujet, n'en crée pas un autre.
TOOL timeline_tree {"action":"start","title":"objectif en 2 à 5 mots","description":"but, 300 caractères max"}
TOOL timeline_tasks {"tasks":[{"id":"etape-1","title":"…"},{"id":"etape-2","title":"…"}]}
Pas d'« id » dans timeline_tree : l'app le crée. Les tâches seront ensuite réalisées une à une automatiquement : après les lignes TOOL, présente seulement le plan en une ou deux phrases. Pour une question simple, n'écris aucune ligne TOOL.`
const TOOL_LINE = /^\s*TOOL\s+(timeline_tree|timeline_tasks)\s+(\{.*\})\s*$/gm

/** Sépare les lignes « TOOL » de la réponse : appels d'outils valides, et texte restant. */
function extractToolCalls(text) {
  const calls = []
  const rest = text.replace(TOOL_LINE, (line, name, json) => {
    try {
      const args = JSON.parse(json)
      if (name === 'timeline_tree') {
        delete args.id
        if (typeof args.description === 'string' && args.description.length > 320) args.description = `${args.description.slice(0, 319)}…`
      }
      calls.push(toolCall(PLAN_CALL, name, args))
      return ''
    } catch { return line }
  })
  return { calls, rest: rest.replace(/\n{3,}/g, '\n\n').trim() }
}

/** Prompt selon le type d'intervention : discussion réduite au strict nécessaire. */
const promptFor = (messages, self) =>
  gatewayState.mode === 'chat' ? chatPrompt(messages, self) : compactPrompt(messages)

async function compactPrompt(messages) {
  const turns = cleanTurns(messages)
  const instruction = turns.pop()
  if (!instruction) return ''
  const recent = turns.slice(-KEEP_RECENT)
  const older = turns.slice(0, -KEEP_RECENT).map((m) => `${LABEL[m.role] || m.role}: ${m.text}`)
  const summary = await summarize(older)
  const parts = []
  if (summary) parts.push(`### RÉSUMÉ DU DÉBUT DU FIL\n${summary}`)
  for (const m of recent) parts.push(`### ${LABEL[m.role] || m.role.toUpperCase()}\n${clip(m.text, RECENT_MAX_CHARS)}`)
  parts.push(`### CONSIGNE\n${instruction.text}${budget()}`)
  return parts.join('\n\n')
}

function run(command, args, { input, cwd, timeoutMs, env, signal = gatewayState.signal }) {
  return new Promise((resolve) => {
    // Sous Windows, claude et codex sont des scripts .cmd : passage par le shell, arguments cités.
    const shell = process.platform === 'win32'
    const argv = shell ? args.map((a) => (a === '' ? '""' : /[\s"&|<>^()*,]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)) : args
    const child = spawn(command, argv, { cwd, shell, windowsHide: true, env: env ?? process.env })
    let out = ''
    let err = ''
    // Arrêt (délai, ou bouton Stop de l'app) : sous Windows, tuer tout l'arbre (cmd → node).
    const kill = () => {
      if (shell && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
      else child.kill()
    }
    const timer = setTimeout(kill, timeoutMs)
    signal?.addEventListener('abort', kill, { once: true })
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { err += String(e) })
    child.on('close', (code) => { clearTimeout(timer); signal?.removeEventListener('abort', kill); resolve({ code, out, err }) })
    child.stdin.end(input)
  })
}

function cliFailure(provider, detail) {
  const permanent = /ENOENT|command not found|not logged in|login required|unauthori[sz]ed|authentication required|invalid (?:api )?(?:key|token)|unknown model|model.{0,40}not found|subscription.{0,30}expired|quota exceeded/i.test(detail)
  const code = /ENOENT|command not found/i.test(detail) ? 'CLI_NOT_AVAILABLE'
    : /login|auth|unauthori[sz]ed|key|token/i.test(detail) ? 'CLI_AUTH_REQUIRED'
      : 'CLI_GENERATION_FAILED'
  return Object.assign(new Error(`${provider} a échoué : ${detail.slice(-800)}`), { code, retryable: !permanent })
}

// Longueur des réponses selon le type d'intervention (levier 2). Le budget est écrit dans la
// consigne : c'est lui qui raccourcit la réponse. Le plafond dur n'est qu'un filet de
// sécurité, large, car le CLI renvoie une erreur (et facture quand même) s'il est atteint.
const OUTPUT_CAP = { greet: 1000, chat: 3000, debate: 6000, review: 12000 }
// Reprise d'une même session Claude par séance (levier 4) : désactivée par défaut. Mesuré
// sur 4 tours enchaînés : 0,103 $ avec reprise contre 0,070 $ sans, car l'historique repris
// grossit et le CLI réécrit le cache à chaque tour, alors que le prompt compact (résumé +
// 3 derniers messages) reste court. DANDY_CLAUDE_RESUME=1 pour la réactiver.
const RESUME = process.env.DANDY_CLAUDE_RESUME === '1'
const MAX_RESUMED_CALLS = 30
const claudeSessions = new Map() // `${séance}|${modèle}` -> { id, sent, calls }

const CLAUDE_TOOLS = {
  greet: { tools: '' },
  chat: { tools: '' },
  debate: { tools: 'Read,Grep,Glob' },
  review: { tools: 'Read,Grep,Glob,Bash', allowed: 'Bash(git diff:*),Bash(git status:*),Bash(git log:*)' },
}

/** Arguments du CLI claude : appel minimal, outils et modèle selon le type d'intervention. */
function claudeArgs(systemFile, sessionId, resume) {
  const mode = CLAUDE_TOOLS[gatewayState.mode] ?? CLAUDE_TOOLS.chat
  const args = ['-p', '--output-format', 'json', '--system-prompt-file', systemFile,
    '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', '', '--tools', mode.tools]
  if (mode.allowed) args.push('--allowedTools', mode.allowed)
  // Toujours Opus en effort bas (choix de l'utilisateur), réglable par variables d'environnement.
  args.push('--model', process.env.DANDY_CLAUDE_MODEL || 'opus', '--effort', process.env.DANDY_CLAUDE_EFFORT || 'low')
  args.push(resume ? '--resume' : '--session-id', sessionId)
  return args
}

/** Résultat JSON de claude -p : texte, jetons (cache compris), coût et session. */
function parseClaudeResult(r, sessionId) {
  let data
  try { data = JSON.parse(r.out) } catch {}
  if (r.code !== 0 || !data || data.is_error) {
    throw cliFailure('Claude', String(data?.result || r.err || r.out || `code ${r.code}`))
  }
  const u = data.usage || {}
  const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
  return {
    text: String(data.result || '').trim(), input, output: u.output_tokens || 0,
    cost: Number(data.total_cost_usd) || 0, cacheRead: u.cache_read_input_tokens || 0,
    sessionId: data.session_id || sessionId,
  }
}

const NO_PROJECT_MODES = new Set(['greet', 'chat'])

async function askClaude(prompt, cwd, resumeId, signal, mode = gatewayState.mode) {
  const dir = mkdtempSync(join(tmpdir(), 'dandy-claude-'))
  try {
    const system = join(dir, 'system.txt')
    writeFileSync(system, CLAUDE_SYSTEM)
    const sessionId = resumeId ?? randomUUID()
    const cap = OUTPUT_CAP[mode] ?? OUTPUT_CAP.chat
    const r = await run('claude', claudeArgs(system, sessionId, Boolean(resumeId)), {
      // Discussion (salutation, échange libre) : aucun dossier de projet, Claude répond au
      // message sans se croire dans un dépôt. Débat et revue lisent le code du dossier.
      input: prompt, cwd: NO_PROJECT_MODES.has(mode) ? dir : cwd, timeoutMs: 15 * 60_000,
      env: { ...process.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(cap) }, signal,
    })
    return parseClaudeResult(r, sessionId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const CODEX_CHAT_SYSTEM = 'Tu es Codex, le développeur d’une équipe (l’humain, LM Studio, Claude). Réponds directement, brièvement, en français, sans outil.'
const CODEX_CHAT_LEAN = [
  // Outils
  'features.shell_tool=false', 'features.unified_exec=false', 'web_search="disabled"',
  // Contexte injecté
  'skills.include_instructions=false', 'skills.bundled.enabled=false',
  'include_permissions_instructions=false', 'include_environment_context=false',
  'include_apps_instructions=false', 'include_collaboration_mode_instructions=false', 'agents.enabled=false',
  ...['multi_agent', 'memories', 'apps', 'plugins', 'image_generation', 'goals', 'skill_search', 'browser_use',
    'computer_use', 'tool_suggest', 'remote_plugin', 'in_app_browser', 'sleep_tool', 'code_mode_host', 'hooks']
    .map((f) => `features.${f}=false`),
].flatMap((c) => ['-c', c])

// Dossier Codex dédié aux discussions : sans ~/.codex/AGENTS.md (≈2,3K jetons) ni skills
// utilisateur, que la CLI charge toujours depuis CODEX_HOME. Seule la connexion est partagée :
// auth.json est recopié avant l'appel, puis rapporté si Codex a renouvelé le jeton (sinon le
// jeton de ~/.codex deviendrait périmé après rotation).
const MAIN_CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex')
const LEAN_CODEX_HOME = join(homedir(), '.dandy-harness', 'codex-home')
const mtime = (f) => { try { return statSync(f).mtimeMs } catch { return 0 } }
function leanCodexHome() {
  mkdirSync(LEAN_CODEX_HOME, { recursive: true })
  const main = join(MAIN_CODEX_HOME, 'auth.json')
  const lean = join(LEAN_CODEX_HOME, 'auth.json')
  if (mtime(main) > mtime(lean) || !mtime(lean)) copyFileSync(main, lean)
  return LEAN_CODEX_HOME
}
function syncCodexAuthBack() {
  const main = join(MAIN_CODEX_HOME, 'auth.json')
  const lean = join(LEAN_CODEX_HOME, 'auth.json')
  try {
    if (mtime(lean) > mtime(main) && readFileSync(lean, 'utf8') !== readFileSync(main, 'utf8')) copyFileSync(lean, main)
  } catch {}
}

async function askCodex(prompt, cwd, signal, mode = gatewayState.mode, sandbox = gatewayState.codexSandbox) {
  const dir = mkdtempSync(join(tmpdir(), 'dandy-codex-'))
  const last = join(dir, 'last.txt')
  let env
  try {
    // Config utilisateur ignorée (MCP, plugins : moins de jetons) et session non conservée.
    const args = ['exec', '--json', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '-m', gatewayState.codexModel,
      '--sandbox', sandbox, '--output-last-message', last,
      // Sans config utilisateur, l'effort réglé dans config.toml ne s'applique plus.
      '-c', `model_reasoning_effort="${process.env.DANDY_CODEX_EFFORT || 'low'}"`]
    // Discussion : codex exec injecte d'office ≈15K jetons de contexte (consigne système,
    // liste des skills, outils, MCP/apps, multi-agent, environnement). On ne garde qu'une
    // consigne courte, sans outils ni contexte injecté. Débat et revue gardent tout.
    if (NO_PROJECT_MODES.has(mode)) {
      const instructions = join(dir, 'instructions.txt')
      writeFileSync(instructions, CODEX_CHAT_SYSTEM)
      args.push('-c', `model_instructions_file="${instructions.replaceAll('\\', '/')}"`, ...CODEX_CHAT_LEAN)
      env = { ...process.env, CODEX_HOME: leanCodexHome() }
    } else if (mode === 'debate' && sandbox === 'read-only') {
      // Débat (avis, spec) : outils de lecture gardés, mais sans ~/.codex/AGENTS.md ni skills
      // utilisateur (choix de l'humain). L'implémentation (/debat valider) les garde.
      env = { ...process.env, CODEX_HOME: leanCodexHome() }
    }
    // Sans config utilisateur, le bac à sable Windows de ~/.codex/config.toml ne s'applique
    // plus et toute écriture est refusée (« blocked by policy »).
    if (process.platform === 'win32' && sandbox !== 'read-only') args.push('-c', `windows.sandbox="${process.env.DANDY_CODEX_WIN_SANDBOX || 'elevated'}"`)
    if (cwd) args.push('-C', cwd)
    args.push('-')
    let r
    try {
      r = await run('codex', args, { input: prompt, cwd, timeoutMs: 30 * 60_000, env, signal })
    } finally {
      if (env) syncCodexAuthBack()
    }
    let text = ''
    try { text = readFileSync(last, 'utf8').trim() } catch {}
    let input = 0
    let output = 0
    for (const line of r.out.split(/\r?\n/)) {
      if (!line.startsWith('{')) continue
      try {
        const event = JSON.parse(line)
        const u = event.usage
        if (u) { input += u.input_tokens || 0; output += u.output_tokens || 0 }
      } catch {}
    }
    if (r.code !== 0) {
      const tail = (r.err || r.out).split(/\r?\n/).filter((l) => /error|limit/i.test(l)).slice(-3).join('\n')
      throw cliFailure('Codex', tail || (r.err || r.out).slice(-800) || `code ${r.code}`)
    }
    return { text, input, output }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---- Enchaînement des tâches ------------------------------------------------------------
// Une fois l'arbre créé (ou sur « Demander la reprise » / « Continuer »), la passerelle fait
// travailler le modèle de la séance tâche après tâche, dans le même tour du moteur : elle
// marque la tâche « active », fait réaliser la tâche par Claude ou Codex, la marque « done »
// (ou « blocked » si l'humain doit répondre), et recommence quand le moteur lui rend le
// résultat de l'outil. Arrêt : arbre fini, tâche qui attend l'humain, limite atteinte
// (DANDY_AUTO_MAX_TASKS, DANDY_AUTO_TOKEN_BUDGET), bouton Stop de l'app ou /debat stop.
const AUTO = process.env.DANDY_AUTO_CONTINUE !== '0'
const AUTO_MAX_TASKS = Number(process.env.DANDY_AUTO_MAX_TASKS || 8)
const AUTO_TOKEN_BUDGET = Number(process.env.DANDY_AUTO_TOKEN_BUDGET || 60000)
const AUTO_WORDS = Number(process.env.DANDY_AUTO_WORDS || 250)
const AUTO_RESULTS = 8 // résultats précédents repris dans la consigne d'une tâche
const RESULT_MAX_CHARS = 2500
const ABOUT_RESULTS = /rapport|synth[eè]se|r[ée]sultat|livrable|t[aâ]che|arbre|extrait|chronologie|r[ée]sum|compil|markdown|\.md\b|bilan|conclusion/i
// Tâche qui produit un fichier (rapport .md, export PDF…) : Codex, le développeur, la fait
// dans le dossier de la séance, avec le droit d'écrire.
const FILE_TASK = /\.(md|txt|csv|json|pdf|html|docx|xlsx|py|js|ts)\b|fichier|workspace|dossier|export|enregistr|pandoc/i
const PLAN_CALL = 'call_dhp_' // arbre créé par Claude ou Codex
const WORK_CALL = 'call_dhw_' // étape de l'enchaînement
const PAUSE_CALL = 'call_dhs_' // suspension demandée depuis la Chronologie
const PLAN_PREFIX = 'Current Timeline plan (turn-start state, not a new request): '
const CONTROL = /^(Chronologie|Timeline) · /
const RESUME_ASK = /Reprenez le travail|Resume the selected|continu|reprends|reprise|enchaîne/i
const TASKS_ORDER = /^\[Groupe · (Claude|Codex) · tâches\]/
const autoSpent = new Map() // début du tour -> jetons dépensés par l'enchaînement

const toolCall = (prefix, name, args) =>
  ({ id: `${prefix}${randomUUID().slice(0, 8)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })

/** État de l'arbre sélectionné du moteur (début du tour), s'il en a un. */
function planOf(messages) {
  for (const m of messages || []) {
    const text = textOf(m.content)
    const at = text.indexOf(PLAN_PREFIX)
    if (at < 0) continue
    try { return JSON.parse(text.slice(at + PLAN_PREFIX.length).split('\n')[0]) } catch {}
  }
  return undefined
}

const isNote = (text) => /^(Time sampled while preparing turn|\[model changed:|Current Timeline plan|Task progress checkpoint|<system-reminder>)/.test(text)

/** Arbre courant : état du début du tour, puis appels Timeline émis depuis le début du tour. */
function workState(messages) {
  const list = messages || []
  let start = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === 'user' && !isNote(textOf(list[i].content).trim())) { start = i; break }
  }
  const plan = planOf(list)
  const selected = plan?.trees?.find((t) => t.id === plan.selectedTree)
  const tree = { title: selected?.title ?? '', description: '' }
  const tasks = new Map((selected?.tasks ?? []).map((t) => [t.id, { ...t }]))
  for (const g of selected?.groups ?? []) tasks.set(g.id, { ...g, group: true })
  const steps = [] // appels de l'enchaînement depuis le début du tour
  const results = [] // réponses rédigées pendant l'enchaînement
  for (const m of list.slice(start + 1)) {
    if (m.role !== 'assistant') continue
    const calls = m.tool_calls || []
    if (calls.some((c) => c.id?.startsWith(WORK_CALL)) && textOf(m.content).trim()) results.push(textOf(m.content).trim())
    for (const c of calls) {
      let args
      try { args = JSON.parse(c.function?.arguments || '{}') } catch { continue }
      if (c.function?.name === 'timeline_tree' && args.action === 'start') {
        tasks.clear()
        Object.assign(tree, { title: args.title ?? '', description: args.description ?? '' })
      }
      if (c.function?.name !== 'timeline_tasks') continue
      for (const patch of args.tasks || []) {
        if (!patch?.id) continue
        tasks.set(patch.id, { status: 'pending', ...tasks.get(patch.id), ...patch })
        if (c.id?.startsWith(WORK_CALL)) steps.push(patch)
      }
    }
  }
  const parents = new Set([...tasks.values()].map((t) => t.parent).filter(Boolean))
  const leaves = [...tasks.values()].filter((t) => !t.group && !parents.has(t.id) && t.status !== 'retired')
  return { start, tree, leaves, steps, results, human: start >= 0 ? textOf(list[start].content).trim() : '' }
}

/** Résultats des tâches déjà faites dans toute la séance (tous arbres), du plus ancien au
 * plus récent : un arbre de synthèse a besoin des livrables d'un arbre précédent. */
function pastResults(messages) {
  const titles = new Map()
  const out = []
  for (const m of messages || []) {
    for (const c of m.role === 'assistant' ? m.tool_calls || [] : []) {
      if (c.function?.name !== 'timeline_tasks') continue
      let args
      try { args = JSON.parse(c.function.arguments || '{}') } catch { continue }
      for (const p of args.tasks || []) {
        if (p?.title) titles.set(p.id, p.title)
        if (c.id?.startsWith(WORK_CALL) && p?.status === 'done' && p.details) out.push({ title: titles.get(p.id) ?? p.id, text: p.details })
      }
    }
  }
  return out
}

/** Dernière vraie demande de l'humain (hors consignes du plugin et de la Chronologie). */
function humanRequest(messages) {
  const turns = cleanTurns(messages)
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]
    if (t.role === 'user' && !/^\[(Groupe|Débat)/.test(t.text) && !CONTROL.test(t.text)) return t.text
  }
  return ''
}

function taskPrompt(ws, task, request, self, messages, files) {
  const mark = { done: '✓', active: '▶', blocked: '⛔', paused: '⏸', pending: '○' }
  const parts = []
  if (request) parts.push(`### DEMANDE DE L'HUMAIN\n${clip(request, RECENT_MAX_CHARS)}`)
  parts.push(`### ARBRE DE TÂCHES${ws.tree.title ? ` « ${ws.tree.title} »` : ''}\n${ws.tree.description ? `${ws.tree.description}\n` : ''}${
    ws.leaves.map((t) => `${mark[t.status] ?? '○'} ${t.title}${t.note && t.status === 'done' ? ` — ${clip(t.note, 200)}` : ''}`).join('\n')}`)
  const previous = pastResults(messages).slice(-AUTO_RESULTS)
  if (previous.length) parts.push(`### RÉSULTATS DES TÂCHES DÉJÀ FAITES (extraits)\n${previous.map((r) => `#### ${r.title}\n${clip(r.text, RESULT_MAX_CHARS)}`).join('\n\n')}`)
  parts.push(`### CONSIGNE\nTu es ${self}. Réalise maintenant la tâche « ${task.title} »${task.description ? ` (${task.description})` : ''}, et seulement celle-là.${files ? ' Crée ou modifie les fichiers demandés dans le dossier courant, puis indique leurs chemins.' : ''} Donne directement le résultat, concret et vérifiable, en signalant ce qui est incertain. Si tu ne peux pas avancer sans une décision ou une information de l'humain, réponds par une seule ligne : BESOIN HUMAIN : <ta question>.\n(Longueur : ${AUTO_WORDS} mots au plus.)`)
  return parts.join('\n\n')
}

const firstSentence = (text) => clip(text.replace(/[#*_>`]/g, '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s/)[0] || 'Fait', 380).replace(/\n\[…tronqué\]$/, '…')

/** Une étape de l'enchaînement : réponse prête pour le moteur (texte + appels d'outils). */
async function workStep(body, who, { resume = false } = {}) {
  const ws = workState(body.messages)
  const finish = (text) => ({ text, input: 0, output: 0 })
  const last = ws.steps.at(-1)
  if (last?.status === 'blocked') return finish(`⏸ En attente de ta réponse : ${last.note}`)
  if (gatewayState.autoStop) { gatewayState.autoStop = false; return finish('⏹ Enchaînement arrêté à ta demande. « Demander la reprise » pour continuer.') }
  const eligible = ws.leaves.filter((t) => t.status === 'active' || t.status === 'pending' || (resume && (t.status === 'paused' || t.status === 'blocked')))
  if (!eligible.length) {
    const done = ws.leaves.filter((t) => t.status === 'done').length
    return finish(ws.leaves.length
      ? `✅ Arbre terminé : ${done}/${ws.leaves.length} tâches faites${ws.leaves.length > done ? ' (les autres sont bloquées ou en pause)' : ''}.`
      : 'Aucune tâche à enchaîner dans l’arbre sélectionné.')
  }
  const key = `${ws.start}|${ws.human.slice(0, 200)}`
  const spent = autoSpent.get(key) ?? 0
  const finished = ws.steps.filter((p) => p.status === 'done').length
  if (finished >= AUTO_MAX_TASKS || spent >= AUTO_TOKEN_BUDGET) {
    return finish(`⏸ Limite de sécurité atteinte (${finished} tâches, ${Math.round(spent / 1000)}K jetons). « Demander la reprise » pour continuer.`)
  }
  // L'arbre suit le travail : la tâche passe « active » avant d'être traitée (sans jeton).
  const task = eligible.find((t) => t.status === 'active') ?? eligible[0]
  // Mode « Tous » : Claude et Codex se partagent l'arbre, une tâche sur deux (le modèle de
  // la séance prend la première). Sinon, le modèle de la séance fait tout.
  const other = who === 'codex' ? 'claude' : 'codex'
  const files = FILE_TASK.test(`${task.title} ${task.description ?? ''}`)
  const worker = files ? 'codex' : gatewayState.groupOn && ws.leaves.indexOf(task) % 2 === 1 ? other : who
  const self = worker === 'codex' ? 'Codex' : 'Claude'
  if (task.status !== 'active') {
    return { ...finish(`▶ ${self} · ${task.title}`), toolCalls: [toolCall(WORK_CALL, 'timeline_tasks', { tasks: [{ id: task.id, status: 'active', note: `${self} commence cette tâche.` }] })] }
  }
  toolHint = ''
  const prompt = taskPrompt(ws, task, humanRequest(body.messages), self, body.messages, files)
  let result
  if (files) {
    gatewayState.mode = 'debate'
    gatewayState.codexSandbox = 'workspace-write'
    // Dossier Codex principal : le bac à sable Windows « elevated » y est installé (secrets,
    // SID) et ne peut pas l'être sans élévation dans le dossier allégé.
    try { result = await askCodex(prompt, gatewayState.cwd) } finally {
      gatewayState.codexSandbox = 'read-only'
      gatewayState.mode = 'chat'
    }
  } else {
    gatewayState.mode = 'chat'
    result = worker === 'codex' ? await askCodex(prompt, tmpdir()) : await askClaude(prompt, undefined)
  }
  addUsage(worker, result)
  // Le badge du message est celui du modèle de la séance : le texte nomme l'agent qui a travaillé.
  autoSpent.set(key, spent + result.input + result.output)
  const need = /^\s*\**BESOIN HUMAIN\**\s*:\s*(.+)$/im.exec(result.text)
  const patch = need
    ? { id: task.id, status: 'blocked', note: clip(need[1].trim(), 380) }
    : { id: task.id, status: 'done', note: firstSentence(result.text), details: clip(result.text, 3900) }
  const text = result.text || `✓ ${task.title}`
  return { ...result, text: worker === who ? text : `**${self}** · ${text}`, toolCalls: [toolCall(WORK_CALL, 'timeline_tasks', { tasks: [patch] })] }
}

async function runTaskStep(body, who, options) {
  gatewayState.taskRunning = true
  try { return await workStep(body, who, options) }
  finally { gatewayState.taskRunning = false }
}

/** Suspension demandée depuis la Chronologie : les tâches actives passent en pause. */
function pauseStep(body) {
  const active = workState(body.messages).leaves.filter((t) => t.status === 'active')
  if (!active.length) return { text: 'Rien n’est en cours : aucune tâche à suspendre.', input: 0, output: 0 }
  return { text: `⏸ ${active.length} tâche(s) suspendue(s).`, input: 0, output: 0,
    toolCalls: [toolCall(PAUSE_CALL, 'timeline_tasks', { tasks: active.map((t) => ({ id: t.id, status: 'paused', note: 'Suspendue à la demande de l’humain.' })) })] }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
  res.end(JSON.stringify(body))
}

/** Consigne de salutation postée par le plugin : le moteur peut ajouter après elle un
 * message de contexte (dossier, heure…), qui n'est pas la consigne. */
function greetInstruction(turns) {
  const own = [...turns].reverse().find((m) => m.role === 'user' && /^\[(Groupe|Débat)/.test(m.text))
  return (own ?? turns[turns.length - 1])?.text ?? ''
}

/** Tour de Claude : prompt compact (ou suite de session reprise), puis appel du CLI. */
async function claudeTurn(messages, cwd) {
  const turns = cleanTurns(messages)
  const key = `${gatewayState.sessionKey || 'default'}|${process.env.DANDY_CLAUDE_MODEL || 'opus'}`
  let session = RESUME ? claudeSessions.get(key) : undefined
  // Fil compacté par le moteur, ou session trop longue : on repart d'un résumé.
  if (session && (turns.length <= session.sent || session.calls >= MAX_RESUMED_CALLS)) session = undefined
  // Salutation : la consigne cite déjà le message humain ; sans historique, Claude ne
  // ressort pas un vieux sujet du fil (« reprendre la discussion sur… ») pour un « hello ».
  const prompt = gatewayState.mode === 'greet'
    ? `${greetInstruction(turns)}${budget()}`
    : gatewayState.mode === 'chat' ? chatPrompt(messages, 'Claude')
    : session ? deltaPrompt(turns.slice(session.sent)) : await compactPrompt(messages)
  if (process.env.DANDY_DEBATE_DEBUG) writeFileSync(join(tmpdir(), 'dandy-gateway-last-prompt.txt'), prompt)
  const result = await askClaude(prompt, cwd, session?.id)
  // +1 : la réponse de Claude reviendra dans le fil, il l'a déjà dans sa session.
  if (RESUME) claudeSessions.set(key, { id: result.sessionId, sent: turns.length + 1, calls: (session?.calls ?? 0) + 1 })
  return result
}

function addUsage(who, result) {
  const total = gatewayState.usage[who]
  total.calls += 1
  total.input += result.input
  total.output += result.output
  total.cost = (total.cost ?? 0) + (result.cost ?? 0)
  total.cacheRead = (total.cacheRead ?? 0) + (result.cacheRead ?? 0)
}

/** Réponse au format OpenAI : objet complet, ou flux SSE en un seul morceau. */
function sendCompletion(res, body, model, result) {
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const usage = { prompt_tokens: result.input, completion_tokens: result.output, total_tokens: result.input + result.output }
  if (!body.stream) {
    return sendJson(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: result.text, ...(result.toolCalls?.length ? { tool_calls: result.toolCalls } : {}) },
        finish_reason: result.toolCalls?.length ? 'tool_calls' : 'stop' }], usage,
    })
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  const chunk = (delta, finish, extra = {}) => res.write(`data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finish }], ...extra,
  })}\n\n`)
  const calls = result.toolCalls ?? []
  chunk({ role: 'assistant', content: result.text, ...(calls.length ? { tool_calls: calls.map((c, index) => ({ index, ...c })) } : {}) }, null)
  chunk({}, calls.length ? 'tool_calls' : 'stop', { usage })
  res.write('data: [DONE]\n\n')
  res.end()
}

async function completions(req, res, body) {
  const model = String(body.model || '')
  if (model === 'strategie') {
    const text = gatewayState.strategyText
    gatewayState.strategyText = undefined
    return sendCompletion(res, body, model, { text: text || 'Aucun résultat de stratégie disponible.', input: 0, output: 0 })
  }
  const cwd = gatewayState.cwd
  const who = model.startsWith('codex') ? 'codex' : 'claude'
  // Claude ou Codex choisi comme modèle de la séance, qui répond directement à l'humain
  // (sans consigne du plugin) : c'est une discussion, il mène la séance.
  const lastTurn = cleanTurns(body.messages).at(-1)
  if (lastTurn?.role === 'user' && !/^\[(Groupe|Débat)/.test(lastTurn.text)) {
    gatewayState.mode = 'chat'
    gatewayState.lead = who === 'codex' ? 'Codex' : 'Claude'
  }
  // Tâches encore ouvertes dans l'arbre (lu par /groupe continuer).
  gatewayState.openTasks = workState(body.messages).leaves.filter((t) => ['pending', 'active', 'paused'].includes(t.status)).length
  const ac = new AbortController()
  res.on('close', () => { if (!res.writableEnded) ac.abort() })
  gatewayState.signal = ac.signal
  const answer = (result) => sendCompletion(res, body, model, result)
  const guard = async (step) => {
    try { return answer(await step()) } catch (e) { return answer({ text: `⚠️ ${e.message}`, input: 0, output: 0 }) }
  }
  // Retour des outils Timeline : la passerelle enchaîne les tâches (arbre qu'elle vient de
  // créer, ou étape précédente), sinon clôt le tour par une phrase courte (jamais vide :
  // le moteur rejette une réponse vide, erreur EMPTY_RESPONSE).
  const tail = body.messages?.at(-1)
  if (tail?.role === 'tool') {
    const calls = [...(body.messages || [])].reverse().find((m) => m.role === 'assistant')?.tool_calls || []
    const ids = new Set(calls.map((c) => c.id))
    const failed = (body.messages || []).filter((m) => m.role === 'tool' && ids.has(m.tool_call_id))
      .map((m) => textOf(m.content)).find((t) => /error|invalid/i.test(t))
    if (failed) return answer({ text: `⚠️ Chronologie : ${clip(failed, 300)}`, input: 0, output: 0 })
    const ours = calls.some((c) => c.id?.startsWith(WORK_CALL) || c.id?.startsWith(PLAN_CALL))
    if (AUTO && ours) {
      const resume = RESUME_ASK.test(workState(body.messages).human)
      return guard(() => runTaskStep(body, who, { resume }))
    }
    return answer({ text: calls.some((c) => c.id?.startsWith(PAUSE_CALL)) ? 'Travail suspendu.' : 'Chronologie mise à jour.', input: 0, output: 0 })
  }
  // Commandes de la Chronologie (« Demander la reprise », « Suspendre ») et bouton
  // « Continuer » quand un arbre attend : traitées sans appel au modèle pour l'aiguillage.
  if (lastTurn?.role === 'user' && (CONTROL.test(lastTurn.text) || TASKS_ORDER.test(lastTurn.text))) {
    if (/suspendez|pause the|Suspend/i.test(lastTurn.text)) return answer(pauseStep(body))
    gatewayState.autoStop = false
    return guard(() => runTaskStep(body, who, { resume: true }))
  }
  const offered = new Set((body.tools || []).map((t) => t?.function?.name))
  toolHint = gatewayState.mode === 'chat' && TIMELINE_TOOLS.every((n) => offered.has(n)) ? TOOL_HINT : ''
  const current = toolHint ? planOf(body.messages)?.trees?.find((t) => t.id === planOf(body.messages).selectedTree) : undefined
  if (current) toolHint += `\nArbre existant : « ${current.title} »${current.unfinished ? ` (${current.unfinished} tâches ouvertes)` : ' (terminé)'}.`
  // Diagnostic léger (aucun contenu) : outils proposés par le moteur et mode retenu.
  try { writeFileSync(join(tmpdir(), 'dandy-gateway-tools.txt'), `${new Date().toISOString()} who=${who} mode=${gatewayState.mode} hint=${Boolean(toolHint)} results=${pastResults(body.messages).length} last=${lastTurn?.role}:${JSON.stringify((lastTurn?.text ?? '').slice(0, 60))}\ntools=${[...offered].join(',')}\n`) } catch {}
  let result
  try {
    result = who === 'codex'
      ? (gatewayState.mode === 'greet'
        // Salutation : consigne seule, hors dossier de projet (pas d'AGENTS.md à lire).
        ? await askCodex(`${greetInstruction(cleanTurns(body.messages))}${budget()}`, tmpdir())
        // Discussion : hors dossier de projet, comme Claude ; débat et revue lisent le code.
        : await askCodex(await promptFor(body.messages, 'Codex'), NO_PROJECT_MODES.has(gatewayState.mode) ? tmpdir() : cwd))
      : await claudeTurn(body.messages, cwd)
    addUsage(who, result)
    if (toolHint) {
      const { calls, rest } = extractToolCalls(result.text)
      if (calls.length) result = { ...result, text: rest || 'Plan enregistré dans la Chronologie.', toolCalls: calls }
    }
  } catch (e) {
    result = { text: `⚠️ ${e.message}`, input: 0, output: 0 }
  }
  if (!result.text?.trim() && !result.toolCalls?.length) result = { ...result, text: '(réponse vide)' }
  return answer(result)
}

/** Démarre la passerelle ; renvoie une fonction d'arrêt. */
export function startGateway(port, logger) {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (d) => { chunks.push(d) })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (req.method === 'GET' && req.url.startsWith('/usage')) return sendJson(res, 200, { ...gatewayState.usage, groupOn: gatewayState.groupOn, debating: gatewayState.debating > 0, strategy: gatewayState.strategy || 'solo', strategyRunning: gatewayState.strategyRunning, strategyStep: gatewayState.strategyStep, taskRunning: gatewayState.taskRunning, groupRunning: gatewayState.groupRunning })
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        return sendJson(res, 200, { object: 'list', data: MODELS.map((m) => ({ ...m, object: 'model' })) })
      }
      if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
        let body
        try { body = JSON.parse(raw) } catch { return sendJson(res, 400, { error: { message: 'JSON invalide' } }) }
        return completions(req, res, body).catch((e) => sendJson(res, 500, { error: { message: String(e) } }))
      }
      sendJson(res, 404, { error: { message: 'introuvable' } })
    })
  })
  server.on('error', (e) => logger?.warn?.(`dandy-debate : passerelle indisponible sur ${port} (${e.message})`))
  server.listen(port, '127.0.0.1')
  return () => server.close()
}

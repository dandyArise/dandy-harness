// Passerelle locale compatible OpenAI (/v1/chat/completions) qui fait répondre les CLI
// installées : `claude -p` (abonnement Claude Code) et `codex exec` (abonnement ChatGPT).
// Le moteur les voit comme deux fournisseurs ordinaires, donc chaque réponse est un vrai
// message de la conversation, avec sa source (et son badge).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MODELS = [
  { id: 'claude', owned_by: 'claude-code-cli' },
  { id: 'codex', owned_by: 'codex-cli' },
]

/** Contexte partagé avec la commande /debat (même processus). */
export const gatewayState = {
  cwd: undefined,
  codexModel: process.env.DANDY_CODEX_MODEL || 'gpt-6.1-terra',
  codexSandbox: 'read-only',
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (part?.type === 'text' ? part.text : part?.text ?? '')).filter(Boolean).join('\n')
}

/** Transcription lisible de la conversation pour une CLI sans état. */
function transcript(messages) {
  const lines = []
  for (const m of messages) {
    const text = textOf(m.content).trim()
    if (!text) continue
    const who = m.role === 'system' ? 'CONSIGNES SYSTÈME'
      : m.role === 'user' ? 'UTILISATEUR / MODÉRATEUR'
        : m.role === 'assistant' ? 'AUTRE AGENT'
          : m.role === 'tool' ? 'RÉSULTAT D’OUTIL' : m.role.toUpperCase()
    lines.push(`### ${who}\n${text}`)
  }
  lines.push('### À TOI\nRéponds maintenant, en français, uniquement par ton intervention (pas d’appel d’outil du moteur).')
  return lines.join('\n\n')
}

function run(command, args, { input, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    // Sous Windows, claude et codex sont des scripts .cmd : passage par le shell, arguments cités.
    const shell = process.platform === 'win32'
    const argv = shell ? args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)) : args
    const child = spawn(command, argv, { cwd, shell, windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { err += String(e) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }) })
    child.stdin.end(input)
  })
}

async function askClaude(prompt, cwd) {
  const r = await run('claude', ['-p', '--output-format', 'text'], { input: prompt, cwd, timeoutMs: 15 * 60_000 })
  if (r.code !== 0) throw new Error(`claude -p a échoué (${r.code}) : ${(r.err || r.out).slice(-800)}`)
  return r.out.trim()
}

async function askCodex(prompt, cwd) {
  const dir = mkdtempSync(join(tmpdir(), 'dandy-codex-'))
  const last = join(dir, 'last.txt')
  try {
    const args = ['exec', '--skip-git-repo-check', '-m', gatewayState.codexModel,
      '--sandbox', gatewayState.codexSandbox, '--output-last-message', last]
    if (cwd) args.push('-C', cwd)
    args.push('-')
    const r = await run('codex', args, { input: prompt, cwd, timeoutMs: 30 * 60_000 })
    let text = ''
    try { text = readFileSync(last, 'utf8').trim() } catch {}
    if (r.code !== 0 && !text) {
      const tail = (r.err || r.out).split(/\r?\n/).filter((l) => /error|limit|ERROR/i.test(l)).slice(-3).join('\n')
      throw new Error(`codex exec a échoué (${r.code}) : ${tail || (r.err || r.out).slice(-800)}`)
    }
    return text || r.out.trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function completions(req, res, body) {
  const model = String(body.model || '')
  const prompt = transcript(body.messages || [])
  const cwd = gatewayState.cwd
  let text
  try {
    text = model.startsWith('codex') ? await askCodex(prompt, cwd) : await askClaude(prompt, cwd)
  } catch (e) {
    text = `⚠️ ${e.message}`
  }
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const usage = { prompt_tokens: Math.ceil(prompt.length / 4), completion_tokens: Math.ceil(text.length / 4) }
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
  if (!body.stream) {
    return sendJson(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage,
    })
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  const chunk = (delta, finish, extra = {}) => res.write(`data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finish }], ...extra,
  })}\n\n`)
  chunk({ role: 'assistant', content: text }, null)
  chunk({}, 'stop', { usage })
  res.write('data: [DONE]\n\n')
  res.end()
}

/** Démarre la passerelle ; renvoie une fonction d'arrêt. */
export function startGateway(port, logger) {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      return sendJson(res, 200, { object: 'list', data: MODELS.map((m) => ({ ...m, object: 'model' })) })
    }
    if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
      let raw = ''
      req.on('data', (d) => { raw += d })
      req.on('end', () => {
        let body
        try { body = JSON.parse(raw) } catch { return sendJson(res, 400, { error: { message: 'JSON invalide' } }) }
        completions(req, res, body).catch((e) => sendJson(res, 500, { error: { message: String(e) } }))
      })
      return
    }
    sendJson(res, 404, { error: { message: 'introuvable' } })
  })
  server.on('error', (e) => logger?.warn?.(`dandy-debate : passerelle indisponible sur ${port} (${e.message})`))
  server.listen(port, '127.0.0.1')
  return () => server.close()
}

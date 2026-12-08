// Badges d'agent dans les conversations : on voit d'un coup d'œil qui parle.
// - Réponses de l'agent principal : « <agent> » (sans rôle imposé), d'après le modèle qui a réellement
//   produit chaque message (attributs data-chat-source-* posés par le moteur)
// - Appels de sous-agents : outils subagent_claude_code (Claude) et subagent_codex (Codex)
// Sans source (message en cours de streaming), on se rabat sur le modèle choisi dans la séance.
(() => {
  const AGENTS = {
    lmstudio: { label: 'LM Studio', color: '#a78bfa' },
    claude: { label: 'Claude', color: '#e8875b' },
    codex: { label: 'Codex', color: '#34d399' },
  };
  const agentFor = (providerId, modelId) => {
    const p = `${providerId} ${modelId}`.toLowerCase();
    if (p.includes('lmstudio') || p.includes('lm-studio')) return AGENTS.lmstudio;
    if (p.includes('claude') || p.includes('anthropic')) return AGENTS.claude;
    if (p.includes('codex') || p.includes('openai') || /\bgpt/.test(p)) return AGENTS.codex;
    return { label: providerId || 'Agent', color: '#60a5fa' };
  };

  const css = `
    [data-dh-agent] { position: relative; }
    [data-chat-flow-kind^="assistant"][data-dh-agent]::before,
    [data-tool^="subagent_"][data-dh-agent]::before,
    [data-turn-process][data-dh-agent]::after {
      content: attr(data-dh-agent);
      display: inline-flex; align-items: center; gap: 4px; width: fit-content;
      margin: 0 0 6px; padding: 1px 8px; border-radius: 999px;
      font: 600 11px/18px system-ui, sans-serif; letter-spacing: .02em;
      color: var(--dh-agent-color);
      background: color-mix(in srgb, var(--dh-agent-color) 14%, transparent);
      border: 1px solid color-mix(in srgb, var(--dh-agent-color) 45%, transparent);
    }
    [data-turn-process][data-dh-agent] { display: flex; align-items: center; gap: 8px; }
    [data-turn-process][data-dh-agent]::after { margin: 0; }
    [data-tool^="subagent_"][data-dh-agent] {
      border-left: 2px solid var(--dh-agent-color); padding-left: 8px;
    }
  `;

  // Réponse finale (« assistant ») ou partie visible d'une étape (« assistant-step » / response).
  const ASSISTANT = '[data-chat-flow-kind="assistant"], [data-chat-flow-kind="assistant-step"][data-chat-group-part="response"]';

  const tag = (el, agent) => {
    if (el.getAttribute('data-dh-agent') === agent.label) return;
    el.setAttribute('data-dh-agent', agent.label);
    el.style.setProperty('--dh-agent-color', agent.color);
  };

  // Pas de rôle affiché : c'est l'humain qui attribue les rôles. Pour LM Studio on précise
  // seulement la famille du modèle (« LM Studio · Qwen »).
  const family = (model) => {
    const base = String(model || '').split('/').pop().split(/[-_:\s.]/)[0].replace(/\d+$/, '');
    return base ? base[0].toUpperCase() + base.slice(1) : '';
  };
  const lead = (agent, provider, model) => {
    const fam = agent === AGENTS.lmstudio ? family(model) : '';
    return { label: fam ? `${agent.label} · ${fam}` : agent.label, color: agent.color };
  };

  const refresh = () => {
    // Modèle choisi dans la séance : sert seulement pendant le streaming, avant que le
    // message ne porte sa propre source.
    const current = document.querySelector('button[aria-haspopup="menu"] [data-provider-id]');
    const selected = current
      ? agentFor(current.getAttribute('data-provider-id'), current.getAttribute('data-model-id'))
      : null;
    document.querySelectorAll(ASSISTANT).forEach((el) => {
      const provider = el.getAttribute('data-chat-source-provider');
      const model = provider ? el.getAttribute('data-chat-source-model') || '' : current?.getAttribute('data-model-id');
      const agent = provider ? agentFor(provider, model) : selected;
      if (agent) tag(el, lead(agent, provider, model));
    });
    document.querySelectorAll('[data-tool="subagent_claude_code"]').forEach((el) => tag(el, AGENTS.claude));
    document.querySelectorAll('[data-tool="subagent_codex"]').forEach((el) => tag(el, AGENTS.codex));
    // Ligne « Terminé en … » de chaque tour : qui a été appelé dans ce tour, même replié.
    document.querySelectorAll('[data-chat-flow-kind="turn-process"]').forEach((node) => {
      const turn = node.getAttribute('data-chat-turn');
      const summary = node.querySelector('[data-turn-process]');
      if (!turn || !summary) return;
      const scope = `[data-chat-turn="${turn}"] `;
      const claude = document.querySelector(scope + '[data-tool="subagent_claude_code"]');
      const codex = document.querySelector(scope + '[data-tool="subagent_codex"]');
      if (claude && codex) tag(summary, { label: 'Claude + Codex', color: AGENTS.claude.color });
      else if (claude) tag(summary, AGENTS.claude);
      else if (codex) tag(summary, AGENTS.codex);
    });
  };

  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; refresh(); });
  };

  const start = () => {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
    new MutationObserver(schedule).observe(document.body, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-provider-id', 'data-model-id', 'data-tool', 'data-chat-source-provider'],
    });
    refresh();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();

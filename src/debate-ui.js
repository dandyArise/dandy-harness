// Interface du mode Débat et du mode groupe (plugin moteur dandy-debate), sans commandes à taper.
// - Au-dessus du champ de saisie : « Débattre » envoie le texte saisi comme sujet de débat,
//   l'interrupteur « Tous » fait répondre Claude après le lead à chaque message.
// - Sous la spécification du PO : Valider, Relancer, Stop.
// - Les consignes internes du débat ([Débat · …], [Groupe · …]) sont repliées en une ligne.
// Les commandes /debat et /groupe restent utilisables en secours.
(() => {
  const css = `
    .dh-debate-bar { display: flex; gap: 6px; align-items: center; margin: 0 0 6px 4px; }
    .dh-debate-bar button, .dh-spec-actions button {
      font: 500 12px/20px system-ui, sans-serif; padding: 2px 10px; border-radius: 999px;
      border: 1px solid color-mix(in srgb, currentColor 25%, transparent);
      background: transparent; color: inherit; cursor: pointer; opacity: .85;
    }
    .dh-debate-bar button:hover, .dh-spec-actions button:hover { opacity: 1; }
    .dh-debate-bar button[aria-pressed="true"] {
      color: #e8875b; border-color: #e8875b;
      background: color-mix(in srgb, #e8875b 14%, transparent);
    }
    .dh-debate-bar .dh-strategy { font: 12px system-ui, sans-serif; color: inherit; background: transparent; padding: 3px 7px; border-radius: 999px; }
    .dh-debate-bar .dh-strategy-wrap { display: inline-flex; align-items: center; gap: 4px; font: 12px system-ui, sans-serif; opacity: .85; }
    .dh-debate-bar .dh-strategy-label { opacity: .7; }
    .dh-debate-bar .dh-all[aria-disabled="true"] { opacity: .42; cursor: not-allowed; }
    .dh-debate-bar .dh-hint { font: 12px system-ui, sans-serif; opacity: .55; }
    .dh-debate-bar .dh-usage { margin-left: auto; font: 11px system-ui, sans-serif; opacity: .6; }
    .dh-usage b { font-weight: 600; }
    .dh-retry {
      display: inline-flex; align-items: center; justify-content: center; vertical-align: middle;
      margin: 0 8px 0 6px; width: 22px; height: 22px; padding: 0; border-radius: 999px;
      font: 600 13px/1 system-ui, sans-serif;
      border: 1px solid color-mix(in srgb, currentColor 30%, transparent); background: transparent;
      color: inherit; cursor: pointer; opacity: .8;
    }
    .dh-retry:hover { opacity: 1; }
    .dh-spec-actions { display: flex; gap: 6px; margin: 8px 0 4px; }
    .dh-spec-actions button.dh-primary { color: #34d399; border-color: #34d399; }
    [data-dh-internal] > * { display: none !important; }
    [data-dh-marker] { display: none !important; }
    /* Discussion de groupe : les badges d'agent suffisent, pas de séparateur « Groupe · … ». */
    [data-dh-internal^="Groupe"] { display: none !important; }
    [data-dh-internal]::before {
      content: attr(data-dh-internal); display: block; width: 100%; text-align: center;
      font: 500 11px/18px system-ui, sans-serif; letter-spacing: .03em; opacity: .5;
      padding: 2px 0; border-top: 1px dashed color-mix(in srgb, currentColor 25%, transparent);
    }
  `;

  const INTERNAL = /^\s*\[(Débat|Groupe) · ([^\]]+)\]/;
  let groupOn = false; // état réel, lu sur la passerelle

  const composer = () => document.querySelector('[data-composer-input="true"]');
  const sendButton = () => document.querySelector('button[aria-label="Envoyer le message"]');

  /** Remplace le contenu du champ de saisie (éditeur Lexical) par `text`. */
  const setComposer = (text) => {
    const input = composer();
    if (!input) return false;
    input.focus();
    document.execCommand('selectAll');
    document.execCommand('delete');
    if (text) document.execCommand('insertText', false, text);
    return true;
  };

  /** Envoie `text` comme si l'utilisateur l'avait tapé puis validé. */
  const submit = (text) => {
    if (!setComposer(text)) return;
    // Laisse l'éditeur publier son état avant de cliquer sur Envoyer.
    setTimeout(() => sendButton()?.click(), 60);
  };

  const button = (label, onClick, extra = {}) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    Object.assign(b, extra);
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(b); });
    return b;
  };

  const ensureBar = () => {
    const card = document.querySelector('[data-composer-card="true"]');
    if (!card) return;
    const host = card.parentElement;
    let bar = host.querySelector(':scope > .dh-debate-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'dh-debate-bar';
      const debate = button('Débattre', () => {
        const text = (composer()?.innerText || '').trim();
        if (!text) {
          composer()?.focus();
          hint.textContent = 'Écris le besoin, puis clique sur Débattre';
          return;
        }
        hint.textContent = '';
        debate.setAttribute('aria-pressed', 'true');
        submit(`/debat ${text}`);
      }, { title: 'Le PO et Claude débattent du texte saisi (3 tours max), puis le PO rédige la spec' });
      const all = button('Tous', (b) => {
        if (b.getAttribute('aria-disabled') === 'true') return;
        const on = b.getAttribute('aria-pressed') !== 'true';
        b.setAttribute('aria-pressed', String(on));
        groupOn = on;
        submit(`/groupe ${on ? 'on' : 'off'}`);
      }, { title: 'Discussion de groupe dans toutes les séances : le lead répond, Claude objecte, le lead conclut par une décision' });
      const strategy = document.createElement('select');
      strategy.className = 'dh-strategy';
      strategy.setAttribute('aria-label', 'Stratégie');
      strategy.title = 'Une stratégie non Solo remplace la discussion Tous pour ce tour';
      for (const [value, label, title] of [
        ['solo', 'Solo · 1 appel', 'Réponse directe du modèle de séance'],
        ['loop', 'Loop · 2 appels', 'Réponse puis relecture et correction'],
        ['swarm', 'Swarm · 4 appels', 'Trois réponses puis synthèse'],
        ['vote', 'Vote · 3 appels', 'Trois réponses, majorité déterministe'],
        ['verifier', 'Vérifier · 2 ou 3 appels', 'Contrôle puis correction si nécessaire'],
      ]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        option.title = title;
        strategy.appendChild(option);
      }
      strategy.addEventListener('change', () => submit(`/strategie ${strategy.value}`));
      debate.className = 'dh-debate';
      all.className = 'dh-all';
      const stop = button('Stop', () => submit('/debat stop'), { title: 'Arrête l’orchestration en cours' });
      stop.className = 'dh-stop';
      const hint = document.createElement('span');
      hint.className = 'dh-hint';
      const usage = document.createElement('span');
      usage.className = 'dh-usage';
      usage.title = 'Jetons consommés depuis le lancement de l’app (entrée + sortie)';
      const strategyWrap = document.createElement('label');
      strategyWrap.className = 'dh-strategy-wrap';
      const strategyLabel = document.createElement('span');
      strategyLabel.className = 'dh-strategy-label';
      strategyLabel.textContent = 'Stratégie';
      strategyWrap.append(strategyLabel, strategy);
      bar.append(debate, all, strategyWrap, stop, hint, usage);
      host.insertBefore(bar, card);
    }
    bar.querySelector('.dh-all')?.setAttribute('aria-pressed', String(groupOn));
    const stop = bar.querySelector('.dh-stop');
    if (stop && !bar.dataset.usageBusy) stop.hidden = !document.querySelector('[data-dh-internal^="Débat"]');
  };

  const refresh = () => {
    let afterSpec = false;
    let afterGroup = false;
    const closings = [];
    document.querySelectorAll('[data-chat-flow-kind]').forEach((node) => {
      const kind = node.getAttribute('data-chat-flow-kind');
      if (kind === 'user') {
        // textContent : le texte reste lisible une fois la bulle repliée (display: none).
        const m = INTERNAL.exec(node.textContent || '');
        if (m) {
          const label = `${m[1]} · ${m[2]}`;
          if (node.getAttribute('data-dh-internal') !== label) node.setAttribute('data-dh-internal', label);
        }
        afterSpec = !!m && /Spécification/.test(m[2]);
        afterGroup = !!m && m[1] === 'Groupe';
        return;
      }
      // Clôture d'une discussion de groupe (rubrique « Décision ») : suite ou conclusion.
      if (afterGroup && kind === 'assistant-step' && node.getAttribute('data-chat-group-part') === 'response'
        && /Décision/.test(node.textContent || '')) closings.push(node);
      if (!afterSpec || kind !== 'assistant-step' || node.getAttribute('data-chat-group-part') !== 'response') return;
      afterSpec = false;
      if (node.querySelector('.dh-spec-actions')) return;
      const actions = document.createElement('div');
      actions.className = 'dh-spec-actions';
      const ok = button('Valider la spec', () => submit('/debat valider'), { title: 'Codex implémente, puis Claude relit' });
      ok.className = 'dh-primary';
      const again = button('Relancer le débat', () => {
        setComposer('/debat relancer ');
      }, { title: 'Ajoute une consigne facultative, puis envoie' });
      actions.append(ok, again);
      node.appendChild(actions);
    });
    // Clôture d'une discussion de groupe (rubrique « Décision ») : seule la dernière porte
    // les boutons de suite ou de conclusion.
    const last = closings[closings.length - 1];
    document.querySelectorAll('.dh-group-actions').forEach((el) => { if (el.parentElement !== last) el.remove(); });
    if (last && !last.querySelector('.dh-group-actions')) {
      const actions = document.createElement('div');
      actions.className = 'dh-spec-actions dh-group-actions';
      actions.append(
        button('Continuer', () => submit('/groupe continuer'), { title: 'Un tour de discussion de plus' }),
        button('Prompt de dev (Claude)', () => submit('/groupe clore claude dev'), { title: 'Claude rédige le prompt de développement pour Codex' }),
        button('Avis final (Claude)', () => submit('/groupe clore claude avis'), { title: 'Claude donne l’avis final' }),
        button('Prompt de dev (Codex)', () => submit('/groupe clore codex dev'), { title: 'Codex rédige le prompt de dev (selon son quota)' }),
        button('Avis final (Codex)', () => submit('/groupe clore codex avis'), { title: 'Codex donne l’avis final (selon son quota)' }),
      );
      last.appendChild(actions);
    }
    // Ligne « ACCORD » : marqueur technique de fin d'échange, inutile à l'écran.
    document.querySelectorAll('[data-chat-group-part="response"] p:not([data-dh-marker])').forEach((p) => {
      if (/^\s*ACCORD\s*$/.test(p.textContent || '')) p.setAttribute('data-dh-marker', '');
    });
    addRetryArrows();
    ensureBar();
  };

  // Flèche « relancer » sur un tour échoué : renvoie le message de l'humain de ce tour.
  const humanTextBefore = (row) => {
    const turn = row.closest('[data-chat-turn]')?.getAttribute('data-chat-turn');
    const users = [...document.querySelectorAll('[data-chat-flow-kind="user"]')]
      .filter((u) => !u.hasAttribute('data-dh-internal'));
    const own = turn ? users.filter((u) => u.getAttribute('data-chat-turn') === turn).pop() : undefined;
    const before = own ?? users.filter((u) => u.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
    return before?.querySelector('[data-message-bubble]')?.textContent?.trim();
  };

  const addRetryArrows = () => {
    document.querySelectorAll('[role="status"]').forEach((row) => {
      if (row.querySelector('.dh-retry') || !/Ce tour a échoué|Turn failed/.test(row.textContent || '')) return;
      const retry = button('↻', () => {
        const text = humanTextBefore(row);
        if (text) submit(text);
      }, { title: 'Relancer : renvoie ton message de ce tour' });
      retry.className = 'dh-retry';
      // Juste après « Ce tour a échoué », sur la même ligne.
      const title = [...row.querySelectorAll('span')].find((e) => /^(Ce tour a échoué|Turn failed)$/.test(e.textContent.trim()));
      if (title) title.after(retry);
      else row.appendChild(retry);
    });
  };

  // Jetons consommés par Claude et Codex (compteur de la passerelle dandy-debate).
  const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
  const pollUsage = async () => {
    const el = document.querySelector('.dh-debate-bar .dh-usage');
    if (!el) return;
    try {
      const u = await (await fetch('http://127.0.0.1:18701/usage', { cache: 'no-store' })).json();
      groupOn = u.groupOn === true;
      const strategyMenu = document.querySelector('.dh-debate-bar .dh-strategy');
      if (u.strategy && strategyMenu) strategyMenu.value = u.strategy;
      document.querySelector('.dh-debate-bar .dh-all')?.setAttribute('aria-pressed', String(groupOn));
      const all = document.querySelector('.dh-debate-bar .dh-all');
      if (all) {
        all.setAttribute('aria-disabled', String(u.groupSuppressed === true));
        all.title = u.groupSuppressed === true ? 'Inactif pour ce tour : une stratégie non Solo remplace la discussion Tous' : 'Discussion de groupe dans toutes les séances';
      }
      // « Débattre » en couleur tant qu'un débat (ou son implémentation) est en cours.
      document.querySelector('.dh-debate-bar .dh-debate')?.setAttribute('aria-pressed', String(u.debating === true));
      const busy = u.debating === true || u.strategyRunning === true || u.taskRunning === true || u.groupRunning === true;
      const bar = document.querySelector('.dh-debate-bar');
      if (bar) bar.dataset.usageBusy = String(busy);
      const stop = document.querySelector('.dh-debate-bar .dh-stop');
      if (stop) stop.hidden = !busy;
      const hint = document.querySelector('.dh-debate-bar .dh-hint');
      if (hint && u.strategyRunning) { hint.textContent = `⏳ ${u.strategyStep || 'Stratégie en cours'}`; hint.dataset.strategy = '1'; } else if (hint?.dataset.strategy) { hint.textContent = ''; delete hint.dataset.strategy; }
      const part = (name, color, x) => `<b style="color:${color}">${name}</b> ${fmt(x.input + x.output)}`;
      // LLM local : nom de la famille du modèle réellement utilisé (« Qwen », « Gemma »…),
      // ou « Local » tant qu'aucune réponse n'a été comptée.
      const local = u.local || { input: 0, output: 0, model: '' };
      const fam = String(local.model || '').split('/').pop().split(/[-_:\s.]/)[0].replace(/[^\p{L}\p{N}]/gu, '').replace(/\d+$/, '');
      const localName = fam ? fam[0].toUpperCase() + fam.slice(1) : 'Local';
      el.innerHTML = `${part(localName, '#a78bfa', local)} · ${part('Claude', '#e8875b', u.claude)} · ${part('Codex', '#34d399', u.codex)}`;
    } catch {
      el.textContent = '';
    }
  };

  const start = () => {
    setInterval(pollUsage, 5000);
    setTimeout(pollUsage, 1500);
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; refresh(); });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    refresh();
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();

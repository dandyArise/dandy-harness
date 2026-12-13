# Mode Débat (plugin moteur `dandy-debate`)

Le modèle choisi dans la séance (par exemple Qwen via LM Studio) et Claude Code débattent
à tour de rôle, en messages séparés portant le badge de leur auteur. Aucun rôle n'est attribué
automatiquement : si tu veux des rôles, précise-les dans ta demande ; sinon, les modèles restent neutres.

Dans l'app, tout se fait sans taper de commande (script `src/debate-ui.js`) :

- **Débattre**, au-dessus du champ de saisie, lance un débat sur le texte saisi.
- **Tous** (actif par défaut) : le modèle de la séance répond, Codex donne son avis, Claude réagit, le modèle de la séance répond aux remarques, Claude clôt par une décision. Aucun rôle n'est imposé : tu les attribues dans ton message si tu veux. Les réponses restent courtes (quelques phrases). Le dernier agent à parler clôt la discussion ; sous la clôture, des boutons permettent de continuer, ou de faire conclure par Claude ou Codex (prompt de développement ou avis final). En commande : `/groupe continuer`, `/groupe clore claude|codex dev|avis`.
  Sans modèle local : choisis **Claude Code** ou **Codex** dans le sélecteur de modèle. Ce modèle répond, l'autre agent réagit, puis le premier clôt par une décision. Pour une salutation, l'autre agent répond en une phrase. Les résumés faits par LM Studio sont alors simplement omis.
  Si le modèle local échoue (déchargé dans LM Studio, fenêtre de contexte trop petite…), Claude prend le relais pour ce message, la discussion continue avec Codex, et la séance reste sur Claude.
  Sans l'interrupteur, Codex et Claude répondent quand tu t'adresses à tous (« à tous », « @claude », « @codex »).

Une stratégie autre que **Solo** dirige le tour ; le bouton **Tous** reste cliquable et garde son réglage pour les tours Solo. Une demande explicite (« à tous », `@claude`, `@codex`) force une réponse de groupe, même si une stratégie est choisie. Les tours de débat et de Chronologie restent prioritaires.

Les stratégies **Swarm** et **Vote** utilisent les mêmes modèles distincts, sans remplacer un participant manquant par le lead. Chaque modèle doit approuver explicitement la même réponse avec un verdict JSON valide. Toute objection entraîne une correction puis un nouveau cycle ; les erreurs réseau ne valent jamais approbation. Il n'y a pas de plafond de cycles : `/strategie stop` annule la stratégie. Une erreur permanente de configuration (authentification, modèle ou endpoint) arrête la stratégie avec un état « non validé ».

Les appels locaux de stratégie et de résumé utilisent l'API REST native LM Studio : `GET /api/v1/models` pour résoudre un identifiant réel et `POST /api/v1/chat` pour générer. Si l'authentification LM Studio est activée, configure le jeton dans l'environnement du moteur (`DANDY_LMSTUDIO_API_KEY`, `LMSTUDIO_API_KEY` ou `LM_API_TOKEN`) puis redémarre Dandy Harness. `DANDY_SUMMARY_MODEL` choisit le modèle local préféré.
- **Stop** arrête un débat en cours.
- Sous la synthèse, **Valider la synthèse** et **Relancer le débat**.
- Les consignes internes du débat sont repliées en une ligne (« Débat · tour 1/3 · participant 1 »).

Les commandes restent disponibles en secours :

| Commande | Effet |
| --- | --- |
| `/debat <besoin>` | 3 allers-retours au plus (moins si les deux écrivent `ACCORD`), puis le modèle de séance rédige une synthèse neutre. Les rôles éventuels doivent être indiqués par l'humain dans sa demande. |
| `/debat relancer [consigne]` | Relance 3 allers-retours sur la même séance, avec une consigne facultative. |
| `/debat valider` | Codex implémente la synthèse validée, Claude relit, Codex corrige une fois au plus, Claude relit encore. |
| `/debat stop` | Arrête après l'intervention en cours. |
| `/groupe on` · `/groupe off` | Active ou coupe le mode groupe. |

Claude et Codex passent par une passerelle locale compatible OpenAI (`gateway.js`,
`127.0.0.1:18701`, port modifiable par `DANDY_DEBATE_PORT`) qui appelle `claude -p` et
`codex exec`. Les réponses portent donc la source `claude-cli/claude` ou `codex-cli/codex`.
Codex tourne en `read-only`, sauf pendant `/debat valider` où il passe en `workspace-write`. En débat (avis, spec), Codex garde ses outils de lecture mais tourne lui aussi avec le `CODEX_HOME` dédié, sans `~/.codex/AGENTS.md` ni skills utilisateur ; l'implémentation (`/debat valider`) et le Mode Claudex gardent la config complète.
Le modèle Codex se règle avec `DANDY_CODEX_MODEL` (défaut `gpt-6-luna`), l'effort avec `DANDY_CODEX_EFFORT` (défaut `low`). En discussion, Codex tourne hors du dossier de projet, comme Claude.

## Économie de jetons

LM Studio n'a pas de limite, Claude et Codex en ont. La passerelle construit un prompt différent
selon le mode :

- aucune consigne système ou développeur du moteur (date, dossier, liste d'outils…) ;
- en débat ou revue, les trois derniers messages (jusqu'à 6 000 caractères chacun) et un résumé
  des messages plus anciens, produit par le modèle local configuré dans LM Studio (Qwen par défaut) ;
- en discussion, la demande actuelle, la dernière réponse de chaque autre agent du tour et un
  historique borné ; aucun résumé local n'est utilisé dans ce mode ;
- `claude -p` avec un prompt système court, sans MCP, sans skills et sans outils
  (lecture du code seulement pendant un débat, `git diff` pendant une revue).

Mesuré : environ 42 500 jetons d'entrée par réponse de Claude avant, environ 1 500 après.
En discussion de groupe, les réponses arrivent l'une après l'autre dans le même fil. Chaque agent appelé reçoit la demande humaine actuelle et la dernière réponse de chaque autre agent ayant déjà parlé pendant ce tour, limitées chacune à 6 000 caractères.

Ces plafonds s'appliquent aux blocs de contexte, pas à la taille totale du prompt. Les consignes internes du groupe répètent aussi la question humaine sans appliquer ce plafond à cette copie.

Le prompt reprend aussi jusqu'à **six messages antérieurs individuels**, avant la demande humaine actuelle. Les deux demandes humaines précédentes les plus récentes peuvent atteindre 6 000 caractères chacune. Les autres messages antérieurs sont ramenés à un extrait de 300 caractères. Ce plafond compte des messages, pas des paires question-réponse. Les consignes internes du plugin et les messages d'outils ne font pas partie de ces extraits.

Quand Claude ou Codex répond directement à l'humain, le prompt contient sa demande actuelle et les mêmes extraits bornés du fil. Les anciens messages d'assistant sont alors présentés comme des messages d'agent, sans attribution précise.

En débat ou revue, le modèle local résume jusqu'à 60 000 caractères de messages anciens en 120 mots au plus. Si ce résumé échoue, les messages anciens ne sont pas transmis. Les trois derniers messages restent ajoutés au prompt, jusqu'à 6 000 caractères chacun.

`codex exec` en discussion tourne avec une consigne courte, sans outils ni contexte injecté (skills, MCP/apps, environnement, permissions), et avec un `CODEX_HOME` dédié (`~/.dandy-harness/codex-home`) qui évite `~/.codex/AGENTS.md` ; seul `auth.json` y est recopié, et rapporté si Codex renouvelle le jeton. Mesuré pour une salutation : Codex ≈20K → ≈2,1K jetons d'entrée, Claude ≈1,2K (dont ≈0,9K fixes de `claude -p`).
Le compteur « Claude · Codex » à droite des boutons totalise les jetons depuis le lancement.

## Installation dans le profil `data/profiles/web`

1. Lien vers le plugin :

   ```powershell
   New-Item -ItemType Junction -Path data\profiles\web\node_modules\dandy-debate -Target engine-plugins\dandy-debate
   ```

2. Dans `cordis.patch.yml`, sous `llm-pi-ai` → `config.providers` :

   ```yaml
   claude-cli:
     displayName: Claude Code
     api: openai-completions
     baseURL: http://127.0.0.1:18701/v1
     apiKeyEnv: LM_API_TOKEN   # ignorée par la passerelle, mais le moteur exige une clé nommée
     streamIdleTimeoutMs: 3600000
     models:
       - id: claude
         name: Claude
   codex-cli:
     displayName: Codex
     api: openai-completions
     baseURL: http://127.0.0.1:18701/v1
     apiKeyEnv: LM_API_TOKEN
     streamIdleTimeoutMs: 3600000
     models:
       - id: codex
         name: Codex (développeur)
   dandy-strategy:
     displayName: Dandy Harness · Stratégie
     api: openai-completions
     baseURL: http://127.0.0.1:18701/v1
     apiKeyEnv: LM_API_TOKEN
     streamIdleTimeoutMs: 3600000
     models:
       - id: strategie
         name: Stratégie
   ```

   Puis en fin de fichier :

   ```yaml
   - insert:
       - id: dandy-debate
         name: dandy-debate
   ```

3. Si le moteur signale `Cannot find package '@deepseek-ai/dsh-timeout'`, ajouter le lien
   manquant vers le paquet du moteur :

   ```powershell
   New-Item -ItemType Junction -Path data\profiles\web\node_modules\@deepseek-ai\dsh-timeout -Target $env:DANDY_HARNESS_SOURCE\packages\util\timeout
   ```

4. Relancer Dandy Harness. `GET http://127.0.0.1:18701/v1/models` doit lister `claude`, `codex` et `strategie`.

## Mode Discussion (profil, recommandé par défaut)

En discussion, le modèle de la séance n'a besoin ni d'AGENTS.md, ni des skills, ni des outils : avec eux,
un simple « hello » coûtait 12 000 à 15 000 jetons ; sans, environ 2 000. Dans
`cordis.patch.yml`, mettre `default: discussion` et `selectedDefault: discussion` sous
`agent-preset-registry`, puis ajouter :

```yaml
- insert:
    - id: preset-discussion
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: discussion
        name: Mode Discussion
        description: Discussion d'équipe légère (sans AGENTS.md, skills ni outils).
        order: 0.5
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: >-
                Tu discutes avec l'humain, Claude et Codex. Aucun rôle n'est imposé :
                l'humain en attribue s'il le souhaite, et tu tiens alors le tien. Réponds en
                français, en quelques phrases ; développe seulement si c'est vraiment utile.
                Tu n'as pas d'outils dans ce mode : raisonne et argumente.
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
```

Pour coder, choisir Mode standard ou Mode Claudex dans le sélecteur de mode.

## Chronologie (arbre de tâches)

`claude -p` et `codex exec` n'ont pas les outils du moteur. Quand Claude ou Codex répond directement à l'humain en discussion, la passerelle leur décrit seulement `timeline_tree` et `timeline_tasks` (≈200 jetons) : pour un travail en plusieurs étapes, ils écrivent des lignes `TOOL …` que la passerelle transforme en appels d'outils, exécutés par le moteur.

**Enchaînement automatique.** Une fois l'arbre créé, la passerelle fait réaliser les tâches une par une, dans le même tour. En mode « Tous », Claude et Codex se partagent l'arbre, une tâche sur deux (le modèle de la séance prend la première) ; sinon le modèle de la séance fait tout : elle passe la tâche en « active » (sans jeton), envoie au CLI la demande de l'humain, l'arbre et les deux derniers résultats, puis passe la tâche en « done » avec une note et le détail. Le panneau Chronologie suit à chaque étape. L'enchaînement s'arrête quand :

Chaque tâche reçoit les résultats des tâches déjà faites dans la séance (8 au plus, tous arbres confondus) : un arbre de synthèse dispose des livrables du précédent. Une tâche qui produit un fichier (`.md`, export PDF, « workspace »…) revient à Codex, qui l'écrit dans le dossier de la séance avec le droit d'écriture (≈30K jetons, contre ≈2K pour une tâche sans fichier). Sous Windows, la passerelle réactive le bac à sable `elevated` de `~/.codex/config.toml`, sinon Codex refuse toute écriture (« blocked by policy ») ; cela vaut aussi pour `/debat valider`.

- l'arbre est terminé ;
- une tâche attend l'humain (le modèle répond `BESOIN HUMAIN : …`, la tâche passe en « blocked ») ;
- une limite est atteinte : `DANDY_AUTO_MAX_TASKS` (8 tâches par tour) ou `DANDY_AUTO_TOKEN_BUDGET` (60 000 jetons) ;
- l'humain clique sur Stop dans l'app (le CLI en cours est tué) ou tape `/debat stop` (arrêt après la tâche en cours).

« Demander la reprise » dans la Chronologie, ou « Continuer » quand un arbre a des tâches ouvertes, relance l'enchaînement ; « Suspendre » met en pause les tâches actives. `DANDY_AUTO_CONTINUE=0` désactive l'enchaînement ; `DANDY_AUTO_WORDS` règle la longueur de chaque résultat (250 mots). Après un tour qui a planifié ou enchaîné des tâches, la discussion de groupe ne se relance pas.

La passerelle ne renvoie jamais une réponse vide (sinon le moteur échoue avec `EMPTY_RESPONSE`). Dans l'historique des discussions, les deux derniers messages de l'humain restent entiers ; seules les réponses des agents sont réduites à un extrait.

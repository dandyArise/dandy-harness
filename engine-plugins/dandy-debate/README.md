# Mode Débat (plugin moteur `dandy-debate`)

Le PO (le modèle choisi dans la séance, par exemple Qwen via LM Studio) et l'architecte
(Claude Code) parlent chacun leur tour, en messages séparés portant le badge de leur auteur.

Dans l'app, tout se fait sans taper de commande (script `src/debate-ui.js`) :

- **Débattre**, au-dessus du champ de saisie, lance un débat sur le texte saisi.
- **Tous** (actif par défaut) : le lead répond, Claude objecte, le lead conclut par une décision.
  Sans l'interrupteur, Claude répond quand tu t'adresses à tous (« à tous », « @claude »).
- **Stop** arrête un débat en cours.
- Sous la spec du PO, **Valider la spec** et **Relancer le débat**.
- Les consignes internes du débat sont repliées en une ligne (« Débat · tour 1/3 · PO »).

Les commandes restent disponibles en secours :

| Commande | Effet |
| --- | --- |
| `/debat <besoin>` | 3 allers-retours au plus (moins si les deux écrivent `ACCORD`), puis le PO rédige la spec. |
| `/debat relancer [consigne]` | Relance 3 allers-retours sur la même séance, avec une consigne facultative. |
| `/debat valider` | Codex implémente la spec, Claude relit, Codex corrige une fois au plus, Claude relit encore. |
| `/debat stop` | Arrête après l'intervention en cours. |
| `/groupe on` · `/groupe off` | Active ou coupe le mode groupe. |

Claude et Codex passent par une passerelle locale compatible OpenAI (`gateway.js`,
`127.0.0.1:18701`, port modifiable par `DANDY_DEBATE_PORT`) qui appelle `claude -p` et
`codex exec`. Les réponses portent donc la source `claude-cli/claude` ou `codex-cli/codex`.
Codex tourne en `read-only`, sauf pendant `/debat valider` où il passe en `workspace-write`.
Le modèle Codex se règle avec `DANDY_CODEX_MODEL` (défaut `gpt-6.1-terra`).

## Économie de jetons

LM Studio n'a pas de limite, Claude et Codex en ont. La passerelle n'envoie donc à Claude et
à Codex que le strict minimum :

- aucune consigne système du moteur (date, dossier, liste d'outils…) ;
- la consigne, les 3 derniers messages, et un résumé du reste du fil rédigé par Qwen ;
- `claude -p` avec un prompt système court, sans MCP, sans skills et sans outils
  (lecture du code seulement pendant un débat, `git diff` pendant une revue).

Mesuré : environ 42 500 jetons d'entrée par réponse de Claude avant, environ 1 500 après.
En mode groupe, Claude n'est pas appelé pour une salutation, et le lead répond à une
salutation avec un raisonnement réduit (`DANDY_QUICK_EFFORT`, `low` par défaut).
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
         name: Claude (architecte)
   codex-cli:
     displayName: Codex
     api: openai-completions
     baseURL: http://127.0.0.1:18701/v1
     apiKeyEnv: LM_API_TOKEN
     streamIdleTimeoutMs: 3600000
     models:
       - id: codex
         name: Codex (développeur)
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

4. Relancer Dandy Harness. `GET http://127.0.0.1:18701/v1/models` doit lister `claude` et `codex`.

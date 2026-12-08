# dandy-bus : bus MCP partagé (étape 1)

Prototype de validation du harness multi-IA : un serveur MCP minimal qui sert de fil de
discussion commun entre ChatGPT (PO), Claude Code (architecte / reviewer) et Codex
(développeur). Crate autonome, indépendante de l'application Tauri du dossier parent.

- Rust, [rmcp](https://crates.io/crates/rmcp) 3.12.1 (SDK officiel), transport Streamable HTTP
- SQLite en mode WAL (`data/bus.sqlite`)
- Deux outils : `post_message` (thread, author, to?, content) et `read_messages` (thread, after_id?, limit?)
- Rôles conventionnels : `po`, `architect`, `dev`, `human`
- Jeton secret obligatoire dès qu'il est défini (créé par `start-bus.ps1` dans `data/token`) :
  en-tête `Authorization: Bearer <jeton>` ou URL `/mcp/<jeton>` pour les clients sans en-têtes
- Contrôle de l'en-tête `Host` (anti DNS rebinding) conservé, y compris derrière le tunnel

## Lancer

```powershell
.\scripts\start-bus.ps1
```

Le serveur écoute sur `http://127.0.0.1:8787/mcp`. `dandy-bus dump <fil>` affiche un fil
en JSON directement depuis SQLite.

## Test Claude → Codex

```powershell
.\scripts\test-roundtrip.ps1 -CodexModel gpt-6.1-terra
```

`claude -p` publie un code aléatoire, `codex exec` le relit et répond, puis le fil est
vérifié dans SQLite. Le serveur MCP est passé aux deux CLI pour cet appel uniquement
(`--mcp-config` et `-c mcp_servers...`), sans toucher à leur configuration globale.

Pour l'enregistrer durablement (facultatif) :

```powershell
$t = (Get-Content .\data\token -Raw).Trim()
claude mcp add --transport http --scope user dandy-bus http://127.0.0.1:8787/mcp --header "Authorization: Bearer $t"
codex mcp add dandy-bus --url http://127.0.0.1:8787/mcp --bearer-token-env-var DANDY_BUS_TOKEN
```

(pour Codex, définir `DANDY_BUS_TOKEN` dans l'environnement utilisateur.)

## Test décisif : ChatGPT peut-il écrire ?

1. `winget install --id Cloudflare.cloudflared` (une fois)
2. Bus lancé, puis dans un second terminal : `.\scripts\start-tunnel.ps1`
3. Copier l'URL secrète affichée (`https://….trycloudflare.com/mcp/<jeton>`)
4. ChatGPT > Paramètres > Applications et connecteurs > Paramètres avancés > activer le
   mode développeur, puis créer un connecteur avec cette URL, authentification « aucune »
5. Dans une conversation avec le connecteur activé :
   « Lis le fil `chatgpt-test` avec read_messages et réponds comme demandé avec post_message. »
6. Vérifier : `.\target\release\dandy-bus.exe dump chatgpt-test` (avec `DANDY_BUS_DB=data\bus.sqlite`)
   doit montrer un message `author=po` contenant BANANE.

`read_messages` est annoté en lecture seule ; `post_message` est une action d'écriture,
ChatGPT demandera donc une confirmation à chaque appel.

**Plan B si l'écriture est refusée** : ChatGPT se contente de lire via MCP, et sa réponse
est collée dans une page locale qui appelle `post_message` à sa place.

L'URL du tunnel rapide change à chaque lancement : mettre à jour le connecteur, ou passer
à un tunnel nommé Cloudflare / un domaine ngrok fixe si le test est concluant.

## Rôle PO tenu par un modèle local (LM Studio)

```powershell
python scripts/lmstudio_po.py "Lis le fil demo et réponds à l'architecte" --role po
```

Le pont lit les outils du bus (tools/list), les donne au modèle chargé dans LM Studio
via l'API compatible OpenAI (`/v1/chat/completions`), exécute chaque appel d'outil sur le
bus puis renvoie le résultat au modèle. Aucun quota ni tunnel.

L'intégration MCP native de LM Studio (`integrations` de `/api/v1/chat`) refuse les
serveurs à adresse locale (« We only allow public addresses for dynamic remote MCP
connections »), d'où ce pont. Testé le 2026-12-08 avec `qwen/qwen4-35b-a3b` : lecture
du fil `chatgpt-test` puis réponse `author=po` correcte, 2 appels d'outils, 10 s.

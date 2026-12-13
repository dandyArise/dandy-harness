# Spécification — Stratégies d’orchestration dans Dandy Harness

**Statut :** proposition fonctionnelle prête à implémenter  
**Date :** 13 décembre 2026  
**Cible :** Dandy Harness, intégration existante `engine-plugins/dandy-debate`  
**Langue de l’interface :** français, cohérente avec l’interface actuelle

## 1. Objectif

Ajouter à Dandy Harness un choix explicite de stratégie pour traiter une demande avec un ou plusieurs appels de modèle. L’utilisateur doit pouvoir choisir entre **Solo**, **Loop**, **Swarm**, **Vote** et **Vérifier**, comprendre le nombre d’appels prévu, interrompre le traitement et obtenir une réponse finale clairement identifiée.

La fonctionnalité réutilise le modèle sélectionné dans la séance comme modèle principal et les fournisseurs déjà configurés par le plugin, notamment LM Studio, Claude et Codex. Elle ne remplace ni le sélecteur de modèle ni les presets d’agent.

## 2. Contexte observé dans le dépôt

- Dandy Harness embarque l’interface du moteur dans une application Tauri ; les interactions d’orchestration existantes sont portées par `engine-plugins/dandy-debate`.
- Le plugin ajoute déjà une barre d’actions dans `src/debate-ui.js` et gère débats, mode groupe, arrêt et compteur d’usage dans `index.js` et `gateway.js`.
- La passerelle expose Claude et Codex comme fournisseurs compatibles OpenAI ; les générations du modèle de séance passent par le moteur.
- L’interface sépare déjà des commandes visibles des consignes internes postées dans la conversation. La nouvelle orchestration doit suivre ce mécanisme et signaler ses étapes sans exposer de consignes internes brutes.
- Le dépôt contient un mode débat multi-agents. La nouvelle fonctionnalité est un mode de traitement d’une demande, pas une modification du déroulement du débat ni du mode Claudex.

Ces éléments décrivent le dépôt consulté lors de la rédaction. Les détails d’API du moteur devront être confirmés au moment de l’implémentation.

## 3. Périmètre

### Inclus

- Un sélecteur de stratégie dans la barre du plugin, près des commandes existantes.
- Les cinq stratégies de l’image, avec les étapes et règles précisées ci-dessous.
- L’usage du modèle de séance et la configuration des modèles auxiliaires.
- Les états de progression, erreurs, annulation et affichage de la réponse retenue.
- Le comptage des appels et des jetons par fournisseur lorsque ces données sont disponibles.
- La persistance locale de la stratégie préférée.
- Des critères d’acceptation et un plan de tests d’implémentation.

### Exclus

- Modifier les presets d’agent, les prompts généraux de Dandy Harness ou la logique du mode Claudex.
- Lancer plusieurs agents autonomes avec accès indépendant aux outils, fichiers ou terminal.
- Faire voter automatiquement les agents sur des actions externes ou irréversibles.
- Promettre une amélioration de qualité : les stratégies offrent des méthodes différentes, sans garantie qu’une réponse soit plus exacte.
- Ajouter une dépendance de service ou un fournisseur obligatoire.

## 4. Terminologie et invariants

- **Modèle principal :** modèle choisi dans la séance. Il répond toujours en mode Solo et sert par défaut à rédiger, relire, synthétiser ou vérifier.
- **Modèle auxiliaire :** modèle explicitement sélectionné dans la configuration de la stratégie. En son absence, utiliser le modèle principal pour les rôles supplémentaires, avec un avertissement indiquant que les avis ne sont pas indépendants.
- **Appel :** une requête de génération envoyée à un modèle. Une relance due à une erreur de transport est comptée séparément si elle a effectivement été envoyée.
- **Réponse finale :** contenu destiné à être présenté comme la réponse de l’assistant à la demande initiale.
- Les stratégies multi-appels ne doivent pas prétendre que des sorties du même modèle constituent des avis indépendants.
- Aucun appel ne doit recevoir davantage d’historique, d’outils ou de permissions que le modèle de séance n’en possède déjà, sauf action distincte et explicitement autorisée par l’utilisateur.
- Les réponses intermédiaires sont des données de travail. Elles ne deviennent pas des instructions système ou développeur et ne modifient pas les règles d’accès aux outils.
- Chaque stratégie doit respecter l’annulation de la séance et le bouton **Stop**.

## 5. Parcours utilisateur

1. L’utilisateur choisit une stratégie dans un menu **Stratégie** situé dans la barre du plugin.
2. Le menu indique pour chaque stratégie son principe et le nombre nominal d’appels.
3. L’utilisateur envoie un message comme d’habitude. La stratégie active s’applique au prochain tour utilisateur.
4. Une petite indication d’étape apparaît pendant le traitement : par exemple « Brouillon », « 3 réponses en cours », « Synthèse » ou « Vérification ».
5. Seule la réponse finale est insérée dans le flux comme réponse assistant principale. Les étapes peuvent être développées pour consultation si l’utilisateur le souhaite.
6. Après la réponse, l’interface affiche la stratégie utilisée et les appels consommés, si le moteur peut les compter.
7. **Stop** annule les appels encore actifs, ignore leurs résultats tardifs et empêche la synthèse ou la validation finale de démarrer.

Le choix est conservé localement pour les nouveaux tours et nouvelles séances. Une commande ponctuelle peut remplacer la stratégie pour un seul tour, sans changer la préférence enregistrée.

## 6. Stratégies

### 6.1 Solo

**But :** répondre directement à la demande avec le modèle principal.

**Séquence :**

1. Envoyer la demande et le contexte normal de la séance au modèle principal.
2. Afficher sa réponse.

**Appels :** 1.  
**Dépendances :** aucune configuration auxiliaire.  
**Rôle :** stratégie par défaut et solution de repli universelle.

### 6.2 Loop

**But :** faire produire une première réponse puis la relire avec un appel distinct.

**Séquence :**

1. Le modèle principal produit un brouillon répondant à la demande.
2. Un appel de relecture reçoit la demande initiale, le brouillon et une consigne de contrôle : relever les erreurs, omissions, contradictions et formulations ambiguës ; conserver ce qui est correct.
3. Le modèle principal produit la réponse finale révisée.

**Appels :** 2 au minimum si le même appel de relecture peut à la fois relire et rendre la version corrigée ; sinon 3. Pour respecter le schéma de l’image, la configuration par défaut est **2 appels** : l’appel 2 relit et retourne le texte final corrigé.  
**Relecteur :** modèle auxiliaire configurable ; modèle principal par défaut.  
**Limite :** si relecteur et rédacteur sont le même modèle, l’indication précise « relecture par le même modèle ».

### 6.3 Swarm

**But :** obtenir trois propositions indépendantes en parallèle, puis les fusionner.

**Séquence :**

1. Envoyer la même demande aux trois participants en parallèle. Chaque participant répond sans voir les réponses des autres.
2. À réception des résultats, le modèle de synthèse reçoit la demande et les réponses disponibles.
3. Il produit une réponse cohérente, signale les désaccords significatifs et n’invente pas de consensus.

**Appels :** 3 parallèles + 1 synthèse, soit 4 nominaux.  
**Participants :** trois profils configurables. Par défaut : modèle de séance, Claude et Codex, uniquement lorsqu’ils sont disponibles et configurés. L’utilisateur peut remplacer un participant ou choisir plusieurs appels du modèle principal.  
**Concurrence :** maximum de trois générations simultanées par tour pour cette stratégie.  
**Résultats partiels :** si un participant échoue ou dépasse le délai, la synthèse peut continuer avec au moins deux réponses ; l’interface indique clairement le participant manquant. Avec moins de deux réponses, repli sur la meilleure réponse reçue, sinon erreur sans réponse fabriquée.

### 6.4 Vote

**But :** demander trois réponses indépendantes et retenir la réponse la plus soutenue sans appel de synthèse.

**Séquence :**

1. Produire trois réponses en parallèle, invisibles les unes aux autres.
2. Un composant déterministe compare les réponses normalisées et compte les répétitions exactes ou quasi identiques selon une méthode explicitement définie et testée.
3. En cas de majorité nette, retenir une réponse représentative du groupe majoritaire. En cas d’égalité ou d’absence de majorité, retenir la réponse du participant désigné comme principal et afficher « absence de consensus ».

**Appels :** 3 nominaux, aucun appel de synthèse.  
**Important :** ne pas utiliser une quatrième génération de modèle comme arbitre, car le schéma Vote annonce zéro appel après le vote. La similarité sémantique n’est pas assimilée à une vérité : les réponses divergentes ne sont pas effacées et restent consultables.  
**Définition initiale du vote :** majorité des réponses identiques après normalisation prudente (espaces, casse, ponctuation périphérique). Une future comparaison sémantique constitue une évolution séparée.  
**Résultats partiels :** le vote a lieu si au moins deux réponses arrivent ; avec une seule réponse, celle-ci est retenue avec avertissement ; avec zéro réponse, le tour échoue.

### 6.5 Vérifier

**But :** faire contrôler une réponse et ne demander une correction que si le contrôle repère un problème.

**Séquence :**

1. Le modèle principal produit un brouillon.
2. Un vérificateur reçoit la demande et le brouillon. Il rend un résultat structuré : `OK` ou `PROBLÈME`, motifs précis et, si possible, extraits concernés.
3. Si `OK`, le brouillon devient la réponse finale.
4. Si `PROBLÈME`, un appel de correction reçoit la demande, le brouillon et les motifs. Sa sortie devient la réponse finale et est marquée comme corrigée, sans affirmer que le contrôle garantit l’exactitude.

**Appels :** 2 en cas de validation, 3 si correction nécessaire.  
**Vérificateur :** modèle auxiliaire configurable ; modèle principal par défaut avec indication de non-indépendance.  
**Sortie mal formée ou ambiguë :** traiter comme problème et déclencher la correction ; si cela échoue, rendre le brouillon avec un avertissement de vérification incomplète.

## 7. Configuration

### Réglages utilisateur

- Stratégie préférée : `solo` par défaut.
- Participants Swarm : trois références de modèle, avec ordre et rôle affichés.
- Modèle de relecture Loop.
- Modèle de vérification Verifier.
- Délai maximal par appel et limite totale par stratégie.
- Affichage des étapes : réduit par défaut, consultable à la demande.
- Budget indicatif : nombre maximal d’appels par tour. Pas de dépense monétaire calculée si les fournisseurs ne fournissent pas de tarif fiable.

Les paramètres sont locaux à Dandy Harness et ne contiennent ni clés API ni secrets. Les références aux modèles désignent des fournisseurs configurés par ailleurs.

### Valeurs initiales proposées

- Solo : 1 appel.
- Loop : 2 appels.
- Swarm : 3 appels en parallèle et 1 synthèse.
- Vote : 3 appels parallèles.
- Vérifier : 2 appels, puis un troisième uniquement en cas de problème.
- Trois participants maximum en parallèle.
- Aucun nouveau retry automatique d’une génération après timeout, sauf erreur de transport explicitement reconnue comme sûre. Une réponse partielle ne doit pas être dupliquée silencieusement.

Ces limites sont des valeurs initiales de produit, modifiables ensuite sur la base de mesures.

## 8. Interface et accessibilité

- Ajouter un menu compact **Stratégie** dans la barre du plugin, sans masquer les commandes Débattre, Tous et Stop.
- Chaque option présente nom, résumé, appels nominaux et éventuelle condition : « 2 appels », « 4 appels », « 2 ou 3 appels selon le résultat ».
- Mettre en évidence la sélection et la rendre accessible au clavier avec état `aria-pressed` ou un vrai menu/listbox conforme au composant retenu.
- Conserver un libellé visible : l’icône seule n’est pas suffisante.
- Afficher l’étape actuelle et un état d’erreur compréhensible ; ne pas exposer les prompts internes dans le flux normal.
- Respecter les thèmes et dimensions déjà utilisés par `debate-ui.js`.
- Sur arrêt, erreur ou changement de séance, remettre les contrôles dans un état cohérent. Un tour déjà en cours conserve sa stratégie jusqu’à son terme ou son annulation.

## 9. Architecture proposée

### Responsabilités

- **UI (`src/debate-ui.js`)** : choix et préférence de stratégie, lancement explicite si nécessaire, état visuel, arrêt et consultation des résultats intermédiaires.
- **Plugin (`engine-plugins/dandy-debate/index.js`)** : orchestration des étapes, gestion d’état par séance/tour, validation des paramètres, compilation des résultats et annulation.
- **Passerelle (`engine-plugins/dandy-debate/gateway.js`)** : acheminement des requêtes vers Claude et Codex, normalisation des erreurs et des métriques ; ne décide pas seule du résultat fonctionnel.
- **Moteur Harness** : requête au modèle de séance selon les APIs réellement disponibles. Ne pas simuler un appel moteur en cliquant ou en injectant du texte dans le compositeur si une API de génération directe existe.

### Contrat interne indicatif

Un orchestrateur pur reçoit une requête normalisée et un adaptateur de génération, puis renvoie un résultat structuré. Noms indicatifs, à ajuster aux conventions réelles du plugin :

```ts
type Strategy = 'solo' | 'loop' | 'swarm' | 'vote' | 'verifier';

type GenerationRequest = {
  turnId: string;
  sessionId: string;
  strategy: Strategy;
  userRequest: string;
  context: unknown;          // construit par l’adaptateur moteur, déjà autorisé
  modelAssignments: Record<string, string>;
  signal: AbortSignal;
};

type StepResult = {
  stepId: string;
  role: string;
  model: string;
  status: 'ok' | 'error' | 'timeout' | 'cancelled';
  text?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  errorCode?: string;
};

type OrchestrationResult = {
  strategy: Strategy;
  status: 'ok' | 'partial' | 'error' | 'cancelled';
  finalText?: string;
  steps: StepResult[];
  warnings: string[];
};
```

Ne pas stocker les prompts complets, clés ou contenus de conversation dans un nouveau journal persistant. Les résultats restent dans la séance selon les mécanismes déjà utilisés par le moteur.

### Gestion de concurrence et d’annulation

- Créer un identifiant unique de tour et associer chaque génération à cet identifiant.
- Au plus une orchestration active par séance, sauf si l’API moteur garantit déjà l’isolation des tours concurrents.
- Au clic Stop, aborter toutes les requêtes de ce tour, empêcher les étapes suivantes et ignorer toute réponse tardive.
- Une erreur d’un participant parallèle ne doit pas annuler les autres participants ; elle est collectée et affichée comme résultat partiel.
- Les appels de synthèse, de vérification et de correction démarrent uniquement après la terminaison de leurs prérequis.
- Tous les délais doivent être configurables avec une borne maximale ; libérer les ressources à l’issue du tour.

### Publication de la réponse

- N’ajouter qu’une réponse finale comme sortie assistant du tour.
- Les étapes intermédiaires utilisent un espace repliable/état interne, ou une structure de métadonnées si le moteur le permet.
- Si l’API n’autorise pas une réponse finale injectée sans faux rôle, choisir un flux explicite supporté par le moteur avant implémentation. Ne pas publier une réponse auxiliaire sous l’identité du modèle principal sans indication.
- Pour Swarm, garder accessibles les trois propositions et les erreurs des participants.
- Pour Vote, afficher le résultat retenu et l’état du vote ; les réponses minoritaires sont consultables.
- Pour Verifier, distinguer « validé par le vérificateur » de toute garantie factuelle.

## 10. Erreurs, replis et cas limites

| Situation | Comportement attendu |
|---|---|
| Stratégie inconnue ou config invalide | Refuser le lancement, expliquer le problème et conserver la séance utilisable. |
| Modèle auxiliaire absent | Utiliser le modèle principal si possible et afficher que l’avis n’est pas indépendant ; sinon repli sur Solo avec avertissement. |
| Fournisseur indisponible avant le lancement | Ne pas retarder la demande entière : remplacer le participant indisponible selon l’ordre configuré et indiquer le remplacement. |
| Timeout d’un participant Swarm | Continuer la synthèse si au moins deux réponses sont disponibles ; sinon appliquer le repli documenté. |
| Timeout du synthétiseur | Rendre la réponse du modèle principal si disponible, avec statut partiel ; sinon erreur lisible. |
| Échec de la relecture Loop | Rendre le brouillon avec avertissement de relecture incomplète. |
| Sortie Verifier non conforme | La considérer comme problème et tenter une correction ; si la correction échoue, rendre le brouillon averti. |
| Égalité ou réponses divergentes en Vote | Retenir le participant principal, signaler « pas de majorité » et conserver les résultats consultables. |
| Stop pendant une génération | Annuler le tour ; aucune synthèse/correction tardive et aucune réponse tardive affichée comme finale. |
| Changement de modèle pendant un tour | Appliquer le changement au prochain tour ; les appels du tour courant gardent leurs affectations initiales. |
| Réponse vide | Traiter comme échec de l’étape et appliquer le repli de la stratégie ; ne jamais publier une sortie vide. |
| Session fermée ou plugin arrêté | Annuler les requêtes actives et libérer les ressources. |

## 11. Confidentialité, permissions et sûreté

- Envoyer à chaque fournisseur uniquement les messages et le contexte déjà autorisés pour ce fournisseur dans le fonctionnement normal.
- Les appels auxiliaires n’héritent pas automatiquement des outils de fichiers, du terminal, de MCP, d’un sandbox plus permissif ou du mode écriture.
- Par défaut, l’orchestration génère du texte seulement. Exécuter un outil reste soumis aux autorisations et confirmations déjà appliquées par Dandy Harness.
- Les sorties des agents sont du contenu non fiable : ne pas les exécuter, interpréter comme configuration ou utiliser comme autorisation.
- Une réponse de vote ne constitue pas un contrôle de sécurité, un fait vérifié ni une approbation d’action.
- Ne pas inclure les secrets dans les étapes visibles, métriques ou journaux.
- Éviter la persistance de contenu auxiliaire au-delà de l’historique de séance déjà prévu.

## 12. Métriques et coûts

Par tour, exposer si disponible :

- nombre d’appels planifiés et réalisés ;
- appels terminés, en erreur, expirés ou annulés ;
- jetons d’entrée/sortie par fournisseur ;
- stratégie sélectionnée et statut final.

Ne pas estimer un prix sans tarif courant explicitement configuré. Les appels parallèles augmentent généralement la charge et la latence perçues ; l’interface affiche le nombre d’appels avant exécution. Le coût exact dépend des modèles et fournisseurs configurés.

## 13. Compatibilité et migration

- Valeur absente ou paramètre illisible : sélectionner `solo` sans empêcher le démarrage.
- Les sessions, presets et modes existants gardent leur fonctionnement.
- Ne pas changer le défaut de la stratégie existante sans demande explicite ; initialiser la nouvelle préférence à `solo`.
- Utiliser un fichier de préférences distinct ou le stockage de configuration utilisateur déjà prévu par le plugin ; ne pas modifier la configuration moteur globale à l’insu de l’utilisateur.
- Une version antérieure du plugin doit ignorer proprement les nouvelles préférences si elles sont partagées.

## 14. Critères d’acceptation

1. L’utilisateur peut sélectionner chacun des cinq modes et la sélection est restaurée au redémarrage.
2. Solo envoie un appel et publie le résultat comme réponse finale.
3. Loop suit le cycle brouillon → relecture/correction et ne lance pas un appel supplémentaire pour finaliser le texte.
4. Swarm lance trois participants simultanément, attend les résultats, puis un appel de synthèse ; il gère résultats partiels selon la table d’erreurs.
5. Vote lance trois participants simultanément, aucun appel d’arbitrage supplémentaire ; égalité signalée et réponse principale retenue.
6. Vérifier fait deux appels si `OK`, trois si problème, sans correction en cas de validation.
7. Le nombre d’appels présenté correspond aux appels effectivement tentés et les métriques disponibles sont agrégées par fournisseur.
8. Stop annule toutes les étapes encore actives et interdit l’affichage d’une sortie tardive comme réponse finale.
9. Une réponse intermédiaire ne peut pas déclencher un outil ou augmenter une permission.
10. Les modèles auxiliaires absents ou indisponibles provoquent un repli explicite et compréhensible.
11. L’interface reste utilisable au clavier et identifie chaque stratégie par un texte accessible.
12. Les comportements existants Débattre, Tous, Valider la spec et le sélecteur de modèle restent opérationnels.

## 15. Plan de vérification à l’implémentation

À réaliser lorsque la fonctionnalité sera codée :

1. Tests unitaires de l’orchestrateur avec adaptateur de génération simulé : ordre des étapes, nombre d’appels, vote, branche OK/problème et réponses partielles.
2. Tests d’annulation et de courses : Stop avant la synthèse, pendant un appel parallèle, et réponse tardive après annulation.
3. Tests d’intégration de la passerelle : modèles configurés, indisponibilité, timeout, erreurs structurées et métriques d’usage.
4. Vérification UI dans Dandy Harness : sélection persistante, états de progression, erreur, arrêt, affichage des résultats et navigation clavier.
5. Vérifier que les workflows préexistants du plugin ne régressent pas.
6. Comparer les appels attendus aux appels réellement émis pour chaque mode, sans faire d’appel payant en test automatique.

## 16. Découpage d’implémentation recommandé

1. **Fondation :** contrat d’orchestration, préférences locales, Solo et Loop ; état de tour et annulation.
2. **Parallèle :** adaptateur de génération multi-fournisseur, Swarm, collecte des résultats partiels et synthèse.
3. **Sélection :** Vote déterministe et affichage des désaccords.
4. **Contrôle :** Verifier avec sortie structurée, correction conditionnelle et repli.
5. **Finition :** métriques, accessibilité, revue de sécurité, vérification des parcours du plugin.

Chaque incrément doit être vérifié avant d’ajouter le suivant. L’ordre peut être ajusté si l’inspection des APIs du moteur révèle une contrainte technique.

## 17. Décisions retenues et points à confirmer en codant

### Décisions de cette spec

- Le sélecteur de modèle normal reste distinct du sélecteur de stratégie.
- Solo est le défaut initial.
- Swarm est la stratégie de synthèse ; Vote n’a pas d’appel arbitre.
- Verifier corrige uniquement si le contrôle signale un problème.
- Les étapes auxiliaires ne reçoivent pas de permissions supplémentaires.
- Le résultat final ne doit jamais masquer un échec partiel ou un manque de consensus.

### Vérifications techniques avant implémentation

- Quelle API du moteur permet de générer avec le modèle de séance sans fabriquer un message utilisateur ?
- Comment insérer une sortie finale portant une source correcte et préserver les badges de fournisseur ?
- L’API de génération accepte-t-elle `AbortSignal` ou un mécanisme d’arrêt équivalent ?
- Le plugin peut-il obtenir l’usage token par appel, y compris pour LM Studio ?
- Quelle structure de préférences est déjà disponible pour les extensions et quelle est sa portée (profil, installation, utilisateur) ?
- Comment isoler proprement les étapes dans l’interface sans les enregistrer comme demandes de l’utilisateur ?

Ces vérifications peuvent faire évoluer les détails d’architecture, mais ne changent pas les comportements attendus décrits dans les critères d’acceptation.

## 18. Amendements après vérification du code (13 décembre 2026)

Vérification faite sur `engine-plugins/dandy-debate/index.js`, `gateway.js` et `src/debate-ui.js` (commit 67ebb4b). Ces amendements priment sur les sections précédentes en cas de conflit.

### 18.1 Constats

1. **Pas d'API de génération directe côté moteur.** Le plugin ne fait parler un modèle qu'en postant une consigne dans la séance (`speak()` → `agent.followup()` puis `agent.whenIdle()`) : un tour à la fois, visible dans le fil. Impossible de lancer trois générations parallèles du modèle de séance par le moteur.
2. **Le modèle de séance répond déjà seul** à chaque message de l'humain ; le plugin n'intervient qu'après (`maybeGroupReply`, sur `agent/status` = idle). Il ne peut pas empêcher ni remplacer cette première réponse.
3. **La passerelle sait appeler Claude et Codex directement** (`run()` sur `claude -p` / `codex exec`, avec `signal` d'annulation, sandbox read-only, CODEX_HOME dédié). LM Studio est joignable en HTTP compatible OpenAI.
4. **L'UI pilote le plugin par commandes** (`/groupe on|off|…` soumises depuis `src/debate-ui.js`) ; les préférences sont des fichiers JSON dans `~/.dandy-harness/` (`group-mode.json`).
5. **Aucun test** dans le plugin ; le dépôt utilise `node --test` sur des `*.test.mjs` (ex. `prune-linux-runtime.test.mjs`).
6. **Quota Codex limité** : le projet vise justement à ne pas consommer Codex pour la réflexion.

### 18.2 Décisions d'amendement

- **A1 — Réponse du modèle de séance = premier brouillon / participant 1.** Quand la stratégie active n'est pas Solo, la réponse que le moteur produit seul au message humain sert de brouillon (Loop, Vérifier) ou de réponse du participant principal (Swarm, Vote). Elle reste visible ; le nombre d'appels annoncé l'inclut.
- **A2 — Étapes auxiliaires hors fil.** Relecture, participants 2-3, synthèse, vérification et correction sont des appels directs, hors séance : Claude et Codex via `run()` de la passerelle (même bridage : sans outils, sandbox read-only), LM Studio via son endpoint HTTP. Elles ne postent aucun message utilisateur dans le fil.
- **A3 — Publication de la réponse finale.** La réponse finale (si différente du brouillon) est publiée en un seul tour supplémentaire via un fournisseur dédié de la passerelle `strategy` (modèle `strategie`, badge « Stratégie · <Nom> ») qui renvoie le texte déjà calculé, précédé d'une ligne d'état (stratégie, appels, avertissements : « relecture par le même modèle », « absence de consensus », « vérification incomplète », participant manquant). Pas de publication sous l'identité du modèle principal. Les étapes intermédiaires sont ajoutées dans un bloc repliable `<details>` de ce même message.
- **A4 — Participants par défaut sans Codex.** Swarm/Vote par défaut : modèle de séance, Claude, puis un second appel du modèle de séance via HTTP (avertissement de non-indépendance) ; Codex seulement si l'utilisateur le choisit explicitement. Relecteur Loop et vérificateur par défaut : Claude. Si Codex est utilisé, modèle `gpt-6-luna`.
- **A5 — Commande `/strategie`.** `/strategie solo|loop|swarm|vote|verifier` change la préférence ; `/strategie` seul l'affiche ; `/strategie stop` annule le tour en cours (le bouton Stop existant l'appelle aussi). Préférence dans `~/.dandy-harness/strategy.json`, valeur illisible → `solo`. Le remplacement ponctuel pour un seul tour est reporté (hors périmètre de ce lot).
- **A6 — Coexistence avec le mode groupe.** Si une stratégie non Solo s'applique au tour, la discussion de groupe ne se déclenche pas pour ce tour. Débat, Valider la spec, Chronologie et tours avec outils ne sont pas concernés (même filtres que `maybeGroupReply`).
- **A7 — Orchestrateur pur testable.** Nouveau module `engine-plugins/dandy-debate/strategies.js` : `orchestrate({ strategy, userRequest, draft, participants, generate, signal, limits })` → `OrchestrationResult` (contrat §9), sans dépendance au moteur. Vote déterministe : normalisation (casse, espaces, ponctuation périphérique), majorité stricte. Tests `node --test` dans `engine-plugins/dandy-debate/strategies.test.mjs` avec adaptateur simulé, aucun appel réel.
- **A8 — Métriques.** Les appels directs alimentent le compteur d'usage existant de la passerelle (`gatewayState.usage`) par fournisseur.

### 18.3 Critères d'acceptation modifiés

- Critère 2 : Solo ne change rien au comportement actuel (aucun appel ajouté).
- Critère 3 : Loop = réponse de séance + 1 appel de relecture/correction, puis publication.
- Critères 4-6 : comptés en incluant la réponse de séance comme appel 1.
- Critère 1 : la préférence est restaurée au redémarrage via `strategy.json`.

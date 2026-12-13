# Analyse des interactions de la barre et des orchestrations

Constats du code : `launchDebate` incrémente `gatewayState.debating`, mais `maybeGroupReply` ne vérifiait avant que `state.running` ; le premier message de séance est déjà généré quand ce hook s’exécute. Une stratégie est lancée après cette première réponse et dispose d’un `AbortController`. Tous lance ensuite des réponses autonomes dans le même fil. La Chronologie enchaîne les tâches via les retours d’outils, avec `autoStop` vérifié entre deux tâches. `/debat stop` pose déjà un arrêt différé.

| Interaction | Collision possible | Priorité retenue |
|---|---|---|
| Débattre + Tous | Sans garde, une réponse du débat peut déclencher une réponse de groupe ou une stratégie, doublant les réponses et les appels Claude/Codex. | Débat prioritaire ; aucun groupe ni stratégie pendant le débat ou la validation. |
| Débattre + stratégie non Solo | La stratégie pourrait retraiter les tours du débat et consommer Claude ou Codex en plus des participants du débat. | Débat prioritaire ; les tours de débat sont exclus. |
| Tous + stratégie non Solo | Les agents pourraient répondre séparément puis publier une synthèse de stratégie : réponses en double et Claude appelé deux fois. | Stratégie remplace Tous pour ce tour ; Tous est désactivé visuellement tant qu’une stratégie non Solo est choisie. |
| Chronologie + groupe | Une discussion de groupe après un tour avec outils pourrait doubler les réponses aux tâches et dépenser du quota. | Les tours Timeline et les retours d’outils ne déclenchent ni groupe ni stratégie. |
| Chronologie + stratégie | Une stratégie sur un résultat de tâche pourrait relancer les appels auxiliaires pendant l’enchaînement. | Timeline garde la priorité ; Stop met fin à la tâche en cours si annulable et empêche le chaînage suivant via `autoStop`. |
| Stop + débat | Le traitement courant peut terminer avant le contrôle d’arrêt, conformément au comportement différé existant. | Stop pose `state.stop` et arrête après l’intervention en cours. |
| Stop + stratégie | Sans annulation du contrôleur, les appels auxiliaires et la publication peuvent continuer. | Stop annule le `AbortController` ; aucun résultat annulé n’est publié. |
| Stop + Timeline | Arrêter seulement le débat laisserait l’auto-chaînage consommer du quota. | Stop active `autoStop` ; l’enchaînement s’arrête après l’étape courante. |
| Nouveau message + orchestration en cours | Le moteur peut déjà générer la réponse de séance avant que le hook du plugin constate l’activité ; un autre lancement plugin pourrait doubler les appels ou croiser les tours. | Un seul travail plugin par séance ; les hooks ignorent les séances occupées. Le Stop contrôle l’orchestration lancée. |

Règle générale : un seul orchestrateur plugin à la fois par séance, avec l’ordre débat > Timeline/outils > stratégie non Solo > groupe > réponse Solo. La réponse initiale du moteur reste le brouillon attendu par l’amendement 18.2 A1 ; elle ne peut donc pas être supprimée après coup par le plugin.

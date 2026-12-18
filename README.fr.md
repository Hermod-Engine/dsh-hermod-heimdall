<p align="center"><img src="https://raw.githubusercontent.com/Hermod-Engine/.github/main/docs/portal/assets/hermod.jpeg" alt="Hermod logo" width="96" height="96"></p>

# dsh-hermod-heimdall — orchestration et points de contrôle Hermod

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Portail documentaire](https://hermod-engine.github.io/.github/)

> Préversion : `dsh-hermod@0.1.0` est publié sur npm au sein du bundle Hermod.

Heimdall est le chef d'orchestre d'Hermod. Il porte le parcours de conception derrière le canevas : compiler une exigence en spécification, générer de vrais artefacts via les exécuteurs, lancer les six points de contrôle, transformer l'information manquante en cartes de décision, projeter l'arbre de conception dans l'espace de dessin et persister chaque changement en sécurité.

## Ce qu'il fait pour vous

- **Transformer une exigence en spécification.** `buildDesignSpec` dérive blocs fonctionnels (température, humidité, pression et IMU, ainsi que les interfaces de données USB avec squelette de descripteur CDC/HID et table de périphériques I²C), rails d'alimentation, interfaces, enveloppe de boîtier, fentes de ventilation latérales pour la détection environnementale, couvercle optionnel dérivé des termes lid/cover (ventilé si l’airflow est requis), cible micrologiciel et plan d'artefacts — et liste les demandes non prises en charge comme lacunes requises explicites.
- **Générer de vrais artefacts via les exécuteurs.** Depuis l'inspecteur produit vous générez schéma, PCB, STEP, boîtier et micrologiciel. Chaque génération lance le vrai contrôle correspondant (ERC, DRC, manifeste/broches), n'écrit le chemin qu'en cas de succès, remet le canevas en `Draft` et n'avance jamais la révision en cas d'échec.
- **Lancer six points de contrôle déterministes.** Proposition → sélection → électronique → mécanique → inter-domaines → débogage. Chaque porte appelle les vrais services exécuteurs, enregistre un rapport dans `gateReports` et bloque avec des erreurs structurées si une preuve manque ou échoue.
- **Demander au lieu d'échouer.** Les champs manquants ou conflits inter-domaines deviennent des cartes de décision avec options, recommandations et saisie libre. Les réponses s'écrivent dans le contrat ; les choix différés ou personnalisés créent des points de risque.
- **Garder la conception cohérente.** Sélection avec contraintes dures et verrou, agrégation/export de nomenclature, promotion d'alternatives, revue de sélection après amélioration (lot/annulation/comparaison-rejeu entre canevas), sessions de débogage, propositions d'amélioration et flux fabrication/DFM/remise/usine simulée passent tous par un service sûr vis-à-vis des révisions.
- **Alimenter le workspace et la collaboration en direct.** Une projection en lecture seule construit les nœuds produit → domaines → cartes fonctionnelles → livrables, des arêtes typées et des actions suivantes priorisées. Le stockage SQLite gère le CAS par ligne multi-processus ; SSE pousse les changements aux canevas ouverts.
- **Conserver une trace locale.** Événements de canevas et résultats d'exécuteurs alimentent les traces Kvasir et un paquet de diagnostic local, sans aucun téléversement.

## Architecture en un coup d'œil

[![Flux de portes Heimdall](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.fr.svg)](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.fr.svg)

*Compilation de l'exigence, génération des artefacts, points de contrôle, collecte des preuves et reflux des traces Kvasir.*

## L'utiliser depuis le canevas

Vous interagissez normalement avec Heimdall via le canevas Hermod :

1. Décrivez le produit dans le formulaire d'exigence et générez l'arbre d'ingénierie suggéré.
2. Lisez la spécification et générez schéma, PCB, STEP, boîtier et micrologiciel depuis l'inspecteur produit.
3. Lancez les points de contrôle et consultez les cartes de preuve ; répondez aux décisions ou complétez le contrat.
4. Liez les sélections, examinez les risques de nomenclature, exportez les fichiers de fabrication, enregistrez les sessions de débogage et appliquez les améliorations.

## Outils et points d'accès

Outils visibles du modèle :

| Outil | Rôle |
| --- | --- |
| `hermod_generate_design_spec` | Compiler une exigence en spécification avec lacunes et hypothèses |
| `hermod_generate_design` | Générer schéma, PCB, STEP, boîtier ou micrologiciel depuis la spécification |
| `hermod_generate_board`, `hermod_generate_step`, `hermod_generate_enclosure`, `hermod_generate_firmware` | Raccourcis de génération par artefact |
| `hermod_advance_stage` | Lancer un point de contrôle d'étape sur un contrat |
| `hermod_check_cross_domain` | Contrôle en lecture seule des interfaces et du budget de puissance |
| `hermod_resolve_decision`, `hermod_revise_proposal` | Répondre à une carte de décision ou réviser une proposition |
| `hermod_get_canvas`, `hermod_resolve_canvas` | Lire ou localiser un canevas |

Le pont authentifié `/hermod/*` expose les mêmes capacités à l'interface web en JSON-RPC, plus `GET /hermod/events` pour SSE. Groupes principaux : `canvas.*` (list/get/open/revise/answer/gate/workspace/schematic/mesh/tree.*), `design.spec` / `design.generate`, `drawings.*`, `selection.*`, `bom.*`, `quotes.refresh`, `manufacturing.*`, `debug.*`, `firmware.*`, `knowledge.metrics`, `canvas.diagnostics`.

## Configuration

| Champ | Défaut | Rôle |
| --- | --- | --- |
| `stageRequirements` | voir `src/stages.ts` | Champs de contrat requis par étape (chemins pointés) |
| `autoPropose` | `true` | Passer automatiquement de `Draft` à `Proposed` après succès |
| `impactRules` | voir `src/impacts.ts` | Aperçu des contrôles aval pour les options de décision |
| `moduleImpactRules` | voir `src/impacts.ts` | Aperçu des contrôles aval pour les types de modules déplacés |
| `stageEvidence` | électronique : ERC+DRC ; mécanique : geometry ; inter-domaines : FEA+thermique (facultatif) | Règles de preuve par étape |
| `canvasBackend` | `file` | `file` (JSON avec `.bak`) ou `sqlite` (multi-processus, CAS par ligne) |
| `canvasDatabasePath` | `$DSH_HOME/hermod-canvases.sqlite` | Chemin de la base SQLite des canevas |
| `watchIntervalMs` | `1000` | Intervalle de détection des révisions externes pour les abonnements |

## Données et confidentialité

Canevas, contrats, historique, rapports de portes, traces, métriques et conceptions générées restent sous `$DSH_HOME` (par défaut `~/.dsh`). Le paquet de diagnostic est assemblé localement et jamais téléversé ; il inclut un résumé déterministe des décisions ouvertes, contrôles en échec, artefacts en échec, sessions de débogage et variables d'environnement. Les scripts `migrate-store.mjs` et `backup-store.mjs` livrés avec le paquet migrent les canevas JSON vers SQLite ou créent des sauvegardes vérifiées.

## Limites

- Les contrôles inter-domaines reposent sur le contrat structuré et les instantanés de sélection ; ils n'analysent pas le langage naturel.
- Le partage utilise une seule identité authentifiée tant que DSH ne gère pas plusieurs principals.
- Le stockage JSON est mono-processus ; utilisez SQLite pour le multi-processus ou le travail d'équipe.
- Les contrôles FEA/thermiques facultatifs sont consultatifs et portent un niveau de confiance ; jamais des portes dures isolées.

## Développement

```sh
cd dsh-hermod-heimdall
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Voir [État et limites](https://github.com/Hermod-Engine/.github/blob/main/docs/status.fr.md) et le [portail documentaire](https://hermod-engine.github.io/.github/).

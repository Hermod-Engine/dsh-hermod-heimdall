<p align="center"><img src="https://raw.githubusercontent.com/Hermod-Engine/.github/main/docs/portal/assets/hermod.jpeg" alt="Hermod logo" width="96" height="96"></p>

# dsh-hermod-heimdall

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Docs portal](https://hermod-engine.github.io/.github/)

> Préversion : Hermod 0.1.0 est publié sur npm (`dsh-hermod@0.1.0` et sept paquets de plugins) ; la bêta peut toujours s'installer à partir d'archives locales.

Plugin d'orchestration et de portes de validation de Hermod : il maintient la machine à états des étapes de conception, valide les contrats d'étape, génère les nœuds de décision CCS et maintient l'état du canevas. Il ne contient aucune logique de conception électronique ou mécanique.

## Architecture

[![Schéma des portes et états du canevas Heimdall](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.fr.svg)](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.fr.svg)

*Draft → Proposed → Accepted / Rejected, preuves de porte déterministes et persistance JSON/SQLite sûre en révision.*

## État actuel (Jalon 25-G : matérialisation du micrologiciel généré)

- Squelette de plugin DSH/Cordis : `name = 'hermod-heimdall'`, `inject = ['tools']`
- 12 outils : `hermod_advance_stage`, `hermod_check_cross_domain`, `hermod_generate_design_spec`, `hermod_generate_design`, `hermod_generate_board`, `hermod_generate_step`, `hermod_generate_enclosure`, `hermod_generate_firmware`, `hermod_get_canvas`, `hermod_resolve_decision`, `hermod_resolve_canvas`, `hermod_revise_proposal`
- Porte de validation de cohérence inter-domaines (M19-A) : une fois les champs du contrat complets, l'étape `cross_domain` effectue des contrôles déterministes sur les connexions explicites `provides` / `interface` / `depends` de l'arbre de conception — direction du port, type de port, tension du rail d'alimentation (source `voltageOut` face à `voltageMin`/`voltageMax` de la cible, tolérance 0,05 V), protocole de données (les ports spécifiques et les `interfaces` de la sélection doivent tous deux le prendre en charge) — et compare le courant de crête du `powerBudget` du contrat au plus grand `currentMax` des alimentations liées. Les conflits génèrent des nœuds de décision CCS (`interfaces.<edgeId>`) et des points de risque `Critical` et bloquent l'avancement de l'étape ; en l'absence d'instantané de sélection ou de ports, seul « non vérifié » est enregistré, sans jamais deviner. La vérification n'analyse pas le langage naturel et n'accède pas au réseau.
- Cohérence des broches du micrologiciel (M19-A2) : `hermod.firmware.json` accepte `mcuRef` et `pins[]{pin,net,function?}` optionnels ; lorsque `pins[]` est déclaré, `firmware.check` lit le `schematicPath` du contrat, appelle les `pins[]` exportés du schéma par Thor, filtre les broches du MCU selon `mcuRef` et compare les nets une à une. Codes d'erreur `FIRMWARE_MCU_MISSING`/`FIRMWARE_PIN_DUPLICATE`/`FIRMWARE_PIN_MISSING`/`FIRMWARE_PIN_NET_MISMATCH`/`FIRMWARE_SCHEMATIC_MISSING`/`FIRMWARE_SCHEMATIC_UNAVAILABLE` ; le résultat porte `pinCheck{mcuRef,declared,matched,mismatched,missing,unused}`. Comparaison déterministe uniquement, aucune compilation n'est exécutée.
- Devis fournisseurs simulés (M19-B1) : `quotes.refresh` appelle l'adaptateur fournisseur de Mimir (actuellement un simulateur déterministe) pour les sélections principales liées, écrit les devis dans `DesignSelection.offers`, et les règles BOM existantes recalculent les risques de stock/MOQ/délai. Prend en charge les scénarios `normal`/`shortage`/`price-spike`/`long-lead`/`no-offer` ; un adaptateur absent renvoie `CANVAS_QUOTES_UNAVAILABLE`, et une charge utile invalide ou un échec d'appel renvoie également une erreur structurée sans écrire de révision. L'adaptateur de l'API LCSC en temps réel le remplacera une fois les identifiants configurés ; le protocole reste inchangé.
- DFM et manifeste de livraison (M19-D) : `manufacturing.generate`/`manufacturing.check` appellent Thor `checkDfm` pour analyser le contour de carte et les spécifications optionnelles de panélisation/impédance, et écrivent `dfm{board,panel,impedance,checks,errors,warnings}` dans l'enregistrement du paquet de fabrication ; les échecs DFM bloquent la préparation via `check.errors`. `manufacturing.handoff` ne génère, une fois prêt, qu'un manifeste de livraison local avec SHA-256 (fichier de carte + Gerber + forets + coordonnées), `transport:'local'`, **sans aucun envoi réseau**. Les sources manquantes/échecs d'exécuteur restent des erreurs structurées ; un manifeste non prêt renvoie `CANVAS_MANUFACTURING_NOT_READY`.
- Usine de circuits simulée (M19-E) : `src/board-house.ts` définit un `BoardHouseAdapter` remplaçable ; l'implémentation par défaut `SimulatedBoardHouse` produit de façon déterministe le prix unitaire, le total, le nombre de panneaux et le délai à partir de la taille du contour de carte, du nombre de couches, de la quantité et des scénarios `normal`/`express`/`economy`, avec `libraryVersion = hermod-board-house@0.1.0`. `manufacturing.quote({canvasId,quantity?,scenario?,expectedRevision?})` lit le contour DFM et écrit `contract.manufacturingQuote` ; `manufacturing.order({canvasId,expectedRevision?})` exige un paquet de fabrication prêt, un manifeste de livraison et un devis enregistré, calcule un SHA-256 combiné sur les sommes de contrôle des fichiers du manifeste, puis génère un reçu simulé et écrit `contract.manufacturingOrderReceipt`. Les deux utilisent le CAS pour ramener le canevas à `Draft` et émettent des événements `revised` ; un état non prêt renvoie `CANVAS_MANUFACTURING_NOT_READY`, et un adaptateur absent/en échec renvoie `CANVAS_BOARD_HOUSE_UNAVAILABLE`. **Aucun réseau, aucune commande réelle, aucun envoi de fichier** ; un adaptateur de vraie usine exige des identifiants et une autorisation explicite, l'interface restant inchangée.
- Paquet de fabrication et porte de préparation (M19-C) : `manufacturing.generate` appelle Thor `exportManufacturing` à partir du `boardPath` du contrat pour produire Gerber/forets/coordonnées de placement, écrit l'index des fichiers dans `contract.manufacturing` et revient à `Draft` via CAS ; `manufacturing.check` revérifie les fichiers sur disque, Edge.Cuts, les forets et le nombre de lignes de coordonnées. Une source manquante renvoie `CANVAS_MANUFACTURING_SOURCE_MISSING` ; un exécuteur absent/en échec renvoie `CANVAS_MANUFACTURING_UNAVAILABLE`/`CANVAS_MANUFACTURING_FAILED`, sans modifier la révision. Les lacunes de BOM et les échecs DRC ne sont que des avertissements et ne remplacent pas les portes de conception existantes.
- Contrat de persistance actuel du canevas : les réponses aux décisions peuvent réécrire `fieldValue` dans le contrat, et les portes suivantes peuvent omettre `contract` et valider directement le canevas
- Aperçu de l'impact en aval CCS : les options de décision portent les contrôles que `thor` / `magni` déclencheront
- Recommandations Mimir : les nœuds de décision portent automatiquement `recommendation{optionId,tier,confidence,basis,downstream}`, tout en conservant les champs compatibles `recommendedOptionId` / `recommendationBasis` / `recommendationTier` (S/A curatés + promotions de niveau A approuvées manuellement ; P/Rejeté exclus)
- Machine à états du canevas : `Draft → Proposed → Accepted / Rejected` ; modifier une décision en état `Accepted` / `Rejected` ramène automatiquement le canevas à `Draft`
- Points de risque : `Critical / Warning / Info`, triés par gravité
- Publie `hermod/canvas-event` pour les traces Kvasir ; `DecisionResolution` est disponible pour les recommandations Mimir ultérieures
- `CanvasStore` persiste atomiquement vers `$DSH_HOME/hermod-canvases.json` par défaut (`.hermod/hermod-canvases.json` sans `DSH_HOME`) ; après redémarrage de DSH, canevas, contrats, réponses aux décisions, points de risque et historique sont tous restaurés
- Si le fichier de persistance est corrompu, le plugin journalise une erreur au démarrage et **désactive la persistance pour la session**, sans jamais écraser des données inconnues ; les entrées de canevas invalides sont ignorées avec un avertissement, les entrées valides se chargeant normalement
- Sauvegarde du canevas : avant chaque persistance réussie, l'instantané précédent est copié vers `hermod-canvases.json.bak`, ce qui permet d'inspecter et restaurer manuellement un fichier principal endommagé (DSH ne l'écrasera pas automatiquement)
- Métriques locales : `MetricsRecorder` ajoute `gate.run` et `canvas.event` à `$DSH_HOME/hermod-metrics.jsonl` (5 MB par défaut, rotation vers `.1`) ; local uniquement, jamais téléversé
- Paquet de diagnostic : `canvas.diagnostics` assemble localement l'instantané du canevas, la projection des plans, la liste des canevas, les informations d'exécution, les 200 dernières métriques, les traces Kvasir et `hermodKnowledge.recommendationStats` (`null` si Mimir est absent), et renvoie `{filename,bundle}` pour téléchargement depuis le canevas ; lecture pure, sans changement de révision
- Stockage partagé (M23-A) : `canvasBackend: 'file' | 'sqlite'` (défaut `file`) et `canvasDatabasePath` (défaut `$DSH_HOME/hermod-canvases.sqlite`). Le backend SQLite utilise `node:sqlite` intégré à Node, une ligne par canevas (`id/revision/state/stage/updated_at/snapshot`), réécrite à chaque changement dans une transaction `BEGIN IMMEDIATE`, WAL + `busy_timeout=5000` ; un échec d'initialisation renvoie `CANVAS_STORE_INVALID` et bascule en mode mémoire sans écraser de fichiers inconnus. Le CAS de révision et la machine à états de `CanvasStore` ne changent pas selon le backend ; le mode fichier JSON conserve `.bak` et l'écriture atomique. Décisions dans `.github/docs/adr/0001-shared-canvas-sqlite.fr.md`. Partage mono-identité (M23-B) : DSH 0.2.2-rc.5 ne fournit que le principal `owner`, tous les clients authentifiés partagent donc le même canevas SQLite ; le client canevas interroge `canvas.list` pour synchroniser automatiquement les révisions, l'attribution d'acteur et les permissions de membres restant à venir
- Migration et sauvegarde (M23-C) : `scripts/migrate-store.mjs --source <hermod-canvases.json> --db <db.sqlite> [--dry-run] [--force] [--json]` importe les canevas JSON dans SQLite (vérification canevas par canevas après écriture, fichier source intact) ; `scripts/backup-store.mjs --db <db.sqlite> --out <backup.sqlite> [--force] [--json]` crée et vérifie par relecture une sauvegarde avec `VACUUM INTO`. L'enregistrement normal est en upsert uniquement et ne supprime jamais un canevas non vu. Coordination des écritures multi-processus (M23-D) : `save` SQLite utilise un CAS par ligne (`UPDATE ... WHERE id = ? AND revision = ?`, INSERT pour les nouvelles lignes) ; les conflits annulent tout le lot et lèvent `CanvasCasConflictError`, puis `CanvasStore` recharge l'instantané de référence avant de renvoyer `CANVAS_REVISION_CONFLICT` ; `dispatchCanvas` appelle `syncFromPersistence()` avant chaque requête pour adopter les révisions supérieures des autres processus. Le backend fichier JSON reste mono-processus
- Diffusion des changements (M23-E / M30) : `subscribe(canvasId, since, handlers)` pousse les révisions vers des abonnés persistants, et le point de terminaison SSE authentifié `GET /hermod/events?canvasId=<id>&since=<revision>` diffuse des événements `revision` de même charge utile que `canvas.watch` (commentaire de heartbeat `: ping` toutes les 15 secondes ; le flux se ferme à la déconnexion du client ou au déchargement du plugin). Les écritures locales réveillent les abonnés par événement, les révisions externes sont détectées côté serveur selon `watchIntervalMs` (1000 ms par défaut). `watch({canvasId, since, timeoutMs?})` reste un point de terminaison de long polling en lecture seule pour la compatibilité : un changement de révision renvoie immédiatement `{changed:true, revision, state, stage, updatedAt}`, un délai d'expiration renvoie `changed:false`, et il n'écrit aucune révision ni n'émet d'événement. Le canevas privilégie SSE et retombe sur `canvas.watch` ; `dispose()` nettoie les minuteurs, ferme les abonnements et réveille les attentes au déchargement du plugin.

## Compilation du micrologiciel (M22-B)

- `firmware.build({canvasId, build?, expectedRevision?})` : exécute d'abord les mêmes contrôles de manifeste et de broches optionnels que `firmware.check`, puis lit le contrat `firmwareBuild{projectDir,environment,clean,timeoutSeconds,pioPath}` (les paramètres d'appel peuvent les remplacer) et invoque `buildFirmware` de `hermodFirmware` (Brokkr), en écrivant `contract.firmwareCheck` et `contract.firmwareBuildResult` dans un seul CAS et en revenant à `Draft`. En cas d'échec du manifeste, aucune compilation n'est exécutée et `firmwareBuildResult` est mis à `null` ; un Brokkr absent renvoie `CANVAS_FIRMWARE_UNAVAILABLE` sans modifier la révision.
- L'étape `debug` gagne la règle de preuve `brokkr/firmware` (`pathField: firmwarePath`, `inputField: firmwareBuild`, `requiredWhenPresent: true`) : un échec des contrôles manifeste/broches bloque immédiatement ; lorsque `firmwareBuild` est fourni, une vraie compilation PlatformIO est exécutée, un échec renvoyant `executor_failed` et créant un point de risque `Critical`. Les `artifacts`, `exitCode` et `outputTail` du résultat de compilation sont conservés dans la preuve `details.build`.
- Le statut de l'artefact micrologiciel de l'espace de travail est dérivé conjointement de `firmwareCheck` et `firmwareBuildResult` ; lorsqu'une configuration de compilation existe sans résultat ou que la compilation a échoué, `nextActions` propose 「运行固件构建 / 修复并重新构建固件」 (exécuter la compilation du micrologiciel / corriger et recompiler le micrologiciel).
- Portes de validation des preuves d'exécuteur : à l'étape `electrical`, Heimdall appelle réellement ERC/DRC de Thor, et à l'étape `mechanical`, il appelle réellement la vérification géométrique STEP de Magni ; un échec bloque l'avancement et génère automatiquement un point de risque `Critical`
- Les services d'exécuteur sont résolus par clé : `hermodElectrical` (Thor) et `hermodMechanical` (Magni) ; Heimdall n'importe pas le code source en aval, il valide uniquement l'enveloppe de preuve unifiée
- Arbre de conception : `CanvasSnapshot.tree` organise les propositions d'ingénierie en « cartes fonctionnelles arborescentes + arêtes de dépendance typées », avec un modèle déterministe de 17 cartes / 10 connexions généré à partir du contrat de proposition ; la validation structurelle couvre la racine unique, les cycles parent-enfant, les ID dupliqués et les références de port
- Édition de l'arbre de conception : `tree.move` (changer le parent/l'ordre ; déplacements de la racine et déplacements dans un descendant refusés), `tree.connect`/`tree.disconnect` (validation du type/de la direction des ports), `tree.card.status` (Proposed ↔ Accepted/Rejected) ; `cardReadiness` calcule la disponibilité/les raisons de blocage à partir de la carte parente et de l'état des cartes sources des arêtes entrantes
- Sélection de composants et BOM (P2) : les cartes portent `selectionType` (les types multi-niveaux comme `sense.temperature.i2c` sont pris en charge), une sélection principale `selection` et jusqu'à 8 alternatives `alternates` ; `selection.candidates` fusionne le vivier de candidats Mimir avec la BOM du contrat ; `selection.bind` / `selection.alternate` valident la compatibilité de type ; `bom.aggregate` déduplique par MPN + fabricant et agrège quantité/devis/risque ; `bom.completeness` produit les résultats de porte pour les sélections manquantes et stock/MOQ/délai
- Fenêtre de propositions d'amélioration (P4) : après réussite d'une session de débogage, `createUpgradeProposals` génère des propositions d'amélioration déterministes par carte fonctionnelle candidate (marge d'alimentation, précision de mesure, protection d'interface, jeu d'assemblage, journal d'autotest, etc. ; ID fixés par case + carte) ; `debug.upgrades` les liste en lecture seule, et `debug.apply-upgrades` convertit les propositions choisies en nœuds de décision CCS `upgrade.<cardId>` (apply/defer), en revenant à `Draft` après écriture
- Revue de sélection (M20-A) : lorsqu'une amélioration est appliquée et que la carte a déjà des alternatives, un nœud de décision `selection-review.<cardId>` est généré automatiquement. Les options sont `keep`, `switch:<mpn>` (non proposé tant que la sélection principale est verrouillée) et `defer` ; le changement réutilise la re-récupération des candidats Mimir de `promoteAlternate` et la validation des contraintes dures de la carte, un échec étant refusé avant la réponse, afin de ne jamais laisser de décision répondue mais non appliquée. Les résultats sont écrits dans `selectionReviews[]` du contrat de carte ; `defer`/une réponse libre crée en plus un point de risque Warning (`contract-field: selection-review.<cardId>`). `hermod_resolve_decision` et le RPC du canevas partagent le même chemin de service, et workspace rattache les nœuds de revue à leur carte et les classe comme action de décision prioritaire.
- Lot de revues, annulation et historique (M20-B) : `selection.reviews` renvoie en lecture seule l'historique de revue par carte, les nœuds en attente et le dernier changement annulable ; `selection.review.batch` répond en lot aux revues en attente avec `keep`/`defer` (`switch` doit être traité carte par carte), en refusant avant écriture si une carte manque ; `selection.review.undo` n'annule que le dernier changement qui correspond encore à la sélection principale actuelle, exige que celle-ci soit déverrouillée, et réutilise la re-récupération des candidats et la revalidation des contraintes dures de la promotion d'alternative. L'annulation écrit `choice:'undo'` et `undoesDecisionId` ; `keep`/`switch`/`undo` effacent les points de risque Warning de report/réponse libre de la carte lorsqu'il ne reste aucune revue en attente. Les nœuds workspace gagnent `selectionReviews[]` en lecture seule pour l'affichage de l'historique du canevas, sans migration de schéma de persistance.
- Annulation en lot et comparaison inter-canevas (M20-C) : `selection.review.undo.batch` annule en un appel les derniers changements de plusieurs cartes ; avec des `cardIds` explicites, si une carte n'est pas annulable l'écriture est refusée avant d'avoir lieu, et sans eux, les cartes verrouillées/expirées sont ignorées avec les raisons dans `skipped[]`. `selection.reviews.compare` compare en lecture seule les sélections principales et les derniers résultats de revue d'un ou plusieurs canevas, alignés par « titre + type de sélection », en renvoyant trois types de différences : `selection` / `history` / `missing`. Ni l'un ni l'autre n'ajoute de champ de persistance.
- Rejeu inter-canevas (M20-D) : `selection.reviews.replay.plan` génère en lecture seule un plan de rejeu — en prenant comme cible les sélections principales et alternatives du canevas source, il donne par carte `copy` / `skip` avec les raisons (cible verrouillée, type incohérent, instantané de sélection source ne satisfaisant pas les `selectionConstraints` de la cible, déjà identique, carte absente de la cible). `selection.reviews.replay.apply` écrit en une passe toutes les cartes rejouables sous le CAS du canevas cible : il copie la sélection principale (en conservant l'état verrouillé, en mettant à jour `boundAt` et la note de source du rejeu) et les alternatives, et ajoute une trace `selectionReviews` avec `choice:'sync'` (`decisionId = sync:<sourceCanvasId>:<sourceCardId>`), en renvoyant `{snapshot,applied,skipped}`. Lorsque tout est ignoré, aucune révision n'est écrite ; l'historique du canevas source n'est pas copié, le langage naturel n'est pas analysé et aucun schéma de persistance n'est ajouté.
- Modèle de lecture des plans d'ingénierie (M16-A) : `canvas.workspace` projette de façon déterministe l'instantané en un graphe à quatre niveaux `product → domain → card → artifact` ; cartes/artefacts portent des tableaux d'étapes, des badges de preuve, la disponibilité et des `nextActions` à ID stables ; lecture pure, sans écriture de révision ni événement. Les nœuds d'artefact portent `source{field,path}` (résolu depuis `schematicPath` / `boardPath` / `stepPath|parts`) et `drawing` (l'enregistrement `contract.drawings[artifact]`)
- Workflow de génération de plans (M16-B) : `drawings.generate` résout le chemin source par artefact et appelle Thor `exportSchematic`/`exportPcb`/`exportBom`/`exportStep` ou Magni `exportDrawing` ; en cas de succès, il écrit `contract.drawings[artifact]` (`step` réécrit aussi `stepPath`), revient à `Draft` via CAS et émet l'événement `revised` existant ; `drawings.preview` renvoie en lecture seule le SVG inline (limite 2 MB). Une source manquante renvoie `DRAWING_SOURCE_MISSING` sans modifier la révision ; un exécuteur absent renvoie `DRAWING_EXECUTOR_UNAVAILABLE` ; un échec d'exécution renvoie `DRAWING_GENERATION_FAILED`
- Métriques du volant de connaissances (M21-F) : `knowledge.metrics` appelle en lecture seule `hermodKnowledge.recommendationStats`, renvoie les statistiques d'adoption déterministes de Mimir (totaux/niveaux/cibles/divergence/ancienneté) et les normalise en JSON ; un Mimir absent ou un échec des métriques renvoie `CANVAS_KNOWLEDGE_UNAVAILABLE`. N'écrit aucune révision, n'émet aucun événement et ne lit pas le canevas. Le panneau 「知识飞轮」 (volant de connaissances) en haut du canevas consomme ce point de terminaison.
- Débogage sur cible réelle (P3) : `CanvasSnapshot.debugCases` persiste les sessions de débogage ; `debug.report` localise de façon déterministe un symptôme en texte libre vers au plus 5 cartes fonctionnelles candidates et génère des suggestions par carte ; `debug.confirm` exige une preuve pour marquer une suggestion réussie, et ce n'est que lorsque toutes passent que la session est mise à `confirmed` ; `debug.resolve` prend en charge une confirmation globale de l'ingénieur. À la première confirmation de la session, un événement `debug-confirmed` est publié pour que Kvasir écrive silencieusement des traces de niveau B

## Contrat avec la plateforme DSH

Les plugins DSH sont des plugins Cordis (`apply(ctx, config)`) ; les outils visibles par le modèle sont enregistrés avec `ctx.tools.register(defineTool(...))`.

- Les schémas de paramètres et de sortie des outils utilisent les `ParameterSchemaSpec` / `ValueSchemaSpec` natifs de DSH, **pas Zod**.
- La configuration du plugin utilise `@deepseek-ai/schemastery`.
- L'enregistrement est un effect : les outils sont automatiquement désenregistrés au déchargement du plugin ; `defineTool` valide les paramètres du modèle avant `execute`.
- Verrouillage de version : `@deepseek-ai/dsh-tools@0.2.2-rc.5` (le `latest` npm pointe vers l'ancien `0.0.1-rc.1`).

## Outils

| Outil | Rôle |
|---|---|
| `hermod_advance_stage` | Valide le contrat d'étape ; les champs manquants renvoient `clarification_required` + des nœuds de décision ; `cross_domain` exécute aussi la vérification de cohérence inter-domaines ; fait avancer le canevas en cas de réussite |
| `hermod_check_cross_domain` | Vérification de cohérence inter-domaines en lecture seule, renvoyant `passed` / `library_version` / `errors` / `evidence` / `checks` ; n'écrit pas le canevas |
| `hermod_generate_design_spec` | Compile une exigence en spécification déterministe (blocs, types de sélection, arbre d'alimentation, interfaces, enveloppe mécanique, cible firmware, plan d'artefacts et lacunes) ; lecture seule |
| `hermod_generate_design` | Matérialise la spécification en schéma KiCad réel via Thor, exécute l'ERC, écrit `schematicPath` et revient à `Draft` ; refuse les lacunes obligatoires avant l'exécuteur |
| `hermod_generate_board` | Matérialise la même spécification en PCB KiCad bicouche réel via Thor, exécute le DRC, écrit `boardPath` et revient à `Draft` ; un DRC en erreur ou non connecté fait échouer l'outil |
| `hermod_generate_step` | Exporte la carte générée en STEP via Thor, écrit `stepPath` et revient à `Draft` ; échoue si `boardPath` manque ou si l'export STEP échoue |
| `hermod_get_canvas` | Lit le canevas : état, contrat, nœuds de décision, réponses, points de risque |
| `hermod_resolve_decision` | Enregistre le choix de l'ingénieur : `optionId` / `freeText` / `fieldValue`, éventuellement réécrit dans le contrat |
| `hermod_resolve_canvas` | Exécute `accept` / `reject` sur un canevas `Proposed` |
| `hermod_revise_proposal` | Applique un patch de proposition structuré et renvoie la liste des champs modifiés ; ramène automatiquement à `Draft` |

## Modèle de canevas

```ts
interface CanvasSnapshot {
  id: string
  stage: DesignStage
  state: 'Draft' | 'Proposed' | 'Accepted' | 'Rejected'
  revision: number
  contract: Record<string, JsonValue>
  graph: { slots: CanvasSlot[]; modules: CanvasModule[] }
  decisionNodes: DecisionNode[]
  riskHotspots: RiskHotspot[]
  gateReports: CanvasGateReport[]
  tree?: DesignTree
  history: CanvasHistoryEntry[]
  createdAt: string
  updatedAt: string
}
```

- **Nœud de décision** : résumé des preuves, 2-4 options, coût/risque/impact en aval de chaque option, une trappe d'échappement en texte libre obligatoire, une charge utile de recommandation structurée optionnelle `recommendation{optionId,tier,confidence,basis,downstream}` (remplie par Mimir, anciens champs conservés pour compatibilité) et une `resolution` optionnelle.
- **Machine à états** : toute modification de décision en état `Accepted` / `Rejected` ramène automatiquement le canevas à `Draft` et enregistre `reopened` dans `history`.
- **Réécriture de contrat** : lorsque `hermod_resolve_decision` reçoit `fieldValue`, il le réécrit dans `contract` via un chemin pointé ; le prochain `hermod_advance_stage` peut omettre `contract`.
- **Déduplication** : des portes répétées sur le même champ ne génèrent pas de nœuds de décision non résolus en double.
- **Graphe de conception** : `graph` stocke les logements et les modules placés ; glisser des modules et appliquer des révisions font tous deux `revision + 1` et ramènent `Accepted` / `Rejected` à `Draft`. Chaque écriture accepte un `expectedRevision` optionnel ; une incohérence de version renvoie `CANVAS_REVISION_CONFLICT`.
- **Diff de révision** : après fusion du contrat, `revise` renvoie `changes[{path,before,after}]` pour que l'UI affiche les changements avant la revalidation.
- **Cartes de preuve** : `gateReports` conserve les `checks` de la dernière porte (tool / passed / library_version / errors / evidence / details) et les preuves de porte par étape, pour un affichage inter-sessions dans le canevas.
- **Arbre de conception** : `tree` stocke `{rootId,cards,edges,source}`. Les cartes portent `kind` (function/interface/selection/electrical/mechanical/code/test/risk), `status` (Proposed → … → Frozen), des ports (power/data/mechanical) et des contrats de carte ; `edges` expriment depends/provides/interface/mechanical, et les références de port doivent exister sur les cartes des deux extrémités. `designTreeErrors` est une validation structurelle déterministe ; les arbres invalides ne sont jamais persistés. Les cartes peuvent aussi porter `selectionType`, `selection` (sélection principale) et `alternates` ; la liaison et l'agrégation BOM passent toutes deux par une validation déterministe.

## Génération de l'arbre de conception

`HermodCanvasService.proposeTree(canvasId, proposal?, expectedRevision?)` lit les exigences depuis le `requirement` du contrat (remplaçable par un `proposal` explicite) et appelle `createDesignTree` pour générer un modèle déterministe : sous la carte fonctionnelle racine, il se divise en 「供电与能源 / 主控与感知 / 人机交互 / 结构与装配 / 固件与逻辑」 (alimentation et énergie / MCU et acquisition / interaction homme-machine / structure et assemblage / micrologiciel et logique), et établit des arêtes de dépendance pour l'alimentation 5V/3.3V, I2C/UART, l'assemblage mécanique et les tests. Le résultat est écrit dans `tree` via `CanvasStore.attachTree`, `revision + 1`, `Accepted` / `Rejected` reviennent automatiquement à `Draft`, et un événement canevas `revised` est émis pour les traces Kvasir. Les mêmes exigences génèrent la même ossature, ce qui rend les modifications ultérieures comparables sous forme de diff.

L'édition de l'arbre de conception est constituée de fonctions pures + écriture atomique : `moveCard` change le parent/l'ordre et réordonne l'`order` des frères, en refusant le déplacement de la racine, l'auto-référence et le déplacement dans un descendant ; `connectCards` valide le type d'arête (provides→power / interface→data / mechanical→mechanical), l'existence et la direction des ports (la source ne doit pas être `in`, la cible ne doit pas être `out`), et refuse les doublons ; `disconnectEdge` supprime la connexion spécifiée ; `setCardStatus` n'autorise que des transitions d'état explicites (Proposed → Accepted/Rejected, Accepted/Rejected → Proposed). `cardReadiness` renvoie `{ready,blockers}` : la carte parente et les cartes sources de toutes les arêtes entrantes doivent être Accepted/Verified/Frozen, sinon une raison de blocage lisible est fournie.

## Exigence → spécification de conception (M25-A)

`buildDesignSpec(contract)` est un compilateur pur et déterministe qui transforme l'exigence du contrat en spécification : blocs fonctionnels avec types de sélection, rails d'alimentation d'entrée/régulés et consommateurs, interfaces typées, enveloppe mécanique et matériau, cible/langage firmware, plan d'artefacts (`schematic` / `board` / `step` / `firmware` / `bom`, tous `planned`) et lacunes explicites. Il ne choisit pas de composant concret, n'invente pas de carte de broches et n'affirme pas qu'un artefact existe.

L'outil `hermod_generate_design_spec` et le RPC authentifié `design.spec` exposent le même résultat en lecture seule. `canvasId` lit le contrat stocké ; `requirement` compile une exigence autonome ; lorsque les deux sont fournis, les champs de l'exigence priment. Les fonctions non prises en charge (caméra, moteur, LoRa, cellulaire, Ethernet, bus industriels, audio) deviennent des lacunes `required` au lieu d'être devinées, et les valeurs par défaut (tension d'entrée, famille de MCU) sont consignées dans `assumptions`. Le compilateur n'écrit aucune révision et n'émet aucun événement.

## Matérialisation du schéma (M25-B)

`hermod_generate_design` et le RPC authentifié `design.generate` compilent le contrat courant avec `buildDesignSpec`, refusent les lacunes obligatoires avant d'appeler un exécuteur, puis appellent `generateSchematic` de Thor avec un chemin de sortie déterministe (`$DSH_HOME/hermod-designs/<canvas>/schematic.kicad_sch`). Thor écrit le fichier KiCad et le valide par un ERC réel ; seule une enveloppe réussie écrit `contract.schematicPath` et `contract.design{version,generatedAt,schematic{path,tool,library_version,componentCount,erc}}`, replace le canevas en `Draft` via CAS et émet l'événement `revised` existant. Les échecs (`CANVAS_DESIGN_INCOMPLETE`, `CANVAS_DESIGN_UNAVAILABLE`, `CANVAS_DESIGN_GENERATION_FAILED`) laissent la révision et `schematicPath` intacts. Le circuit généré est un échafaudage déterministe, pas une conception conforme aux fiches techniques ; les sélections concrètes, le brochage et les artefacts PCB/STEP/firmware restent séparés. Vérification en état installé : un profil DSH réel a généré un schéma de 20 490 B pour une exigence environnementale (9 blocs, 0 lacune), renvoyé la révision 1→2 en `Draft`, et l'ERC réel a rapporté 0 erreur / 8 avertissements de bibliothèque ; `canvas.schematic` a ensuite chargé 7 composants / 5 réseaux / 23 fils, et le canevas a survécu au redémarrage de DSH.

## Matérialisation du PCB (M25-C)

`hermod_generate_board` et le RPC `design.generate` avec `artifact: "board"` réutilisent la même spécification compilée. Thor écrit `$DSH_HOME/hermod-designs/<canvas>/board.kicad_pcb` avec un placement échafaudage et un routage bicouche simplifié, puis le valide par un DRC réel. Seule une enveloppe réussie écrit `contract.boardPath` et `contract.design.board{path,generatedAt,tool,library_version,componentCount,netCount,trackCount,viaCount,drc}`, ramène le canevas à `Draft` via CAS et émet `revised`. Les violations de niveau error ou les éléments non connectés échouent avec `CANVAS_BOARD_GENERATION_FAILED` ; une spécification incomplète ou Thor absent reste `CANVAS_DESIGN_INCOMPLETE` / `CANVAS_DESIGN_UNAVAILABLE`, sans modifier la révision. Les métadonnées du schéma et du PCB coexistent sous `contract.design`, chacune avec son horodatage. Le workspace marque l'artefact PCB `ready` à partir de `design.board.drc.passed` et supprime l'action de génération répétée. Vérification en état installé : le même canevas a généré une carte de 13 456 B avec 7 composants / 5 réseaux / 27 pistes / 22 vias ; le DRC réel a renvoyé 0 erreur / 0 non connecté / 7 avertissements de bibliothèque de empreintes, la révision est passée à 3 `Draft`, et le workspace a affiché le schéma et le PCB comme `ready`.

## Matérialisation du STEP (M25-D)

`hermod_generate_step` et `design.generate` avec `artifact: "step"` réutilisent `contract.boardPath` : Thor exécute `kicad-cli pcb export step`, et seule une enveloppe réussie écrit `contract.stepPath` et `contract.design.step{path,generatedAt,tool,library_version,bytes}`, ramène le canevas à `Draft` via CAS et émet `revised`. Thor renvoie désormais un `resolvedOutputPath` absolu et la taille du fichier, indépendamment du répertoire de travail de DSH. Une carte absente renvoie `CANVAS_DESIGN_INCOMPLETE`, Thor absent `CANVAS_DESIGN_UNAVAILABLE`, et un échec d'export `CANVAS_STEP_GENERATION_FAILED`, sans modifier la révision. La porte mécanique existante consomme `stepPath` via Magni `magni_geometry_check`, et le workspace marque l'artefact STEP `ready` à partir de `design.step`. Vérification en état installé : un STEP de 42 634 B, de boîte englobante BRep 230,54 × 72,16 × 1,52 mm, a passé le contrôle de contenance dans un boîtier de test l'englobant avec CadQuery 2.8.0 ; face à l'enveloppe 120 × 80 × 30 mm de l'exigence, la carte échafaudage rapporte `OUT_OF_ENCLOSURE`, ce qui a motivé M25-E.

## Matérialisation de carte selon l'enveloppe (M25-E)

`generateBoard` transmet `mechanical.envelope` de la spécification compilée à Thor, qui choisit désormais une grille déterministe lorsqu'une enveloppe existe et conserve le placement sur une ligne sinon. `contract.design.board` enregistre `placement`, `columns`, `rows`, `fitsEnvelope` et l'`envelope` analysée en plus des comptes et preuves DRC. Si aucune grille ne tient, Heimdall mappe `BOARD_ENVELOPE_TOO_SMALL` de l'exécuteur vers `CANVAS_BOARD_ENVELOPE_TOO_SMALL` sans toucher la révision ni `boardPath`. Vérification en état installé : une exigence de 120 × 80 × 30 mm a produit une grille 4 × 2 sur une carte de 70,32 × 58,16 mm avec 0 erreur DRC / 0 non connecté ; la boîte englobante STEP mesure 70,32 × 58,16 × 1,52 mm, et la porte mécanique a réussi face à l'enveloppe de l'exigence avec CadQuery 2.8.0, faisant passer le canevas à `Proposed`.

`generateBoard` enregistre aussi `routingMetrics{hpwlMm,riserLengthMm,busLengthMm,totalTrackLengthMm}` et `laneOrder` de Thor dans `contract.design.board` (`null` s’ils sont absents). La génération du schéma et de la carte inclut les condensateurs de découplage `C1` (100 nF, rail logique) et `C2` (1 uF, rail d’entrée) ; la vérification en état installé a produit une carte 4 × 2 de 8 composants / 27 pistes / 22 vias (67,84 × 58,16 mm, HPWL 220,16 mm, ordre des voies `+3V3 → GND → VIN → SCL → SDA`) avec 0 erreur DRC, un STEP de 42 367 B, un boîtier de 60 755 B avec l’ouverture avant J1, et une porte mécanique réussie (`Proposed`, révision 8).

## Matérialisation du boîtier (M25-F)

`hermod_generate_enclosure` et `design.generate` avec `artifact: "enclosure"` exigent `contract.stepPath` et une enveloppe mécanique compilée. Heimdall normalise les connecteurs de `contract.design.board.connectors` (écrits par la génération de carte) et appelle Magni `generateEnclosure` avec le STEP réel de la carte, l'enveloppe et les connecteurs ; en cas de succès il écrit `contract.enclosure{path,interior,outer,envelope,wallThicknessMm,clearanceMm,floorThicknessMm,supportCount,supports,openingCount,openings,fitsEnvelope,bytes,generatedAt,tool,library_version}` et `contract.design.enclosure`, rouvre `Draft` via CAS et émet `revised`. L'`interior` généré étant écrit dans `contract.enclosure`, la porte mécanique existante (`magni_geometry_check`) contrôle directement la cavité générée, sans modification.

Codes d'erreur : `CANVAS_ENCLOSURE_GENERATION_FAILED` (échec de l'exécuteur), `CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL` (coque incompatible avec l'enveloppe), `CANVAS_DESIGN_INCOMPLETE` (pas de `stepPath` ou d'enveloppe), `CANVAS_DESIGN_UNAVAILABLE` (Magni absent). Aucun ne change la révision ni n'écrit de chemin de boîtier.

Le workspace ajoute l'artefact fixe `enclosure` (source `stepPath`, statut dérivé de `design.enclosure`), une action suivante `generate-enclosure` lorsqu'un STEP existe, et les indices de champ `contract.enclosure` pointent désormais vers cet artefact. L'onglet design de l'Inspector expose 「生成外壳」 (désactivé sans `stepPath`) et affiche le chemin, l'épaisseur, le nombre de supports, l'adaptation à l'enveloppe, les ouvertures de connecteurs (`连接器开孔 J1 · front 12×4 mm`) et le nombre d'octets.

Vérification en état installé : un STEP de carte 70,32 × 58,16 × 1,52 mm dans une enveloppe 120 × 80 × 30 mm a généré une coque ouverte de 45 592 B (parois 2 mm, 4 supports, cavité 78,32 × 66,16 × 8,52 mm), la contenance CadQuery 2.8.0 a passé, révision 2 `Draft` ; une enveloppe 30 × 20 × 10 mm a renvoyé `CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL` avec les 82,32 × 70,16 × 10,52 mm requis.

## Matérialisation du micrologiciel (M25-G)

`hermod_generate_firmware` et `design.generate` avec `artifact: "firmware"` compilent l'exigence, rejettent les lacunes obligatoires et appellent Brokkr `generateFirmware` avec `$DSH_HOME/hermod-designs/<canvas>/firmware`. Brokkr écrit le projet PlatformIO et le manifeste ; Heimdall exécute immédiatement `checkFirmwareProject`, applique la vérification des broches du schéma lorsque le manifeste déclare `pins[]`, et seul un rapport réussi écrit :

La spécification de conception porte désormais un contrat de broches de micrologiciel d'échafaudage : `firmware.mcuRef = "U2"` et `firmware.pins` avec la broche 1 sur le rail logique (`+3V3` avec régulation, sinon `VIN`, `power.vdd`), la broche 2 `GND` (`power.gnd`), et les broches 3/4 `SDA`/`SCL` (`i2c.sda`/`i2c.scl`) lorsqu'un bus I2C, un capteur ou un écran existe ; l'hypothèse précise qu'elles suivent le schéma d'échafaudage déterministe jusqu'à la liaison d'un vrai MCU. `generateFirmware` transmet `mcuRef` et `pins` à Brokkr uniquement lorsque le contrat porte `schematicPath` : un canevas sans schéma génère donc un manifeste sans broches, tandis qu'une génération adossée au schéma déclare le contrat et exécute la correspondance des broches par `firmware.check` sur le netlist réel. `thor_export_schematic` de Thor retire le préfixe `/` des étiquettes locales de la feuille racine dans les noms de réseaux et de broches, afin que `+3V3`/`GND`/`SDA`/`SCL` se comparent directement. `contract.design.firmware` enregistre en plus `mcuRef`, `template` et `header`. Vérification en état installé : le projet natif généré (5 fichiers, 2 086 B, `native-main`, `include/hermod_board.h`) a apparié 4/4 broches au schéma, `firmware.build` a produit `program` 33 496 B en 497 ms, son exécution a imprimé la cible, les quatre correspondances de broches et les ticks 0–2, et l'onglet design du canevas a affiché `native · c · 4 引脚 · U2`, `native-main · include/hermod_board.h` et `U2: 4/4 匹配` sans erreur console.

- `contract.firmwarePath` (répertoire du projet) ;
- `contract.firmwareCheck` (rapport du manifeste) ;
- `contract.firmwareBuild{projectDir, environment}` pour l'action de build Brokkr existante ;
- `contract.design.firmware{path,generatedAt,tool,library_version,target,language,entry,environment,files,bytes,pinCount,languageAdjusted}` ;
- `firmwareBuildResult: null` pour effacer un build obsolète.

Le canevas rouvre `Draft` via CAS et émet `revised`. Erreurs : `CANVAS_FIRMWARE_UNAVAILABLE` (Brokkr absent) et `CANVAS_FIRMWARE_GENERATION_FAILED` (cible/langage non pris en charge, échec du manifeste), sans changer la révision. L'artefact firmware du workspace passe `ready` depuis `firmwareCheck`, l'action suivante entre dans le flux build/check existant, et une action `generate-firmware` apparaît après matérialisation du design. La spécification reconnaît aussi les cibles `native` / `host build` / `simulator` pour les builds CI hors ligne.

Vérification en état installé : une exigence native a généré un projet de 579 B (4 fichiers), la vérification du manifeste a passé, un vrai `pio run` a produit `.pio/build/native/program` 33 432 B en 474 ms, l'artefact firmware du workspace était `ready`, révision 2 `Draft`.

## Vérification de cohérence inter-domaines (M19-A)

`src/cross-domain.ts` est une fonction pure ; elle prend un `DesignTree` et le contrat et produit un `CrossDomainReport` :

```ts
interface CrossDomainReport {
  passed: boolean
  library_version: string
  errors: CrossDomainError[]
  evidence: { kind: string; detail: string }[]
  checks: CrossDomainCheck[]
}
```

Règles vérifiées :

1. **Direction** : le port source d'une arête `provides` / `interface` ne doit pas être `in`, et le port cible ne doit pas être `out`.
2. **Type** : le `kind` des deux ports doit être identique (power / data / mechanical).
3. **Tension** : lorsque les deux extrémités sont power, que la sélection source a `voltageOut` et la cible `voltageMin`/`voltageMax`, la sortie source doit tomber dans la plage cible (tolérance 0,05 V).
4. **Protocole** : lorsque les deux extrémités sont data, des ports spécifiques (`i2c`/`uart`/`usb`/`spi`/`gpio` etc.) et les `interfaces` de la sélection doivent tous deux le prendre en charge ; un composant lié par la BOM du contrat qui ne prend pas en charge son port échoue aussi.
5. **Budget de puissance** : le `powerBudget` du contrat (un nombre ou `{peakCurrentA|peakCurrent}`) ne doit pas dépasser le plus grand `currentMax` parmi les sélections `power.*` liées ; c'est un contrôle de capacité, qui ne somme pas les charges.

Codes d'erreur : `INTERFACE_DIRECTION_MISMATCH`, `INTERFACE_KIND_MISMATCH`, `INTERFACE_VOLTAGE_MISMATCH`, `INTERFACE_PROTOCOL_MISMATCH`, `POWER_BUDGET_EXCEEDED` ; l'outil en lecture seule renvoie `CANVAS_NOT_FOUND` lorsque le canevas n'existe pas.

La porte `cross_domain` transforme ces erreurs en nœuds de décision CCS (champ `interfaces.<edgeId>`, budget de puissance `interfaces.power_budget_exceeded`) et en points de risque `Critical`, avec les options `adjust_upstream` / `adjust_downstream` / `add_adapter` / `defer_with_risk` (budget de puissance : `increase_source` / `reduce_load` / `defer_with_risk`). Les options ne font qu'enregistrer la décision et ne réécrivent jamais la conception automatiquement ; l'ingénieur doit modifier la sélection ou la connexion puis relancer la porte.

Limites actuelles : la vérification n'utilise que les ports explicites et les instantanés de sélection, sans inférer le langage naturel ; les trous de montage/les zones interdites des connecteurs mécaniques ne sont pas encore intégrés ; chaque carte n'ayant qu'une sélection principale, la tension spécifique de différents ports de sortie d'une même carte d'alimentation n'est pas inférée.

## Cohérence des broches du micrologiciel (M19-A2)

`hermod.firmware.json` peut déclarer en option le MCU et le contrat de broches :

```json
{
  "language": "c",
  "target": "esp32s3",
  "entry": "src/main.c",
  "sources": ["src/main.c"],
  "mcuRef": "U1",
  "pins": [
    { "pin": "4", "net": "I2C_SDA", "function": "i2c.sda" },
    { "pin": "5", "net": "I2C_SCL", "function": "i2c.scl" }
  ]
}
```

Comportement de `firmware.check` :

1. Une fois le contrôle de manifeste réussi, si `pins[]` est non vide, le `schematicPath` du contrat est requis, sinon `FIRMWARE_SCHEMATIC_MISSING` est renvoyé.
2. Les `pins[{ref,pin,netName}]` analysés par Thor sont obtenus via `hermodElectrical.exportSchematic` ; un Thor absent ou un export en échec renvoie `FIRMWARE_SCHEMATIC_UNAVAILABLE`.
3. Seul le composant correspondant à `mcuRef` est comparé ; s'il est introuvable, `FIRMWARE_MCU_MISSING` est renvoyé.
4. `pin` doit correspondre exactement (espaces coupés) et `net` doit être exactement égal au `netName` du schéma ; une broche manquante renvoie `FIRMWARE_PIN_MISSING`, une incohérence renvoie `FIRMWARE_PIN_NET_MISMATCH`.
5. Les broches du MCU présentes dans le schéma mais non déclarées dans le manifeste ne comptent que dans `pinCheck.unused` et ne bloquent pas ; des `pin` dupliqués renvoient `FIRMWARE_PIN_DUPLICATE`.
6. `pinCheck{mcuRef,declared,matched,mismatched,missing,unused}` est écrit dans `contract.firmwareCheck` avec les erreurs/preuves ; aucune commande de compilation n'est exécutée.

La comparaison utilise le numéro/le nom des broches du symbole schématique, donc le `pin` du manifeste doit correspondre au numéro de la broche du composant dans le `.kicad_sch` (par ex. `4` ou `GPIO4`) ; les noms de net suivent le `netName` généré par KiCad.

## Service de canevas et RPC Web

Heimdall expose `HermodCanvasService` via `ctx.provide('hermodCanvas', ...)` et enregistre les routes authentifiées `/hermod/*` lorsque `webServer` et `connection` sont tous deux prêts :

- L'authentification réutilise `ctx.connection.admit()` : le navigateur doit détenir le Cookie échangé contre le jeton de connexion, et les requêtes non authentifiées reçoivent 401/403 avant d'entrer dans la logique du canevas.
- Le protocole est l'enveloppe JSON-RPC de DSH : `{type:'client-request', rpcId, method, payload}` → `{type:'server-response', rpcId, result}`.
- Points de terminaison (préfixe de Method côté client `canvas.`) : `list`, `get`, `diagnostics`, `knowledge.metrics`, `open`, `selection.alternate.promote`, `bom.export`, `tree.propose`, `tree.move`, `tree.connect`, `tree.disconnect`, `tree.card.status`, `tree.card.selection-type`, `selection.types`, `selection.candidates`, `selection.bind`, `selection.alternate`, `selection.alternate.remove`, `selection.lock`, `selection.constraints`, `bom.aggregate`, `bom.completeness`, `quotes.refresh`, `manufacturing.generate`, `manufacturing.check`, `manufacturing.handoff`, `debug.cases`, `debug.report`, `debug.confirm`, `debug.resolve`, `debug.upgrades`, `debug.apply-upgrades`, `revise`, `answer`, `assign`, `remove`, `hotspot`, `impact`, `gate`, `mesh`, `schematic`, `workspace`, `drawings.generate`, `drawings.preview`, `firmware.check`, `firmware.build`.
- Chaque élément de `list` porte un `title` déterministe (contrat `requirement.name` → titre de la carte racine de l'arbre de conception → ID du canevas) pour le sélecteur de canevas ; `get` renvoie la chronologie `history` persistée.
- `tree.propose({canvasId,proposal?,expectedRevision?})` génère ou reconstruit l'arbre de conception et renvoie le dernier instantané avec `tree` ; les erreurs structurelles renvoient `CANVAS_TREE_INVALID`.
- `tree.move({canvasId,cardId,parentId,index?})`, `tree.connect({canvasId,from,to,kind,fromPort?,toPort?,label?})`, `tree.disconnect({canvasId,edgeId})`, `tree.card.status({canvasId,cardId,status})`, `tree.card.selection-type(...)` prennent tous en charge `expectedRevision` ; après écriture, ils font `revision + 1` et ramènent à `Draft`.
- `selection.candidates({canvasId,cardId?,selectionType?,text?,mpn?,limit?})` prend le type depuis le `selectionType` de la carte, fusionne les `bom`/`sourcingBom` du contrat et appelle Mimir ; `selection.bind` lie la sélection principale (en réinitialisant les alternatives), `selection.alternate` ajoute une alternative (jusqu'à 8), et une incompatibilité de type renvoie `CANVAS_SELECTION_INVALID`. Un Mimir absent renvoie `CANVAS_SELECTION_UNAVAILABLE`.
- `debug.upgrades({canvasId,caseId})` renvoie les propositions d'amélioration des sessions de débogage réussies ; `debug.apply-upgrades({canvasId,caseId,upgradeIds,expectedRevision?})` génère les nœuds de décision d'amélioration et renvoie `{snapshot,proposals,decisionNodes}` ; une session non réussie ou un ID de proposition expiré renvoie `CANVAS_INVALID_INPUT`.
- Exécution des décisions d'amélioration (M17-A) : les nœuds `upgrade.<cardId>` générés par `debug.apply-upgrades` portent un `upgrade{proposalId,caseId,cardId,kind}` structuré (kind ∈ `power-margin` / `sensing-precision` / `interface-protection` / `mechanical-clearance` / `self-test` / `acceptance`). Lorsque `answer` choisit `apply`, la proposition est écrite de façon déterministe dans `upgrades[]` et `acceptance[]` du contrat de carte ; choisir `defer` écrit `deferredUpgrades[]` et crée un point de risque Warning sur la carte (`contract-field: upgrade.<cardId>`). Répondre à nouveau la même option n'écrit pas deux fois ; une carte absente renvoie `CANVAS_TREE_INVALID` ; le résumé d'événement distingue applied/deferred.
- Revue de sélection (M20-A) : lorsque `answer` résout `selection-review.<cardId>`, `keep` conserve la sélection principale, `switch:<mpn>` promeut après la même re-récupération de candidats et validation de contraintes que `selection.alternate.promote`, et `defer` ou une réponse libre est enregistré dans `selectionReviews[]` du contrat de carte et crée un point de risque Warning. Après le premier apply d'une amélioration liée à la sélection (`power-margin` / `sensing-precision` / `interface-protection` / `mechanical-clearance`), si la carte a une sélection principale et des alternatives, un nœud de revue est généré ; `self-test` / `acceptance` ne le déclenchent pas. Aucune migration de schéma : les revues utilisent des nœuds de décision ordinaires et des contrats de carte libres.
- Lot de revues, annulation et historique (M20-B) : `selection.reviews({canvasId})` renvoie `{cards:[{cardId,cardTitle,currentMpn,locked,reviews,pending,undoable}],pendingCount}` ; `selection.review.batch({canvasId,action:'keep'|'defer',cardIds?,nodeIds?,expectedRevision?})` répond dans l'ordre aux revues en attente correspondantes et renvoie `{snapshot,resolved}` ; `selection.review.undo({canvasId,cardId,decisionId?,expectedRevision?})` renvoie `{snapshot,cardId,decisionId,restoredMpn}`. Avant d'annuler, il vérifie que la sélection principale actuelle correspond encore au changement annulé ; si elle est verrouillée ou modifiée par un remplacement ultérieur, il renvoie `CANVAS_SELECTION_INVALID`.
- Annulation en lot et comparaison inter-canevas (M20-C) : `selection.review.undo.batch({canvasId,cardIds?,expectedRevision?})` renvoie `{snapshot,undone,skipped}` ; `selection.reviews.compare({canvasIds})` renvoie `{canvasIds,canvases,differences,summary}`, les différences étant alignées par titre de carte et type de sélection, avec des valeurs contenant le `mpn` et le `latestChoice` de chaque canevas. La comparaison est en lecture seule, n'écrit aucune révision et n'émet aucun événement.
- Rejeu inter-canevas (M20-D) : `selection.reviews.replay.plan({canvasId,sourceCanvasId,cardIds?})` renvoie `{sourceCanvasId,targetCanvasId,sourceRevision,targetRevision,actions,summary}`, chaque action contenant `action:'copy'|'skip'`, `reason`, `previousMpn`, `sourceMpn`, `copySelection`, `copyAlternates` et `alternateCount` ; lecture seule, sans écriture de révision. `selection.reviews.replay.apply({canvasId,sourceCanvasId,cardIds?,expectedRevision?})` écrit en une fois toutes les cartes rejouables et renvoie `{snapshot,applied,skipped}` : les sélections principales et alternatives sont copiées depuis le canevas source (en conservant l'état verrouillé source), et chaque carte reçoit une trace `choice:'sync'`. Une source identique à la cible renvoie `CANVAS_INVALID_INPUT` ; l'un des deux côtés sans arbre de conception renvoie `CANVAS_TREE_INVALID` ; une révision expirée renvoie `CANVAS_REVISION_CONFLICT`, sans aucune écriture dans ces cas.
- `debug.report({canvasId,symptom,cardIds?,expectedRevision?})` localise le symptôme localement et renvoie `{snapshot,case}` ; `debug.confirm({canvasId,caseId,suggestionId,evidence,passed})` enregistre une suggestion individuelle (une réussite doit porter une preuve), `debug.resolve({canvasId,caseId,resolution,evidence})` enregistre la conclusion globale ; `debug.cases` liste les sessions en lecture seule. Les opérations d'écriture prennent toutes en charge `expectedRevision` et ramènent à `Draft`.
- `bom.aggregate({canvasId})` agrège les sélections principales et la BOM du contrat (déduplication MPN + fabricant, somme des quantités, fusion des devis, risque stock/MOQ/délai), et chaque ligne porte `alternates[]` ; `bom.completeness({canvasId})` renvoie une erreur `SELECTION_MISSING` pour les sélections principales manquantes et des avertissements pour les risques d'approvisionnement ; `bom.export({canvasId})` renvoie un CSV déterministe (avec alternatives et raisons de contrainte) pour le téléchargement par les achats.
- Contraintes dures de sélection et verrouillage (M17-B) : avec `cardId`, `selection.candidates` calcule `eligibility{eligible,missingAttributes,missingPorts,unmetConstraints}` à partir des `requiredAttributes`/`ports` du type de sélection et des `contract.selectionConstraints` de la carte ; les contraintes prennent en charge `min`/`max`/`equals`/`includes`. `selection.bind`/`selection.alternate` refusent les candidats qui ne satisfont pas les contraintes (les lignes fusionnées depuis `contract-bom` en sont exemptées) ; une sélection principale verrouillée ne peut pas être remplacée directement — appeler d'abord `selection.lock({locked:false})`. La liaison fige `attributes`/`ports` du candidat dans `DesignSelection` ; `bom.completeness` renvoie un avertissement `BOM_CONSTRAINT_VIOLATION` lorsqu'un instantané de liaison ne satisfait plus les contraintes actuelles.
- Artefact micrologiciel (M17-C / M19-A2) : `firmware.check({canvasId})` lit le `firmwarePath` du contrat et exécute des contrôles de manifeste déterministes (sans commande de compilation) : `language/target/entry/sources` de `hermod.firmware.json`, existence de l'entrée et des sources, refus des chemins absolus/échappements `..` ; les résultats sont écrits dans `contract.firmwareCheck` (`passed`/`errors`/`evidence`/`manifest`/`pinCheck`/`checkedAt`). Lorsque `mcuRef`/`pins[]` sont déclarés, il compare aussi avec l'export schématique de Thor et `pins[{ref,pin,netName}]` : broche manquante, net incohérent ou MCU absent échouent ; les broches de schéma supplémentaires ne comptent que dans `pinCheck.unused`, sans erreur. Le statut de l'artefact fixe `firmware` de l'espace de travail dérive de l'enregistrement de contrôle ; un échec génère une action suivante `check-firmware`. Codes d'erreur de manifeste : `FIRMWARE_PATH_MISSING`/`FIRMWARE_MANIFEST_MISSING`/`FIRMWARE_MANIFEST_INVALID`/`FIRMWARE_ENTRY_MISSING`/`FIRMWARE_SOURCE_MISSING`/`FIRMWARE_UNSAFE_PATH` ; codes d'erreur de broches ci-dessus.
- Export d'approvisionnement (M18-A) : `bom.export({canvasId})` renvoie un CSV déterministe (`filename`/`rowCount`/`bytes`/`csv`), avec les colonnes MPN, fabricant, quantité, cartes référentes, source, devis, verrouillage, risque, problèmes de contrainte et alternatives ; les lignes BOM gagnent `alternates[]`, agrégeant par sélection principale les alternatives enregistrées sur chaque carte. L'export n'écrit aucune révision et n'accède pas au réseau.
- Promotion d'alternative (M18-A) : `selection.alternate.promote({canvasId,cardId,mpn})` récupère d'abord à nouveau les candidats via Mimir et valide les contraintes dures actuelles de la carte, puis remplace la sélection principale ; la sélection principale d'origine remplacée revient automatiquement dans `alternates[]` (`reason: 原主选型`, la sélection principale d'origine). La promotion est refusée tant que la sélection principale est verrouillée, nécessitant d'abord `selection.lock({locked:false})` ; des détails de candidat manquants ou des contraintes non satisfaites renvoient `CANVAS_SELECTION_INVALID`, et un Mimir absent renvoie `CANVAS_SELECTION_UNAVAILABLE`. La nouvelle sélection principale est écrite via `selectionFromCandidate` avec des instantanés d'attributs/ports et verrouillée.
- Rafraîchissement des devis simulés (M19-B1) : `quotes.refresh({canvasId,cardId?,scenario?,expectedRevision?})` appelle `CanvasQuoteRunner` (relié à Mimir `quoteComponent` par `index.ts`) pour chaque sélection principale à deviser, renvoie `{snapshot,supplier,scenario,retrievedAt,quotes[{cardId,mpn,quantity,offers}]}` et écrit dans `selection.offers` ; un appel peut être limité à une carte via `cardId`, et sans lui rafraîchit toutes les sélections liées. Un adaptateur absent, une charge utile non structurée ou un appel levé renvoient tous `CANVAS_QUOTES_UNAVAILABLE` sans mettre à jour l'arbre ; une sélection vide renvoie `CANVAS_SELECTION_INVALID`. Les scénarios sont validés par l'adaptateur (simulateur : `normal`/`shortage`/`price-spike`/`long-lead`/`no-offer`) ; Heimdall n'interprète pas la sémantique des devis.
- Précontrôle DFM (M19-D) : les `manufacturingPanel{widthMm,heightMm,gapMm,edgeRailMm,minEdgeRailMm,minPanels}` et `manufacturingImpedance{stackup,rules}` optionnels du contrat sont transmis à Thor `checkDfm` ; les `board{segments,closed,widthMm,heightMm}`, `panel{columns,rows,count,utilization}`, `impedance{rules[].computedOhm}` et checks/warnings des résultats sont écrits dans `contract.manufacturing.dfm`. Les erreurs DFM (`EDGE_CUTS_OPEN`, `PANEL_FIT_FAILED`, `IMPEDANCE_OUT_OF_TOLERANCE`, etc.) sont fusionnées dans les erreurs du contrôle de préparation ; lorsque Thor ne fournit pas `checkDfm`, seul un avertissement `MANUFACTURING_DFM_UNAVAILABLE` est ajouté. `manufacturing.handoff({canvasId,expectedRevision?})` lit le paquet de fabrication prêt et calcule le SHA-256 du fichier de carte, de tous les Gerber, des forets et des coordonnées, en écrivant `contract.manufacturingHandoff` (`transport:'local'`, quantité issue de `manufacturingOrder.quantity`, défaut 5) ; aucun accès réseau, et un état non prêt renvoie `CANVAS_MANUFACTURING_NOT_READY`.
- Usine de circuits simulée (M19-E) : `manufacturing.quote({canvasId,quantity?,scenario?,expectedRevision?})` appelle l'adaptateur d'usine avec le contour DFM du paquet de fabrication (contour manquant → `CANVAS_MANUFACTURING_NOT_READY`) et les options de `manufacturingOrder{quantity,layers}` du contrat, renvoie `{quote,snapshot}` et écrit le devis dans `contract.manufacturingQuote` ; `scenario` prend en charge `normal|express|economy` et une valeur invalide renvoie `CANVAS_INVALID_INPUT`. `manufacturing.order({canvasId,expectedRevision?})` vérifie d'abord `manufacturing.check.passed`, `contract.manufacturingHandoff` et `contract.manufacturingQuote`, puis appelle `placeOrder` avec le hachage combiné des SHA-256 des fichiers du manifeste comme empreinte du paquet, renvoie `{order,snapshot}` et écrit `contract.manufacturingOrderReceipt`. Le statut de commande est toujours `simulated` et aucune requête réseau n'est faite ; un état non prêt renvoie `CANVAS_MANUFACTURING_NOT_READY`, une erreur d'adaptateur renvoie `CANVAS_BOARD_HOUSE_UNAVAILABLE`, sans modifier la révision. L'adaptateur peut être remplacé via `CanvasServiceOptions.boardHouse`.
- Paquet de fabrication (M19-C) : `manufacturing.generate({canvasId,expectedRevision?})` exige le `boardPath` du contrat, appelle `CanvasManufacturingRunner` (relié à Thor `exportManufacturing` par `index.ts`), écrit `{generatedAt,boardPath,tool,libraryVersion,files{gerber,drill,position},totalBytes}` et `check{passed,errors,warnings,totals}` dans `contract.manufacturing`, revient à `Draft` via CAS et émet un événement `revised`. `manufacturing.check` lit l'index enregistré, utilise `statSync` pour vérifier chaque fichier, la source de carte, Edge.Cuts, les forets et le nombre de lignes de coordonnées, puis réécrit le résultat de contrôle. Codes d'erreur `CANVAS_MANUFACTURING_SOURCE_MISSING`/`CANVAS_MANUFACTURING_UNAVAILABLE`/`CANVAS_MANUFACTURING_FAILED`/`CANVAS_MANUFACTURING_MISSING` ; les erreurs de complétude BOM et le dernier échec DRC ne produisent que des avertissements `MANUFACTURING_BOM_INCOMPLETE`/`MANUFACTURING_DRC_FAILED`.
- `gate({canvasId,stage,contract?})` partage `runStageGate` avec `hermod_advance_stage` : il exécute les portes de contrat et les contrôles de preuve Thor/Magni, écrit le dernier rapport dans `canvas.gateReports` (un par étape) et renvoie `{result,canvas,report}`.
- `mesh({canvasId,stepPath?,parts?,tolerance?,maxTriangles?})` lit le STEP depuis le `stepPath` ou les `parts` du contrat, appelle `exportMesh` de Magni pour tesseller la vraie géométrie BRep, et renvoie sommets/indices/boîte englobante à plat avec les décalages par pièce ; un Magni absent ou un échec d'export de maillage renvoie `CANVAS_MESH_UNAVAILABLE`.
- `schematic({canvasId,schematicPath?})` appelle `exportSchematic` de Thor avec le `schematicPath` du contrat (ou un paramètre explicite), lit le SVG généré et renvoie `{svg,svgPath,svgBytes,components,nets,componentCount,netCount,wireCount,wires,pins,truncated,geometryTruncated,libraryVersion}` ; la limite SVG est de 2 MB, et un Thor absent, un export en échec ou un fichier illisible renvoie `CANVAS_SCHEMATIC_UNAVAILABLE`. `wires` sont les segments de fil du net attribué, `pins` sont les coordonnées des broches du symbole, leurs UUID et le net de chaque broche ; le canevas associe les références `<desc>` via `nodes[].ref` de la netlist, associe les chemins de fil SVG via les coordonnées de `wires`, et aligne les items ERC/DRC via `pins[].uuid` / `ref+pin` pour des marqueurs au niveau broche. Les `details.violations[].refs/nets/items` des preuves ERC/DRC permettent à la carte de preuve « localiser le schéma » de surligner directement les composants, nets et broches précis en violation.
- La preuve geometry de la porte mécanique vérifie l'assemblage pièce par pièce lorsque le contrat fournit `parts` (`parts` peut remplacer `stepPath` pour satisfaire le champ requis) ; `interferenceRegions` de Magni est persisté avec le rapport de porte, et le canevas les marque par des cadres rouges. Le rapport DRC de la porte électrique conserve les `items[].pos` en violation, que le canevas rend en points rouges.
- `workspace({canvasId})` renvoie la projection des plans en lecture seule (nœuds à quatre niveaux/arêtes typées/actions suivantes) pour la vue plans du canevas ; il n'appelle pas `open`/`gate`, et les révisions et traces Kvasir sont inchangées avant et après la lecture.
- `diagnostics({canvasId})` renvoie `{filename,bundle}` : version de format, heure de génération, notice de confidentialité, environnement d'exécution (Node/plateforme/DSH_HOME/chemin du stockage), instantané du canevas courant, projection des plans et liste des canevas, ainsi que les métriques locales et les 200 dernières lignes de `$DSH_HOME/kvasir-traces.jsonl` ; n'écrit aucune révision, n'émet aucun événement, aucun accès réseau.
- `drawings.generate({canvasId,artifact,expectedRevision?})` génère l'un de `schematic|pcb|bom|step|mechanical-drawing`, en renvoyant `{artifact,tool,libraryVersion,path,bytes?,format?,at,canvas}` en cas de succès ; `drawings.preview({canvasId,artifact})` renvoie en lecture seule `{svg,path,bytes}`, avec un aperçu inline uniquement pour `schematic|pcb|mechanical-drawing`.
- `impact({kind})` est un aperçu en lecture seule : il renvoie les contrôles Thor/Magni déclenchés par le glisser de ce type de module (`known=false` signifie qu'il n'y a pas encore de règle statique).
- Tous les points de terminaison d'écriture prennent en charge `expectedRevision` ; `open` peut initialiser `graph` pour les anciens canevas.
- Les routes sont enregistrées paresseusement via `ctx.inject(['connection','webServer'], ...)` et ne sont pas montées sur les profils headless sans hôte web.

## Aperçu de l'impact en aval

`ImpactRule` associe les champs d'étape aux contrôles d'exécuteur, par exemple :

- `sourcing.components` → `thor/thor_lint_bom` + `magni/magni_interference_check`
- `sourcing.powerBudget` → `thor/thor_check_environment`
- `electrical.netlist` → `thor/thor_export_step`
- `mechanical.enclosure` / `mounting` → `magni/magni_interference_check`

Les règles par défaut sont dans `src/impacts.ts` et peuvent être remplacées par la configuration `impactRules`. Les aperçus du glisser-déposer de modules utilisent `moduleImpactRules` (associant `kind` à des **noms de contrôles de porte**, par ex. `mcu → thor/erc + thor/drc + magni/geometry`), lus via `canvas.impact` ; le canevas utilise le même jeu de noms de contrôles pour lier les cartes de preuve et les types de modules en surbrillance.

## Recommandations Mimir

Après avoir généré les nœuds de décision, Heimdall appelle le service Mimir via `ctx.get('hermodKnowledge')` :

- La requête ne contient que `stage`, `field`, `evidence` et les options candidates ;
- Mimir ne renvoie que des entrées S/A curatées et des promotions approuvées manuellement en A ; les traces de niveau B et les promotions P/Rejeté ne participent pas ;
- Il réécrit une `recommendation` structurée (`optionId` / `tier` / `confidence` / `basis` / `downstream`, les contrôles en aval étant pris dans le `downstream` de l'option recommandée) et synchronise les champs compatibles ainsi que l'historique `recommendation-applied` ;
- Si le service est absent ou si l'appel échoue, il se dégrade silencieusement et les portes ne sont pas affectées.

## Persistance du canevas

Structure du fichier :

```json
{
  "version": "hermod-canvases@1",
  "canvases": [
    {
      "id": "cv_...",
      "stage": "sourcing",
      "state": "Proposed",
      "revision": 4,
      "contract": {},
      "decisionNodes": [],
      "riskHotspots": [],
      "history": []
    }
  ]
}
```

Chaque changement d'état (création, mise à jour de contrat, réponse à une décision, ajout de recommandation, Proposed/Accepted/Rejected, réouverture) est écrit atomiquement avec tmp + rename ; un échec d'écriture n'émet qu'un avertissement et les portes continuent de fonctionner. Au chargement, chaque structure de canevas est validée entrée par entrée pour éviter que des données sales n'entrent dans la machine à états.

Configuration :

| Champ | Valeur par défaut | Description |
|---|---|---|
| `canvasPath` | `$DSH_HOME/hermod-canvases.json` (sinon `.hermod/hermod-canvases.json`) | Fichier de persistance du canevas (`canvasBackend: file`) |
| `canvasBackend` | `file` | Backend de stockage : `file` (JSON local) ou `sqlite` (base partagée) |
| `canvasDatabasePath` | `$DSH_HOME/hermod-canvases.sqlite` | Chemin de la base SQLite (`canvasBackend: sqlite`) |
| `metricsPath` | `$DSH_HOME/hermod-metrics.jsonl` | JSONL de métriques locales ; chaîne vide pour désactiver |

Validation DSH réelle en deux étapes : le processus A crée un canevas, répond à `powerBudget` et progresse vers `Proposed`, puis quitte ; le processus B, avec seulement `canvasPath`, lit le même canevas au démarrage (révision 4, contrat et réponses aux décisions intacts).

## Configuration complémentaire

`recommendations: true` contrôle l'appel à Mimir ; activé par défaut.

## Portes de validation des preuves d'exécuteur

`stageEvidence` lie l'avancement des étapes aux résultats réels des exécuteurs :

| Étape | Contrôle | Champ de chemin | Défaut |
|---|---|---|---|
| `electrical` | `thor.runErc` | `schematicPath` | required / Critical |
| `electrical` | `thor.runDrc` | `boardPath` | required / Critical |
| `mechanical` | `magni.geometryCheck` | `stepPath` | required / Critical |
| `cross_domain` | `magni.feaCheck` | `fea` (entrée structurée) | optional / Warning |
| `cross_domain` | `magni.thermalCheck` | `thermal` (entrée structurée) | optional / Warning |

Déroulement :

1. Les champs de chemin rejoignent le contrat requis de l'étape ; s'ils manquent, la clarification CCS s'exécute toujours et des nœuds de décision sont générés ;
2. Une fois les champs complets, les exécuteurs sont réellement appelés via `ctx.get('hermodElectrical')` / `ctx.get('hermodMechanical')` (une conclusion « déjà fait » fournie par le LLM n'est pas acceptée) ;
3. Tout échec d'un contrôle requis → `blocking.kind = 'executor_failed'`, le canevas reste `Draft`, et le contrôle en échec crée un point de risque `Critical` sur le champ de chemin correspondant (les points de risque identiques sont dédupliqués automatiquement) ;
4. Les contrôles optionnels (`required: false`) ne s'exécutent que si le champ correspondant existe, et un échec ne crée qu'un point de risque `Warning` sans bloquer ; les `fea` / `thermal` de `cross_domain` suivent ce chemin ;
5. Si un service d'exécuteur n'est pas monté → `blocking.kind = 'evidence_unavailable'`, jamais de passage silencieux ;
6. Ce n'est qu'après tout avoir réussi que le canevas atteint `Proposed` ; `executorChecks` est renvoyé avec la sortie de l'outil, incluant `library_version`, les codes d'erreur et les preuves brutes.

Validation DSH réelle : `electrical` (ERC+DRC) et `mechanical` (géométrie STEP) passent tous deux réellement ; la carte de court-circuit fait renvoyer `executor_failed` à `electrical`, le canevas reste `Draft` et `boardPath` reçoit un point de risque `Critical` ; réessayer le même échec ne duplique pas les points de risque.

## Événements

```ts
interface HermodCanvasEvent {
  at: string
  action:
    | 'advance' | 'decision-resolved' | 'accepted' | 'rejected' | 'opened'
    | 'revised' | 'module-assigned' | 'module-removed' | 'hotspot-marked'
    | 'debug-reported' | 'debug-confirmed'
  summary: string
  canvas: CanvasSnapshot
}
```

Publié sur le bus d'événements Cordis sous `hermod/canvas-event` ; Kvasir écoute et écrit des traces de niveau B.

## Configuration

| Champ | Valeur par défaut | Description |
|---|---|---|
| `stageRequirements` | voir `src/stages.ts` | Champs de contrat requis par étape (chemins pointés `a.b` pris en charge) |
| `autoPropose` | `true` | Fait automatiquement passer le canevas de `Draft` à `Proposed` une fois le contrat validé |
| `impactRules` | voir `src/impacts.ts` | Règles d'aperçu d'exécuteur en aval pour les options de décision |
| `moduleImpactRules` | voir `src/impacts.ts` | Règles d'aperçu d'exécuteur en aval pour les types de modules glissés (`kind`) |
| `stageEvidence` | `electrical` : ERC+DRC ; `mechanical` : geometry ; `cross_domain` : FEA+thermal (optionnel) | Règles de preuve d'exécuteur par étape (`executor` / `check` / `pathField` ou `inputField` / `required` / `level`) |

## Développement

```sh
cd dsh-hermod-heimdall
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Couverture des tests : machine à états, réécriture de contrat, réponse aux décisions, acceptation/rejet, déduplication des portes répétées, aperçu en aval, réécriture des recommandations Mimir, publication d'événements, chaîne d'exécution réelle de `defineTool`, ainsi que normalisation/préparation/perte de fichier du paquet de fabrication, normalisation DFM/blocage sur échec, sommes de contrôle du manifeste de livraison, déterminisme/scénarios/entrées invalides des devis d'usine simulée, commande simulée et persistance du reçu, branches non prêt et échec d'adaptateur, revue de sélection après amélioration (conservation/changement/report/échec de contrainte et rattachement workspace), revues en lot, annulation en lot, annulation de changement, analyse d'historique, comparaison inter-canevas et plan/application/raisons d'ignorance/no-op/CAS du rejeu, compilation de spécification, génération schéma/PCB/STEP, génération de boîtier + transmission des connecteurs/écriture des ouvertures + mapping trop petit + artefact workspace, génération de projet firmware + manifeste/build + cible native + mapping d'échec, placement selon l’enveloppe, mapping d’enveloppe trop petite, horodatages par artefact et préparation du workspace (243 tests).

## Montage local dans DSH

```yaml
- insert:
    - id: hermod-heimdall
      name: '/absolute/path/to/dsh-hermod-heimdall/lib/index.js'
      config:
        autoPropose: true
```

```sh
npx @deepseek-ai/dsh@0.2.2-rc.5 --patch /tmp/hermod.cordis.yml --profile web --no-open
```

## Arborescence

- `src/canvas.ts` — types de canevas, machine à états, fusion/écriture par chemin pointé du contrat, tri des points de risque
- `src/stages.ts` — vocabulaire des étapes et exigences de contrat par défaut
- `src/impacts.ts` — règles d'aperçu de l'impact en aval
- `src/advance-stage.ts` — logique centrale des portes (validation de contrat + preuves d'exécuteur, indépendante du transport)
- `src/executors.ts` — clés de service d'exécuteur, types de règles de preuve et validation de l'enveloppe de preuve
- `src/schemas.ts` — schémas de sortie partagés
- `src/cross-domain.ts` — fonctions pures de cohérence inter-domaines, codes d'erreur et options CCS
- `src/selection-review.ts` — champs, options et preuves déterministes de la revue de sélection après amélioration
- `src/design-spec.ts` — compilateur exigence → spécification de conception
- `src/tools.ts` — les 12 outils et le rendu visible par le modèle
- `src/events.ts` — contrat `hermod/canvas-event`
- `src/config.ts` — configuration Schemastery
- `tests/` — machine à états, portes, intégration CCS, chaîne d'exécution réelle de `defineTool`

<p align="center"><img src="https://raw.githubusercontent.com/Hermod-Engine/.github/main/docs/portal/assets/hermod.jpeg" alt="Hermod logo" width="96" height="96"></p>

# dsh-hermod-heimdall

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Docs portal](https://hermod-engine.github.io/.github/)

> Pre-release: Hermod 0.1.0 is published on npm (`dsh-hermod@0.1.0` plus seven plugin packages); the beta can still install from local tarballs.

Hermod's orchestration and gate plugin: it maintains the design-stage state machine, validates stage contracts, generates CCS decision nodes and maintains canvas state. It contains no electrical or mechanical design logic.

## Architecture

[![Heimdall gate and canvas state diagram](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.en.svg)](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.en.svg)

*Draft → Proposed → Accepted / Rejected, deterministic gate evidence, and revision-safe JSON/SQLite persistence.*

## Current status (M25-G: generated firmware materialization)

- DSH/Cordis plugin skeleton: `name = 'hermod-heimdall'`, `inject = ['tools']`
- 12 tools: `hermod_advance_stage`, `hermod_check_cross_domain`, `hermod_generate_design_spec`, `hermod_generate_design`, `hermod_generate_board`, `hermod_generate_step`, `hermod_generate_enclosure`, `hermod_generate_firmware`, `hermod_get_canvas`, `hermod_resolve_decision`, `hermod_resolve_canvas`, `hermod_revise_proposal`
- Cross-domain consistency gate (M19-A): once contract fields are complete, the `cross_domain` stage performs deterministic checks on the design tree's explicit `provides` / `interface` / `depends` connections — port direction, port type, power-rail voltage (source `voltageOut` vs. target `voltageMin`/`voltageMax`, 0.05 V tolerance), data protocol (specific ports and selection `interfaces` must both support it) — and compares the contract `powerBudget` peak current against the largest `currentMax` of bound power selections. Conflicts generate CCS decision nodes (`interfaces.<edgeId>`) and `Critical` hotspots and block stage advancement; when a selection snapshot is missing or ports are absent it only records "not checked" and never guesses. The check does not parse natural language and does not access the network.
- Firmware pin consistency (M19-A2): `hermod.firmware.json` adds optional `mcuRef` and `pins[]{pin,net,function?}`; when `pins[]` is declared, `firmware.check` reads the contract `schematicPath`, calls Thor's schematic-exported `pins[]`, filters MCU pins by `mcuRef` and compares nets one by one. Error codes `FIRMWARE_MCU_MISSING`/`FIRMWARE_PIN_DUPLICATE`/`FIRMWARE_PIN_MISSING`/`FIRMWARE_PIN_NET_MISMATCH`/`FIRMWARE_SCHEMATIC_MISSING`/`FIRMWARE_SCHEMATIC_UNAVAILABLE`; results carry `pinCheck{mcuRef,declared,matched,mismatched,missing,unused}`. Deterministic comparison only; no build is executed.
- Simulated supplier quotes (M19-B1): `quotes.refresh` calls Mimir's supplier adapter (currently a deterministic simulator) for bound primary selections, writes quotes into `DesignSelection.offers`, and the existing BOM rules recompute stock/MOQ/lead-time risk. Supports the `normal`/`shortage`/`price-spike`/`long-lead`/`no-offer` scenarios; a missing adapter returns `CANVAS_QUOTES_UNAVAILABLE`, and invalid payloads or call failures also return structured errors without writing a revision. The live LCSC API adapter will replace it once credentials are configured; the protocol stays the same.
- DFM and handoff manifest (M19-D): `manufacturing.generate`/`manufacturing.check` call Thor `checkDfm` to parse the board outline and optional panelization/impedance specifications, and write `dfm{board,panel,impedance,checks,errors,warnings}` into the manufacturing package record; DFM failures block readiness through `check.errors`. `manufacturing.handoff` only generates, when ready, a local handoff manifest with SHA-256 (board file + Gerbers + drill + position), `transport:'local'`, **without any network upload**. Missing sources/executor failures still return structured errors; a not-ready handoff returns `CANVAS_MANUFACTURING_NOT_READY`.
- Simulated board house (M19-E): `src/board-house.ts` defines a replaceable `BoardHouseAdapter`; the default `SimulatedBoardHouse` deterministically produces unit price, total, panel count and lead time from board-outline size, layer count, quantity and the `normal`/`express`/`economy` scenarios, with `libraryVersion = hermod-board-house@0.1.0`. `manufacturing.quote({canvasId,quantity?,scenario?,expectedRevision?})` reads the DFM board outline and writes `contract.manufacturingQuote`; `manufacturing.order({canvasId,expectedRevision?})` requires a ready manufacturing package, handoff manifest and saved quote, computes a combined SHA-256 over the handoff file checksums, then generates a simulated receipt and writes `contract.manufacturingOrderReceipt`. Both use CAS to return the canvas to `Draft` and emit `revised` events; not-ready returns `CANVAS_MANUFACTURING_NOT_READY`, and a missing/failed adapter returns `CANVAS_BOARD_HOUSE_UNAVAILABLE`. **No network, no real orders, no file uploads**; a real board-house adapter requires credentials and explicit authorization, with the interface unchanged.
- Manufacturing package and readiness gate (M19-C): `manufacturing.generate` calls Thor `exportManufacturing` from the contract `boardPath` to produce Gerbers/drill/placement position, writes the file index into `contract.manufacturing` and returns to `Draft` via CAS; `manufacturing.check` re-verifies disk files, Edge.Cuts, drill and position row counts. A missing source returns `CANVAS_MANUFACTURING_SOURCE_MISSING`; a missing/failed executor returns `CANVAS_MANUFACTURING_UNAVAILABLE`/`CANVAS_MANUFACTURING_FAILED`, none of which changes the revision. BOM gaps and DRC failures are only warnings and do not replace the existing design gates.
- Current canvas persistence contract: decision answers can write `fieldValue` back into the contract, and subsequent gates can omit `contract` and validate the canvas directly
- CCS downstream impact preview: decision options carry the checks `thor` / `magni` will trigger
- Mimir recommendations: decision nodes automatically carry `recommendation{optionId,tier,confidence,basis,downstream}`, while keeping the compatible `recommendedOptionId` / `recommendationBasis` / `recommendationTier` fields (curated S/A + manually approved A-tier promotions; P/Rejected excluded)
- Canvas state machine: `Draft → Proposed → Accepted / Rejected`; editing decisions while `Accepted` / `Rejected` automatically returns the canvas to `Draft`
- Risk hotspots: `Critical / Warning / Info`, sorted by severity
- Publishes `hermod/canvas-event` for Kvasir traces; `DecisionResolution` is available for later Mimir recommendations
- `CanvasStore` atomically persists to `$DSH_HOME/hermod-canvases.json` by default (`.hermod/hermod-canvases.json` without `DSH_HOME`); after a DSH restart, canvases, contracts, decision answers, risk hotspots and history are all restored
- If the persistence file is corrupted, the plugin logs an error at startup and **disables persistence for the session**, never overwriting unknown data; individual invalid canvas entries are skipped with a warning while valid entries load normally
- Canvas backup: before each successful persist, the previous snapshot is copied to `hermod-canvases.json.bak`, so a damaged main file can be inspected and restored manually (DSH will not overwrite it automatically)
- Local metrics: `MetricsRecorder` appends `gate.run` and `canvas.event` to `$DSH_HOME/hermod-metrics.jsonl` (5 MB by default, rotated to `.1`); local only, never uploaded
- Diagnostics bundle: `canvas.diagnostics` locally assembles the canvas snapshot, drawing projection, canvas list, runtime information, the last 200 metrics, Kvasir traces and `hermodKnowledge.recommendationStats` (`null` when Mimir is missing), returning `{filename,bundle}` for canvas download; pure read, no revision change
- Shared storage (M23-A): `canvasBackend: 'file' | 'sqlite'` (default `file`) and `canvasDatabasePath` (default `$DSH_HOME/hermod-canvases.sqlite`). The SQLite backend uses Node's built-in `node:sqlite`, one row per canvas (`id/revision/state/stage/updated_at/snapshot`), rewritten on every change in a `BEGIN IMMEDIATE` transaction, WAL + `busy_timeout=5000`; initialization failure returns `CANVAS_STORE_INVALID` and degrades to in-memory mode without overwriting unknown files. `CanvasStore`'s revision CAS and state machine are unchanged by the backend; JSON file mode keeps `.bak` and atomic writes. Decisions in `.github/docs/adr/0001-shared-canvas-sqlite.md`. Single-identity sharing (M23-B): DSH 0.2.2-rc.5 only provides the `owner` principal, so all authenticated clients share the same SQLite canvas; the canvas client polls `canvas.list` to sync revisions automatically, while actor attribution and member permissions are left for later
- Migration and backup (M23-C): `scripts/migrate-store.mjs --source <hermod-canvases.json> --db <db.sqlite> [--dry-run] [--force] [--json]` imports JSON canvases into SQLite (verified per canvas after writing, source file untouched); `scripts/backup-store.mjs --db <db.sqlite> --out <backup.sqlite> [--force] [--json]` creates and read-back-verifies a backup with `VACUUM INTO`. Normal saves are upsert-only and never delete canvases not seen. Multi-process write coordination (M23-D): SQLite `save` uses per-row CAS (`UPDATE ... WHERE id = ? AND revision = ?`, INSERT for new rows); conflicts roll back the whole batch and throw `CanvasCasConflictError`, and `CanvasStore` reloads the authoritative snapshot before returning `CANVAS_REVISION_CONFLICT`; `dispatchCanvas` calls `syncFromPersistence()` before each request to adopt higher revisions from other processes. The JSON file backend remains single-process
- Change push (M23-E / M30): `subscribe(canvasId, since, handlers)` pushes revisions to persistent subscribers, and the authenticated SSE endpoint `GET /hermod/events?canvasId=<id>&since=<revision>` streams `revision` events with the same payload as `canvas.watch` (a `: ping` heartbeat every 15 seconds; the stream closes on client disconnect or plugin disposal). Local writes wake subscribers through events, external revisions are detected server-side at `watchIntervalMs` (default 1000 ms). `watch({canvasId, since, timeoutMs?})` remains as a read-only long-poll compatibility endpoint: a revision change returns `{changed:true, revision, state, stage, updatedAt}` immediately, a timeout returns `changed:false`, and neither writes a revision or emits events. The canvas prefers SSE and falls back to `canvas.watch`; `dispose()` cleans up timers, closes subscriptions and wakes waiters when the plugin unloads.

## Firmware build (M22-B)

- `firmware.build({canvasId, build?, expectedRevision?})`: first runs the same manifest and optional pin checks as `firmware.check`, then reads the contract `firmwareBuild{projectDir,environment,clean,timeoutSeconds,pioPath}` (call parameters can override) and invokes `hermodFirmware`'s `buildFirmware` (Brokkr), writing `contract.firmwareCheck` and `contract.firmwareBuildResult` in a single CAS and returning to `Draft`. On manifest failure no build runs and `firmwareBuildResult` is set to `null`; a missing Brokkr returns `CANVAS_FIRMWARE_UNAVAILABLE` and does not change the revision.
- The `debug` stage gains the evidence rule `brokkr/firmware` (`pathField: firmwarePath`, `inputField: firmwareBuild`, `requiredWhenPresent: true`): manifest/pin check failures block immediately; when `firmwareBuild` is provided, a real PlatformIO build is executed, and failure returns `executor_failed` and creates a `Critical` hotspot. The build result's `artifacts`, `exitCode` and `outputTail` are kept in evidence `details.build`.
- Workspace firmware artifact status is derived from `firmwareCheck` and `firmwareBuildResult` together; when a build configuration exists but has no result or the build failed, `nextActions` offers 「运行固件构建 / 修复并重新构建固件」 (run firmware build / fix and rebuild firmware).
- Executor evidence gates: in the `electrical` stage Heimdall genuinely calls Thor's ERC/DRC, and in `mechanical` it genuinely calls Magni's STEP geometry check; failures block advancement and automatically create `Critical` hotspots
- Executor services are resolved by key: `hermodElectrical` (Thor) and `hermodMechanical` (Magni); Heimdall does not import downstream source, it only validates the unified evidence envelope
- Design tree: `CanvasSnapshot.tree` organizes engineering proposals as "tree-shaped function cards + typed dependency edges", with a deterministic template of 17 cards / 10 connections generated from the proposal contract; structural validation covers the unique root, parent-child cycles, duplicate IDs and port references
- Design tree editing: `tree.move` (change parent/order; root moves and moves into descendants are rejected), `tree.connect`/`tree.disconnect` (port type/direction validation), `tree.card.status` (Proposed ↔ Accepted/Rejected); `cardReadiness` computes readiness/blocking reasons from the parent card and incoming-edge source states
- Component selection and BOM (P2): cards carry `selectionType` (multi-level types such as `sense.temperature.i2c` are supported), one primary selection `selection` and up to 8 alternates `alternates`; `selection.candidates` merges the Mimir candidate pool with the contract BOM; `selection.bind` / `selection.alternate` validate type compatibility; `bom.aggregate` deduplicates by MPN + manufacturer and aggregates quantity/quote/risk; `bom.completeness` produces gate results for missing selections and stock/MOQ/lead-time
- Upgrade proposal window (P4): after a debug session passes, `createUpgradeProposals` generates deterministic upgrade proposals per candidate function card (power margin, sensing precision, interface protection, assembly clearance, self-test logging, etc.; IDs fixed by case + card); `debug.upgrades` lists them read-only, and `debug.apply-upgrades` converts selected proposals into `upgrade.<cardId>` CCS decision nodes (apply/defer), returning to `Draft` after write-back
- Selection review (M20-A): when an upgrade applies and the card already has alternates, a `selection-review.<cardId>` decision node is generated automatically. The options are `keep`, `switch:<mpn>` (not offered while the primary selection is locked) and `defer`; switching reuses `promoteAlternate`'s Mimir candidate re-fetch and card hard-constraint validation, and failures are rejected before answering, so no answered-but-unswitched decision is left behind. Results are written to the card contract `selectionReviews[]`; `defer`/free-form answers additionally create a Warning hotspot (`contract-field: selection-review.<cardId>`). `hermod_resolve_decision` and the canvas RPC share the same service path, and workspace attaches review nodes to their card and ranks them as the highest-priority decision action.
- Review batch, undo and history (M20-B): `selection.reviews` read-only returns per-card review history, pending nodes and the undoable latest switch; `selection.review.batch` answers pending reviews in batch with `keep`/`defer` (`switch` must be handled card by card), rejecting before writing if any card is missing; `selection.review.undo` only undoes the latest switch that still matches the current primary selection, requires the primary selection to be unlocked, and reuses alternate promotion's candidate re-fetch and hard-constraint re-check. Undo writes `choice:'undo'` and `undoesDecisionId`; `keep`/`switch`/`undo` clear the card's defer/free-form Warning hotspots when no pending review remains. Workspace nodes gain read-only `selectionReviews[]` for canvas history display, with no persistence schema migration.
- Batch undo and cross-canvas comparison (M20-C): `selection.review.undo.batch` undoes the latest switches of multiple cards in one call; with explicit `cardIds`, if any card is not undoable the write is rejected before it happens, and when omitted, locked/expired cards are skipped with reasons in `skipped[]`. `selection.reviews.compare` read-only compares the primary selections and latest review results of one or more canvases, aligned by "title + selection type", returning three kinds of differences: `selection` / `history` / `missing`. Neither adds persistence fields.
- Cross-canvas replay (M20-D): `selection.reviews.replay.plan` read-only generates a replay plan — using the source canvas's primary selections and alternates as the target, it gives per card `copy` / `skip` with reasons (target locked, type mismatch, source selection snapshot not satisfying the target `selectionConstraints`, already identical, card missing in target). `selection.reviews.replay.apply` writes all replayable cards in one pass under target-canvas CAS: it copies the primary selection (preserving the locked state, updating `boundAt` and the replay-source note) and alternates, and appends a `choice:'sync'` `selectionReviews` trace (`decisionId = sync:<sourceCanvasId>:<sourceCardId>`), returning `{snapshot,applied,skipped}`. When everything is skipped, no revision is written; source canvas history is not copied, natural language is not parsed, and no persistence schema is added.
- Workspace read model (M16-A): `canvas.workspace` deterministically projects the snapshot into a `product → domain → card → artifact` four-layer graph; cards/artifacts carry stage arrays, evidence badges, readiness and stable-ID `nextActions`; pure read, no revision write, no events. Artifact nodes carry `source{field,path}` (resolved from `schematicPath` / `boardPath` / `stepPath|parts`) and `drawing` (the `contract.drawings[artifact]` record)
- Drawing generation workflow (M16-B): `drawings.generate` resolves the source path per artifact and calls Thor `exportSchematic`/`exportPcb`/`exportBom`/`exportStep` or Magni `exportDrawing`; on success it writes `contract.drawings[artifact]` (`step` also writes back `stepPath`), returns to `Draft` via CAS and emits the existing `revised` event; `drawings.preview` read-only returns inline SVG (2 MB limit). A missing source returns `DRAWING_SOURCE_MISSING` without changing the revision; a missing executor returns `DRAWING_EXECUTOR_UNAVAILABLE`; execution failure returns `DRAWING_GENERATION_FAILED`
- Knowledge flywheel metrics (M21-F): `knowledge.metrics` read-only calls `hermodKnowledge.recommendationStats`, returns Mimir's deterministic adoption statistics (totals/tiers/targets/divergence/staleness) and normalizes them to JSON; a missing Mimir or failed metrics returns `CANVAS_KNOWLEDGE_UNAVAILABLE`. It writes no revision, emits no events and does not read the canvas. The canvas top 「知识飞轮」 (knowledge flywheel) panel consumes this endpoint.
- Real-device debugging (P3): `CanvasSnapshot.debugCases` persists debug sessions; `debug.report` deterministically localizes free-text symptoms to at most 5 candidate function cards and generates suggestions per card; `debug.confirm` requires evidence when marking a suggestion passed, and only when all pass is the session set to `confirmed`; `debug.resolve` supports overall engineer confirmation. On the session's first confirmation a `debug-confirmed` event is published for Kvasir to silently write B-tier traces

## Contract with the DSH platform

DSH plugins are Cordis plugins (`apply(ctx, config)`); model-visible tools are registered with `ctx.tools.register(defineTool(...))`.

- Tool parameter and output schemas use DSH's native `ParameterSchemaSpec` / `ValueSchemaSpec`, **not Zod**.
- Plugin configuration uses `@deepseek-ai/schemastery`.
- Registration is an effect: tools are automatically unregistered when the plugin unloads; `defineTool` validates model parameters before `execute`.
- Version lock: `@deepseek-ai/dsh-tools@0.2.2-rc.5` (npm `latest` points to the old `0.0.1-rc.1`).

## Tools

| Tool | Purpose |
|---|---|
| `hermod_advance_stage` | Validates the stage contract; missing fields return `clarification_required` + decision nodes; `cross_domain` also runs the cross-domain consistency check; advances the canvas on pass |
| `hermod_check_cross_domain` | Read-only cross-domain consistency check returning `passed` / `library_version` / `errors` / `evidence` / `checks`; does not write the canvas |
| `hermod_generate_design_spec` | Compiles a requirement into a deterministic design specification (blocks, selection types, power tree, interfaces, mechanical envelope, firmware target, artifact plan and gaps); read-only |
| `hermod_generate_design` | Materializes the design spec into a real KiCad schematic through Thor, runs ERC, writes `schematicPath` and reopens `Draft`; rejects required gaps before calling the executor |
| `hermod_generate_board` | Materializes the same spec into a real two-layer KiCad PCB through Thor, runs DRC, writes `boardPath` and reopens `Draft`; unconnected or error-level DRC fails the tool |
| `hermod_generate_step` | Exports the generated board as STEP through Thor, writes `stepPath` and reopens `Draft`; fails when `boardPath` is missing or STEP export fails |
| `hermod_get_canvas` | Reads the canvas: state, contract, decision nodes, answers, risk hotspots |
| `hermod_resolve_decision` | Records an engineer's choice: `optionId` / `freeText` / `fieldValue`, optionally written back into the contract |
| `hermod_resolve_canvas` | Runs `accept` / `reject` on a `Proposed` canvas |
| `hermod_revise_proposal` | Applies a structured proposal patch and returns the list of changed fields; automatically returns to `Draft` |

## Canvas model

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

- **Decision node**: evidence summary, 2-4 options, the cost/risk/downstream impact of each option, a mandatory free-text escape hatch, an optional structured recommendation payload `recommendation{optionId,tier,confidence,basis,downstream}` (filled by Mimir; old fields kept for compatibility) and an optional `resolution`.
- **State machine**: any decision edit while in `Accepted` / `Rejected` automatically returns the canvas to `Draft` and records `reopened` in `history`.
- **Contract write-back**: when `hermod_resolve_decision` is given `fieldValue`, it writes back into `contract` via a dot path; the next `hermod_advance_stage` may omit `contract`.
- **Deduplication**: repeated gates on the same field do not generate duplicate unresolved decision nodes.
- **Design graph**: `graph` stores slots and placed modules; dragging modules and applying revisions both do `revision + 1` and return `Accepted` / `Rejected` to `Draft`. Every write accepts an optional `expectedRevision`; version mismatch returns `CANVAS_REVISION_CONFLICT`.
- **Revision diff**: after merging the contract, `revise` returns `changes[{path,before,after}]` so the UI can show the changes before re-validating.
- **Evidence cards**: `gateReports` stores the latest gate's `checks` (tool / passed / library_version / errors / evidence / details) and gate evidence per stage, for cross-session display in the canvas.
- **Design tree**: `tree` stores `{rootId,cards,edges,source}`. Cards carry `kind` (function/interface/selection/electrical/mechanical/code/test/risk), `status` (Proposed → … → Frozen), ports (power/data/mechanical) and card contracts; `edges` express depends/provides/interface/mechanical, and port references must exist on both endpoint cards. `designTreeErrors` is deterministic structural validation; invalid trees are never persisted. Cards may also carry `selectionType`, `selection` (primary selection) and `alternates`; both binding and BOM aggregation go through deterministic validation.

## Design tree generation

`HermodCanvasService.proposeTree(canvasId, proposal?, expectedRevision?)` reads requirements from the contract `requirement` (can be overridden by an explicit `proposal`) and calls `createDesignTree` to generate a deterministic template: below the root function card it branches into 「供电与能源 / 主控与感知 / 人机交互 / 结构与装配 / 固件与逻辑」 (power & energy / MCU & sensing / human-machine interaction / structure & assembly / firmware & logic), and builds 5V/3.3V power, I2C/UART, mechanical assembly and test dependency edges. The result is written into `tree` via `CanvasStore.attachTree`, `revision + 1`, `Accepted` / `Rejected` automatically return to `Draft`, and a `revised` canvas event is emitted for Kvasir traces. The same requirements generate the same skeleton, so later edits produce reviewable diffs.

Design tree editing is pure functions + atomic write-back: `moveCard` changes parent/order and re-orders sibling `order`, rejecting root moves, self-references and moves into descendants; `connectCards` validates the edge type (provides→power / interface→data / mechanical→mechanical), port existence and direction (the source must not be `in`, the target must not be `out`), and rejects duplicate connections; `disconnectEdge` removes the specified connection; `setCardStatus` only allows explicit state transitions (Proposed → Accepted/Rejected, Accepted/Rejected → Proposed). `cardReadiness` returns `{ready,blockers}`: the parent card and the source cards of all incoming edges must be Accepted/Verified/Frozen, otherwise a readable blocking reason is given.

## Requirement-to-design specification (M25-A)

`buildDesignSpec(contract)` is a pure, deterministic compiler that turns the contract requirement into a design specification: functional blocks with selection types, input/regulated power rails and consumers, typed interfaces, a mechanical envelope and material, a firmware target/language, an artifact plan (`schematic` / `board` / `step` / `firmware` / `bom`, all `planned`) and explicit gaps. It does not select a concrete component, invent a pin map, or claim that an artifact exists.

The `hermod_generate_design_spec` tool and the authenticated `design.spec` RPC expose the same result read-only. `canvasId` reads the stored contract; `requirement` compiles a standalone requirement; when both are supplied the requirement fields override. Unsupported features (camera, motor, LoRa, cellular, Ethernet, industrial buses, audio) become `required` gaps instead of guesses, and defaults such as input voltage or MCU family are recorded in `assumptions`. The compiler writes no canvas revision and emits no events.

## Schematic materialization (M25-B)

`hermod_generate_design` and the authenticated `design.generate` RPC compile the current contract with `buildDesignSpec`, reject required gaps before touching an executor, then call Thor's `generateSchematic` with a deterministic output path (`$DSH_HOME/hermod-designs/<canvas>/schematic.kicad_sch`). Thor writes the KiCad file and validates it with real ERC; only a passing envelope writes `contract.schematicPath` and `contract.design{version,generatedAt,schematic{path,tool,library_version,componentCount,erc}}`, returns the canvas to `Draft` through CAS and emits the existing `revised` event. Failures (`CANVAS_DESIGN_INCOMPLETE`, `CANVAS_DESIGN_UNAVAILABLE`, `CANVAS_DESIGN_GENERATION_FAILED`) leave the revision and `schematicPath` untouched. The generated circuit is a deterministic scaffold, not a datasheet-accurate design; concrete selections, pin maps and PCB/STEP/firmware artifacts remain separate. Installed-state verification: a real DSH profile generated a 20,490 B schematic for an environmental requirement (9 blocks, 0 gaps), returned revision 1→2 in `Draft`, and real ERC reported 0 errors / 8 library warnings; `canvas.schematic` then loaded 7 components / 5 nets / 23 wires, and the canvas survived a DSH restart.

## PCB materialization (M25-C)

`hermod_generate_board` and the `design.generate` RPC with `artifact: "board"` reuse the same compiled specification. Thor writes `$DSH_HOME/hermod-designs/<canvas>/board.kicad_pcb` with scaffold placement and simplified two-layer routing, then validates it with real DRC. Only a passing envelope writes `contract.boardPath` and `contract.design.board{path,generatedAt,tool,library_version,componentCount,netCount,trackCount,viaCount,drc}`, returns the canvas to `Draft` through CAS and emits `revised`. Error-level violations or unconnected items fail with `CANVAS_BOARD_GENERATION_FAILED`; incomplete specifications and missing Thor remain `CANVAS_DESIGN_INCOMPLETE` / `CANVAS_DESIGN_UNAVAILABLE`, and none of them move the revision. Schematic and board metadata coexist under `contract.design`, each with its own timestamp. The workspace marks the PCB artifact `ready` from `design.board.drc.passed` and removes the repeated generation action. Installed-state verification: the same canvas generated a 13,456 B board with 7 components / 5 nets / 27 tracks / 22 vias; real DRC returned 0 errors / 0 unconnected / 7 footprint-library warnings, revision moved to 3 `Draft`, and the workspace showed both schematic and PCB as `ready`.

## STEP materialization (M25-D)

`hermod_generate_step` and `design.generate` with `artifact: "step"` reuse `contract.boardPath`: Thor runs `kicad-cli pcb export step`, and only a passing envelope writes `contract.stepPath` plus `contract.design.step{path,generatedAt,tool,library_version,bytes}`, returns the canvas to `Draft` through CAS and emits `revised`. Thor now returns an absolute `resolvedOutputPath` and the file size, so the path remains valid regardless of the DSH working directory. A missing board returns `CANVAS_DESIGN_INCOMPLETE`, missing Thor returns `CANVAS_DESIGN_UNAVAILABLE`, and export failures return `CANVAS_STEP_GENERATION_FAILED`; none change the revision. The existing mechanical gate consumes `stepPath` through Magni `magni_geometry_check`, and the workspace marks the STEP artifact `ready` from `design.step`. Installed-state verification: a 42,634 B STEP with a 230.54 × 72.16 × 1.52 mm BRep bounding box passed containment against a containing test enclosure with CadQuery 2.8.0; against the requirement’s 120 × 80 × 30 mm envelope the scaffold board reports `OUT_OF_ENCLOSURE`, which motivated M25-E.

## Envelope-aware board materialization (M25-E)

`generateBoard` passes the compiled specification’s `mechanical.envelope` to Thor, which now chooses a deterministic grid when an envelope exists and preserves the original single-row layout when it does not. `contract.design.board` records `placement`, `columns`, `rows`, `fitsEnvelope` and the parsed `envelope` alongside the existing counts and DRC evidence. When no grid can fit, Heimdall maps the executor’s `BOARD_ENVELOPE_TOO_SMALL` to `CANVAS_BOARD_ENVELOPE_TOO_SMALL` and leaves the revision and `boardPath` untouched. Installed-state verification: a 120 × 80 × 30 mm requirement produced a 4 × 2 grid on a 70.32 × 58.16 mm board with 0 DRC errors / 0 unconnected, the STEP bounding box measured 70.32 × 58.16 × 1.52 mm, and the mechanical gate passed against the requirement envelope with CadQuery 2.8.0, moving the canvas to `Proposed`.

`generateBoard` also stores Thor’s `routingMetrics{hpwlMm,riserLengthMm,busLengthMm,totalTrackLengthMm}` and `laneOrder` in `contract.design.board` (both `null` when absent). Schematic and board generation include decoupling capacitors `C1` (100 nF logic rail) and `C2` (1 uF input rail); installed-state verification generated a 4 × 2 board of 8 components / 27 tracks / 22 vias (67.84 × 58.16 mm, HPWL 220.16 mm, lane order `+3V3 → GND → VIN → SCL → SDA`) with 0 DRC errors, a 42,367 B STEP, a 60,755 B enclosure with the J1 front opening, and a passing mechanical gate (`Proposed`, revision 8).

## Enclosure materialization (M25-F)

`hermod_generate_enclosure` and `design.generate` with `artifact: "enclosure"` require `contract.stepPath` and a compiled mechanical envelope. Heimdall normalizes connector descriptors from `contract.design.board.connectors` (written by board generation) and calls Magni `generateEnclosure` with the real board STEP, envelope and connectors; on success it writes `contract.enclosure{path,interior,outer,envelope,wallThicknessMm,clearanceMm,floorThicknessMm,supportCount,supports,openingCount,openings,fitsEnvelope,bytes,generatedAt,tool,library_version}` and `contract.design.enclosure` with the same core fields, returns the canvas to `Draft` through CAS and emits `revised`. Because the generated `interior` lands in `contract.enclosure`, the existing mechanical gate's `magni_geometry_check` containment uses the generated cavity without any gate changes.

Error codes: `CANVAS_ENCLOSURE_GENERATION_FAILED` (executor failure), `CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL` (shell cannot fit the requirement envelope), `CANVAS_DESIGN_INCOMPLETE` (no `stepPath` or no envelope), and `CANVAS_DESIGN_UNAVAILABLE` (Magni missing). None of them changes the revision or writes an enclosure path.

The workspace adds a fixed `enclosure` artifact (source `stepPath`, status from `design.enclosure`), a `generate-enclosure` next action when a STEP exists, and `contract.enclosure` field hints now land on that artifact. The canvas Inspector's design tab exposes 「生成外壳」 (disabled until `stepPath` exists) and shows the path, wall thickness, support count, envelope fit, connector openings (`连接器开孔 J1 · front 12×4 mm`) and byte count.

Installed-state verification: a 70.32 × 58.16 × 1.52 mm board STEP inside a 120 × 80 × 30 mm envelope generated a 45,592 B open-top shell (2 mm walls, 4 supports, interior 78.32 × 66.16 × 8.52 mm), CadQuery 2.8.0 containment passed, revision moved to 2 `Draft`; a 30 × 20 × 10 mm envelope returned `CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL` with the required 82.32 × 70.16 × 10.52 mm.

## Firmware materialization (M25-G)

`hermod_generate_firmware` and `design.generate` with `artifact: "firmware"` compile the requirement, reject required spec gaps, and call Brokkr `generateFirmware` with `$DSH_HOME/hermod-designs/<canvas>/firmware`. Brokkr writes the PlatformIO project and manifest; Heimdall immediately runs `checkFirmwareProject`, applies the schematic pin check when the manifest declares pins, and only a passing report writes:

The design spec now carries a scaffold firmware pin contract: `firmware.mcuRef = "U2"` and `firmware.pins` with pin 1 on the logic rail (`+3V3` with regulation, otherwise `VIN`, `power.vdd`), pin 2 `GND` (`power.gnd`), and pins 3/4 `SDA`/`SCL` (`i2c.sda`/`i2c.scl`) when an I2C bus, sensor or display exists; the assumption notes these follow the deterministic schematic scaffold until a real MCU is bound. `generateFirmware` forwards `mcuRef` and `pins` to Brokkr only when the contract carries `schematicPath`, so pinless canvases still generate an unchecked manifest while schematic-backed generation declares the contract and runs `firmware.check` pin matching against the real netlist. Thor's `thor_export_schematic` now strips KiCad's root-sheet `/` prefix from net and pin names so `+3V3`/`GND`/`SDA`/`SCL` compare directly. `contract.design.firmware` additionally records `mcuRef`, `template` and `header`. Installed-state verification: the generated native project (5 files, 2,086 B, `native-main`, `include/hermod_board.h`) matched 4/4 pins against the schematic, `firmware.build` produced `program` 33,496 B in 497 ms, executing it printed the target, four pin mappings and ticks 0–2, and the canvas design tab showed `native · c · 4 引脚 · U2`, `native-main · include/hermod_board.h` and `U2: 4/4 匹配` with no console errors.

- `contract.firmwarePath` (project directory);
- `contract.firmwareCheck` (the manifest report);
- `contract.firmwareBuild{projectDir, environment}` so the existing Brokkr build action is ready;
- `contract.design.firmware{path,generatedAt,tool,library_version,target,language,entry,environment,files,bytes,pinCount,languageAdjusted}`;
- `firmwareBuildResult: null` to clear a stale build.

The canvas reopens `Draft` through CAS and emits `revised`. Errors: `CANVAS_FIRMWARE_UNAVAILABLE` (Brokkr missing) and `CANVAS_FIRMWARE_GENERATION_FAILED` (unsupported target/language, manifest check failure), neither changing the revision. The workspace firmware artifact becomes `ready` from `firmwareCheck`, the next action becomes the existing build/check flow, and a `generate-firmware` action appears before generation once a design has been materialized. The design spec also recognizes `native` / `host build` / `simulator` targets for offline CI builds.

Installed-state verification: a native requirement generated a 579 B project (4 files), the manifest check passed, a real `pio run` produced `.pio/build/native/program` 33,432 B in 474 ms, the workspace firmware artifact was `ready`, and revision moved to 2 `Draft`.

## Cross-domain consistency check (M19-A)

`src/cross-domain.ts` is a pure function; it takes a `DesignTree` and the contract and outputs a `CrossDomainReport`:

```ts
interface CrossDomainReport {
  passed: boolean
  library_version: string
  errors: CrossDomainError[]
  evidence: { kind: string; detail: string }[]
  checks: CrossDomainCheck[]
}
```

Rules checked:

1. **Direction**: the source port of a `provides` / `interface` edge must not be `in`, and the target port must not be `out`.
2. **Type**: the `kind` of both ports must match (power / data / mechanical).
3. **Voltage**: when both ends are power, the source selection has `voltageOut` and the target has `voltageMin`/`voltageMax`, the source output must fall within the target range (0.05 V tolerance).
4. **Protocol**: when both ends are data, specific ports (`i2c`/`uart`/`usb`/`spi`/`gpio` etc.) and the selection `interfaces` must both support it; a part bound by the contract BOM also fails if it does not support its port.
5. **Power budget**: the contract `powerBudget` (a number or `{peakCurrentA|peakCurrent}`) must not exceed the largest `currentMax` among bound `power.*` selections; this is a capacity check and does not sum loads.

Error codes: `INTERFACE_DIRECTION_MISMATCH`, `INTERFACE_KIND_MISMATCH`, `INTERFACE_VOLTAGE_MISMATCH`, `INTERFACE_PROTOCOL_MISMATCH`, `POWER_BUDGET_EXCEEDED`; the read-only tool returns `CANVAS_NOT_FOUND` when the canvas does not exist.

The `cross_domain` gate turns these errors into CCS decision nodes (field `interfaces.<edgeId>`, power budget `interfaces.power_budget_exceeded`) and `Critical` hotspots, with the options `adjust_upstream` / `adjust_downstream` / `add_adapter` / `defer_with_risk` (power budget: `increase_source` / `reduce_load` / `defer_with_risk`). Options only record the decision and never rewrite the design automatically; the engineer must change the selection or connection and re-run the gate.

Current boundaries: the check uses only explicit ports and selection snapshots and does not infer natural language; mechanical mounting holes/connector keep-out areas are not yet integrated; each card has only one primary selection, so it does not infer the specific voltage of different output ports on the same power card.

## Firmware pin consistency (M19-A2)

`hermod.firmware.json` may optionally declare the MCU and pin contract:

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

`firmware.check` behavior:

1. After the manifest check passes, if `pins[]` is non-empty, the contract `schematicPath` is required; otherwise `FIRMWARE_SCHEMATIC_MISSING` is returned.
2. Thor's parsed `pins[{ref,pin,netName}]` are obtained via `hermodElectrical.exportSchematic`; a missing Thor or failed export returns `FIRMWARE_SCHEMATIC_UNAVAILABLE`.
3. Only the component matching `mcuRef` is compared; if it is not found, `FIRMWARE_MCU_MISSING` is returned.
4. `pin` must match exactly (whitespace trimmed) and `net` must exactly equal the schematic `netName`; a missing pin returns `FIRMWARE_PIN_MISSING`, a mismatch returns `FIRMWARE_PIN_NET_MISMATCH`.
5. Schematic MCU pins not declared in the manifest only count toward `pinCheck.unused` and do not block; duplicate `pin`s return `FIRMWARE_PIN_DUPLICATE`.
6. `pinCheck{mcuRef,declared,matched,mismatched,missing,unused}` is written into `contract.firmwareCheck` together with errors/evidence; no build command is executed.

The comparison uses the schematic symbol's pin numbers/names, so the manifest `pin` should match the component pin number in the `.kicad_sch` (e.g. `4` or `GPIO4`); net names follow KiCad's generated `netName`.

## Canvas service and Web RPC

Heimdall exposes `HermodCanvasService` via `ctx.provide('hermodCanvas', ...)`, and registers authenticated routes `/hermod/*` once both `webServer` and `connection` are ready:

- Authentication reuses `ctx.connection.admit()`: the browser must hold the Cookie exchanged from the login token, and unauthenticated requests get 401/403 before entering canvas logic.
- The protocol is DSH's JSON-RPC envelope: `{type:'client-request', rpcId, method, payload}` → `{type:'server-response', rpcId, result}`.
- Endpoints (client Method prefix `canvas.`): `list`, `get`, `diagnostics`, `knowledge.metrics`, `open`, `selection.alternate.promote`, `bom.export`, `tree.propose`, `tree.move`, `tree.connect`, `tree.disconnect`, `tree.card.status`, `tree.card.selection-type`, `selection.types`, `selection.candidates`, `selection.bind`, `selection.alternate`, `selection.alternate.remove`, `selection.lock`, `selection.constraints`, `bom.aggregate`, `bom.completeness`, `quotes.refresh`, `manufacturing.generate`, `manufacturing.check`, `manufacturing.handoff`, `debug.cases`, `debug.report`, `debug.confirm`, `debug.resolve`, `debug.upgrades`, `debug.apply-upgrades`, `revise`, `answer`, `assign`, `remove`, `hotspot`, `impact`, `gate`, `mesh`, `schematic`, `workspace`, `drawings.generate`, `drawings.preview`, `firmware.check`, `firmware.build`.
- `list` items carry a deterministic `title` (contract `requirement.name` → design-tree root card title → canvas ID) for the canvas switcher; `get` returns the persisted `history` lifecycle timeline.
- `tree.propose({canvasId,proposal?,expectedRevision?})` generates or rebuilds the design tree and returns the latest snapshot with `tree`; structural errors return `CANVAS_TREE_INVALID`.
- `tree.move({canvasId,cardId,parentId,index?})`, `tree.connect({canvasId,from,to,kind,fromPort?,toPort?,label?})`, `tree.disconnect({canvasId,edgeId})`, `tree.card.status({canvasId,cardId,status})`, `tree.card.selection-type(...)` all support `expectedRevision`; after write-back they do `revision + 1` and return to `Draft`.
- `selection.candidates({canvasId,cardId?,selectionType?,text?,mpn?,limit?})` takes the type from the card `selectionType`, merges the contract `bom`/`sourcingBom` and calls Mimir; `selection.bind` binds the primary selection (resetting alternates), `selection.alternate` adds an alternate (up to 8), and type incompatibility returns `CANVAS_SELECTION_INVALID`. A missing Mimir returns `CANVAS_SELECTION_UNAVAILABLE`.
- `debug.upgrades({canvasId,caseId})` returns upgrade proposals for debug sessions that have passed; `debug.apply-upgrades({canvasId,caseId,upgradeIds,expectedRevision?})` generates upgrade decision nodes and returns `{snapshot,proposals,decisionNodes}`; a session that has not passed or an expired proposal ID returns `CANVAS_INVALID_INPUT`.
- Upgrade decision execution (M17-A): `upgrade.<cardId>` nodes generated by `debug.apply-upgrades` carry a structured `upgrade{proposalId,caseId,cardId,kind}` (kind ∈ `power-margin` / `sensing-precision` / `interface-protection` / `mechanical-clearance` / `self-test` / `acceptance`). When `answer` chooses `apply`, the proposal is deterministically written into the card contract's `upgrades[]` and `acceptance[]`; choosing `defer` writes `deferredUpgrades[]` and creates a Warning hotspot on that card (`contract-field: upgrade.<cardId>`). Re-answering the same option does not write twice; a missing card returns `CANVAS_TREE_INVALID`; the event summary distinguishes applied/deferred.
- Selection review (M20-A): when `answer` resolves `selection-review.<cardId>`, `keep` keeps the primary selection, `switch:<mpn>` promotes after the same candidate re-fetch and constraint validation as `selection.alternate.promote`, and `defer` or a free-form answer is recorded in the card contract `selectionReviews[]` and creates a Warning hotspot. After the first apply of a selection-related upgrade (`power-margin` / `sensing-precision` / `interface-protection` / `mechanical-clearance`), if the card has a primary selection and alternates, a review node is generated; `self-test` / `acceptance` do not trigger it. No schema migration: reviews use ordinary decision nodes and free-form card contracts.
- Review batch, undo and history (M20-B): `selection.reviews({canvasId})` returns `{cards:[{cardId,cardTitle,currentMpn,locked,reviews,pending,undoable}],pendingCount}`; `selection.review.batch({canvasId,action:'keep'|'defer',cardIds?,nodeIds?,expectedRevision?})` answers matching pending reviews in order and returns `{snapshot,resolved}`; `selection.review.undo({canvasId,cardId,decisionId?,expectedRevision?})` returns `{snapshot,cardId,decisionId,restoredMpn}`. Before undoing, it verifies that the current primary selection still matches the switch being undone; if it is locked or has been changed by a later swap, it returns `CANVAS_SELECTION_INVALID`.
- Batch undo and cross-canvas comparison (M20-C): `selection.review.undo.batch({canvasId,cardIds?,expectedRevision?})` returns `{snapshot,undone,skipped}`; `selection.reviews.compare({canvasIds})` returns `{canvasIds,canvases,differences,summary}`, with differences aligned by card title and selection type and values containing each canvas's `mpn` and `latestChoice`. Comparison is read-only, writes no revision and emits no events.
- Cross-canvas replay (M20-D): `selection.reviews.replay.plan({canvasId,sourceCanvasId,cardIds?})` returns `{sourceCanvasId,targetCanvasId,sourceRevision,targetRevision,actions,summary}`, where each action contains `action:'copy'|'skip'`, `reason`, `previousMpn`, `sourceMpn`, `copySelection`, `copyAlternates` and `alternateCount`; read-only, no revision write. `selection.reviews.replay.apply({canvasId,sourceCanvasId,cardIds?,expectedRevision?})` writes all replayable cards at once and returns `{snapshot,applied,skipped}`: primary selections and alternates are copied from the source canvas (preserving the source locked state), and each card gets a `choice:'sync'` trace. A source identical to the target returns `CANVAS_INVALID_INPUT`; either side without a design tree returns `CANVAS_TREE_INVALID`; a stale revision returns `CANVAS_REVISION_CONFLICT`, with no writes in any of these cases.
- `debug.report({canvasId,symptom,cardIds?,expectedRevision?})` localizes the symptom locally and returns `{snapshot,case}`; `debug.confirm({canvasId,caseId,suggestionId,evidence,passed})` records a single suggestion (a pass must carry evidence), `debug.resolve({canvasId,caseId,resolution,evidence})` records the overall conclusion; `debug.cases` lists sessions read-only. Write operations all support `expectedRevision` and return to `Draft`.
- `bom.aggregate({canvasId})` aggregates primary selections and the contract BOM (MPN + manufacturer dedup, quantity summation, quote merging, stock/MOQ/lead-time risk), and each row carries `alternates[]`; `bom.completeness({canvasId})` returns a `SELECTION_MISSING` error for missing primary selections and warnings for procurement risks; `bom.export({canvasId})` returns deterministic CSV (with alternates and constraint reasons) for procurement download.
- Selection hard constraints and locking (M17-B): with `cardId`, `selection.candidates` computes `eligibility{eligible,missingAttributes,missingPorts,unmetConstraints}` from the selection type's `requiredAttributes`/`ports` and the card's `contract.selectionConstraints`; constraints support `min`/`max`/`equals`/`includes`. `selection.bind`/`selection.alternate` reject candidates that do not satisfy the constraints (rows merged from `contract-bom` are exempt); a locked primary selection cannot be replaced directly — call `selection.lock({locked:false})` first. Binding snapshots the candidate's `attributes`/`ports` into `DesignSelection`; `bom.completeness` returns a `BOM_CONSTRAINT_VIOLATION` warning when a binding's snapshot no longer satisfies current constraints.
- Firmware artifact (M17-C / M19-A2): `firmware.check({canvasId})` reads the contract `firmwarePath` and runs deterministic manifest checks (no build commands): `hermod.firmware.json`'s `language/target/entry/sources`, entry and source existence, absolute-path/`..` escape rejection; results are written to `contract.firmwareCheck` (`passed`/`errors`/`evidence`/`manifest`/`pinCheck`/`checkedAt`). When `mcuRef`/`pins[]` are declared, it also compares against Thor's schematic export and `pins[{ref,pin,netName}]`: missing pin, mismatched net or missing MCU all fail; extra schematic pins only count toward `pinCheck.unused` and do not error. The workspace's fixed `firmware` artifact status is derived from the check record; failure generates a `check-firmware` next action. Manifest error codes include `FIRMWARE_PATH_MISSING`/`FIRMWARE_MANIFEST_MISSING`/`FIRMWARE_MANIFEST_INVALID`/`FIRMWARE_ENTRY_MISSING`/`FIRMWARE_SOURCE_MISSING`/`FIRMWARE_UNSAFE_PATH`; pin error codes are listed above.
- Procurement export (M18-A): `bom.export({canvasId})` returns deterministic CSV (`filename`/`rowCount`/`bytes`/`csv`), with columns MPN, manufacturer, quantity, referencing cards, source, quote, lock, risk, constraint issues and alternates; BOM rows gain `alternates[]`, aggregating each card's registered alternates by primary selection. Export writes no revision and does not access the network.
- Alternate promotion (M18-A): `selection.alternate.promote({canvasId,cardId,mpn})` first re-fetches candidates via Mimir and validates the card's current hard constraints, then replaces the primary selection; the replaced original primary selection automatically returns to `alternates[]` (`reason: 原主选型`, the original primary selection). Promotion is rejected while the primary selection is locked, requiring `selection.lock({locked:false})` first; missing candidate details or unmet constraints return `CANVAS_SELECTION_INVALID`, and a missing Mimir returns `CANVAS_SELECTION_UNAVAILABLE`. The new primary selection is written via `selectionFromCandidate` with attribute/port snapshots and locked.
- Simulated quote refresh (M19-B1): `quotes.refresh({canvasId,cardId?,scenario?,expectedRevision?})` calls `CanvasQuoteRunner` (wired to Mimir `quoteComponent` by `index.ts`) for each primary selection to be quoted, returns `{snapshot,supplier,scenario,retrievedAt,quotes[{cardId,mpn,quantity,offers}]}` and writes into `selection.offers`; a single call can be limited to one card via `cardId`, and when omitted it refreshes all bound selections. A missing adapter, an unstructured payload or a thrown call all return `CANVAS_QUOTES_UNAVAILABLE` without updating the tree; an empty selection returns `CANVAS_SELECTION_INVALID`. Scenarios are validated by the adapter (simulator: `normal`/`shortage`/`price-spike`/`long-lead`/`no-offer`); Heimdall does not interpret quote semantics.
- DFM pre-check (M19-D): the contract's optional `manufacturingPanel{widthMm,heightMm,gapMm,edgeRailMm,minEdgeRailMm,minPanels}` and `manufacturingImpedance{stackup,rules}` are passed to Thor `checkDfm`; the results' `board{segments,closed,widthMm,heightMm}`, `panel{columns,rows,count,utilization}`, `impedance{rules[].computedOhm}` and checks/warnings are written into `contract.manufacturing.dfm`. DFM errors (`EDGE_CUTS_OPEN`, `PANEL_FIT_FAILED`, `IMPEDANCE_OUT_OF_TOLERANCE`, etc.) merge into the readiness check errors; when Thor does not provide `checkDfm`, only a `MANUFACTURING_DFM_UNAVAILABLE` warning is added. `manufacturing.handoff({canvasId,expectedRevision?})` reads the ready manufacturing package and computes SHA-256 for the board file, all Gerbers, the drill and position files, writing `contract.manufacturingHandoff` (`transport:'local'`, quantity from `manufacturingOrder.quantity`, default 5); no network access, and not-ready returns `CANVAS_MANUFACTURING_NOT_READY`.
- Simulated board house (M19-E): `manufacturing.quote({canvasId,quantity?,scenario?,expectedRevision?})` calls the board-house adapter with the manufacturing package's DFM board outline (missing outline returns `CANVAS_MANUFACTURING_NOT_READY`) and the options from the contract `manufacturingOrder{quantity,layers}`, returning `{quote,snapshot}` and writing the quote into `contract.manufacturingQuote`; `scenario` supports `normal|express|economy` and invalid values return `CANVAS_INVALID_INPUT`. `manufacturing.order({canvasId,expectedRevision?})` first verifies `manufacturing.check.passed`, `contract.manufacturingHandoff` and `contract.manufacturingQuote`, then calls `placeOrder` with the combined hash of the handoff files' SHA-256 values as the package fingerprint, returning `{order,snapshot}` and writing `contract.manufacturingOrderReceipt`. The order status is always `simulated` and no network request is made; not-ready returns `CANVAS_MANUFACTURING_NOT_READY`, adapter errors return `CANVAS_BOARD_HOUSE_UNAVAILABLE`, and neither changes the revision. The adapter can be replaced via `CanvasServiceOptions.boardHouse`.
- Manufacturing package (M19-C): `manufacturing.generate({canvasId,expectedRevision?})` requires the contract `boardPath`, calls `CanvasManufacturingRunner` (wired to Thor `exportManufacturing` by `index.ts`), writes `{generatedAt,boardPath,tool,libraryVersion,files{gerber,drill,position},totalBytes}` and `check{passed,errors,warnings,totals}` into `contract.manufacturing`, CAS-returns to `Draft` and emits a `revised` event. `manufacturing.check` reads the recorded index, uses `statSync` to verify every file, the board source, Edge.Cuts, drill and position row counts, then writes the check result back. Error codes `CANVAS_MANUFACTURING_SOURCE_MISSING`/`CANVAS_MANUFACTURING_UNAVAILABLE`/`CANVAS_MANUFACTURING_FAILED`/`CANVAS_MANUFACTURING_MISSING`; BOM completeness errors and the latest DRC failure only produce `MANUFACTURING_BOM_INCOMPLETE`/`MANUFACTURING_DRC_FAILED` warnings.
- `gate({canvasId,stage,contract?})` shares `runStageGate` with `hermod_advance_stage`: it runs contract gates and Thor/Magni evidence checks, writes the latest report into `canvas.gateReports` (one per stage) and returns `{result,canvas,report}`.
- `mesh({canvasId,stepPath?,parts?,tolerance?,maxTriangles?})` reads STEP from the contract `stepPath` or `parts`, calls Magni's `exportMesh` to tessellate the real BRep geometry, and returns flat vertices/indices/bounding box with per-part offsets; a missing Magni or failed mesh export returns `CANVAS_MESH_UNAVAILABLE`.
- `schematic({canvasId,schematicPath?})` calls Thor's `exportSchematic` with the contract `schematicPath` (or an explicit parameter), reads the generated SVG and returns `{svg,svgPath,svgBytes,components,nets,componentCount,netCount,wireCount,wires,pins,truncated,geometryTruncated,libraryVersion}`; the SVG limit is 2 MB, and a missing Thor, failed export or unreadable file returns `CANVAS_SCHEMATIC_UNAVAILABLE`. `wires` are the wire segments of the assigned net, `pins` are symbol pin coordinates, UUIDs and the net each pin belongs to; the canvas matches `<desc>` reference designators by netlist `nodes[].ref`, matches SVG wire paths by `wires` coordinates, and aligns ERC/DRC items by `pins[].uuid` / `ref+pin` for pin-level markers. The `details.violations[].refs/nets/items` of ERC/DRC evidence let the evidence card "locate schematic" directly highlight violating components, nets and specific pins.
- The mechanical gate's geometry evidence checks the assembly part by part when the contract provides `parts` (`parts` can replace `stepPath` to satisfy the required field); Magni's `interferenceRegions` is persisted with the gate report, and the canvas marks them with red boxes. The electrical gate's DRC report keeps violation `items[].pos`, which the canvas renders as red dots.
- `workspace({canvasId})` returns the read-only drawing projection (four-layer nodes/typed edges/next actions) for the canvas drawing view; it does not call `open`/`gate`, and revisions and Kvasir traces are unchanged before and after the read.
- `diagnostics({canvasId})` returns `{filename,bundle}`: format version, generation time, privacy notice, runtime (Node/platform/DSH_HOME/store path), the current canvas snapshot, drawing projection and canvas list, plus local metrics and the last 200 lines of `$DSH_HOME/kvasir-traces.jsonl`; writes no revision, emits no events, no network access.
- `drawings.generate({canvasId,artifact,expectedRevision?})` generates one of `schematic|pcb|bom|step|mechanical-drawing`, returning `{artifact,tool,libraryVersion,path,bytes?,format?,at,canvas}` on success; `drawings.preview({canvasId,artifact})` read-only returns `{svg,path,bytes}`, with inline preview only for `schematic|pcb|mechanical-drawing`.
- `impact({kind})` is a read-only preview: it returns the Thor/Magni checks triggered by dragging that module type (`known=false` means there is no static rule yet).
- All write endpoints support `expectedRevision`; `open` can initialize `graph` for older canvases.
- Routes are registered lazily via `ctx.inject(['connection','webServer'], ...)` and are not mounted on headless profiles without a web host.

## Downstream impact preview

`ImpactRule` maps stage fields to executor checks, for example:

- `sourcing.components` → `thor/thor_lint_bom` + `magni/magni_interference_check`
- `sourcing.powerBudget` → `thor/thor_check_environment`
- `electrical.netlist` → `thor/thor_export_step`
- `mechanical.enclosure` / `mounting` → `magni/magni_interference_check`

Default rules live in `src/impacts.ts` and can be overridden via the `impactRules` config. Module drag-and-drop previews use `moduleImpactRules` (mapping `kind` to **gate check names**, e.g. `mcu → thor/erc + thor/drc + magni/geometry`), read through `canvas.impact`; the canvas uses the same set of check names to link evidence cards and module types for highlighting.

## Mimir recommendations

After generating decision nodes, Heimdall calls the Mimir service via `ctx.get('hermodKnowledge')`:

- Requests contain only `stage`, `field`, `evidence` and candidate options;
- Mimir only returns curated S/A entries and promotions manually approved as A; B-tier traces and P/Rejected promotions do not participate;
- It writes back a structured `recommendation` (`optionId` / `tier` / `confidence` / `basis` / `downstream`, with downstream checks taken from the recommended option's `downstream`) and syncs the compatible fields and the `recommendation-applied` history;
- When the service is missing or the call fails, it degrades silently and gates are unaffected.

## Canvas persistence

File structure:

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

Every state change (creation, contract update, decision answer, recommendation attachment, Proposed/Accepted/Rejected, reopening) is written atomically with tmp + rename; write failures only warn and gates keep working. On load, each canvas structure is validated entry by entry to keep dirty data out of the state machine.

Configuration:

| Field | Default | Description |
|---|---|---|
| `canvasPath` | `$DSH_HOME/hermod-canvases.json` (otherwise `.hermod/hermod-canvases.json`) | Canvas persistence file (`canvasBackend: file`) |
| `canvasBackend` | `file` | Storage backend: `file` (local JSON) or `sqlite` (shared database) |
| `canvasDatabasePath` | `$DSH_HOME/hermod-canvases.sqlite` | SQLite database path (`canvasBackend: sqlite`) |
| `metricsPath` | `$DSH_HOME/hermod-metrics.jsonl` | Local metrics JSONL; set to an empty string to disable |

Real DSH two-stage verification: process A creates a canvas, answers `powerBudget` and advances to `Proposed`, then exits; process B, given only `canvasPath`, reads the same canvas on startup (revision 4, contract and decision answers intact).

## Additional configuration

`recommendations: true` controls whether Mimir is called; enabled by default.

## Executor evidence gates

`stageEvidence` binds stage advancement to real executor results:

| Stage | Check | Path field | Default |
|---|---|---|---|
| `electrical` | `thor.runErc` | `schematicPath` | required / Critical |
| `electrical` | `thor.runDrc` | `boardPath` | required / Critical |
| `mechanical` | `magni.geometryCheck` | `stepPath` | required / Critical |
| `cross_domain` | `magni.feaCheck` | `fea` (structured input) | optional / Warning |
| `cross_domain` | `magni.thermalCheck` | `thermal` (structured input) | optional / Warning |

Flow:

1. Path fields join the stage's required contract; when missing, CCS clarification still runs and decision nodes are generated;
2. Once the fields are complete, executors are called genuinely via `ctx.get('hermodElectrical')` / `ctx.get('hermodMechanical')` (an LLM-supplied "already done" conclusion is not accepted);
3. Any required check failure → `blocking.kind = 'executor_failed'`, the canvas stays `Draft`, and the failed check creates a `Critical` hotspot on the corresponding path field (identical hotspots are deduplicated automatically);
4. Optional checks (`required: false`) run only when the corresponding field exists, and failure only creates a `Warning` hotspot without blocking; `cross_domain`'s `fea` / `thermal` follow this path;
5. When an executor service is not mounted → `blocking.kind = 'evidence_unavailable'`, never a silent pass;
6. Only after everything passes does the canvas reach `Proposed`; `executorChecks` is returned with the tool output, including `library_version`, error codes and raw evidence.

Real DSH verification: `electrical` (ERC+DRC) and `mechanical` (STEP geometry) both genuinely pass; the short-circuit board makes `electrical` return `executor_failed`, the canvas stays `Draft`, and `boardPath` gets a `Critical` hotspot; retrying the same failure does not duplicate hotspots.

## Events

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

Published on the Cordis event bus as `hermod/canvas-event`; Kvasir listens and writes B-tier traces.

## Configuration

| Field | Default | Description |
|---|---|---|
| `stageRequirements` | see `src/stages.ts` | Contract fields required per stage (dot paths like `a.b` supported) |
| `autoPropose` | `true` | Automatically advance the canvas from `Draft` to `Proposed` after the contract passes |
| `impactRules` | see `src/impacts.ts` | Downstream executor preview rules for decision options |
| `moduleImpactRules` | see `src/impacts.ts` | Downstream executor preview rules for dragged module types (`kind`) |
| `stageEvidence` | `electrical`: ERC+DRC; `mechanical`: geometry; `cross_domain`: FEA+thermal (optional) | Stage executor evidence rules (`executor` / `check` / `pathField` or `inputField` / `required` / `level`) |

## Development

```sh
cd dsh-hermod-heimdall
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Test coverage: state machine, contract write-back, decision answering, accept/reject, duplicate-gate deduplication, downstream preview, Mimir recommendation write-back, event publishing, the real `defineTool` execution path, plus manufacturing package normalization/readiness checks/file loss, DFM normalization/failure blocking, handoff manifest checksums, simulated board house quote determinism/scenarios/invalid input, simulated ordering and receipt persistence, not-ready and adapter-failure branches, post-upgrade selection review keep/switch/defer/constraint failure and workspace attribution, batch reviews, batch undo, switch undo, history parsing, cross-canvas comparison and replay plan/apply/skip reasons/no-op/CAS, design spec compilation, schematic/PCB/STEP generation, enclosure generation + connector forwarding/opening write-back + too-small mapping + workspace artifact, firmware project generation + manifest/build wiring + native target + failure mapping, envelope-aware placement, too-small envelope mapping, per-artifact timestamps and workspace readiness (243 tests).

## Mounting locally into DSH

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

## Layout

- `src/canvas.ts` — canvas types, state machine, contract merge/dot-path writes, hotspot sorting
- `src/stages.ts` — stage vocabulary and default contract requirements
- `src/impacts.ts` — downstream impact preview rules
- `src/advance-stage.ts` — gate core logic (contract validation + executor evidence, transport-independent)
- `src/executors.ts` — executor service keys, evidence rule types and evidence envelope validation
- `src/schemas.ts` — shared output schemas
- `src/cross-domain.ts` — cross-domain consistency pure functions, error codes and CCS options
- `src/selection-review.ts` — deterministic fields, options and evidence for post-upgrade selection review
- `src/design-spec.ts` — requirement-to-design specification compiler
- `src/tools.ts` — the 12 tools and model-visible rendering
- `src/events.ts` — `hermod/canvas-event` contract
- `src/config.ts` — Schemastery configuration
- `tests/` — state machine, gates, CCS integration, real `defineTool` execution path

<p align="center"><img src="https://raw.githubusercontent.com/Hermod-Engine/.github/main/docs/portal/assets/hermod.jpeg" alt="Hermod logo" width="96" height="96"></p>

# dsh-hermod-heimdall — Hermod orchestration and checkpoints

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · [Docs portal](https://hermod-engine.github.io/.github/)

> Pre-release: `dsh-hermod@0.1.0` is published on npm as part of the Hermod bundle.

Heimdall is the conductor of Hermod. It owns the design workflow behind the canvas: compiling a requirement into a design specification, generating real artifacts through the executors, running the six checkpoints, turning missing information into decision cards, projecting the design tree into the drawing workspace, and persisting every change safely.

## What it does for you

- **Turns a requirement into a design specification.** `buildDesignSpec` derives function blocks (including temperature, humidity, pressure and IMU sensing, plus USB data interfaces with a CDC/HID descriptor skeleton and an I²C device table), power rails, interfaces, enclosure envelope, side-wall ventilation slots for environmental sensing, an optional lid derived from lid/cover wording (vented when airflow is needed), firmware target and an artifact plan — and lists unsupported requests as explicit required gaps instead of guessing.
- **Generates real artifacts through the executors.** From the product inspector you generate schematic, PCB, STEP, enclosure and firmware. Each generation runs the appropriate real check (ERC, DRC, manifest/pin check), only writes the contract path on success, resets the canvas to `Draft` and never advances the revision on failure.
- **Runs six deterministic checkpoints.** Proposal → selection → electrical → mechanical → cross-domain → debug. Each gate calls the real executor services, stores a report in `gateReports`, and blocks with structured errors when evidence is missing or failing.
- **Asks instead of failing when information is missing.** Missing contract fields or cross-domain conflicts become decision cards with options, knowledge-backed recommendations and a free-text option. Answers write back to the contract; deferred or custom choices create risk hotspots.
- **Keeps the design coherent.** Selection binding with hard constraints and lock, BOM aggregation/export, alternate promotion, post-upgrade selection review with batch/undo and cross-canvas compare/replay, debug sessions, upgrade proposals and manufacturing/DFM/handoff/simulated board-house flows all run through one revision-safe service.
- **Powers the workspace and live collaboration.** A read-only projection builds 产品 → 域 → 功能卡 → 交付物 nodes, typed edges and prioritized next actions. SQLite persistence supports multi-process row-level CAS; SSE streams push changes to open canvases.
- **Keeps a local audit trail.** Canvas events and executor results feed Kvasir traces and a local diagnostic bundle, without uploading anything.

## Architecture at a glance

[![Heimdall gate flow](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.en.svg)](https://raw.githubusercontent.com/Hermod-Engine/dsh-hermod-heimdall/main/docs/diagrams/gate-flow.en.svg)

*Requirement compilation, artifact generation, stage checkpoints, evidence collection and Kvasir trace reflux.*

## Use it from the canvas

You normally interact with Heimdall through the Hermod canvas:

1. Describe the product in the requirement form and generate the suggested engineering tree.
2. Read the design specification and generate schematic, PCB, STEP, enclosure and firmware from the product inspector.
3. Run checkpoints and review evidence cards; answer decision cards or add contract fields as needed.
4. Bind selections, review BOM risks, export manufacturing files, record debug sessions and apply upgrades.

## Tools and endpoints

Model-visible tools include:

| Tool | Purpose |
| --- | --- |
| `hermod_generate_design_spec` | Compile a requirement into a design specification with gaps and assumptions |
| `hermod_generate_design` | Generate schematic, PCB, STEP, enclosure or firmware from the specification |
| `hermod_generate_board`, `hermod_generate_step`, `hermod_generate_enclosure`, `hermod_generate_firmware` | Individual artifact generation shortcuts |
| `hermod_advance_stage` | Run a stage checkpoint against a contract |
| `hermod_check_cross_domain` | Read-only interface and power-budget consistency check |
| `hermod_resolve_decision`, `hermod_revise_proposal` | Answer a decision card or revise a proposal |
| `hermod_get_canvas`, `hermod_resolve_canvas` | Read or locate a canvas |

The authenticated `/hermod/*` bridge exposes the same capabilities to the web UI as JSON-RPC, plus `GET /hermod/events` for SSE updates. Key endpoint groups: `canvas.*` (list/get/open/revise/answer/gate/workspace/schematic/mesh/tree.*), `design.spec` / `design.generate`, `drawings.*`, `selection.*`, `bom.*`, `quotes.refresh`, `manufacturing.*`, `debug.*`, `firmware.*`, `knowledge.metrics`, `canvas.diagnostics`.

## Configuration

| Field | Default | Purpose |
| --- | --- | --- |
| `stageRequirements` | see `src/stages.ts` | Contract fields required per stage (dot paths supported) |
| `autoPropose` | `true` | Automatically advance from `Draft` to `Proposed` after the contract passes |
| `impactRules` | see `src/impacts.ts` | Downstream check preview for decision options |
| `moduleImpactRules` | see `src/impacts.ts` | Downstream check preview for dragged module types |
| `stageEvidence` | electrical: ERC+DRC; mechanical: geometry; cross_domain: FEA+thermal (optional) | Executor evidence rules per stage |
| `canvasBackend` | `file` | `file` (JSON with `.bak`) or `sqlite` (multi-process, row CAS) |
| `canvasDatabasePath` | `$DSH_HOME/hermod-canvases.sqlite` | SQLite canvas database path |
| `watchIntervalMs` | `1000` | External revision polling interval for subscriptions |

## Data and privacy

Canvases, contracts, history, gate reports, traces, metrics and generated designs remain under `$DSH_HOME` (default `~/.dsh`). The diagnostics bundle is assembled locally and never uploaded; it includes a deterministic summary of open decisions, failed gate checks, failed artifacts, debug cases and environment flags. Use `scripts/migrate-store.mjs` and `scripts/backup-store.mjs` (shipped with the package) to migrate JSON canvases to SQLite or create verified backups.

## Limits

- Cross-domain checks rely on structured contract data and selection snapshots; they do not parse natural-language descriptions.
- Sharing uses a single authenticated identity until DSH supports multiple principals.
- JSON storage is single-process; use the SQLite backend for multi-process or team use.
- Optional FEA/thermal checks are advisory and carry confidence levels; they never act as standalone hard gates.

## Development

```sh
cd dsh-hermod-heimdall
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

See [Status and limits](https://github.com/Hermod-Engine/.github/blob/main/docs/status.md) and the [documentation portal](https://hermod-engine.github.io/.github/).

/**
 * CCS canvas types and the in-memory state machine owned by Heimdall.
 *
 * The canvas is a visible design-decision artifact: a decision node explains
 * why a field needs clarification, options describe cost/risk/downstream
 * impact, and risk hotspots point back at the node or contract field they
 * concern. Mimir supplies recommendations later; Kvasir records the history.
 */

import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DESIGN_STAGES, type DesignStage } from './stages.js'
import { designTreeErrors, type DesignTree } from './design-tree.js'
import { isDebugCase, type DebugCase } from './debug.js'
import { isUpgradeDecisionRef, type UpgradeDecisionRef } from './upgrades.js'

export const STORE_VERSION = 'hermod-canvases@1'

/**
 * Pluggable canvas persistence. Implementations are synchronous: the store
 * keeps the authoritative in-memory state and calls `save` after each
 * mutation. `save` writes the given snapshots but must not delete rows it was
 * not told about, so multiple writers cannot silently drop each other's
 * canvases. `load` must throw `CanvasError('CANVAS_STORE_INVALID')` when the
 * backing store cannot be read, so the plugin can fall back to memory without
 * overwriting unknown data.
 */
export interface CanvasPersistence {
  readonly kind: 'file' | 'sqlite'
  /** Backing file path, surfaced in logs and diagnostic bundles. */
  readonly path: string
  load(): CanvasSnapshot[]
  /**
   * Persist snapshots. With `expectations`, each row is written only when its
   * stored revision still equals the expected value (`null` means "new row");
   * a mismatch throws `CanvasCasConflictError` and must roll back the batch.
   * Without expectations, the snapshots are upserted unconditionally.
   */
  save(
    canvases: CanvasSnapshot[],
    expectations?: ReadonlyMap<string, number | null>,
  ): void
}

/** Raised by row-level CAS backends when another writer advanced the row. */
export class CanvasCasConflictError extends Error {
  readonly canvasId: string
  readonly expected: number | null
  readonly actual: number | null

  constructor(canvasId: string, expected: number | null, actual: number | null) {
    super(
      `Canvas ${canvasId} changed in another session (expected revision ${
        expected ?? 'new'
      }, found ${actual ?? 'missing'}).`,
    )
    this.name = 'CanvasCasConflictError'
    this.canvasId = canvasId
    this.expected = expected
    this.actual = actual
  }
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

export const CANVAS_STATES = ['Draft', 'Proposed', 'Accepted', 'Rejected'] as const
export type CanvasState = (typeof CANVAS_STATES)[number]

export const RISK_LEVELS = ['Critical', 'Warning', 'Info'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

export const IMPACT_LEVELS = ['low', 'medium', 'high'] as const
export type ImpactLevel = (typeof IMPACT_LEVELS)[number]

export const EXECUTORS = ['thor', 'magni', 'brokkr'] as const
export type ExecutorId = (typeof EXECUTORS)[number]

/** A preview of what an executor will check once an option is chosen. */
export interface DownstreamImpactPreview {
  executor: ExecutorId
  check: string
}

export interface DecisionOption {
  id: string
  label: string
  description: string
  cost: ImpactLevel
  risk: ImpactLevel
  downstream: DownstreamImpactPreview[]
}

/** What the engineer chose in response to a decision node. */
export interface DecisionResolution {
  optionId?: string
  /** Free-text escape hatch; may accompany or replace an option. */
  freeText?: string
  /** Value written back into the contract field, when supplied. */
  fieldValue?: JsonValue
  resolvedAt: string
}

export interface DecisionNode {
  id: string
  /** Contract field path this node clarifies, e.g. `powerBudget.peakCurrent`. */
  field: string
  title: string
  /** Evidence: why the gate cannot proceed without clarification. */
  evidence: string
  options: DecisionOption[]
  /** Always true for now; the free-text escape hatch is mandatory in CCS. */
  allowFreeText: boolean
  /** Filled by Mimir once it has S/A-tier history to recommend from. */
  recommendedOptionId?: string
  recommendationBasis?: string[]
  recommendationTier?: 'S' | 'A'
  /** Structured payload for the canvas; mirrors the legacy fields above. */
  recommendation?: DecisionRecommendation
  /** Present on `upgrade.<cardId>` nodes; folded into the card on resolution. */
  upgrade?: UpgradeDecisionRef
  resolution?: DecisionResolution
  createdAt: string
}

/** Recommendation payload the CCS renders on a decision node. */
export interface DecisionRecommendation {
  optionId: string
  tier: 'S' | 'A'
  confidence: ImpactLevel
  basis: string[]
  /** Executor checks the recommended option will trigger downstream. */
  downstream: DownstreamImpactPreview[]
}

/** One recommendation ready to attach to a decision node. */
export interface AppliedRecommendation {
  nodeId: string
  optionId: string
  confidence: 'low' | 'medium' | 'high'
  basis: string[]
  tier: 'S' | 'A'
}

export type RiskHotspotTarget =
  | { kind: 'decision-node'; nodeId: string }
  | { kind: 'contract-field'; path: string }

export interface RiskHotspot {
  id: string
  level: RiskLevel
  reason: string
  target: RiskHotspotTarget
  createdAt: string
}

/** One place on the design canvas that accepts a module. */
export interface CanvasSlot {
  id: string
  label: string
  /** Module kind this slot expects, e.g. `mcu` or `power`. */
  accepts: string
}

/** One module the engineer placed on the canvas. */
export interface CanvasModule {
  id: string
  slotId: string
  kind: string
  label: string
  detail?: string
  addedAt: string
}

/** The structured design graph the canvas renders and edits. */
export interface CanvasGraph {
  slots: CanvasSlot[]
  modules: CanvasModule[]
}

/** One contract field difference produced by a proposal revision. */
export interface CanvasChange {
  path: string
  before?: JsonValue
  after?: JsonValue
}

export const CANVAS_HISTORY_REASONS = [
  'created',
  'stage-updated',
  'contract-updated',
  'decision-updated',
  'decision-resolved',
  'selection-reviewed',
  'recommendation-applied',
  'hotspot-marked',
  'gate-run',
  'graph-updated',
  'tree-updated',
  'debug-updated',
  'revised',
  'proposed',
  'accepted',
  'rejected',
  'reopened',
] as const
export type CanvasHistoryReason = (typeof CANVAS_HISTORY_REASONS)[number]

export interface CanvasHistoryEntry {
  at: string
  reason: CanvasHistoryReason
  from: CanvasState | null
  to: CanvasState
}

export interface CanvasSnapshot {
  id: string
  stage: DesignStage
  state: CanvasState
  revision: number
  /** Last accepted contract values; decision resolutions write back here. */
  contract: Record<string, JsonValue>
  /** Modules placed on slots; the visual design state of the canvas. */
  graph: CanvasGraph
  decisionNodes: DecisionNode[]
  riskHotspots: RiskHotspot[]
  /** Latest deterministic gate report per stage, for evidence cards. */
  gateReports: CanvasGateReport[]
  /** Engineering suggestion tree; absent until the proposal is decomposed. */
  tree?: DesignTree
  /** Physical-world debug sessions, newest last. */
  debugCases?: DebugCase[]
  history: CanvasHistoryEntry[]
  createdAt: string
  updatedAt: string
}

/** One executor check as persisted on the canvas for evidence cards. */
export interface CanvasGateCheck {
  executor: ExecutorId
  check: string
  tool: string
  passed: boolean
  library_version: string
  errors: { code: string; message: string; refDes?: string }[]
  evidence: { kind: string; detail: string }[]
  details: Record<string, JsonValue>
}

/** Deterministic result of one stage gate, kept as canvas evidence. */
export interface CanvasGateReport {
  stage: DesignStage
  at: string
  passed: boolean
  blockingKind: string
  blockingReason?: string
  checks: CanvasGateCheck[]
  evidence: { kind: string; detail: string }[]
}

export interface ClarificationDraft {
  field: string
  title: string
  evidence: string
  options: DecisionOption[]
  /** Optional hotspot attached to a newly created decision node. */
  hotspot?: {
    level: RiskLevel
    reason: string
  }
  /** Upgrade metadata carried onto the created `upgrade.<cardId>` node. */
  upgrade?: UpgradeDecisionRef
}

export interface ClarificationResult {
  snapshot: CanvasSnapshot
  /** Nodes for every requested field, including reused unresolved nodes. */
  decisionNodes: DecisionNode[]
  createdDecisionNodes: DecisionNode[]
  /** Hotspots created by this call. */
  riskHotspots: RiskHotspot[]
}

export type CanvasErrorCode =
  | 'CANVAS_NOT_FOUND'
  | 'CANVAS_INVALID_TRANSITION'
  | 'CANVAS_INVALID_STATE'
  | 'CANVAS_DECISION_NOT_FOUND'
  | 'CANVAS_DECISION_INVALID'
  | 'CANVAS_SLOT_NOT_FOUND'
  | 'CANVAS_REVISION_CONFLICT'
  | 'CANVAS_GATE_UNAVAILABLE'
  | 'CANVAS_MESH_UNAVAILABLE'
  | 'CANVAS_SCHEMATIC_UNAVAILABLE'
  | 'CANVAS_DESIGN_INCOMPLETE'
  | 'CANVAS_DESIGN_UNAVAILABLE'
  | 'CANVAS_DESIGN_GENERATION_FAILED'
  | 'CANVAS_BOARD_GENERATION_FAILED'
  | 'CANVAS_BOARD_ENVELOPE_TOO_SMALL'
  | 'CANVAS_STEP_GENERATION_FAILED'
  | 'CANVAS_ENCLOSURE_GENERATION_FAILED'
  | 'CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL'
  | 'CANVAS_FIRMWARE_GENERATION_FAILED'
  | 'CANVAS_FIRMWARE_UNAVAILABLE'
  | 'DRAWING_SOURCE_MISSING'
  | 'DRAWING_EXECUTOR_UNAVAILABLE'
  | 'DRAWING_GENERATION_FAILED'
  | 'DRAWING_PREVIEW_UNAVAILABLE'
  | 'FIRMWARE_PATH_MISSING'
  | 'CANVAS_FIRMWARE_UNAVAILABLE'
  | 'CANVAS_KNOWLEDGE_UNAVAILABLE'
  | 'CANVAS_TREE_INVALID'
  | 'CANVAS_SELECTION_UNAVAILABLE'
  | 'CANVAS_SELECTION_INVALID'
  | 'CANVAS_QUOTES_UNAVAILABLE'
  | 'CANVAS_MANUFACTURING_UNAVAILABLE'
  | 'CANVAS_MANUFACTURING_SOURCE_MISSING'
  | 'CANVAS_MANUFACTURING_FAILED'
  | 'CANVAS_MANUFACTURING_MISSING'
  | 'CANVAS_MANUFACTURING_NOT_READY'
  | 'CANVAS_BOARD_HOUSE_UNAVAILABLE'
  | 'CANVAS_DEBUG_NOT_FOUND'
  | 'CANVAS_INVALID_INPUT'
  | 'DESIGN_REQUIREMENT_MISSING'
  | 'CANVAS_STORE_INVALID'

export class CanvasError extends Error {
  readonly code: CanvasErrorCode

  constructor(code: CanvasErrorCode, message: string) {
    super(message)
    this.name = 'CanvasError'
    this.code = code
  }
}

const RISK_ORDER: Record<RiskLevel, number> = {
  Critical: 0,
  Warning: 1,
  Info: 2,
}

/** Sort hotspots most-severe first for the canvas footer. */
export function sortHotspots(hotspots: readonly RiskHotspot[]): RiskHotspot[] {
  return [...hotspots].sort((a, b) => RISK_ORDER[a.level] - RISK_ORDER[b.level])
}

export function isJsonObject(
  value: JsonValue | undefined,
): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Recursively merge a contract patch; arrays and scalars replace. */
export function mergeContracts(
  base: Record<string, JsonValue>,
  patch: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const merged: Record<string, JsonValue> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    const current = merged[key]
    merged[key] =
      isJsonObject(current) && isJsonObject(value) ? mergeContracts(current, value) : value
  }
  return merged
}

/** Flatten nested contract objects into dot-path leaves for diffing. */
function flattenContract(
  value: Record<string, JsonValue>,
  prefix = '',
  out = new Map<string, JsonValue>(),
): Map<string, JsonValue> {
  for (const [key, child] of Object.entries(value)) {
    const path = prefix === '' ? key : `${prefix}.${key}`
    if (isJsonObject(child)) flattenContract(child, path, out)
    else out.set(path, child)
  }
  return out
}

/** Compare two contract objects and report changed, added, and removed paths. */
export function diffContracts(
  before: Record<string, JsonValue>,
  after: Record<string, JsonValue>,
): CanvasChange[] {
  const left = flattenContract(before)
  const right = flattenContract(after)
  const paths = new Set([...left.keys(), ...right.keys()])
  const changes: CanvasChange[] = []
  for (const path of [...paths].sort()) {
    const hadLeft = left.has(path)
    const hasRight = right.has(path)
    if (hadLeft && hasRight && JSON.stringify(left.get(path)) === JSON.stringify(right.get(path))) {
      continue
    }
    changes.push({
      path,
      ...(hadLeft ? { before: left.get(path) as JsonValue } : {}),
      ...(hasRight ? { after: right.get(path) as JsonValue } : {}),
    })
  }
  return changes
}

/** Return a new contract with one dot-path field written. */export function setContractPath(
  contract: Record<string, JsonValue>,
  path: string,
  value: JsonValue,
): Record<string, JsonValue> {
  const segments = path.split('.').filter((segment) => segment.length > 0)
  if (segments.length === 0) return contract

  const root: Record<string, JsonValue> = { ...contract }
  let cursor = root
  for (let index = 0; index < segments.length - 1; index += 1) {
    const key = segments[index] as string
    const current = cursor[key]
    const child: Record<string, JsonValue> = isJsonObject(current) ? { ...current } : {}
    cursor[key] = child
    cursor = child
  }
  cursor[segments[segments.length - 1] as string] = value
  return root
}

export interface CanvasStoreOptions {
  now?: () => string
  newId?: () => string
  /** JSON file backing the store; absent means in-memory only. */
  path?: string
  /** External persistence backend; takes precedence over `path`. */
  persistence?: CanvasPersistence
  /** Non-fatal persistence diagnostics (write failures, skipped entries). */
  warn?: (message: string) => void
}

/**
 * Canvas store with optional atomic JSON persistence. The file is written on
 * every mutation (tmp + rename) so a crash cannot leave a half-written canvas.
 * An unreadable file fails loudly at construction; the plugin decides whether
 * to disable persistence instead of overwriting unknown data.
 */
export class CanvasStore {
  readonly #canvases = new Map<string, CanvasSnapshot>()
  readonly #now: () => string
  readonly #newId: () => string
  readonly #path: string | undefined
  readonly #persistence: CanvasPersistence | undefined
  readonly #warn: ((message: string) => void) | undefined
  /** Revision last observed in the backend, for row-level CAS. */
  readonly #persistedRevisions = new Map<string, number>()

  constructor(options: CanvasStoreOptions = {}) {
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#newId = options.newId ?? (() => randomUUID())
    this.#path =
      options.persistence !== undefined || options.path === undefined
        ? undefined
        : resolve(options.path)
    this.#persistence = options.persistence
    this.#warn = options.warn
    this.#load()
  }

  /** Path of the backing store, when persistence is enabled. */
  get path(): string | undefined {
    return this.#persistence?.path ?? this.#path
  }

  /**
   * Replace the in-memory state with the backend after a CAS conflict. The
   * losing local mutation is discarded; the caller surfaces the conflict.
   */
  #reloadFromPersistence(): void {
    if (this.#persistence === undefined) return
    try {
      const loaded = this.#persistence.load()
      this.#canvases.clear()
      this.#persistedRevisions.clear()
      for (const snapshot of loaded) {
        this.#canvases.set(snapshot.id, snapshot)
        this.#persistedRevisions.set(snapshot.id, snapshot.revision)
      }
    } catch (error) {
      this.#warn?.(
        `Failed to reload canvases from ${this.#persistence.path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  /**
   * Adopt rows written by other processes. Runs before every canvas RPC so a
   * shared SQLite deployment sees external revisions; transient backend errors
   * keep the current in-memory state. Rows deleted externally are dropped.
   */
  syncFromPersistence(): void {
    if (this.#persistence === undefined) return
    let loaded: CanvasSnapshot[]
    try {
      loaded = this.#persistence.load()
    } catch (error) {
      this.#warn?.(
        `Failed to refresh canvases from ${this.#persistence.path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      return
    }
    const seen = new Set<string>()
    for (const snapshot of loaded) {
      seen.add(snapshot.id)
      const current = this.#canvases.get(snapshot.id)
      if (current === undefined || snapshot.revision > current.revision) {
        this.#canvases.set(snapshot.id, snapshot)
      }
      this.#persistedRevisions.set(snapshot.id, snapshot.revision)
    }
    for (const id of [...this.#persistedRevisions.keys()]) {
      if (!seen.has(id)) {
        this.#canvases.delete(id)
        this.#persistedRevisions.delete(id)
      }
    }
  }

  #load(): void {
    if (this.#persistence !== undefined) {
      for (const snapshot of this.#persistence.load()) {
        this.#canvases.set(snapshot.id, snapshot)
        this.#persistedRevisions.set(snapshot.id, snapshot.revision)
      }
      return
    }
    if (this.#path === undefined || !existsSync(this.#path)) return

    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.#path, 'utf8'))
    } catch (error) {
      throw new CanvasError(
        'CANVAS_STORE_INVALID',
        `Canvas store ${this.#path} is not readable JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (
      typeof raw !== 'object' ||
      raw === null ||
      !Array.isArray((raw as { canvases?: unknown }).canvases)
    ) {
      throw new CanvasError(
        'CANVAS_STORE_INVALID',
        `Canvas store ${this.#path} must contain {version, canvases[]}.`,
      )
    }

    for (const entry of (raw as { canvases: unknown[] }).canvases) {
      const snapshot = parseSnapshot(entry)
      if (snapshot === undefined) {
        this.#warn?.(`Ignoring an invalid canvas entry in ${this.#path}.`)
        continue
      }
      this.#canvases.set(snapshot.id, snapshot)
    }
  }

  #persist(): void {
    if (this.#persistence !== undefined) {
      const changes: CanvasSnapshot[] = []
      const expectations = new Map<string, number | null>()
      for (const canvas of this.#canvases.values()) {
        const persisted = this.#persistedRevisions.get(canvas.id)
        if (persisted === undefined) {
          changes.push(canvas)
          expectations.set(canvas.id, null)
        } else if (persisted !== canvas.revision) {
          changes.push(canvas)
          expectations.set(canvas.id, persisted)
        }
      }
      if (changes.length === 0) return
      try {
        this.#persistence.save(changes, expectations)
        for (const canvas of changes) {
          this.#persistedRevisions.set(canvas.id, canvas.revision)
        }
      } catch (error) {
        if (error instanceof CanvasCasConflictError) {
          this.#reloadFromPersistence()
          throw new CanvasError('CANVAS_REVISION_CONFLICT', error.message)
        }
        this.#warn?.(
          `Failed to persist canvases to ${this.#persistence.path}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
      return
    }
    if (this.#path === undefined) return
    try {
      mkdirSync(dirname(this.#path), { recursive: true })
      const tmp = `${this.#path}.tmp`
      writeFileSync(
        tmp,
        `${JSON.stringify(
          { version: STORE_VERSION, canvases: [...this.#canvases.values()] },
          null,
          2,
        )}\n`,
        'utf8',
      )
      if (existsSync(this.#path)) {
        try {
          copyFileSync(this.#path, `${this.#path}.bak`)
        } catch (error) {
          this.#warn?.(
            `Failed to refresh canvas backup ${this.#path}.bak: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }
      renameSync(tmp, this.#path)
    } catch (error) {
      this.#warn?.(
        `Failed to persist canvases to ${this.#path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  has(canvasId: string): boolean {
    return this.#canvases.has(canvasId)
  }

  /** All canvas ids in insertion order. */
  ids(): string[] {
    return [...this.#canvases.keys()]
  }

  get(canvasId: string): CanvasSnapshot {
    return clone(this.#require(canvasId))
  }

  snapshot(canvasId: string): CanvasSnapshot {
    return this.get(canvasId)
  }

  /** Open or return the canvas for a stage. */
  open(input: { canvasId?: string; stage: DesignStage; graph?: CanvasGraph }): CanvasSnapshot {
    const canvasId = input.canvasId ?? `cv_${this.#newId()}`
    const existing = this.#canvases.get(canvasId)
    if (existing) {
      let changed = false
      const at = this.#now()
      if (existing.stage !== input.stage) {
        existing.stage = input.stage
        existing.revision += 1
        existing.updatedAt = at
        existing.history.push({
          at,
          reason: 'stage-updated',
          from: existing.state,
          to: existing.state,
        })
        changed = true
      }
      if (
        input.graph !== undefined &&
        JSON.stringify(existing.graph) !== JSON.stringify(input.graph)
      ) {
        existing.graph = clone(input.graph)
        existing.revision += 1
        existing.updatedAt = at
        existing.history.push({
          at,
          reason: 'graph-updated',
          from: existing.state,
          to: existing.state,
        })
        changed = true
      }
      if (changed) this.#persist()
      return clone(existing)
    }

    const at = this.#now()
    const snapshot: CanvasSnapshot = {
      id: canvasId,
      stage: input.stage,
      state: 'Draft',
      revision: 0,
      contract: {},
      graph: clone(input.graph ?? { slots: [], modules: [] }),
      decisionNodes: [],
      riskHotspots: [],
      gateReports: [],
      history: [{ at, reason: 'created', from: null, to: 'Draft' }],
      createdAt: at,
      updatedAt: at,
    }
    this.#canvases.set(canvasId, snapshot)
    this.#persist()
    return clone(snapshot)
  }

  /** Merge a contract patch into the canvas state. */
  setContract(
    canvasId: string,
    patch: Record<string, JsonValue>,
    expectedRevision?: number,
  ): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, expectedRevision)
    const merged = mergeContracts(canvas.contract, patch)
    if (JSON.stringify(merged) === JSON.stringify(canvas.contract)) return clone(canvas)

    const at = this.#now()
    canvas.contract = merged
    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({
      at,
      reason: 'contract-updated',
      from: canvas.state,
      to: canvas.state,
    })
    this.#persist()
    return clone(canvas)
  }

  /** Attach or replace the engineering suggestion tree. */
  attachTree(
    canvasId: string,
    tree: DesignTree,
    expectedRevision?: number,
  ): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, expectedRevision)
    const errors = designTreeErrors(tree)
    if (errors.length > 0) {
      throw new CanvasError(
        'CANVAS_TREE_INVALID',
        `Invalid design tree: ${errors.join('; ')}.`,
      )
    }

    const at = this.#now()
    this.#reopen(canvas, at)
    canvas.tree = clone(tree)
    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({ at, reason: 'tree-updated', from: canvas.state, to: canvas.state })
    this.#persist()
    return clone(canvas)
  }

  /** Replace the persisted debug sessions. */
  setDebugCases(
    canvasId: string,
    cases: DebugCase[],
    expectedRevision?: number,
  ): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, expectedRevision)
    if (!cases.every(isDebugCase)) {
      throw new CanvasError('CANVAS_INVALID_INPUT', 'Invalid debug case payload.')
    }
    const at = this.#now()
    this.#reopen(canvas, at)
    canvas.debugCases = clone(cases)
    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({ at, reason: 'debug-updated', from: canvas.state, to: canvas.state })
    this.#persist()
    return clone(canvas)
  }

  /**
   * Apply a proposal revision and report the contract fields it changed.
   * Editing Accepted/Rejected returns the canvas to Draft.
   */
  revise(
    canvasId: string,
    patch: Record<string, JsonValue>,
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; changes: CanvasChange[] } {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, expectedRevision)
    if (Object.keys(patch).length === 0) {
      return { snapshot: clone(canvas), changes: [] }
    }

    const merged = mergeContracts(canvas.contract, patch)
    if (JSON.stringify(merged) === JSON.stringify(canvas.contract)) {
      return { snapshot: clone(canvas), changes: [] }
    }

    const at = this.#now()
    const changes = diffContracts(canvas.contract, merged)
    this.#reopen(canvas, at)
    canvas.contract = merged
    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({
      at,
      reason: 'revised',
      from: canvas.state,
      to: canvas.state,
    })
    this.#persist()
    return { snapshot: clone(canvas), changes }
  }

  /** Place a module into a slot, replacing the module that occupied it. */
  assignModule(
    canvasId: string,
    input: {
      slotId: string
      module: { kind: string; label: string; detail?: string }
      expectedRevision?: number
    },
  ): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, input.expectedRevision)
    if (!canvas.graph.slots.some((slot) => slot.id === input.slotId)) {
      throw new CanvasError(
        'CANVAS_SLOT_NOT_FOUND',
        `Canvas ${canvasId} has no slot ${input.slotId}.`,
      )
    }

    const current = canvas.graph.modules.find((module) => module.slotId === input.slotId)
    if (
      current !== undefined &&
      current.kind === input.module.kind &&
      current.label === input.module.label &&
      current.detail === input.module.detail
    ) {
      return clone(canvas)
    }

    const at = this.#now()
    this.#reopen(canvas, at)
    canvas.graph.modules = canvas.graph.modules.filter(
      (module) => module.slotId !== input.slotId,
    )
    canvas.graph.modules.push({
      id: `cm_${this.#newId()}`,
      slotId: input.slotId,
      kind: input.module.kind,
      label: input.module.label,
      ...(input.module.detail === undefined ? {} : { detail: input.module.detail }),
      addedAt: at,
    })
    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({ at, reason: 'graph-updated', from: canvas.state, to: canvas.state })
    this.#persist()
    return clone(canvas)
  }

  /** Remove a module from the canvas; unknown ids are a no-op. */
  removeModule(canvasId: string, moduleId: string, expectedRevision?: number): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, expectedRevision)
    const existing = canvas.graph.modules.find((module) => module.id === moduleId)
    if (existing === undefined) return clone(canvas)

    const at = this.#now()
    this.#reopen(canvas, at)
    canvas.graph.modules = canvas.graph.modules.filter((module) => module.id !== moduleId)
    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({ at, reason: 'graph-updated', from: canvas.state, to: canvas.state })
    this.#persist()
    return clone(canvas)
  }

  /**
   * Record clarification decision nodes. An existing unresolved node for the
   * same field is reused instead of duplicated. Editing a canvas that is
   * Accepted or Rejected automatically returns it to Draft.
   */
  recordClarifications(
    canvasId: string,
    drafts: readonly ClarificationDraft[],
  ): ClarificationResult {
    const canvas = this.#require(canvasId)
    if (drafts.length === 0) {
      return {
        snapshot: clone(canvas),
        decisionNodes: [],
        createdDecisionNodes: [],
        riskHotspots: [],
      }
    }

    const unresolvedFor = (field: string): DecisionNode | undefined =>
      canvas.decisionNodes.find((node) => node.field === field && node.resolution === undefined)

    const needsNew = drafts.some((draft) => unresolvedFor(draft.field) === undefined)
    if (!needsNew) {
      return {
        snapshot: clone(canvas),
        decisionNodes: drafts.map((draft) => clone(unresolvedFor(draft.field) as DecisionNode)),
        createdDecisionNodes: [],
        riskHotspots: [],
      }
    }

    const at = this.#now()
    if (canvas.state === 'Accepted' || canvas.state === 'Rejected') {
      const from = canvas.state
      canvas.state = 'Draft'
      canvas.history.push({ at, reason: 'reopened', from, to: 'Draft' })
    }

    const decisionNodes: DecisionNode[] = []
    const createdDecisionNodes: DecisionNode[] = []
    const riskHotspots: RiskHotspot[] = []

    for (const draft of drafts) {
      const existing = unresolvedFor(draft.field)
      if (existing) {
        if (existing.upgrade === undefined && draft.upgrade !== undefined) {
          existing.upgrade = { ...draft.upgrade }
        }
        decisionNodes.push(existing)
        continue
      }

      const node: DecisionNode = {
        id: `dn_${this.#newId()}`,
        field: draft.field,
        title: draft.title,
        evidence: draft.evidence,
        options: clone(draft.options),
        allowFreeText: true,
        ...(draft.upgrade === undefined ? {} : { upgrade: { ...draft.upgrade } }),
        createdAt: at,
      }
      decisionNodes.push(node)
      createdDecisionNodes.push(node)
      canvas.decisionNodes.push(node)

      if (draft.hotspot) {
        const hotspot: RiskHotspot = {
          id: `rh_${this.#newId()}`,
          level: draft.hotspot.level,
          reason: draft.hotspot.reason,
          target: { kind: 'decision-node', nodeId: node.id },
          createdAt: at,
        }
        riskHotspots.push(hotspot)
        canvas.riskHotspots.push(hotspot)
      }
    }

    canvas.history.push({
      at,
      reason: 'decision-updated',
      from: canvas.state,
      to: canvas.state,
    })
    canvas.revision += 1
    canvas.updatedAt = at
    this.#persist()

    return {
      snapshot: clone(canvas),
      decisionNodes: clone(decisionNodes),
      createdDecisionNodes: clone(createdDecisionNodes),
      riskHotspots: clone(riskHotspots),
    }
  }

  /**
   * Record an engineer's answer to a decision node. A field value is written
   * back into the canvas contract. Editing an Accepted/Rejected canvas returns
   * it to Draft so the accepted state always matches the decisions.
   */
  resolveDecision(
    canvasId: string,
    nodeId: string,
    input: { optionId?: string; freeText?: string; fieldValue?: JsonValue },
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; node: DecisionNode } {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, expectedRevision)
    const node = canvas.decisionNodes.find((candidate) => candidate.id === nodeId)
    if (!node) {
      throw new CanvasError(
        'CANVAS_DECISION_NOT_FOUND',
        `Decision node ${nodeId} does not exist on canvas ${canvasId}.`,
      )
    }

    const optionId = input.optionId
    const freeText = input.freeText?.trim()
    const hasFieldValue = input.fieldValue !== undefined
    if (optionId === undefined && (freeText === undefined || freeText.length === 0) && !hasFieldValue) {
      throw new CanvasError(
        'CANVAS_DECISION_INVALID',
        'A decision resolution needs optionId, non-empty freeText, or fieldValue.',
      )
    }
    if (optionId !== undefined && !node.options.some((option) => option.id === optionId)) {
      throw new CanvasError(
        'CANVAS_DECISION_INVALID',
        `Option ${optionId} is not offered by decision node ${nodeId}.`,
      )
    }

    const at = this.#now()
    const resolvesUpgrade =
      node.upgrade !== undefined &&
      (optionId === 'apply' || optionId === 'defer') &&
      node.resolution?.optionId !== optionId
    if (resolvesUpgrade) {
      const card = canvas.tree?.cards.find(
        (candidate) => candidate.id === node.upgrade?.cardId,
      )
      if (card === undefined) {
        throw new CanvasError(
          'CANVAS_TREE_INVALID',
          `Upgrade decision ${node.id} references missing card ${node.upgrade?.cardId}.`,
        )
      }
    }
    if (canvas.state === 'Accepted' || canvas.state === 'Rejected') {
      const from = canvas.state
      canvas.state = 'Draft'
      canvas.history.push({ at, reason: 'reopened', from, to: 'Draft' })
    }

    node.resolution = {
      ...(optionId === undefined ? {} : { optionId }),
      ...(freeText === undefined || freeText.length === 0 ? {} : { freeText }),
      ...(hasFieldValue ? { fieldValue: input.fieldValue as JsonValue } : {}),
      resolvedAt: at,
    }
    if (hasFieldValue) {
      canvas.contract = setContractPath(canvas.contract, node.field, input.fieldValue as JsonValue)
    }
    if (resolvesUpgrade && optionId !== undefined) {
      this.#resolveUpgrade(canvas, node, optionId, at)
    }

    canvas.history.push({
      at,
      reason: 'decision-resolved',
      from: canvas.state,
      to: canvas.state,
    })
    canvas.revision += 1
    canvas.updatedAt = at
    this.#persist()

    return { snapshot: clone(canvas), node: clone(node) }
  }

  /**
   * Persist the outcome of a `selection-review.<cardId>` decision on the card
   * contract. Keep/defer/custom never change the primary selection; switching
   * is performed by the service (it needs Mimir candidate data) before this
   * record is written.
   */
  recordSelectionReview(
    canvasId: string,
    input: {
      cardId: string
      decisionId: string
      choice: 'keep' | 'switch' | 'defer' | 'custom' | 'undo' | 'sync'
      previousMpn?: string
      selectedMpn?: string
      note?: string
      undoesDecisionId?: string
    },
    expectedRevision?: number,
  ): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, expectedRevision)
    const card = canvas.tree?.cards.find((candidate) => candidate.id === input.cardId)
    if (card === undefined) {
      throw new CanvasError(
        'CANVAS_TREE_INVALID',
        `Canvas ${canvasId} has no card ${input.cardId}.`,
      )
    }
    const at = this.#now()
    this.#reopen(canvas, at)
    const reviews = Array.isArray(card.contract.selectionReviews)
      ? [...card.contract.selectionReviews]
      : []
    reviews.push({
      decisionId: input.decisionId,
      cardId: input.cardId,
      choice: input.choice,
      ...(input.previousMpn === undefined ? {} : { previousMpn: input.previousMpn }),
      ...(input.selectedMpn === undefined ? {} : { selectedMpn: input.selectedMpn }),
      ...(input.note === undefined ? {} : { note: input.note }),
      ...(input.undoesDecisionId === undefined
        ? {}
        : { undoesDecisionId: input.undoesDecisionId }),
      reviewedAt: at,
    })
    card.contract = { ...card.contract, selectionReviews: reviews }

    const path = `selection-review.${input.cardId}`
    const hasUnresolved = canvas.decisionNodes.some(
      (node) => node.field === path && node.resolution === undefined,
    )
    if (!hasUnresolved) {
      canvas.riskHotspots = canvas.riskHotspots.filter(
        (hotspot) =>
          !(
            hotspot.level === 'Warning' &&
            hotspot.target.kind === 'contract-field' &&
            hotspot.target.path === path &&
            (hotspot.reason.startsWith('选型复核暂缓') ||
              hotspot.reason.startsWith('选型复核自由方案待落实'))
          ),
      )
    }

    if (input.choice === 'defer' || input.choice === 'custom') {
      const reason =
        input.choice === 'defer'
          ? `选型复核暂缓：${card.title}`
          : `选型复核自由方案待落实：${card.title}`
      const exists = canvas.riskHotspots.some(
        (hotspot) =>
          hotspot.reason === reason &&
          hotspot.target.kind === 'contract-field' &&
          hotspot.target.path === path,
      )
      if (!exists) {
        canvas.riskHotspots.push({
          id: `rh_${this.#newId()}`,
          level: 'Warning',
          reason,
          target: { kind: 'contract-field', path },
          createdAt: at,
        })
      }
    }

    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({
      at,
      reason: 'selection-reviewed',
      from: canvas.state,
      to: canvas.state,
    })
    this.#persist()
    return clone(canvas)
  }

  /**
   * Attach Mimir recommendations to unresolved decision nodes. Options that
   * the node does not offer are ignored. This is an enrichment, never a gate.
   */
  applyRecommendations(
    canvasId: string,
    recommendations: readonly AppliedRecommendation[],
  ): { snapshot: CanvasSnapshot; appliedCount: number; decisionNodes: DecisionNode[] } {
    const canvas = this.#require(canvasId)
    const applied: DecisionNode[] = []

    for (const recommendation of recommendations) {
      const node = canvas.decisionNodes.find(
        (candidate) =>
          candidate.id === recommendation.nodeId && candidate.resolution === undefined,
      )
      if (!node) continue
      const option = node.options.find((candidate) => candidate.id === recommendation.optionId)
      if (!option) continue
      node.recommendedOptionId = recommendation.optionId
      node.recommendationBasis = [...recommendation.basis]
      node.recommendationTier = recommendation.tier
      node.recommendation = {
        optionId: recommendation.optionId,
        tier: recommendation.tier,
        confidence: recommendation.confidence,
        basis: [...recommendation.basis],
        downstream: option.downstream.map((preview) => ({ ...preview })),
      }
      applied.push(node)
    }

    if (applied.length === 0) {
      return { snapshot: clone(canvas), appliedCount: 0, decisionNodes: [] }
    }

    const at = this.#now()
    canvas.history.push({
      at,
      reason: 'recommendation-applied',
      from: canvas.state,
      to: canvas.state,
    })
    canvas.revision += 1
    canvas.updatedAt = at
    this.#persist()

    return {
      snapshot: clone(canvas),
      appliedCount: applied.length,
      decisionNodes: clone(applied),
    }
  }

  /**
   * Mark a risk hotspot. Identical level/reason/target pairs are deduplicated
   * so retrying a failed gate does not pile up duplicate pins.
   */
  markHotspot(
    canvasId: string,
    input: { level: RiskLevel; reason: string; target: RiskHotspotTarget },
    expectedRevision?: number,
  ): RiskHotspot {
    const canvas = this.#require(canvasId)
    this.#checkRevision(canvas, expectedRevision)
    const existing = canvas.riskHotspots.find(
      (hotspot) =>
        hotspot.level === input.level &&
        hotspot.reason === input.reason &&
        JSON.stringify(hotspot.target) === JSON.stringify(input.target),
    )
    if (existing) return clone(existing)

    const at = this.#now()
    const hotspot: RiskHotspot = {
      id: `rh_${this.#newId()}`,
      level: input.level,
      reason: input.reason,
      target: clone(input.target),
      createdAt: at,
    }
    canvas.riskHotspots.push(hotspot)
    canvas.history.push({
      at,
      reason: 'hotspot-marked',
      from: canvas.state,
      to: canvas.state,
    })
    canvas.revision += 1
    canvas.updatedAt = at
    this.#persist()
    return clone(hotspot)
  }

  /**
   * Persist the latest deterministic gate report for a stage. Older reports for
   * the same stage are replaced so evidence cards always show current results.
   */
  recordGateReport(canvasId: string, report: CanvasGateReport): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    const entry = clone(report)
    const index = canvas.gateReports.findIndex((item) => item.stage === report.stage)
    if (index === -1) canvas.gateReports.push(entry)
    else canvas.gateReports[index] = entry

    canvas.history.push({
      at: report.at,
      reason: 'gate-run',
      from: canvas.state,
      to: canvas.state,
    })
    canvas.revision += 1
    canvas.updatedAt = report.at
    this.#persist()
    return clone(canvas)
  }

  /** Move a validated contract from Draft to Proposed. */
  propose(canvasId: string): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    if (canvas.state === 'Proposed') return clone(canvas)

    const at = this.#now()
    if (canvas.state === 'Accepted' || canvas.state === 'Rejected') {
      const from = canvas.state
      canvas.state = 'Draft'
      canvas.history.push({ at, reason: 'reopened', from, to: 'Draft' })
    }
    if (canvas.state !== 'Draft') {
      throw new CanvasError(
        'CANVAS_INVALID_TRANSITION',
        `Cannot propose a canvas in state ${canvas.state}.`,
      )
    }

    canvas.state = 'Proposed'
    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({ at, reason: 'proposed', from: 'Draft', to: 'Proposed' })
    this.#persist()
    return clone(canvas)
  }

  /** Accept a Proposed canvas. Only Heimdall/user review calls this. */
  accept(canvasId: string): CanvasSnapshot {
    return this.#resolve(canvasId, 'Accepted')
  }

  /** Reject a Proposed canvas. */
  reject(canvasId: string): CanvasSnapshot {
    return this.#resolve(canvasId, 'Rejected')
  }

  #resolve(canvasId: string, target: 'Accepted' | 'Rejected'): CanvasSnapshot {
    const canvas = this.#require(canvasId)
    if (canvas.state !== 'Proposed') {
      throw new CanvasError(
        'CANVAS_INVALID_TRANSITION',
        `Cannot mark a canvas ${target} from state ${canvas.state}.`,
      )
    }
    const at = this.#now()
    canvas.state = target
    canvas.revision += 1
    canvas.updatedAt = at
    canvas.history.push({
      at,
      reason: target === 'Accepted' ? 'accepted' : 'rejected',
      from: 'Proposed',
      to: target,
    })
    this.#persist()
    return clone(canvas)
  }

  #checkRevision(canvas: CanvasSnapshot, expectedRevision: number | undefined): void {
    if (expectedRevision !== undefined && canvas.revision !== expectedRevision) {
      throw new CanvasError(
        'CANVAS_REVISION_CONFLICT',
        `Canvas ${canvas.id} is at revision ${canvas.revision}, expected ${expectedRevision}.`,
      )
    }
  }

  /** Fold an applied/deferred upgrade decision into the owning card contract. */
  #resolveUpgrade(
    canvas: CanvasSnapshot,
    node: DecisionNode,
    optionId: 'apply' | 'defer',
    at: string,
  ): void {
    const ref = node.upgrade
    if (ref === undefined) return
    const card = canvas.tree?.cards.find((candidate) => candidate.id === ref.cardId)
    if (card === undefined) return
    const action = node.options.find((option) => option.id === 'apply')?.description ?? ''
    if (optionId === 'apply') {
      const upgrades = Array.isArray(card.contract.upgrades) ? [...card.contract.upgrades] : []
      if (upgrades.some((entry) => isObject(entry) && entry.proposalId === ref.proposalId)) {
        return
      }
      upgrades.push({
        proposalId: ref.proposalId,
        caseId: ref.caseId,
        kind: ref.kind,
        title: node.title,
        action,
        appliedAt: at,
      })
      const acceptance = Array.isArray(card.contract.acceptance)
        ? [...card.contract.acceptance]
        : []
      if (action !== '' && !acceptance.includes(action)) acceptance.push(action)
      card.contract = {
        ...card.contract,
        upgrades,
        ...(acceptance.length === 0 ? {} : { acceptance }),
      }
      return
    }
    const deferred = Array.isArray(card.contract.deferredUpgrades)
      ? [...card.contract.deferredUpgrades]
      : []
    if (deferred.some((entry) => isObject(entry) && entry.proposalId === ref.proposalId)) return
    deferred.push({
      proposalId: ref.proposalId,
      caseId: ref.caseId,
      kind: ref.kind,
      title: node.title,
      deferredAt: at,
    })
    card.contract = { ...card.contract, deferredUpgrades: deferred }
    const reason = `暂缓升级：${node.title}`
    const path = `upgrade.${ref.cardId}`
    const exists = canvas.riskHotspots.some(
      (hotspot) =>
        hotspot.reason === reason &&
        hotspot.target.kind === 'contract-field' &&
        hotspot.target.path === path,
    )
    if (!exists) {
      canvas.riskHotspots.push({
        id: `rh_${this.#newId()}`,
        level: 'Warning',
        reason,
        target: { kind: 'contract-field', path },
        createdAt: at,
      })
    }
  }

  /** Return an accepted/rejected canvas to Draft before a structural edit. */
  #reopen(canvas: CanvasSnapshot, at: string): void {
    if (canvas.state === 'Accepted' || canvas.state === 'Rejected') {
      const from = canvas.state
      canvas.state = 'Draft'
      canvas.history.push({ at, reason: 'reopened', from, to: 'Draft' })
    }
  }

  #require(canvasId: string): CanvasSnapshot {
    const canvas = this.#canvases.get(canvasId)
    if (!canvas) {
      throw new CanvasError('CANVAS_NOT_FOUND', `Canvas ${canvasId} does not exist.`)
    }
    return canvas
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCanvasState(value: unknown): value is CanvasState {
  return typeof value === 'string' && (CANVAS_STATES as readonly string[]).includes(value)
}

function isRiskLevel(value: unknown): value is RiskLevel {
  return typeof value === 'string' && (RISK_LEVELS as readonly string[]).includes(value)
}

function isImpactLevel(value: unknown): value is ImpactLevel {
  return typeof value === 'string' && (IMPACT_LEVELS as readonly string[]).includes(value)
}

function isDownstreamPreview(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.executor === 'string' &&
    (EXECUTORS as readonly string[]).includes(value.executor) &&
    typeof value.check === 'string'
  )
}

function isDecisionOption(value: unknown): boolean {
  if (!isObject(value)) return false
  return (
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    typeof value.description === 'string' &&
    isImpactLevel(value.cost) &&
    isImpactLevel(value.risk) &&
    Array.isArray(value.downstream) &&
    value.downstream.every(isDownstreamPreview)
  )
}

function isDecisionRecommendation(value: unknown): boolean {
  if (!isObject(value)) return false
  return (
    typeof value.optionId === 'string' &&
    (value.tier === 'S' || value.tier === 'A') &&
    isImpactLevel(value.confidence) &&
    Array.isArray(value.basis) &&
    value.basis.every((item) => typeof item === 'string') &&
    Array.isArray(value.downstream) &&
    value.downstream.every(isDownstreamPreview)
  )
}

function isDecisionNode(value: unknown): boolean {
  if (!isObject(value)) return false
  if (
    typeof value.id !== 'string' ||
    typeof value.field !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.evidence !== 'string' ||
    typeof value.allowFreeText !== 'boolean' ||
    typeof value.createdAt !== 'string' ||
    !Array.isArray(value.options) ||
    !value.options.every(isDecisionOption)
  ) {
    return false
  }
  if (value.recommendedOptionId !== undefined && typeof value.recommendedOptionId !== 'string') {
    return false
  }
  if (
    value.recommendationBasis !== undefined &&
    (!Array.isArray(value.recommendationBasis) ||
      !value.recommendationBasis.every((item) => typeof item === 'string'))
  ) {
    return false
  }
  if (value.recommendation !== undefined && !isDecisionRecommendation(value.recommendation)) {
    return false
  }
  if (value.upgrade !== undefined && !isUpgradeDecisionRef(value.upgrade)) {
    return false
  }
  if (value.resolution !== undefined) {
    if (!isObject(value.resolution) || typeof value.resolution.resolvedAt !== 'string') {
      return false
    }
    if (
      value.resolution.optionId !== undefined &&
      typeof value.resolution.optionId !== 'string'
    ) {
      return false
    }
    if (value.resolution.freeText !== undefined && typeof value.resolution.freeText !== 'string') {
      return false
    }
  }
  return true
}

function isRiskHotspot(value: unknown): boolean {
  if (!isObject(value)) return false
  if (
    typeof value.id !== 'string' ||
    !isRiskLevel(value.level) ||
    typeof value.reason !== 'string' ||
    typeof value.createdAt !== 'string' ||
    !isObject(value.target)
  ) {
    return false
  }
  const target = value.target
  if (target.kind === 'decision-node') return typeof target.nodeId === 'string'
  if (target.kind === 'contract-field') return typeof target.path === 'string'
  return false
}

function isGateCheck(value: unknown): boolean {
  if (!isObject(value)) return false
  return (
    typeof value.executor === 'string' &&
    (EXECUTORS as readonly string[]).includes(value.executor) &&
    typeof value.check === 'string' &&
    typeof value.tool === 'string' &&
    typeof value.passed === 'boolean' &&
    typeof value.library_version === 'string' &&
    Array.isArray(value.errors) &&
    value.errors.every(
      (error) =>
        isObject(error) && typeof error.code === 'string' && typeof error.message === 'string',
    ) &&
    Array.isArray(value.evidence) &&
    value.evidence.every(
      (item) => isObject(item) && typeof item.kind === 'string' && typeof item.detail === 'string',
    ) &&
    isObject(value.details)
  )
}

function isGateReport(value: unknown): boolean {
  if (!isObject(value)) return false
  return (
    (DESIGN_STAGES as readonly string[]).includes(value.stage as string) &&
    typeof value.at === 'string' &&
    typeof value.passed === 'boolean' &&
    typeof value.blockingKind === 'string' &&
    (value.blockingReason === undefined || typeof value.blockingReason === 'string') &&
    Array.isArray(value.checks) &&
    value.checks.every(isGateCheck) &&
    Array.isArray(value.evidence) &&
    value.evidence.every(
      (item) => isObject(item) && typeof item.kind === 'string' && typeof item.detail === 'string',
    )
  )
}

function isHistoryEntry(value: unknown): boolean {  if (!isObject(value)) return false
  return (
    typeof value.at === 'string' &&
    typeof value.reason === 'string' &&
    (CANVAS_HISTORY_REASONS as readonly string[]).includes(value.reason) &&
    (value.from === null || isCanvasState(value.from)) &&
    isCanvasState(value.to)
  )
}

function isCanvasGraph(value: unknown): value is CanvasGraph {
  if (!isObject(value)) return false
  if (!Array.isArray(value.slots) || !Array.isArray(value.modules)) return false
  return (
    value.slots.every(
      (slot) =>
        isObject(slot) &&
        typeof slot.id === 'string' &&
        typeof slot.label === 'string' &&
        typeof slot.accepts === 'string',
    ) &&
    value.modules.every(
      (module) =>
        isObject(module) &&
        typeof module.id === 'string' &&
        typeof module.slotId === 'string' &&
        typeof module.kind === 'string' &&
        typeof module.label === 'string' &&
        (module.detail === undefined || typeof module.detail === 'string') &&
        typeof module.addedAt === 'string',
    )
  )
}

export function parseSnapshot(raw: unknown): CanvasSnapshot | undefined {
  if (!isObject(raw)) return undefined
  if (
    typeof raw.id !== 'string' ||
    typeof raw.stage !== 'string' ||
    !isCanvasState(raw.state) ||
    typeof raw.revision !== 'number' ||
    !isObject(raw.contract) ||
    !Array.isArray(raw.decisionNodes) ||
    !Array.isArray(raw.riskHotspots) ||
    !Array.isArray(raw.history) ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.updatedAt !== 'string'
  ) {
    return undefined
  }
  if (
    !raw.decisionNodes.every(isDecisionNode) ||
    !raw.riskHotspots.every(isRiskHotspot) ||
    !raw.history.every(isHistoryEntry)
  ) {
    return undefined
  }
  if (
    raw.gateReports !== undefined &&
    (!Array.isArray(raw.gateReports) || !raw.gateReports.every(isGateReport))
  ) {
    return undefined
  }
  const tree =
    raw.tree !== undefined && designTreeErrors(raw.tree).length === 0
      ? (raw.tree as DesignTree)
      : undefined
  const debugCases =
    Array.isArray(raw.debugCases) && raw.debugCases.every(isDebugCase)
      ? (raw.debugCases as DebugCase[])
      : undefined
  return {
    ...(raw as unknown as CanvasSnapshot),
    graph: isCanvasGraph(raw.graph) ? raw.graph : { slots: [], modules: [] },
    gateReports: Array.isArray(raw.gateReports)
      ? (raw.gateReports as CanvasGateReport[])
      : [],
    ...(tree === undefined ? {} : { tree }),
    ...(debugCases === undefined ? {} : { debugCases }),
  }
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

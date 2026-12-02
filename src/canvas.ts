/**
 * CCS canvas types and the in-memory state machine owned by Heimdall.
 *
 * The canvas is a visible design-decision artifact: a decision node explains
 * why a field needs clarification, options describe cost/risk/downstream
 * impact, and risk hotspots point back at the node or contract field they
 * concern. Mimir supplies recommendations later; Kvasir records the history.
 */

import { randomUUID } from 'node:crypto'
import type { DesignStage } from './stages.js'

export const CANVAS_STATES = ['Draft', 'Proposed', 'Accepted', 'Rejected'] as const
export type CanvasState = (typeof CANVAS_STATES)[number]

export const RISK_LEVELS = ['Critical', 'Warning', 'Info'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

export const IMPACT_LEVELS = ['low', 'medium', 'high'] as const
export type ImpactLevel = (typeof IMPACT_LEVELS)[number]

export const EXECUTORS = ['thor', 'magni'] as const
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
  createdAt: string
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

export const CANVAS_HISTORY_REASONS = [
  'created',
  'stage-updated',
  'decision-updated',
  'hotspot-marked',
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
  decisionNodes: DecisionNode[]
  riskHotspots: RiskHotspot[]
  history: CanvasHistoryEntry[]
  createdAt: string
  updatedAt: string
}

export interface ClarificationDraft {
  field: string
  title: string
  evidence: string
  options: DecisionOption[]
  /** Optional hotspot attached to the created decision node. */
  hotspot?: {
    level: RiskLevel
    reason: string
  }
}

export interface ClarificationResult {
  snapshot: CanvasSnapshot
  decisionNodes: DecisionNode[]
  riskHotspots: RiskHotspot[]
}

export type CanvasErrorCode =
  | 'CANVAS_NOT_FOUND'
  | 'CANVAS_INVALID_TRANSITION'
  | 'CANVAS_INVALID_STATE'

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

export interface CanvasStoreOptions {
  now?: () => string
  newId?: () => string
}

/**
 * The canvas store is per plugin instance. It is deliberately in-memory for
 * Milestone 1; persistence belongs to a later milestone and must go through
 * session events so Kvasir can replay it.
 */
export class CanvasStore {
  readonly #canvases = new Map<string, CanvasSnapshot>()
  readonly #now: () => string
  readonly #newId: () => string

  constructor(options: CanvasStoreOptions = {}) {
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#newId = options.newId ?? (() => randomUUID())
  }

  has(canvasId: string): boolean {
    return this.#canvases.has(canvasId)
  }

  get(canvasId: string): CanvasSnapshot {
    return clone(this.#require(canvasId))
  }

  snapshot(canvasId: string): CanvasSnapshot {
    return this.get(canvasId)
  }

  /** Open or return the canvas for a stage. */
  open(input: { canvasId?: string; stage: DesignStage }): CanvasSnapshot {
    const canvasId = input.canvasId ?? `cv_${this.#newId()}`
    const existing = this.#canvases.get(canvasId)
    if (existing) {
      if (existing.stage !== input.stage) {
        const at = this.#now()
        existing.stage = input.stage
        existing.revision += 1
        existing.updatedAt = at
        existing.history.push({
          at,
          reason: 'stage-updated',
          from: existing.state,
          to: existing.state,
        })
      }
      return clone(existing)
    }

    const at = this.#now()
    const snapshot: CanvasSnapshot = {
      id: canvasId,
      stage: input.stage,
      state: 'Draft',
      revision: 0,
      decisionNodes: [],
      riskHotspots: [],
      history: [{ at, reason: 'created', from: null, to: 'Draft' }],
      createdAt: at,
      updatedAt: at,
    }
    this.#canvases.set(canvasId, snapshot)
    return clone(snapshot)
  }

  /**
   * Record clarification decision nodes. Editing a canvas that is already
   * Accepted or Rejected automatically returns it to Draft, so a decision can
   * never drift away from the design it was accepted with.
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
    const riskHotspots: RiskHotspot[] = []

    for (const draft of drafts) {
      const node: DecisionNode = {
        id: `dn_${this.#newId()}`,
        field: draft.field,
        title: draft.title,
        evidence: draft.evidence,
        options: draft.options.map((option) => ({
          ...option,
          downstream: option.downstream.map((preview) => ({ ...preview })),
        })),
        allowFreeText: true,
        createdAt: at,
      }
      decisionNodes.push(node)

      if (draft.hotspot) {
        riskHotspots.push({
          id: `rh_${this.#newId()}`,
          level: draft.hotspot.level,
          reason: draft.hotspot.reason,
          target: { kind: 'decision-node', nodeId: node.id },
          createdAt: at,
        })
      }
    }

    canvas.decisionNodes.push(...decisionNodes)
    canvas.riskHotspots.push(...riskHotspots)
    canvas.history.push({
      at,
      reason: 'decision-updated',
      from: canvas.state,
      to: canvas.state,
    })
    canvas.revision += 1
    canvas.updatedAt = at

    return {
      snapshot: clone(canvas),
      decisionNodes: clone(decisionNodes),
      riskHotspots: clone(riskHotspots),
    }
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
    return clone(canvas)
  }

  #require(canvasId: string): CanvasSnapshot {
    const canvas = this.#canvases.get(canvasId)
    if (!canvas) {
      throw new CanvasError('CANVAS_NOT_FOUND', `Canvas ${canvasId} does not exist.`)
    }
    return canvas
  }
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

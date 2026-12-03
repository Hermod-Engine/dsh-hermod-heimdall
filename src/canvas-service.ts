/**
 * Client-facing canvas service.
 *
 * Heimdall's tools mutate the store directly; the dedicated design panel uses
 * this service through an authenticated RPC channel. Every method is a thin,
 * deterministic wrapper over `CanvasStore`, so the web UI and the model see the
 * same state machine and revision guarantees.
 */

import { readFileSync } from 'node:fs'
import {
  CanvasError,
  CanvasStore,
  type CanvasChange,
  type CanvasGateReport,
  type CanvasGraph,
  type CanvasModule,
  type CanvasSnapshot,
  type JsonValue,
  type RiskHotspot,
  type RiskHotspotTarget,
  type RiskLevel,
} from './canvas.js'
import { RISK_LEVELS } from './canvas.js'
import type { AdvanceStageResult } from './advance-stage.js'
import type { HermodCanvasEvent, CanvasEventAction } from './events.js'
import {
  DEFAULT_MODULE_IMPACT_RULES,
  moduleImpactPreview,
  type ModuleImpactPreview,
  type ModuleImpactRule,
} from './impacts.js'
import { isDesignStage, type DesignStage } from './stages.js'
import {
  connectCards,
  createDesignTree,
  disconnectEdge,
  moveCard,
  proposalFromContract,
  setCardStatus,
  type DesignConnectionInput,
  type DesignTree,
} from './design-tree.js'

/** Service key other plugins resolve with `ctx.get('hermodCanvas')`. */
export const CANVAS_SERVICE = 'hermodCanvas'

export interface CanvasListItem {
  id: string
  stage: DesignStage
  state: CanvasSnapshot['state']
  revision: number
  updatedAt: string
}

export interface CanvasOpenInput {
  canvasId?: string
  stage: DesignStage
  contract?: Record<string, JsonValue>
  graph?: CanvasGraph
}

/** Outcome of running one stage gate from the design panel. */
export interface CanvasGateOutcome {
  result: AdvanceStageResult
  canvas: CanvasSnapshot
  report: CanvasGateReport
}

/** One component inside a merged assembly mesh. */
export interface CanvasMeshPart {
  id: string
  vertexOffset: number
  indexOffset: number
  indexCount: number
  triangleCount: number
  vertexCount: number
  bounds: { min: [number, number, number]; max: [number, number, number] }
}

/** Real STEP geometry tessellated for the canvas viewer. */
export interface CanvasMeshOutcome {
  stepPath?: string
  libraryVersion: string
  vertexCount: number
  triangleCount: number
  truncatedTriangles: number
  tolerance: number
  bounds: { min: [number, number, number]; max: [number, number, number] }
  parts: CanvasMeshPart[]
  vertices: number[]
  indices: number[]
}

/** Gate callback wired by Heimdall's plugin entry to the shared stage runner. */
export type CanvasGateRunner = (input: {
  canvasId: string
  stage: DesignStage
  contract?: Record<string, JsonValue>
  signal?: AbortSignal
}) => Promise<AdvanceStageResult>

/** Mesh callback wired by Heimdall's plugin entry to Magni. */
export type CanvasMeshRunner = (input: {
  stepPath?: string
  parts?: { id: string; stepPath: string }[]
  tolerance?: number
  maxTriangles?: number
  signal?: AbortSignal
}) => Promise<unknown>

function isFiniteNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item))
}

function isVec3(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && isFiniteNumberArray(value)
}

function isMeshPart(value: unknown): value is CanvasMeshPart {
  if (!isObject(value) || !isObject(value.bounds)) return false
  return (
    typeof value.id === 'string' &&
    typeof value.vertexOffset === 'number' &&
    typeof value.indexOffset === 'number' &&
    typeof value.indexCount === 'number' &&
    typeof value.triangleCount === 'number' &&
    typeof value.vertexCount === 'number' &&
    isVec3(value.bounds.min) &&
    isVec3(value.bounds.max)
  )
}

function toMeshOutcome(stepPath: string | undefined, raw: unknown): CanvasMeshOutcome {
  if (!isObject(raw)) {
    throw new CanvasError('CANVAS_MESH_UNAVAILABLE', 'Magni returned no mesh payload.')
  }
  const details = isObject(raw.details) ? raw.details : {}
  if (raw.passed !== true) {
    const errors = Array.isArray(raw.errors) ? raw.errors : []
    const codes = errors
      .map((item) => (isObject(item) && typeof item.code === 'string' ? item.code : ''))
      .filter((code) => code.length > 0)
    throw new CanvasError(
      'CANVAS_MESH_UNAVAILABLE',
      `Magni mesh export failed${codes.length > 0 ? ` (${codes.join(', ')})` : ''}.`,
    )
  }
  const bounds = details.bounds
  if (
    !isObject(bounds) ||
    !isVec3(bounds.min) ||
    !isVec3(bounds.max) ||
    !isFiniteNumberArray(details.vertices) ||
    !isFiniteNumberArray(details.indices) ||
    typeof details.triangleCount !== 'number' ||
    typeof details.vertexCount !== 'number'
  ) {
    throw new CanvasError(
      'CANVAS_MESH_UNAVAILABLE',
      'Magni mesh payload is missing vertices, indices or bounds.',
    )
  }
  const parts = Array.isArray(details.parts) ? details.parts.filter(isMeshPart) : []
  return {
    ...(stepPath === undefined ? {} : { stepPath }),
    libraryVersion: typeof raw.library_version === 'string' ? raw.library_version : 'unknown',
    vertexCount: details.vertexCount,
    triangleCount: details.triangleCount,
    truncatedTriangles:
      typeof details.truncatedTriangles === 'number' ? details.truncatedTriangles : 0,
    tolerance: typeof details.tolerance === 'number' ? details.tolerance : 0,
    bounds: { min: bounds.min, max: bounds.max },
    parts,
    vertices: details.vertices,
    indices: details.indices,
  }
}

/** One parsed netlist node (component pin on a net). */
export interface CanvasSchematicNode {
  ref: string
  pin: string
  pintype?: string
}

/** One parsed KiCad net for the schematic net list. */
export interface CanvasSchematicNet {
  code: string
  name: string
  class?: string
  nodes: CanvasSchematicNode[]
}

/** One parsed component from the netlist. */
export interface CanvasSchematicComponent {
  ref: string
  value?: string
  footprint?: string
}

/** One schematic wire segment assigned to a net. */
export interface CanvasSchematicWire {
  code: string
  name: string
  x1: number
  y1: number
  x2: number
  y2: number
}

/** One symbol pin placed on the schematic with its resolved net. */
export interface CanvasSchematicPin {
  ref: string
  pin: string
  x: number
  y: number
  netCode: string
  netName: string
  /** KiCad pin UUID; ERC violations echo it for pin-level localization. */
  uuid?: string
}

/** Schematic SVG plus parsed netlist data for the canvas viewer. */
export interface CanvasSchematicOutcome {
  schematicPath: string
  svgPath: string
  svg: string
  svgBytes: number
  libraryVersion: string
  componentCount: number
  netCount: number
  truncated: boolean
  components: CanvasSchematicComponent[]
  nets: CanvasSchematicNet[]
  wireCount: number
  geometryTruncated: boolean
  wires: CanvasSchematicWire[]
  pins: CanvasSchematicPin[]
}

/** Schematic callback wired by Heimdall's plugin entry to Thor. */
export type CanvasSchematicRunner = (input: {
  schematicPath: string
  signal?: AbortSignal
}) => Promise<unknown>

/** Largest SVG Heimdall will inline into the canvas RPC response. */
const MAX_SCHEMATIC_SVG_BYTES = 2_000_000

function isSchematicNode(value: unknown): value is CanvasSchematicNode {
  return (
    isObject(value) &&
    typeof value.ref === 'string' &&
    typeof value.pin === 'string' &&
    (value.pintype === undefined || typeof value.pintype === 'string')
  )
}

function isSchematicNet(value: unknown): value is CanvasSchematicNet {
  return (
    isObject(value) &&
    typeof value.code === 'string' &&
    typeof value.name === 'string' &&
    (value.class === undefined || typeof value.class === 'string') &&
    Array.isArray(value.nodes) &&
    value.nodes.every(isSchematicNode)
  )
}

function isSchematicComponent(value: unknown): value is CanvasSchematicComponent {
  return (
    isObject(value) &&
    typeof value.ref === 'string' &&
    (value.value === undefined || typeof value.value === 'string') &&
    (value.footprint === undefined || typeof value.footprint === 'string')
  )
}

function isSchematicWire(value: unknown): value is CanvasSchematicWire {
  return (
    isObject(value) &&
    typeof value.code === 'string' &&
    typeof value.name === 'string' &&
    typeof value.x1 === 'number' &&
    typeof value.y1 === 'number' &&
    typeof value.x2 === 'number' &&
    typeof value.y2 === 'number'
  )
}

function isSchematicPin(value: unknown): value is CanvasSchematicPin {
  return (
    isObject(value) &&
    typeof value.ref === 'string' &&
    typeof value.pin === 'string' &&
    typeof value.x === 'number' &&
    typeof value.y === 'number' &&
    typeof value.netCode === 'string' &&
    typeof value.netName === 'string' &&
    (value.uuid === undefined || typeof value.uuid === 'string')
  )
}

function toSchematicOutcome(
  schematicPath: string,
  raw: unknown,
): CanvasSchematicOutcome {
  if (!isObject(raw)) {
    throw new CanvasError('CANVAS_SCHEMATIC_UNAVAILABLE', 'Thor returned no schematic payload.')
  }
  const details = isObject(raw.details) ? raw.details : {}
  if (raw.passed !== true) {
    const errors = Array.isArray(raw.errors) ? raw.errors : []
    const codes = errors
      .map((item) => (isObject(item) && typeof item.code === 'string' ? item.code : ''))
      .filter((code) => code.length > 0)
    throw new CanvasError(
      'CANVAS_SCHEMATIC_UNAVAILABLE',
      `Thor schematic export failed${codes.length > 0 ? ` (${codes.join(', ')})` : ''}.`,
    )
  }
  if (typeof details.svgPath !== 'string' || details.svgPath.length === 0) {
    throw new CanvasError(
      'CANVAS_SCHEMATIC_UNAVAILABLE',
      'Thor schematic payload is missing details.svgPath.',
    )
  }
  let svg: string
  let svgBytes: number
  try {
    svg = readFileSync(details.svgPath, 'utf8')
    svgBytes = Buffer.byteLength(svg, 'utf8')
  } catch (failure: unknown) {
    throw new CanvasError(
      'CANVAS_SCHEMATIC_UNAVAILABLE',
      `Schematic SVG could not be read: ${failure instanceof Error ? failure.message : String(failure)}`,
    )
  }
  if (svgBytes > MAX_SCHEMATIC_SVG_BYTES) {
    throw new CanvasError(
      'CANVAS_SCHEMATIC_UNAVAILABLE',
      `Schematic SVG is ${svgBytes} bytes; the canvas limit is ${MAX_SCHEMATIC_SVG_BYTES}.`,
    )
  }

  const components = Array.isArray(details.components)
    ? details.components.filter(isSchematicComponent)
    : []
  const nets = Array.isArray(details.nets) ? details.nets.filter(isSchematicNet) : []
  const wires = Array.isArray(details.wires) ? details.wires.filter(isSchematicWire) : []
  const pins = Array.isArray(details.pins) ? details.pins.filter(isSchematicPin) : []
  return {
    schematicPath,
    svgPath: details.svgPath,
    svg,
    svgBytes,
    libraryVersion: typeof raw.library_version === 'string' ? raw.library_version : 'unknown',
    componentCount:
      typeof details.componentCount === 'number' ? details.componentCount : components.length,
    netCount: typeof details.netCount === 'number' ? details.netCount : nets.length,
    truncated: details.truncated === true,
    components,
    nets,
    wireCount: typeof details.wireCount === 'number' ? details.wireCount : wires.length,
    geometryTruncated: details.geometryTruncated === true,
    wires,
    pins,
  }
}

function toGateReport(stage: DesignStage, result: AdvanceStageResult): CanvasGateReport {  return {
    stage,
    at: new Date().toISOString(),
    passed: result.passed,
    blockingKind: result.blocking.kind,
    ...(result.blocking.reason === undefined ? {} : { blockingReason: result.blocking.reason }),
    checks: result.executorChecks.map((check) => ({
      executor: check.executor,
      check: check.check,
      tool: check.tool,
      passed: check.passed,
      library_version: check.library_version,
      errors: check.errors.map((error) => ({ ...error })),
      evidence: check.evidence.map((item) => ({ ...item })),
      details: check.details,
    })),
    evidence: result.evidence.map((item) => ({ ...item })),
  }
}

export interface CanvasService {
  list(): CanvasListItem[]
  get(canvasId: string): CanvasSnapshot
  open(input: CanvasOpenInput): CanvasSnapshot
  /** Generate or replace the engineering suggestion tree from the proposal. */
  proposeTree(
    canvasId: string,
    proposal?: Record<string, unknown>,
    expectedRevision?: number,
  ): CanvasSnapshot
  moveTreeCard(
    canvasId: string,
    input: { cardId: string; parentId: string; index?: number },
    expectedRevision?: number,
  ): CanvasSnapshot
  connectTreeCards(
    canvasId: string,
    input: DesignConnectionInput,
    expectedRevision?: number,
  ): CanvasSnapshot
  disconnectTreeEdge(
    canvasId: string,
    edgeId: string,
    expectedRevision?: number,
  ): CanvasSnapshot
  setTreeCardStatus(
    canvasId: string,
    cardId: string,
    status: string,
    expectedRevision?: number,
  ): CanvasSnapshot
  revise(
    canvasId: string,
    patch: Record<string, JsonValue>,
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; changes: CanvasChange[] }
  answer(
    canvasId: string,
    nodeId: string,
    input: { optionId?: string; freeText?: string; fieldValue?: JsonValue },
    expectedRevision?: number,
  ): CanvasSnapshot
  assignModule(
    canvasId: string,
    input: {
      slotId: string
      module: { kind: string; label: string; detail?: string }
      expectedRevision?: number
    },
  ): CanvasSnapshot
  /** Read-only preview of the executor checks a module kind will trigger. */
  impact(kind: string): ModuleImpactPreview
  /** Run the deterministic stage gate and persist its evidence on the canvas. */
  gate(
    canvasId: string,
    stage: DesignStage,
    contract?: Record<string, JsonValue>,
    signal?: AbortSignal,
  ): Promise<CanvasGateOutcome>
  /** Tessellate the mechanical STEP model for real-geometry previews. */
  mesh(
    canvasId: string,
    input?: {
      stepPath?: string
      parts?: { id: string; stepPath: string }[]
      tolerance?: number
      maxTriangles?: number
      signal?: AbortSignal
    },
  ): Promise<CanvasMeshOutcome>
  /** Export the schematic SVG and parsed netlist for the electrical view. */
  schematic(
    canvasId: string,
    input?: { schematicPath?: string; signal?: AbortSignal },
  ): Promise<CanvasSchematicOutcome>
  removeModule(canvasId: string, moduleId: string, expectedRevision?: number): CanvasSnapshot
  markHotspot(
    canvasId: string,
    input: { level: RiskLevel; reason: string; target: RiskHotspotTarget },
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; hotspot: RiskHotspot }
}

export interface CanvasServiceOptions {
  /** Notification hook; Heimdall forwards it to Kvasir. */
  onEvent?: (event: HermodCanvasEvent) => void
  /** Drag previews keyed by module kind; defaults to the static rule set. */
  moduleImpactRules?: readonly ModuleImpactRule[]
  /** Stage gate runner; absent in contexts without Heimdall's tool deps. */
  runGate?: CanvasGateRunner
  /** STEP mesh runner; absent when Magni is not mounted. */
  runMesh?: CanvasMeshRunner
  /** Schematic runner; absent when Thor does not expose exportSchematic. */
  runSchematic?: CanvasSchematicRunner
}

export class HermodCanvasService implements CanvasService {
  readonly #store: CanvasStore
  readonly #onEvent: ((event: HermodCanvasEvent) => void) | undefined
  readonly #moduleImpactRules: readonly ModuleImpactRule[]
  readonly #runGate: CanvasGateRunner | undefined
  readonly #runMesh: CanvasMeshRunner | undefined
  readonly #runSchematic: CanvasSchematicRunner | undefined

  constructor(store: CanvasStore, options: CanvasServiceOptions = {}) {
    this.#store = store
    this.#onEvent = options.onEvent
    this.#moduleImpactRules = options.moduleImpactRules ?? DEFAULT_MODULE_IMPACT_RULES
    this.#runGate = options.runGate
    this.#runMesh = options.runMesh
    this.#runSchematic = options.runSchematic
  }

  #updateTree(
    canvasId: string,
    update: (tree: DesignTree) => DesignTree,
    summary: string,
    expectedRevision?: number,
  ): CanvasSnapshot {
    const canvas = this.#store.get(canvasId)
    if (canvas.tree === undefined) {
      throw new CanvasError('CANVAS_TREE_INVALID', `Canvas ${canvasId} has no design tree.`)
    }
    let next: DesignTree
    try {
      next = update(canvas.tree)
    } catch (error) {
      throw new CanvasError(
        'CANVAS_TREE_INVALID',
        error instanceof Error ? error.message : String(error),
      )
    }
    const snapshot = this.#store.attachTree(canvasId, next, expectedRevision)
    this.#emit('revised', summary, snapshot)
    return snapshot
  }

  moveTreeCard(
    canvasId: string,
    input: { cardId: string; parentId: string; index?: number },
    expectedRevision?: number,
  ): CanvasSnapshot {
    return this.#updateTree(
      canvasId,
      (tree) => moveCard(tree, input.cardId, input.parentId, input.index),
      '设计树卡片已移动。',
      expectedRevision,
    )
  }

  connectTreeCards(
    canvasId: string,
    input: DesignConnectionInput,
    expectedRevision?: number,
  ): CanvasSnapshot {
    return this.#updateTree(
      canvasId,
      (tree) => connectCards(tree, input),
      '设计树新增连接。',
      expectedRevision,
    )
  }

  disconnectTreeEdge(
    canvasId: string,
    edgeId: string,
    expectedRevision?: number,
  ): CanvasSnapshot {
    return this.#updateTree(
      canvasId,
      (tree) => disconnectEdge(tree, edgeId),
      '设计树连接已移除。',
      expectedRevision,
    )
  }

  setTreeCardStatus(
    canvasId: string,
    cardId: string,
    status: string,
    expectedRevision?: number,
  ): CanvasSnapshot {
    return this.#updateTree(
      canvasId,
      (tree) =>
        setCardStatus(tree, cardId, status as Parameters<typeof setCardStatus>[2]),
      `设计树卡片状态已更新为 ${status}。`,
      expectedRevision,
    )
  }

  proposeTree(
    canvasId: string,
    proposal?: Record<string, unknown>,
    expectedRevision?: number,
  ): CanvasSnapshot {
    const canvas = this.#store.get(canvasId)
    const merged = { ...proposalFromContract(canvas.contract), ...(proposal ?? {}) }
    const tree: DesignTree = createDesignTree(merged)
    const next = this.#store.attachTree(canvasId, tree, expectedRevision)
    this.#emit(
      'revised',
      `已生成工程建议树：${tree.cards.length} 张功能卡，${tree.edges.length} 条连接。`,
      next,
    )
    return next
  }

  #emit(action: CanvasEventAction, summary: string, canvas: CanvasSnapshot): void {
    this.#onEvent?.({ at: canvas.updatedAt, action, summary, canvas })
  }

  list(): CanvasListItem[] {
    return this.#store
      .ids()
      .map((id) => this.#store.get(id))
      .map((canvas) => ({
        id: canvas.id,
        stage: canvas.stage,
        state: canvas.state,
        revision: canvas.revision,
        updatedAt: canvas.updatedAt,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  get(canvasId: string): CanvasSnapshot {
    return this.#store.get(canvasId)
  }

  open(input: CanvasOpenInput): CanvasSnapshot {
    let canvas = this.#store.open({
      ...(input.canvasId === undefined ? {} : { canvasId: input.canvasId }),
      stage: input.stage,
      ...(input.graph === undefined ? {} : { graph: input.graph }),
    })
    if (input.contract !== undefined && Object.keys(input.contract).length > 0) {
      canvas = this.#store.setContract(canvas.id, input.contract)
    }
    this.#emit('opened', `Opened canvas ${canvas.id} at ${canvas.stage}.`, canvas)
    return canvas
  }

  revise(
    canvasId: string,
    patch: Record<string, JsonValue>,
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; changes: CanvasChange[] } {
    const result = this.#store.revise(canvasId, patch, expectedRevision)
    if (result.changes.length > 0) {
      this.#emit(
        'revised',
        `Revised ${result.changes.length} contract field(s) on ${canvasId}.`,
        result.snapshot,
      )
    }
    return result
  }

  answer(
    canvasId: string,
    nodeId: string,
    input: { optionId?: string; freeText?: string; fieldValue?: JsonValue },
    expectedRevision?: number,
  ): CanvasSnapshot {
    const result = this.#store.resolveDecision(canvasId, nodeId, input, expectedRevision)
    this.#emit(
      'decision-resolved',
      `Decision ${nodeId} resolved with ${input.optionId ?? input.freeText ?? 'a field value'}.`,
      result.snapshot,
    )
    return result.snapshot
  }

  assignModule(
    canvasId: string,
    input: {
      slotId: string
      module: { kind: string; label: string; detail?: string }
      expectedRevision?: number
    },
  ): CanvasSnapshot {
    const canvas = this.#store.assignModule(canvasId, input)
    this.#emit(
      'module-assigned',
      `Placed ${input.module.label} into slot ${input.slotId} on ${canvasId}.`,
      canvas,
    )
    return canvas
  }

  removeModule(canvasId: string, moduleId: string, expectedRevision?: number): CanvasSnapshot {
    const canvas = this.#store.removeModule(canvasId, moduleId, expectedRevision)
    this.#emit('module-removed', `Removed module ${moduleId} from ${canvasId}.`, canvas)
    return canvas
  }

  impact(kind: string): ModuleImpactPreview {
    return moduleImpactPreview(kind, this.#moduleImpactRules)
  }

  async gate(
    canvasId: string,
    stage: DesignStage,
    contract?: Record<string, JsonValue>,
    signal?: AbortSignal,
  ): Promise<CanvasGateOutcome> {
    if (this.#runGate === undefined) {
      throw new CanvasError(
        'CANVAS_GATE_UNAVAILABLE',
        'Stage gates are not wired in this process; mount the Heimdall plugin entry.',
      )
    }
    this.#store.get(canvasId)
    const result = await this.#runGate({
      canvasId,
      stage,
      ...(contract === undefined ? {} : { contract }),
      ...(signal === undefined ? {} : { signal }),
    })
    const report = toGateReport(stage, result)
    const canvas = this.#store.recordGateReport(canvasId, report)
    this.#emit(
      'advance',
      result.passed
        ? `Gate ${stage} passed on ${canvasId}.`
        : `Gate ${stage} blocked on ${canvasId}: ${result.blocking.reason}`,
      canvas,
    )
    return { result, canvas, report }
  }

  async mesh(
    canvasId: string,
    input: {
      stepPath?: string
      parts?: { id: string; stepPath: string }[]
      tolerance?: number
      maxTriangles?: number
      signal?: AbortSignal
    } = {},
  ): Promise<CanvasMeshOutcome> {
    if (this.#runMesh === undefined) {
      throw new CanvasError(
        'CANVAS_MESH_UNAVAILABLE',
        'The mechanical mesh service is not mounted; install Magni.',
      )
    }
    const canvas = this.#store.get(canvasId)
    const fromContract = canvas.contract.stepPath
    const stepPath =
      input.stepPath ??
      (typeof fromContract === 'string' && fromContract.trim().length > 0 ? fromContract : undefined)
    const contractParts = Array.isArray(canvas.contract.parts)
      ? canvas.contract.parts.flatMap((item) =>
          isObject(item) && typeof item.id === 'string' && typeof item.stepPath === 'string'
            ? [{ id: item.id, stepPath: item.stepPath }]
            : [],
        )
      : []
    const parts = input.parts ?? (contractParts.length > 0 ? contractParts : undefined)
    if (stepPath === undefined && parts === undefined) {
      throw new CanvasError(
        'CANVAS_MESH_UNAVAILABLE',
        'Contract fields "stepPath" or "parts" are empty; set the mechanical STEP input before loading geometry.',
      )
    }
    const raw = await this.#runMesh({
      ...(stepPath === undefined ? {} : { stepPath }),
      ...(parts === undefined ? {} : { parts }),
      ...(input.tolerance === undefined ? {} : { tolerance: input.tolerance }),
      ...(input.maxTriangles === undefined ? {} : { maxTriangles: input.maxTriangles }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return toMeshOutcome(stepPath, raw)
  }

  async schematic(
    canvasId: string,
    input: { schematicPath?: string; signal?: AbortSignal } = {},
  ): Promise<CanvasSchematicOutcome> {
    if (this.#runSchematic === undefined) {
      throw new CanvasError(
        'CANVAS_SCHEMATIC_UNAVAILABLE',
        'The electrical schematic service is not mounted; install Thor.',
      )
    }
    const canvas = this.#store.get(canvasId)
    const fromContract = canvas.contract.schematicPath
    const schematicPath =
      input.schematicPath ??
      (typeof fromContract === 'string' && fromContract.trim().length > 0
        ? fromContract
        : undefined)
    if (schematicPath === undefined) {
      throw new CanvasError(
        'CANVAS_SCHEMATIC_UNAVAILABLE',
        'Contract field "schematicPath" is empty; set the schematic before loading the schematic view.',
      )
    }
    const raw = await this.#runSchematic({
      schematicPath,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return toSchematicOutcome(schematicPath, raw)
  }

  markHotspot(
    canvasId: string,
    input: { level: RiskLevel; reason: string; target: RiskHotspotTarget },
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; hotspot: RiskHotspot } {
    const hotspot = this.#store.markHotspot(canvasId, input, expectedRevision)
    const snapshot = this.#store.get(canvasId)
    this.#emit('hotspot-marked', `Marked ${input.level} hotspot on ${canvasId}.`, snapshot)
    return { snapshot, hotspot }
  }
}

/** Error shape returned across the canvas RPC channel. */
export interface CanvasServiceFailure {
  code: string
  message: string
  details: Record<string, JsonValue>
}

export function canvasFailure(error: unknown): CanvasServiceFailure {
  if (error instanceof CanvasError) {
    return { code: error.code, message: error.message, details: {} }
  }
  return {
    code: 'CANVAS_INTERNAL',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  }
}

export type CanvasServiceResult =
  | { ok: true; value: unknown }
  | { ok: false; error: CanvasServiceFailure }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CanvasError('CANVAS_INVALID_INPUT', `Canvas RPC payload needs a non-empty ${key}.`)
  }
  return value
}

function readOptionalNumber(
  payload: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = payload[key]
  return typeof value === 'number' ? value : undefined
}

function readObject(
  payload: Record<string, unknown>,
  key: string,
): Record<string, JsonValue> {
  const value = payload[key]
  return isObject(value) ? (value as Record<string, JsonValue>) : {}
}

/**
 * Dispatch one canvas RPC endpoint. Endpoints stay JSON-shaped so the browser
 * half can call them through `ctx.connection.rpc.call`.
 */
export async function dispatchCanvas(
  service: CanvasService,
  endpoint: string,
  payload: unknown,
): Promise<CanvasServiceResult> {
  try {
    const input = isObject(payload) ? payload : {}
    switch (endpoint) {
      case 'list':
        return { ok: true, value: service.list() }
      case 'get':
        return { ok: true, value: service.get(readString(input, 'canvasId')) }
      case 'open': {
        const stage = readString(input, 'stage')
        if (!isDesignStage(stage)) {
          throw new CanvasError('CANVAS_INVALID_INPUT', `Unknown design stage: ${stage}.`)
        }
        const canvas = service.open({
          ...(typeof input.canvasId === 'string' ? { canvasId: input.canvasId } : {}),
          stage,
          ...(isObject(input.contract)
            ? { contract: input.contract as Record<string, JsonValue> }
            : {}),
          ...(isObject(input.graph) ? { graph: input.graph as unknown as CanvasGraph } : {}),
        })
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'tree.propose': {
        const canvas = service.proposeTree(
          readString(input, 'canvasId'),
          isObject(input.proposal) ? input.proposal : undefined,
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'tree.move': {
        const canvas = service.moveTreeCard(
          readString(input, 'canvasId'),
          {
            cardId: readString(input, 'cardId'),
            parentId: readString(input, 'parentId'),
            ...(readOptionalNumber(input, 'index') === undefined
              ? {}
              : { index: readOptionalNumber(input, 'index') }),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'tree.connect': {
        const canvas = service.connectTreeCards(
          readString(input, 'canvasId'),
          {
            from: readString(input, 'from'),
            to: readString(input, 'to'),
            kind: readString(input, 'kind') as DesignConnectionInput['kind'],
            ...(typeof input.fromPort === 'string' ? { fromPort: input.fromPort } : {}),
            ...(typeof input.toPort === 'string' ? { toPort: input.toPort } : {}),
            ...(typeof input.label === 'string' ? { label: input.label } : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'tree.disconnect': {
        const canvas = service.disconnectTreeEdge(
          readString(input, 'canvasId'),
          readString(input, 'edgeId'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'tree.card.status': {
        const canvas = service.setTreeCardStatus(
          readString(input, 'canvasId'),
          readString(input, 'cardId'),
          readString(input, 'status'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'revise': {
        const result = service.revise(
          readString(input, 'canvasId'),
          readObject(input, 'patch'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: result as unknown as JsonValue }
      }
      case 'answer': {
        const canvas = service.answer(
          readString(input, 'canvasId'),
          readString(input, 'nodeId'),
          isObject(input.resolution)
            ? {
                ...(typeof input.resolution.optionId === 'string'
                  ? { optionId: input.resolution.optionId }
                  : {}),
                ...(typeof input.resolution.freeText === 'string'
                  ? { freeText: input.resolution.freeText }
                  : {}),
                ...(input.resolution.fieldValue === undefined
                  ? {}
                  : { fieldValue: input.resolution.fieldValue as JsonValue }),
              }
            : {},
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'assign': {
        const module = isObject(input.module) ? input.module : {}
        const canvas = service.assignModule(
          readString(input, 'canvasId'),
          {
            slotId: readString(input, 'slotId'),
            module: {
              kind: readString(module, 'kind'),
              label: readString(module, 'label'),
              ...(typeof module.detail === 'string' ? { detail: module.detail } : {}),
            },
            ...(readOptionalNumber(input, 'expectedRevision') === undefined
              ? {}
              : { expectedRevision: readOptionalNumber(input, 'expectedRevision') }),
          },
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'remove': {
        const canvas = service.removeModule(
          readString(input, 'canvasId'),
          readString(input, 'moduleId'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'impact':
        return {
          ok: true,
          value: service.impact(readString(input, 'kind')) as unknown as JsonValue,
        }
      case 'gate': {
        const stage = readString(input, 'stage')
        if (!isDesignStage(stage)) {
          throw new CanvasError('CANVAS_INVALID_INPUT', `Unknown design stage: ${stage}.`)
        }
        const outcome = await service.gate(
          readString(input, 'canvasId'),
          stage,
          isObject(input.contract)
            ? (input.contract as Record<string, JsonValue>)
            : undefined,
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'mesh': {
        const value = await service.mesh(readString(input, 'canvasId'), {
          ...(typeof input.stepPath === 'string' ? { stepPath: input.stepPath } : {}),
          ...(readOptionalNumber(input, 'tolerance') === undefined
            ? {}
            : { tolerance: readOptionalNumber(input, 'tolerance') }),
          ...(readOptionalNumber(input, 'maxTriangles') === undefined
            ? {}
            : { maxTriangles: readOptionalNumber(input, 'maxTriangles') }),
        })
        return { ok: true, value: value as unknown as JsonValue }
      }
      case 'schematic': {
        const value = await service.schematic(readString(input, 'canvasId'), {
          ...(typeof input.schematicPath === 'string'
            ? { schematicPath: input.schematicPath }
            : {}),
        })
        return { ok: true, value: value as unknown as JsonValue }
      }
      case 'hotspot': {
        const target = isObject(input.target) ? input.target : {}
        const result = service.markHotspot(
          readString(input, 'canvasId'),
          {
            level: readString(input, 'level') as RiskLevel,
            reason: readString(input, 'reason'),
            target: target as unknown as RiskHotspotTarget,
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: result as unknown as JsonValue }
      }
      default:
        return {
          ok: false,
          error: {
            code: 'CANVAS_UNKNOWN_ENDPOINT',
            message: `Unknown canvas endpoint: ${endpoint}.`,
            details: {},
          },
        }
    }
  } catch (error) {
    return { ok: false, error: canvasFailure(error) }
  }
}

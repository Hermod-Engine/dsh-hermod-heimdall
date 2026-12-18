/**
 * Client-facing canvas service.
 *
 * Heimdall's tools mutate the store directly; the dedicated design panel uses
 * this service through an authenticated RPC channel. Every method is a thin,
 * deterministic wrapper over `CanvasStore`, so the web UI and the model see the
 * same state machine and revision guarantees.
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CanvasError,
  CanvasStore,
  isJsonObject,
  type CanvasChange,
  type CanvasGateReport,
  type CanvasGraph,
  type CanvasModule,
  type CanvasSnapshot,
  type ClarificationDraft,
  type DecisionNode,
  type JsonValue,
  type RiskHotspot,
  type RiskHotspotTarget,
  type RiskLevel,
} from './canvas.js'
import { RISK_LEVELS } from './canvas.js'
import type { AdvanceStageResult } from './advance-stage.js'
import {
  buildWorkspaceProjection,
  type WorkspaceProjection,
} from './workspace.js'
import { buildDesignSpec, type DesignSpec } from './design-spec.js'
import {
  buildDiagnostics,
  type DiagnosticsOutcome,
} from './diagnostics.js'
import {
  normalizeExecutorResult,
  type StageEvidenceRule,
} from './executors.js'
import {
  DRAWING_ARTIFACT_LABELS,
  MAX_DRAWING_SVG_BYTES,
  drawingContractPatch,
  drawingFromContract,
  drawingRecord,
  isDrawingArtifact,
  normalizeDrawingResult,
  resolveDrawingSource,
  type DrawingArtifact,
  type DrawingSource,
} from './drawings.js'
import type { HermodCanvasEvent, CanvasEventAction } from './events.js'
import {
  SimulatedBoardHouse,
  boardHouseOrderPatch,
  boardHouseQuotePatch,
  isBoardHouseScenario,
  readBoardHouseQuote,
  type BoardHouseAdapter,
  type BoardHouseOrder,
  type BoardHouseQuote,
} from './board-house.js'
import {
  MANUFACTURING_LIBRARY_VERSION,
  checkManufacturing,
  manufacturingContractPatch,
  manufacturingDfmReport,
  manufacturingHandoffPatch,
  manufacturingRecord,
  normalizeManufacturingResult,
  readManufacturing,
  readManufacturingHandoff,
  type ManufacturingCheckReport,
  type ManufacturingDfmReport,
  type ManufacturingHandoff,
  type ManufacturingRecord,
} from './manufacturing.js'
import {
  DEFAULT_MODULE_IMPACT_RULES,
  moduleImpactPreview,
  type ModuleImpactPreview,
  type ModuleImpactRule,
} from './impacts.js'
import {
  buildSelectionReviewDraft,
  isSelectionReviewKind,
  latestUndoableSwitch,
  parseSelectionReviewOption,
  readSelectionReviews,
  selectionReviewCardId,
  type SelectionReviewRecord,
} from './selection-review.js'
import { isDesignStage, type DesignStage } from './stages.js'
import {
  evaluateSelectionEligibility,
  readSelectionConstraints,
  selectionFromCandidate,
  selectionTypeCompatible,
  selectionTypeSpec,
  SELECTION_TYPES,
  type CandidateEligibility,
  type DesignSelection,
  type SelectionConstraint,
  type SelectionEvidence,
  type DesignAlternate,
  type SelectionOffer,
  type SelectionTypeSpec,
} from './selection.js'
import type { DesignCardPort } from './design-tree.js'
import type { DesignCard } from './design-tree.js'
import {
  applyFirmwarePinCheck,
  checkFirmwareProject,
  type FirmwareBuildResult,
  type FirmwareCheckReport,
} from './firmware.js'
import {
  aggregateBom,
  bomCompleteness,
  bomCsv,
  type BomAggregate,
  type BomCompleteness,
  type BomExport,
} from './bom.js'
import {
  confirmSuggestion,
  createDebugCase,
  createUpgradeProposals,
  resolveCase,
  type DebugCase,
  type UpgradeProposal,
} from './debug.js'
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

/** Deterministic label for canvas switching: requirement name, root card, else id. */
function canvasTitle(canvas: CanvasSnapshot): string {
  const requirement = canvas.contract['requirement']
  if (requirement !== null && typeof requirement === 'object' && !Array.isArray(requirement)) {
    const name = (requirement as Record<string, unknown>)['name']
    if (typeof name === 'string' && name.trim() !== '') return name.trim()
  }
  const tree = canvas.tree
  if (tree !== undefined) {
    const root = tree.cards.find((card) => card.id === tree.rootId)
    if (root !== undefined && root.title.trim() !== '') return root.title.trim()
  }
  return canvas.id
}

export interface CanvasListItem {
  id: string
  /** Human-facing label derived from the requirement name or the root card. */
  title: string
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

/** Downloadable local diagnostic bundle for one canvas. */
export type CanvasDiagnosticsOutcome = DiagnosticsOutcome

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

/** Drawing-generation callback wired by Heimdall's plugin entry to Thor/Magni. */
export type CanvasDrawingRunner = (input: {
  artifact: DrawingArtifact
  source: DrawingSource
  signal?: AbortSignal
}) => Promise<unknown>

/** Result of generating one drawing and writing it back to the contract. */
export interface CanvasDrawingOutcome {
  artifact: DrawingArtifact
  tool: string
  libraryVersion: string
  path: string
  bytes?: number
  format?: string
  at: string
  canvas: CanvasSnapshot
}

/** Read-only inline SVG preview of one generated drawing. */
export interface CanvasDrawingPreview {
  artifact: DrawingArtifact
  path: string
  svg: string
  bytes: number
}

/** Manufacturing-export callback wired by Heimdall's plugin entry to Thor. */
export type CanvasManufacturingRunner = (input: {
  projectPath: string
  signal?: AbortSignal
}) => Promise<unknown>

/** DFM preflight callback wired by Heimdall's plugin entry to Thor. */
export type CanvasDfmRunner = (input: {
  projectPath: string
  panel?: JsonValue
  impedance?: JsonValue
  signal?: AbortSignal
}) => Promise<unknown>

/** Result of generating a manufacturing package and writing it to the contract. */
export interface CanvasManufacturingOutcome {
  record: ManufacturingRecord
  check: ManufacturingCheckReport
  snapshot: CanvasSnapshot
}

/** Result of building a local-only board-house handoff manifest. */
export interface CanvasManufacturingHandoffOutcome {
  handoff: ManufacturingHandoff
  snapshot: CanvasSnapshot
}

/** Simulated board-house quote written to `contract.manufacturingQuote`. */
export interface CanvasBoardHouseQuoteOutcome {
  quote: BoardHouseQuote
  snapshot: CanvasSnapshot
}

/** Simulated board-house order receipt written to the contract. */
export interface CanvasBoardHouseOrderOutcome {
  order: BoardHouseOrder
  snapshot: CanvasSnapshot
}

/** Result of re-running the manufacturing readiness check. */
export interface CanvasManufacturingCheckOutcome {
  record: ManufacturingRecord
  check: ManufacturingCheckReport
  snapshot: CanvasSnapshot
}

/** One candidate component card returned by Mimir. */
export interface CanvasCandidate {
  id: string
  mpn: string
  manufacturer: string
  description?: string
  selectionTypes: string[]
  attributes: Record<string, JsonValue>
  ports: DesignCardPort[]
  offers: SelectionOffer[]
  evidence: SelectionEvidence[]
  tier: 'S' | 'A' | 'P' | 'B'
  confidence: 'low' | 'medium' | 'high'
  source: string
  /** Hard-constraint result when the search is scoped to a card. */
  eligibility?: CandidateEligibility
}

/** Candidate search outcome with the contract-BOM merge count. */
export interface CanvasCandidateOutcome {
  candidates: CanvasCandidate[]
  count: number
  contractBomRows: number
  libraryVersion: string
  selectionType?: string
}

/** One unresolved selection-review decision in the read model. */
export interface SelectionReviewPending {
  nodeId: string
  cardId: string
  cardTitle: string
  title: string
}

/** Per-card review history and undo affordance. */
export interface SelectionReviewCardView {
  cardId: string
  cardTitle: string
  currentMpn?: string
  locked: boolean
  reviews: SelectionReviewRecord[]
  pending: SelectionReviewPending[]
  undoable?: {
    decisionId: string
    previousMpn: string
    selectedMpn: string
  }
}

export interface SelectionReviewsOutcome {
  canvasId: string
  revision: number
  cards: SelectionReviewCardView[]
  pendingCount: number
}

export interface SelectionReviewBatchOutcome {
  snapshot: CanvasSnapshot
  resolved: { nodeId: string; cardId: string }[]
}

export interface SelectionReviewUndoOutcome {
  snapshot: CanvasSnapshot
  cardId: string
  decisionId: string
  restoredMpn: string
}

export interface SelectionReviewUndoBatchOutcome {
  snapshot: CanvasSnapshot
  undone: { cardId: string; decisionId: string; restoredMpn: string }[]
  skipped: { cardId: string; reason: string }[]
}

/** One card row in a cross-canvas review comparison. */
export interface SelectionReviewCompareCard {
  cardId: string
  title: string
  selectionType?: string
  mpn?: string
  reviewCount: number
  latestChoice?: SelectionReviewRecord['choice']
  undoable?: { previousMpn: string; selectedMpn: string }
}

export interface SelectionReviewCompareCanvas {
  canvasId: string
  title: string
  revision: number
  updatedAt: string
  cards: SelectionReviewCompareCard[]
}

export interface SelectionReviewCompareDifference {
  key: string
  title: string
  kind: 'selection' | 'history' | 'missing'
  values: {
    canvasId: string
    mpn?: string
    latestChoice?: SelectionReviewRecord['choice']
  }[]
}

export interface SelectionReviewCompareOutcome {
  canvasIds: string[]
  canvases: SelectionReviewCompareCanvas[]
  differences: SelectionReviewCompareDifference[]
  summary: {
    canvasCount: number
    cardCount: number
    differingCards: number
  }
}

/** One card-level action in a cross-canvas replay plan. */
export interface SelectionReplayAction {
  key: string
  cardId: string
  sourceCardId: string
  title: string
  action: 'copy' | 'skip'
  reason?: string
  previousMpn?: string
  sourceMpn: string
  copySelection: boolean
  copyAlternates: boolean
  alternateCount: number
}

export interface SelectionReplayPlan {
  sourceCanvasId: string
  targetCanvasId: string
  sourceRevision: number
  targetRevision: number
  actions: SelectionReplayAction[]
  summary: {
    matched: number
    copyable: number
    skipped: number
  }
}

export interface SelectionReplayOutcome {
  snapshot: CanvasSnapshot
  applied: {
    cardId: string
    title: string
    previousMpn?: string
    selectedMpn: string
  }[]
  skipped: SelectionReplayAction[]
}

/** Minimal candidate payload accepted when binding a selection. */
export interface SelectionCandidateInput {
  id: string
  mpn: string
  manufacturer: string
  selectionTypes?: string[]
  source?: string
  attributes?: Record<string, JsonValue>
  ports?: DesignCardPort[]
  offers?: SelectionOffer[]
  evidence?: SelectionEvidence[]
}

/** Minimal Mimir knowledge service shape used for candidate search. */
export interface CandidateServiceLike {
  searchCandidates(
    query: {
      selectionType?: string
      text?: string
      mpn?: string
      limit?: number
    },
    contractBom?: readonly unknown[],
  ): unknown
  /** Optional supplier quote adapter; simulated until live credentials exist. */
  quoteComponent?(input: {
    mpn: string
    manufacturer: string
    quantity: number
    scenario?: string
  }): unknown
}

/** Candidate callback wired by Heimdall's plugin entry to Mimir. */
export type CanvasCandidateRunner = (input: {
  selectionType?: string
  text?: string
  mpn?: string
  limit?: number
  bom: unknown[]
  signal?: AbortSignal
}) => Promise<unknown>

/** One per-card quote result returned by the supplier adapter. */
export interface CanvasQuoteItem {
  cardId: string
  mpn: string
  quantity: number
  offers: SelectionOffer[]
}

/** Result of refreshing procurement offers for one or more selections. */
export interface CanvasQuoteOutcome {
  snapshot: CanvasSnapshot
  supplier: string
  scenario: string
  retrievedAt: string
  quotes: CanvasQuoteItem[]
}

/** Supplier quote callback wired by Heimdall's plugin entry to Mimir. */
export type CanvasQuoteRunner = (input: {
  mpn: string
  manufacturer: string
  quantity: number
  scenario?: string
}) => Promise<unknown>

function isCandidatePort(value: unknown): value is DesignCardPort {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    (value.kind === 'power' || value.kind === 'data' || value.kind === 'mechanical') &&
    (value.direction === 'in' || value.direction === 'out' || value.direction === 'bidir') &&
    (value.label === undefined || typeof value.label === 'string')
  )
}

function isSelectionOffer(value: unknown): value is SelectionOffer {
  return (
    isObject(value) &&
    typeof value.supplier === 'string' &&
    (value.sku === undefined || typeof value.sku === 'string') &&
    (value.stock === undefined || typeof value.stock === 'number') &&
    (value.moq === undefined || typeof value.moq === 'number') &&
    (value.leadTimeDays === undefined || typeof value.leadTimeDays === 'number') &&
    (value.unitPrice === undefined || typeof value.unitPrice === 'number') &&
    (value.currency === undefined || typeof value.currency === 'string') &&
    (value.url === undefined || typeof value.url === 'string') &&
    (value.retrievedAt === undefined || typeof value.retrievedAt === 'string')
  )
}

function toQuoteOutcome(raw: unknown): {
  supplier: string
  scenario: string
  retrievedAt: string
  quotes: SelectionOffer[]
} {
  if (
    !isObject(raw) ||
    typeof raw.supplier !== 'string' ||
    typeof raw.scenario !== 'string' ||
    typeof raw.retrievedAt !== 'string' ||
    !Array.isArray(raw.quotes)
  ) {
    throw new CanvasError(
      'CANVAS_QUOTES_UNAVAILABLE',
      'The supplier quote service returned an invalid payload.',
    )
  }
  return {
    supplier: raw.supplier,
    scenario: raw.scenario,
    retrievedAt: raw.retrievedAt,
    quotes: raw.quotes.filter(isSelectionOffer),
  }
}

function isSelectionEvidence(value: unknown): value is SelectionEvidence {
  return (
    isObject(value) &&
    (value.kind === 'datasheet' ||
      value.kind === 'distributor' ||
      value.kind === 'forum' ||
      value.kind === 'manual') &&
    (value.url === undefined || typeof value.url === 'string') &&
    (value.retrievedAt === undefined || typeof value.retrievedAt === 'string') &&
    (value.license === undefined || typeof value.license === 'string') &&
    (value.note === undefined || typeof value.note === 'string')
  )
}

function toCandidate(value: unknown): CanvasCandidate | undefined {
  if (
    !isObject(value) ||
    typeof value.id !== 'string' ||
    typeof value.mpn !== 'string' ||
    value.mpn.trim() === '' ||
    typeof value.manufacturer !== 'string'
  ) {
    return undefined
  }
  const selectionTypes = Array.isArray(value.selectionTypes)
    ? value.selectionTypes.filter((entry): entry is string => typeof entry === 'string')
    : []
  const attributes: Record<string, JsonValue> = {}
  if (isObject(value.attributes)) {
    for (const [key, entry] of Object.entries(value.attributes)) {
      if (
        entry === null ||
        typeof entry === 'string' ||
        typeof entry === 'number' ||
        typeof entry === 'boolean'
      ) {
        attributes[key] = entry
      }
    }
  }
  return {
    id: value.id,
    mpn: value.mpn,
    manufacturer: value.manufacturer,
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    selectionTypes,
    attributes,
    ports: Array.isArray(value.ports) ? value.ports.filter(isCandidatePort) : [],
    offers: Array.isArray(value.offers) ? value.offers.filter(isSelectionOffer) : [],
    evidence: Array.isArray(value.evidence) ? value.evidence.filter(isSelectionEvidence) : [],
    tier:
      value.tier === 'S' || value.tier === 'A' || value.tier === 'P' || value.tier === 'B'
        ? value.tier
        : 'B',
    confidence:
      value.confidence === 'high' || value.confidence === 'medium' || value.confidence === 'low'
        ? value.confidence
        : 'low',
    source: typeof value.source === 'string' ? value.source : 'manual',
  }
}

function toCandidateOutcome(
  raw: unknown,
  selectionType: string | undefined,
): CanvasCandidateOutcome {
  if (!isObject(raw)) {
    return {
      candidates: [],
      count: 0,
      contractBomRows: 0,
      libraryVersion: 'unknown',
      ...(selectionType === undefined ? {} : { selectionType }),
    }
  }
  const candidates = Array.isArray(raw.candidates)
    ? raw.candidates.map(toCandidate).filter((entry): entry is CanvasCandidate => entry !== undefined)
    : []
  return {
    candidates,
    count: typeof raw.count === 'number' ? raw.count : candidates.length,
    contractBomRows: typeof raw.contractBomRows === 'number' ? raw.contractBomRows : 0,
    libraryVersion: typeof raw.libraryVersion === 'string' ? raw.libraryVersion : 'unknown',
    ...(selectionType === undefined ? {} : { selectionType }),
  }
}

function contractBomRows(contract: Record<string, JsonValue>): unknown[] {
  const rows: unknown[] = []
  if (Array.isArray(contract.bom)) rows.push(...contract.bom)
  if (Array.isArray(contract.sourcingBom)) rows.push(...contract.sourcingBom)
  return rows
}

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

export interface CanvasFirmwareOutcome {
  snapshot: CanvasSnapshot
  report: FirmwareCheckReport
}

/** Requirement -> design spec -> real KiCad schematic, validated by Thor ERC. */
export interface CanvasDesignOutcome {
  snapshot: CanvasSnapshot
  spec: DesignSpec
  generation: ReturnType<typeof normalizeExecutorResult>
  schematicPath: string
}

/** Requirement -> design spec -> real KiCad PCB, validated by Thor DRC. */
export interface CanvasBoardOutcome {
  snapshot: CanvasSnapshot
  spec: DesignSpec
  generation: ReturnType<typeof normalizeExecutorResult>
  boardPath: string
}

/** Requirement -> design spec -> real board STEP exported by Thor. */
export interface CanvasStepOutcome {
  snapshot: CanvasSnapshot
  spec: DesignSpec
  generation: ReturnType<typeof normalizeExecutorResult>
  stepPath: string
}

/** Requirement -> design spec -> generated PlatformIO firmware project checked locally. */
export interface CanvasFirmwareGenerateOutcome {
  snapshot: CanvasSnapshot
  spec: DesignSpec
  generation: ReturnType<typeof normalizeExecutorResult>
  report: FirmwareCheckReport
  firmwarePath: string
}

/** Requirement -> board STEP -> real CadQuery enclosure STEP within the envelope. */
export interface CanvasEnclosureOutcome {
  snapshot: CanvasSnapshot
  spec: DesignSpec
  generation: ReturnType<typeof normalizeExecutorResult>
  enclosurePath: string
  /** `{min, max}` cavity written to `contract.enclosure.interior`. */
  interior: Record<string, JsonValue>
}

/** PlatformIO build configuration supplied by the contract or the caller. */
export interface FirmwareBuildConfig {
  projectDir?: string
  environment?: string
  clean?: boolean
  timeoutSeconds?: number
  pioPath?: string
}

/** Brokkr build runner; absent when the firmware executor is not mounted. */
export type CanvasGenerateSchematicRunner = (
  request: {
    spec: Record<string, JsonValue>
    outputPath: string
    validate?: boolean
  },
  signal: AbortSignal,
) => Promise<unknown>

export type CanvasGenerateBoardRunner = (
  request: {
    spec: Record<string, JsonValue>
    outputPath: string
    validate?: boolean
  },
  signal: AbortSignal,
) => Promise<unknown>

export type CanvasExportStepRunner = (
  request: { projectPath: string; outputPath?: string },
  signal: AbortSignal,
) => Promise<unknown>

export type CanvasGenerateFirmwareRunner = (
  request: {
    outputDir: string
    firmware: {
      language: string
      target: string
      entry: string
      mcuRef?: string
      pins?: { pin: string; net: string; function?: string }[]
      usb?: { class: 'cdc' | 'hid'; productName?: string }
      i2cDevices?: { blockId: string; kind: string; address: number }[]
    }
    environment?: string
  },
  signal: AbortSignal,
) => Promise<unknown>

/** Connector descriptor forwarded from the generated board to the enclosure. */
export interface BoardConnectorDescriptor {
  id: string
  kind?: string
  edge: 'left' | 'right' | 'front' | 'back'
  positionMm: number
  widthMm: number
  heightMm: number
}

export type CanvasGenerateEnclosureRunner = (
  request: {
    envelope: { min: number[]; max: number[] }
    boardStepPath: string
    outputPath?: string
    connectors?: BoardConnectorDescriptor[]
    openingMarginMm?: number
    ventilation?: {
      edges?: ('left' | 'right' | 'front' | 'back')[]
      perEdge?: number
      slotWidthMm?: number
      slotHeightMm?: number
    }
    lid?: { thicknessMm?: number; vents?: boolean }
  },
  signal: AbortSignal,
) => Promise<unknown>

export type CanvasFirmwareRunner = (
  request: {
    projectDir: string
    environment?: string
    clean?: boolean
    timeoutSeconds?: number
    pioPath?: string
  },
  signal: AbortSignal,
) => Promise<unknown>

export interface CanvasFirmwareBuildOutcome {
  snapshot: CanvasSnapshot
  report: FirmwareCheckReport
  /** Present when the manifest/pin check passed and a build was attempted. */
  build?: FirmwareBuildResult
}

/** Result of a long-poll `watch` call; `changed=false` means the timeout elapsed. */
export interface CanvasWatchResult {
  canvasId: string
  revision: number
  changed: boolean
  state: CanvasSnapshot['state']
  stage: CanvasSnapshot['stage']
  updatedAt: string
}

/** Callbacks for a server-push canvas revision subscription. */
export interface CanvasSubscriptionHandlers {
  /** Called once for the current revision when it differs from `since`, then once per change. */
  onRevision(result: CanvasWatchResult): void
  /** Called when the service disposes while the subscription is still open. */
  onClose?(): void
}

/** Handle for a server-push canvas revision subscription. */
export interface CanvasSubscription {
  /** Stop receiving revisions; idempotent. */
  close(): void
}

/** Read-only Mimir recommendation metrics wired by Heimdall's plugin entry. */
export type KnowledgeMetricsRunner = () => unknown

export interface CanvasService {
  /** Adopt rows written by other processes before handling a request. */
  sync(): void
  list(): CanvasListItem[]
  get(canvasId: string): CanvasSnapshot
  /** Read-only engineering workspace projection for the graph UI. */
  workspace(canvasId: string): WorkspaceProjection
  /** Deterministic requirement-to-design specification; never mutates the canvas. */
  designSpec(canvasId: string): DesignSpec
  /** Materialize a real KiCad schematic from the design spec and reopen Draft. */
  generateDesign(
    canvasId: string,
    input?: { outputPath?: string; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<CanvasDesignOutcome>
  /** Materialize a real KiCad PCB from the design spec and reopen Draft. */
  generateBoard(
    canvasId: string,
    input?: { outputPath?: string; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<CanvasBoardOutcome>
  /** Export the generated board as STEP and reopen Draft. */
  generateStep(
    canvasId: string,
    input?: { outputPath?: string; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<CanvasStepOutcome>
  /** Generate a CadQuery enclosure around the board STEP and reopen Draft. */
  generateEnclosure(
    canvasId: string,
    input?: { outputPath?: string; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<CanvasEnclosureOutcome>
  /** Generate a PlatformIO firmware project from the spec and reopen Draft. */
  generateFirmware(
    canvasId: string,
    input?: { outputPath?: string; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<CanvasFirmwareGenerateOutcome>
  /** Build a local-only diagnostic bundle; never mutates the canvas. */
  diagnostics(canvasId: string): CanvasDiagnosticsOutcome
  /** Read-only knowledge flywheel metrics; never mutates the canvas. */
  knowledgeMetrics(): JsonValue
  /**
   * Long-poll until the canvas revision differs from `since`, the timeout
   * elapses, or the signal aborts. Never mutates revision or emits events.
   */
  watch(
    canvasId: string,
    since: number,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CanvasWatchResult>
  /**
   * Push revision changes until the returned handle is closed or the signal
   * aborts. Reports the current revision immediately when it differs from
   * `since`, then once per change. Never mutates revision or emits events.
   */
  subscribe(
    canvasId: string,
    since: number,
    handlers: CanvasSubscriptionHandlers,
    options?: { signal?: AbortSignal },
  ): CanvasSubscription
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
  setTreeCardSelectionType(
    canvasId: string,
    cardId: string,
    selectionType: string,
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
  ): Promise<CanvasSnapshot>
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
  /** Generate one drawing, persist it in `contract.drawings`, and reopen Draft. */
  generateDrawing(
    canvasId: string,
    artifact: DrawingArtifact,
    expectedRevision?: number,
    signal?: AbortSignal,
  ): Promise<CanvasDrawingOutcome>
  /** Export Gerber/drill/position files, persist the package index, and check readiness. */
  generateManufacturing(
    canvasId: string,
    expectedRevision?: number,
    signal?: AbortSignal,
  ): Promise<CanvasManufacturingOutcome>
  /** Re-check the recorded manufacturing package against the files on disk. */
  checkManufacturing(
    canvasId: string,
    expectedRevision?: number,
  ): Promise<CanvasManufacturingCheckOutcome>
  /** Build a checksummed local handoff manifest; never uploads. */
  manufacturingHandoff(
    canvasId: string,
    expectedRevision?: number,
  ): Promise<CanvasManufacturingHandoffOutcome>
  /** Quote the package through the board-house adapter (simulated by default). */
  manufacturingQuote(
    canvasId: string,
    input: { quantity?: number; scenario?: string },
    expectedRevision?: number,
  ): Promise<CanvasBoardHouseQuoteOutcome>
  /** Place a simulated order for a ready, handed-off package; never uploads. */
  manufacturingOrder(
    canvasId: string,
    expectedRevision?: number,
  ): Promise<CanvasBoardHouseOrderOutcome>
  /** Run the deterministic firmware manifest and optional pin check, then persist the report. */
  firmwareCheck(
    canvasId: string,
    expectedRevision?: number,
  ): Promise<CanvasFirmwareOutcome>
  /** Run the firmware check, then build through Brokkr when configured. */
  firmwareBuild(
    canvasId: string,
    input?: FirmwareBuildConfig,
    expectedRevision?: number,
    signal?: AbortSignal,
  ): Promise<CanvasFirmwareBuildOutcome>
  /** Read one generated SVG back without mutating the canvas. */
  previewDrawing(
    canvasId: string,
    artifact: DrawingArtifact,
    signal?: AbortSignal,
  ): Promise<CanvasDrawingPreview>
  /** Built-in selection type registry, including multi-level types. */
  selectionTypes(): SelectionTypeSpec[]
  /** Search Mimir's LCSC-first pool, merged with the contract's locked BOM. */
  candidates(
    canvasId: string,
    input: {
      cardId?: string
      selectionType?: string
      text?: string
      mpn?: string
      limit?: number
      signal?: AbortSignal
    },
  ): Promise<CanvasCandidateOutcome>
  /** Refresh procurement offers for one card or every bound selection. */
  refreshQuotes(
    canvasId: string,
    input: { cardId?: string; scenario?: string },
    expectedRevision?: number,
  ): Promise<CanvasQuoteOutcome>
  /** Bind one primary component to a card; alternates are reset. */
  bindSelection(
    canvasId: string,
    input: {
      cardId: string
      candidate: SelectionCandidateInput
      quantity?: number
      rationale?: string
    },
    expectedRevision?: number,
  ): CanvasSnapshot
  /** Keep an alternate part beside the primary selection. */
  addAlternate(
    canvasId: string,
    input: {
      cardId: string
      candidate: SelectionCandidateInput
      reason?: string
    },
    expectedRevision?: number,
  ): CanvasSnapshot
  removeAlternate(
    canvasId: string,
    cardId: string,
    mpn: string,
    expectedRevision?: number,
  ): CanvasSnapshot
  /** Promote an alternate to primary after re-checking candidate constraints. */
  promoteAlternate(
    canvasId: string,
    cardId: string,
    mpn: string,
    expectedRevision?: number,
  ): Promise<CanvasSnapshot>
  /** Lock or unlock the primary selection; locked selections cannot be replaced. */
  setSelectionLock(
    canvasId: string,
    cardId: string,
    locked: boolean,
    expectedRevision?: number,
  ): CanvasSnapshot
  /** Replace the card's authored hard constraints on candidate attributes. */
  setSelectionConstraints(
    canvasId: string,
    cardId: string,
    constraints: readonly SelectionConstraint[],
    expectedRevision?: number,
  ): CanvasSnapshot
  /** Read-only selection-review history plus unresolved review nodes. */
  selectionReviews(canvasId: string): SelectionReviewsOutcome
  /** Resolve many selection reviews with the same keep/defer action. */
  batchSelectionReviews(
    canvasId: string,
    input: { action: 'keep' | 'defer'; cardIds?: string[]; nodeIds?: string[] },
    expectedRevision?: number,
  ): Promise<SelectionReviewBatchOutcome>
  /** Revert the most recent (or named) switch review. */
  undoSelectionReview(
    canvasId: string,
    input: { cardId: string; decisionId?: string },
    expectedRevision?: number,
  ): Promise<SelectionReviewUndoOutcome>
  /** Revert the latest switch on every selected card, atomically validated. */
  undoSelectionReviews(
    canvasId: string,
    input: { cardIds?: string[] },
    expectedRevision?: number,
  ): Promise<SelectionReviewUndoBatchOutcome>
  /** Read-only comparison of review state across canvases. */
  compareSelectionReviews(canvasIds: readonly string[]): SelectionReviewCompareOutcome
  /** Read-only plan for replaying one canvas's selections onto another. */
  planSelectionReplay(
    targetCanvasId: string,
    sourceCanvasId: string,
    input?: { cardIds?: string[] },
  ): SelectionReplayPlan
  /** Replay copyable selections from the source canvas, all-or-none with CAS. */
  applySelectionReplay(
    targetCanvasId: string,
    input: { sourceCanvasId: string; cardIds?: string[] },
    expectedRevision?: number,
  ): SelectionReplayOutcome
  removeModule(canvasId: string, moduleId: string, expectedRevision?: number): CanvasSnapshot
  /** Aggregate selected parts and locked contract BOM rows. */
  bom(canvasId: string): BomAggregate
  /** Deterministic procurement completeness gate over the BOM rollup. */
  bomCompleteness(canvasId: string): BomCompleteness
  /** Deterministic CSV export of the current procurement rollup. */
  bomExport(canvasId: string): BomExport
  debugCases(canvasId: string): DebugCase[]
  reportDebug(
    canvasId: string,
    input: { symptom: string; cardIds?: string[] },
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; case: DebugCase }
  confirmDebugSuggestion(
    canvasId: string,
    caseId: string,
    suggestionId: string,
    evidence: string,
    passed: boolean,
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; case: DebugCase }
  resolveDebugCase(
    canvasId: string,
    caseId: string,
    resolution: 'passed' | 'failed',
    evidence: string,
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; case: DebugCase }
  /** Repeated proposal window: deterministic upgrades after a passed case. */
  debugUpgrades(canvasId: string, caseId: string): UpgradeProposal[]
  /** Turn accepted upgrades into CCS decision nodes for the next revision. */
  applyDebugUpgrades(
    canvasId: string,
    caseId: string,
    upgradeIds: readonly string[],
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; proposals: UpgradeProposal[]; decisionNodes: DecisionNode[] }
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
  /** Design generator; absent when Thor does not expose generateSchematic. */
  runGenerateSchematic?: CanvasGenerateSchematicRunner
  /** PCB generator; absent when Thor does not expose generateBoard. */
  runGenerateBoard?: CanvasGenerateBoardRunner
  /** STEP exporter; absent when Thor does not expose exportStep. */
  runExportStep?: CanvasExportStepRunner
  /** Enclosure generator; absent when Magni does not expose generateEnclosure. */
  runGenerateEnclosure?: CanvasGenerateEnclosureRunner
  /** Firmware project generator; absent when Brokkr does not expose generateFirmware. */
  runGenerateFirmware?: CanvasGenerateFirmwareRunner
  /** Drawing runner; absent in contexts without Thor/Magni wiring. */
  runDrawing?: CanvasDrawingRunner
  /** Candidate runner; absent when Mimir is not mounted. */
  runCandidates?: CanvasCandidateRunner
  /** Supplier quote runner; absent when Mimir is not mounted. */
  runQuotes?: CanvasQuoteRunner
  /** Manufacturing exporter; absent when Thor does not expose exportManufacturing. */
  runManufacturing?: CanvasManufacturingRunner
  /** DFM preflight; absent when Thor does not expose checkDfm. */
  runDfm?: CanvasDfmRunner
  /** Board-house adapter; defaults to the deterministic simulator. */
  boardHouse?: BoardHouseAdapter
  /** Firmware build runner; absent when Brokkr is not mounted. */
  runFirmware?: CanvasFirmwareRunner
  /** Stage requirements used by the workspace next-action projection. */
  stageRequirements?: Record<string, string[]>
  /** Stage evidence rules used to derive field stages in the workspace. */
  stageEvidence?: Record<string, StageEvidenceRule[]>
  /** Local telemetry and trace tails attached to diagnostic bundles. */
  diagnostics?: () => Record<string, JsonValue>
  /** Knowledge flywheel metrics reader; absent when Mimir is not mounted. */
  knowledgeMetrics?: KnowledgeMetricsRunner
  /** Server-side poll interval for detecting external revisions (default 1000 ms). */
  watchIntervalMs?: number
  /** Root directory for generated design artifacts (default $DSH_HOME/hermod-designs). */
  designRoot?: string
}

interface CanvasWatcher {
  canvasId: string
  since: number
  done: boolean
  resolve: (result: CanvasWatchResult) => void
  timer: ReturnType<typeof setTimeout> | undefined
  abort: (() => void) | undefined
}

interface CanvasSubscriptionRecord {
  canvasId: string
  since: number
  handlers: CanvasSubscriptionHandlers
  closed: boolean
  detach: (() => void) | undefined
}

const CONNECTOR_EDGES = ['left', 'right', 'front', 'back'] as const

/** Defensively parse connector descriptors stored on the generated board. */
function normalizeBoardConnectors(value: unknown): BoardConnectorDescriptor[] {
  if (!Array.isArray(value)) return []
  const connectors: BoardConnectorDescriptor[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isJsonObject(entry)) continue
    if (typeof entry.id !== 'string' || entry.id.trim() === '') continue
    const id = entry.id.trim()
    if (seen.has(id)) continue
    const edge = entry.edge
    if (
      typeof edge !== 'string' ||
      !(CONNECTOR_EDGES as readonly string[]).includes(edge)
    ) {
      continue
    }
    const positionMm = entry.positionMm
    const widthMm = entry.widthMm
    const heightMm = entry.heightMm
    if (
      typeof positionMm !== 'number' ||
      !Number.isFinite(positionMm) ||
      typeof widthMm !== 'number' ||
      !Number.isFinite(widthMm) ||
      widthMm <= 0 ||
      typeof heightMm !== 'number' ||
      !Number.isFinite(heightMm) ||
      heightMm <= 0
    ) {
      continue
    }
    seen.add(id)
    connectors.push({
      id,
      ...(typeof entry.kind === 'string' && entry.kind.trim() !== ''
        ? { kind: entry.kind.trim() }
        : {}),
      edge: edge as BoardConnectorDescriptor['edge'],
      positionMm,
      widthMm,
      heightMm,
    })
  }
  return connectors
}

function boardConnectorsFromContract(
  contract: Record<string, JsonValue>,
): BoardConnectorDescriptor[] {
  const design = contract.design
  if (!isJsonObject(design)) return []
  const board = design.board
  if (!isJsonObject(board)) return []
  return normalizeBoardConnectors(board.connectors)
}

export class HermodCanvasService implements CanvasService {
  readonly #store: CanvasStore
  readonly #onEvent: ((event: HermodCanvasEvent) => void) | undefined
  readonly #moduleImpactRules: readonly ModuleImpactRule[]
  readonly #runGate: CanvasGateRunner | undefined
  readonly #runMesh: CanvasMeshRunner | undefined
  readonly #runSchematic: CanvasSchematicRunner | undefined
  readonly #runGenerateSchematic: CanvasGenerateSchematicRunner | undefined
  readonly #runGenerateBoard: CanvasGenerateBoardRunner | undefined
  readonly #runExportStep: CanvasExportStepRunner | undefined
  readonly #runGenerateEnclosure: CanvasGenerateEnclosureRunner | undefined
  readonly #runGenerateFirmware: CanvasGenerateFirmwareRunner | undefined
  readonly #runDrawing: CanvasDrawingRunner | undefined
  readonly #runCandidates: CanvasCandidateRunner | undefined
  readonly #runQuotes: CanvasQuoteRunner | undefined
  readonly #runManufacturing: CanvasManufacturingRunner | undefined
  readonly #runDfm: CanvasDfmRunner | undefined
  readonly #boardHouse: BoardHouseAdapter
  readonly #runFirmware: CanvasFirmwareRunner | undefined
  readonly #stageRequirements: Record<string, string[]> | undefined
  readonly #stageEvidence: Record<string, StageEvidenceRule[]> | undefined
  readonly #diagnostics: (() => Record<string, JsonValue>) | undefined
  readonly #knowledgeMetrics: KnowledgeMetricsRunner | undefined
  readonly #watchIntervalMs: number
  readonly #designRoot: string
  readonly #watchers = new Set<CanvasWatcher>()
  readonly #subscriptions = new Set<CanvasSubscriptionRecord>()
  #watchTimer: ReturnType<typeof setInterval> | undefined

  constructor(store: CanvasStore, options: CanvasServiceOptions = {}) {
    this.#store = store
    this.#onEvent = options.onEvent
    this.#moduleImpactRules = options.moduleImpactRules ?? DEFAULT_MODULE_IMPACT_RULES
    this.#runGate = options.runGate
    this.#runMesh = options.runMesh
    this.#runSchematic = options.runSchematic
    this.#runGenerateSchematic = options.runGenerateSchematic
    this.#runGenerateBoard = options.runGenerateBoard
    this.#runExportStep = options.runExportStep
    this.#runGenerateEnclosure = options.runGenerateEnclosure
    this.#runGenerateFirmware = options.runGenerateFirmware
    this.#runDrawing = options.runDrawing
    this.#runCandidates = options.runCandidates
    this.#runQuotes = options.runQuotes
    this.#runManufacturing = options.runManufacturing
    this.#runDfm = options.runDfm
    this.#boardHouse = options.boardHouse ?? new SimulatedBoardHouse()
    this.#runFirmware = options.runFirmware
    this.#stageRequirements = options.stageRequirements
    this.#stageEvidence = options.stageEvidence
    this.#diagnostics = options.diagnostics
    this.#knowledgeMetrics = options.knowledgeMetrics
    this.#watchIntervalMs = Math.max(10, options.watchIntervalMs ?? 1000)
    this.#designRoot = resolve(
      options.designRoot ?? join(process.env.DSH_HOME ?? '.hermod', 'hermod-designs'),
    )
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

  setTreeCardSelectionType(
    canvasId: string,
    cardId: string,
    selectionType: string,
    expectedRevision?: number,
  ): CanvasSnapshot {
    const normalized = selectionType.trim()
    if (normalized === '' || normalized.split('.').some((part) => part.length === 0)) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        `Invalid selection type ${JSON.stringify(selectionType)}.`,
      )
    }
    return this.#updateTree(
      canvasId,
      (tree) => {
        const card = tree.cards.find((entry) => entry.id === cardId)
        if (card === undefined) throw new Error(`unknown card ${cardId}`)
        card.selectionType = normalized
        if (
          card.selection !== undefined &&
          !selectionTypeCompatible(card.selection.selectionType, normalized)
        ) {
          card.selection = undefined
          card.alternates = []
        }
        return tree
      },
      `已更新选型类型为 ${normalized}。`,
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
    this.#checkWatchers()
  }

  watch(
    canvasId: string,
    since: number,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<CanvasWatchResult> {
    const immediate = this.#watchResult(canvasId, since)
    if (immediate.revision !== since) return Promise.resolve(immediate)
    if (options.signal?.aborted === true) {
      return Promise.resolve({ ...immediate, changed: false, revision: since })
    }
    const timeoutMs = Math.min(Math.max(10, options.timeoutMs ?? 20_000), 30_000)
    return new Promise((resolve) => {
      const watcher: CanvasWatcher = {
        canvasId,
        since,
        done: false,
        resolve: (result) => {
          if (watcher.done) return
          watcher.done = true
          clearTimeout(watcher.timer)
          if (watcher.abort !== undefined) {
            options.signal?.removeEventListener('abort', watcher.abort)
          }
          this.#watchers.delete(watcher)
          resolve(result)
          this.#stopWatchTimerIfIdle()
        },
        timer: undefined,
        abort: undefined,
      }
      watcher.timer = setTimeout(() => {
        watcher.resolve(this.#watchResult(canvasId, since, false))
      }, timeoutMs)
      watcher.timer.unref?.()
      if (options.signal !== undefined) {
        watcher.abort = () => {
          watcher.resolve(this.#watchResult(canvasId, since, false))
        }
        options.signal.addEventListener('abort', watcher.abort, { once: true })
      }
      this.#watchers.add(watcher)
      this.#startWatchTimer()
    })
  }

  subscribe(
    canvasId: string,
    since: number,
    handlers: CanvasSubscriptionHandlers,
    options: { signal?: AbortSignal } = {},
  ): CanvasSubscription {
    const record: CanvasSubscriptionRecord = {
      canvasId,
      since,
      handlers,
      closed: false,
      detach: undefined,
    }
    if (options.signal?.aborted === true) {
      record.closed = true
      return { close: () => undefined }
    }
    if (options.signal !== undefined) {
      const signal = options.signal
      const abort = (): void => this.#closeSubscription(record, false)
      signal.addEventListener('abort', abort, { once: true })
      record.detach = () => signal.removeEventListener('abort', abort)
    }
    this.#subscriptions.add(record)
    this.#startWatchTimer()
    const immediate = this.#watchResult(canvasId, since)
    if (immediate.revision !== since) {
      record.since = immediate.revision
      this.#deliverRevision(record, immediate)
    }
    return { close: () => this.#closeSubscription(record, false) }
  }

  #closeSubscription(record: CanvasSubscriptionRecord, notify: boolean): void {
    if (record.closed) return
    record.closed = true
    record.detach?.()
    record.detach = undefined
    this.#subscriptions.delete(record)
    if (notify) {
      try {
        record.handlers.onClose?.()
      } catch {
        // A closed stream must not break plugin disposal.
      }
    }
    this.#stopWatchTimerIfIdle()
  }

  #deliverRevision(record: CanvasSubscriptionRecord, result: CanvasWatchResult): void {
    if (record.closed) return
    try {
      record.handlers.onRevision(result)
    } catch {
      // A failed listener (for example a dead SSE response) is closed.
      this.#closeSubscription(record, false)
    }
  }

  #watchResult(canvasId: string, since: number, changed?: boolean): CanvasWatchResult {
    try {
      const canvas = this.#store.get(canvasId)
      return {
        canvasId,
        revision: canvas.revision,
        changed: changed ?? canvas.revision !== since,
        state: canvas.state,
        stage: canvas.stage,
        updatedAt: canvas.updatedAt,
      }
    } catch (error) {
      if (error instanceof CanvasError && error.code === 'CANVAS_NOT_FOUND') {
        return {
          canvasId,
          revision: -1,
          changed: changed ?? true,
          state: 'Draft',
          stage: 'proposal',
          updatedAt: new Date().toISOString(),
        }
      }
      throw error
    }
  }

  #startWatchTimer(): void {
    if (this.#watchTimer !== undefined) return
    this.#watchTimer = setInterval(() => {
      this.#store.syncFromPersistence()
      this.#checkWatchers()
    }, this.#watchIntervalMs)
    this.#watchTimer.unref?.()
  }

  #stopWatchTimerIfIdle(): void {
    if (
      this.#watchers.size > 0 ||
      this.#subscriptions.size > 0 ||
      this.#watchTimer === undefined
    ) {
      return
    }
    clearInterval(this.#watchTimer)
    this.#watchTimer = undefined
  }

  #checkWatchers(): void {
    if (this.#watchers.size === 0 && this.#subscriptions.size === 0) return
    for (const watcher of [...this.#watchers]) {
      const result = this.#watchResult(watcher.canvasId, watcher.since)
      if (result.revision !== watcher.since) watcher.resolve(result)
    }
    for (const subscription of [...this.#subscriptions]) {
      if (subscription.closed) continue
      const result = this.#watchResult(subscription.canvasId, subscription.since)
      if (result.revision !== subscription.since) {
        subscription.since = result.revision
        this.#deliverRevision(subscription, result)
      }
    }
  }

  /** Release watch timers and resolve pending watchers on plugin disposal. */
  dispose(): void {
    if (this.#watchTimer !== undefined) {
      clearInterval(this.#watchTimer)
      this.#watchTimer = undefined
    }
    for (const watcher of [...this.#watchers]) {
      watcher.resolve(this.#watchResult(watcher.canvasId, watcher.since, false))
    }
    for (const subscription of [...this.#subscriptions]) {
      this.#closeSubscription(subscription, true)
    }
  }

  list(): CanvasListItem[] {
    return this.#store
      .ids()
      .map((id) => this.#store.get(id))
      .map((canvas) => ({
        id: canvas.id,
        title: canvasTitle(canvas),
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

  workspace(canvasId: string): WorkspaceProjection {
    const snapshot = this.#store.get(canvasId)
    return buildWorkspaceProjection(snapshot, {
      ...(this.#stageRequirements === undefined
        ? {}
        : { stageRequirements: this.#stageRequirements }),
      ...(this.#stageEvidence === undefined ? {} : { stageEvidence: this.#stageEvidence }),
    })
  }

  designSpec(canvasId: string): DesignSpec {
    return buildDesignSpec(this.#store.get(canvasId).contract)
  }

  async generateDesign(
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number } = {},
    signal?: AbortSignal,
  ): Promise<CanvasDesignOutcome> {
    const canvas = this.#store.get(canvasId)
    const spec = buildDesignSpec(canvas.contract)
    const requiredGaps = spec.gaps.filter((gap) => gap.required)
    if (requiredGaps.length > 0) {
      throw new CanvasError(
        'CANVAS_DESIGN_INCOMPLETE',
        `Design specification is incomplete: ${requiredGaps
          .map((gap) => gap.field)
          .join(', ')}.`,
      )
    }
    if (this.#runGenerateSchematic === undefined) {
      throw new CanvasError(
        'CANVAS_DESIGN_UNAVAILABLE',
        'hermodElectrical.generateSchematic is not available (Thor missing or too old).',
      )
    }
    const safeCanvasId = canvasId.replace(/[^A-Za-z0-9_-]+/g, '_')
    const outputPath =
      input.outputPath ?? join(this.#designRoot, safeCanvasId, 'schematic.kicad_sch')

    let raw: unknown
    try {
      raw = await this.#runGenerateSchematic(
        {
          spec: spec as unknown as Record<string, JsonValue>,
          outputPath,
          validate: true,
        },
        signal ?? new AbortController().signal,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_DESIGN_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }

    let generation: ReturnType<typeof normalizeExecutorResult>
    try {
      generation = normalizeExecutorResult(
        { executor: 'thor', check: 'erc', required: true, level: 'Critical' },
        raw,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_DESIGN_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!generation.passed) {
      throw new CanvasError(
        'CANVAS_DESIGN_GENERATION_FAILED',
        generation.errors.map((error) => `${error.code}: ${error.message}`).join('; ') ||
          'Schematic generation failed.',
      )
    }

    const generatedPath =
      typeof generation.details.schematicPath === 'string'
        ? generation.details.schematicPath
        : outputPath
    const generatedAt = new Date().toISOString()
    const snapshot = this.#store.setContract(
      canvasId,
      {
        schematicPath: generatedPath,
        design: {
          version: spec.version,
          generatedAt,
          schematic: {
            path: generatedPath,
            generatedAt,
            tool: generation.tool,
            library_version: generation.library_version,
            componentCount:
              typeof generation.details.componentCount === 'number'
                ? generation.details.componentCount
                : null,
            erc: generation.details.erc ?? null,
          },
        },
      },
      input.expectedRevision,
    )
    this.#emit('revised', `设计原理图已生成：${generatedPath}`, snapshot)
    return { snapshot, spec, generation, schematicPath: generatedPath }
  }

  async generateBoard(
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number } = {},
    signal?: AbortSignal,
  ): Promise<CanvasBoardOutcome> {
    const canvas = this.#store.get(canvasId)
    const spec = buildDesignSpec(canvas.contract)
    const requiredGaps = spec.gaps.filter((gap) => gap.required)
    if (requiredGaps.length > 0) {
      throw new CanvasError(
        'CANVAS_DESIGN_INCOMPLETE',
        `Design specification is incomplete: ${requiredGaps
          .map((gap) => gap.field)
          .join(', ')}.`,
      )
    }
    if (this.#runGenerateBoard === undefined) {
      throw new CanvasError(
        'CANVAS_DESIGN_UNAVAILABLE',
        'hermodElectrical.generateBoard is not available (Thor missing or too old).',
      )
    }
    const safeCanvasId = canvasId.replace(/[^A-Za-z0-9_-]+/g, '_')
    const outputPath =
      input.outputPath ?? join(this.#designRoot, safeCanvasId, 'board.kicad_pcb')

    let raw: unknown
    try {
      raw = await this.#runGenerateBoard(
        {
          spec: spec as unknown as Record<string, JsonValue>,
          outputPath,
          validate: true,
        },
        signal ?? new AbortController().signal,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_BOARD_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }

    let generation: ReturnType<typeof normalizeExecutorResult>
    try {
      generation = normalizeExecutorResult(
        { executor: 'thor', check: 'drc', required: true, level: 'Critical' },
        raw,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_BOARD_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!generation.passed) {
      const envelopeError = generation.errors.find(
        (error) => error.code === 'BOARD_ENVELOPE_TOO_SMALL',
      )
      if (envelopeError !== undefined) {
        throw new CanvasError('CANVAS_BOARD_ENVELOPE_TOO_SMALL', envelopeError.message)
      }
      throw new CanvasError(
        'CANVAS_BOARD_GENERATION_FAILED',
        generation.errors.map((error) => `${error.code}: ${error.message}`).join('; ') ||
          'Board generation failed.',
      )
    }

    const generatedPath =
      typeof generation.details.boardPath === 'string'
        ? generation.details.boardPath
        : outputPath
    const boardConnectors = normalizeBoardConnectors(generation.details.connectors)
    const generatedAt = new Date().toISOString()
    const snapshot = this.#store.setContract(
      canvasId,
      {
        boardPath: generatedPath,
        design: {
          version: spec.version,
          generatedAt,
          board: {
            path: generatedPath,
            generatedAt,
            tool: generation.tool,
            library_version: generation.library_version,
            componentCount:
              typeof generation.details.componentCount === 'number'
                ? generation.details.componentCount
                : null,
            netCount:
              typeof generation.details.netCount === 'number'
                ? generation.details.netCount
                : null,
            trackCount:
              typeof generation.details.trackCount === 'number'
                ? generation.details.trackCount
                : null,
            viaCount:
              typeof generation.details.viaCount === 'number'
                ? generation.details.viaCount
                : null,
            placement:
              typeof generation.details.placement === 'string'
                ? generation.details.placement
                : null,
            columns:
              typeof generation.details.columns === 'number'
                ? generation.details.columns
                : null,
            rows:
              typeof generation.details.rows === 'number'
                ? generation.details.rows
                : null,
            fitsEnvelope:
              typeof generation.details.fitsEnvelope === 'boolean'
                ? generation.details.fitsEnvelope
                : null,
            envelope: generation.details.envelope ?? null,
            routingMetrics:
              generation.details.routingMetrics !== null &&
              typeof generation.details.routingMetrics === 'object' &&
              !Array.isArray(generation.details.routingMetrics)
                ? generation.details.routingMetrics
                : null,
            laneOrder:
              Array.isArray(generation.details.laneOrder) &&
              generation.details.laneOrder.every((entry) => typeof entry === 'string')
                ? generation.details.laneOrder
                : null,
            connectorCount: boardConnectors.length,
            connectors: boardConnectors.map((entry) => ({
              id: entry.id,
              ...(entry.kind === undefined ? {} : { kind: entry.kind }),
              edge: entry.edge,
              positionMm: entry.positionMm,
              widthMm: entry.widthMm,
              heightMm: entry.heightMm,
            })) as unknown as JsonValue,
            drc: generation.details.drc ?? null,
          },
        },
      },
      input.expectedRevision,
    )
    this.#emit('revised', `设计 PCB 已生成：${generatedPath}`, snapshot)
    return { snapshot, spec, generation, boardPath: generatedPath }
  }

  async generateStep(
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number } = {},
    signal?: AbortSignal,
  ): Promise<CanvasStepOutcome> {
    const canvas = this.#store.get(canvasId)
    const spec = buildDesignSpec(canvas.contract)
    const boardPath = canvas.contract.boardPath
    if (typeof boardPath !== 'string' || boardPath.trim() === '') {
      throw new CanvasError(
        'CANVAS_DESIGN_INCOMPLETE',
        'contract.boardPath is empty; generate the PCB before exporting STEP.',
      )
    }
    if (this.#runExportStep === undefined) {
      throw new CanvasError(
        'CANVAS_DESIGN_UNAVAILABLE',
        'hermodElectrical.exportStep is not available (Thor missing or too old).',
      )
    }
    const safeCanvasId = canvasId.replace(/[^A-Za-z0-9_-]+/g, '_')
    const outputPath =
      input.outputPath ?? join(this.#designRoot, safeCanvasId, 'board.step')

    let raw: unknown
    try {
      raw = await this.#runExportStep(
        { projectPath: boardPath, outputPath },
        signal ?? new AbortController().signal,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_STEP_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }

    let generation: ReturnType<typeof normalizeExecutorResult>
    try {
      generation = normalizeExecutorResult(
        { executor: 'thor', check: 'geometry', required: true, level: 'Critical' },
        raw,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_STEP_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!generation.passed) {
      throw new CanvasError(
        'CANVAS_STEP_GENERATION_FAILED',
        generation.errors.map((error) => `${error.code}: ${error.message}`).join('; ') ||
          'STEP export failed.',
      )
    }

    const resolved =
      typeof generation.details.resolvedOutputPath === 'string'
        ? generation.details.resolvedOutputPath
        : typeof generation.details.outputPath === 'string'
          ? generation.details.outputPath
          : outputPath
    const generatedAt = new Date().toISOString()
    const snapshot = this.#store.setContract(
      canvasId,
      {
        stepPath: resolved,
        design: {
          version: spec.version,
          generatedAt,
          step: {
            path: resolved,
            generatedAt,
            tool: generation.tool,
            library_version: generation.library_version,
            bytes:
              typeof generation.details.bytes === 'number'
                ? generation.details.bytes
                : null,
          },
        },
      },
      input.expectedRevision,
    )
    this.#emit('revised', `设计 STEP 已生成：${resolved}`, snapshot)
    return { snapshot, spec, generation, stepPath: resolved }
  }

  async generateEnclosure(
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number } = {},
    signal?: AbortSignal,
  ): Promise<CanvasEnclosureOutcome> {
    const canvas = this.#store.get(canvasId)
    const spec = buildDesignSpec(canvas.contract)
    const stepPath = canvas.contract.stepPath
    if (typeof stepPath !== 'string' || stepPath.trim() === '') {
      throw new CanvasError(
        'CANVAS_DESIGN_INCOMPLETE',
        'contract.stepPath is empty; export the board STEP before generating an enclosure.',
      )
    }
    const envelope = spec.mechanical.envelope
    if (envelope === null) {
      throw new CanvasError(
        'CANVAS_DESIGN_INCOMPLETE',
        'The requirement has no mechanical envelope; add enclosure dimensions before generating an enclosure.',
      )
    }
    if (this.#runGenerateEnclosure === undefined) {
      throw new CanvasError(
        'CANVAS_DESIGN_UNAVAILABLE',
        'hermodMechanical.generateEnclosure is not available (Magni missing or too old).',
      )
    }
    const safeCanvasId = canvasId.replace(/[^A-Za-z0-9_-]+/g, '_')
    const outputPath =
      input.outputPath ?? join(this.#designRoot, safeCanvasId, 'enclosure.step')

    const connectors = boardConnectorsFromContract(canvas.contract)
    const ventilation = spec.mechanical.ventilation
    const lid = spec.mechanical.lid
    let raw: unknown
    try {
      raw = await this.#runGenerateEnclosure(
        {
          envelope: { min: [...envelope.min], max: [...envelope.max] },
          boardStepPath: stepPath,
          outputPath,
          ...(connectors.length === 0 ? {} : { connectors }),
          ...(ventilation === null
            ? {}
            : {
                ventilation: {
                  edges: [...ventilation.edges],
                  perEdge: ventilation.perEdge,
                  slotWidthMm: ventilation.slotWidthMm,
                  slotHeightMm: ventilation.slotHeightMm,
                },
              }),
          ...(lid === null
            ? {}
            : { lid: { thicknessMm: lid.thicknessMm, vents: lid.vented } }),
        },
        signal ?? new AbortController().signal,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_ENCLOSURE_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }

    let generation: ReturnType<typeof normalizeExecutorResult>
    try {
      generation = normalizeExecutorResult(
        { executor: 'magni', check: 'geometry', required: true, level: 'Critical' },
        raw,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_ENCLOSURE_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!generation.passed) {
      const envelopeError = generation.errors.find(
        (error) => error.code === 'ENCLOSURE_ENVELOPE_TOO_SMALL',
      )
      if (envelopeError !== undefined) {
        throw new CanvasError(
          'CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL',
          envelopeError.message,
        )
      }
      throw new CanvasError(
        'CANVAS_ENCLOSURE_GENERATION_FAILED',
        generation.errors.map((error) => `${error.code}: ${error.message}`).join('; ') ||
          'Enclosure generation failed.',
      )
    }

    const interior = generation.details.interior
    if (!isJsonObject(interior)) {
      throw new CanvasError(
        'CANVAS_ENCLOSURE_GENERATION_FAILED',
        'The enclosure executor reported no interior box; refusing to write an invalid gate input.',
      )
    }
    const resolved =
      typeof generation.details.enclosurePath === 'string'
        ? generation.details.enclosurePath
        : outputPath
    const generatedAt = new Date().toISOString()
    const openings = Array.isArray(generation.details.openings)
      ? generation.details.openings
      : []
    const vents = Array.isArray(generation.details.vents)
      ? generation.details.vents
      : []
    const enclosureLid = isJsonObject(generation.details.lid)
      ? generation.details.lid
      : null
    const enclosure = {
      path: resolved,
      interior,
      outer: generation.details.outer ?? null,
      envelope: generation.details.envelope ?? null,
      wallThicknessMm: generation.details.wallThicknessMm ?? null,
      clearanceMm: generation.details.clearanceMm ?? null,
      floorThicknessMm: generation.details.floorThicknessMm ?? null,
      supportCount: generation.details.supportCount ?? null,
      supports: generation.details.supports ?? [],
      openingCount: openings.length,
      openings,
      ventCount: vents.length,
      vents,
      lid: enclosureLid,
      fitsEnvelope: generation.details.fitsEnvelope === true,
      bytes:
        typeof generation.details.bytes === 'number' ? generation.details.bytes : null,
      generatedAt,
      tool: generation.tool,
      library_version: generation.library_version,
    }
    const snapshot = this.#store.setContract(
      canvasId,
      {
        enclosure,
        design: {
          version: spec.version,
          generatedAt,
          enclosure: {
            path: resolved,
            interior,
            outer: enclosure.outer,
            wallThicknessMm: enclosure.wallThicknessMm,
            clearanceMm: enclosure.clearanceMm,
            floorThicknessMm: enclosure.floorThicknessMm,
            supportCount: enclosure.supportCount,
            openingCount: enclosure.openingCount,
            openings: enclosure.openings,
            ventCount: enclosure.ventCount,
            vents: enclosure.vents,
            lid: enclosure.lid,
            fitsEnvelope: enclosure.fitsEnvelope,
            bytes: enclosure.bytes,
            generatedAt,
            tool: generation.tool,
            library_version: generation.library_version,
          },
        },
      },
      input.expectedRevision,
    )
    this.#emit('revised', `设计外壳已生成：${resolved}`, snapshot)
    return { snapshot, spec, generation, enclosurePath: resolved, interior }
  }

  async generateFirmware(
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number } = {},
    signal?: AbortSignal,
  ): Promise<CanvasFirmwareGenerateOutcome> {
    const canvas = this.#store.get(canvasId)
    const spec = buildDesignSpec(canvas.contract)
    const requiredGaps = spec.gaps.filter((gap) => gap.required)
    if (requiredGaps.length > 0) {
      throw new CanvasError(
        'CANVAS_DESIGN_INCOMPLETE',
        `Design specification is incomplete: ${requiredGaps
          .map((gap) => gap.field)
          .join(', ')}.`,
      )
    }
    if (this.#runGenerateFirmware === undefined) {
      throw new CanvasError(
        'CANVAS_FIRMWARE_UNAVAILABLE',
        'hermodFirmware.generateFirmware is not available (Brokkr missing or too old).',
      )
    }
    const safeCanvasId = canvasId.replace(/[^A-Za-z0-9_-]+/g, '_')
    const outputDir =
      input.outputPath ?? join(this.#designRoot, safeCanvasId, 'firmware')

    const schematicReady =
      typeof canvas.contract.schematicPath === 'string' &&
      canvas.contract.schematicPath.trim() !== ''
    const firmwarePinContract =
      schematicReady && spec.firmware.pins.length > 0 ? spec.firmware.pins : undefined
    let raw: unknown
    try {
      raw = await this.#runGenerateFirmware(
        {
          outputDir,
          firmware: {
            language: spec.firmware.language,
            target: spec.firmware.target,
            entry: spec.firmware.entry,
            ...(spec.firmware.mcuRef === null || !schematicReady
              ? {}
              : { mcuRef: spec.firmware.mcuRef }),
            ...(firmwarePinContract === undefined ? {} : { pins: firmwarePinContract }),
            ...(spec.firmware.usb === null ? {} : { usb: spec.firmware.usb }),
            ...(spec.firmware.i2cDevices.length === 0
              ? {}
              : {
                  i2cDevices: spec.firmware.i2cDevices.map((device) => ({
                    blockId: device.blockId,
                    kind: device.kind,
                    address: device.address,
                  })),
                }),
          },
        },
        signal ?? new AbortController().signal,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_FIRMWARE_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }

    let generation: ReturnType<typeof normalizeExecutorResult>
    try {
      generation = normalizeExecutorResult(
        { executor: 'brokkr', check: 'firmware', required: true, level: 'Critical' },
        raw,
      )
    } catch (error) {
      throw new CanvasError(
        'CANVAS_FIRMWARE_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!generation.passed) {
      throw new CanvasError(
        'CANVAS_FIRMWARE_GENERATION_FAILED',
        generation.errors.map((error) => `${error.code}: ${error.message}`).join('; ') ||
          'Firmware generation failed.',
      )
    }

    const firmwarePath =
      typeof generation.details.outputDir === 'string'
        ? generation.details.outputDir
        : outputDir
    const generatedAt = new Date().toISOString()
    let report = checkFirmwareProject(firmwarePath, generatedAt)
    const declaredPins = report.manifest?.pins ?? []
    if (declaredPins.length > 0) {
      const schematicPath =
        typeof canvas.contract.schematicPath === 'string'
          ? canvas.contract.schematicPath.trim()
          : ''
      if (schematicPath === '') {
        report = {
          ...report,
          passed: false,
          errors: [
            ...report.errors,
            {
              code: 'FIRMWARE_SCHEMATIC_MISSING',
              message:
                'manifest 声明了 pins[]，但契约缺少 schematicPath，无法交叉校验引脚。',
            },
          ],
        }
      } else {
        try {
          const schematic = await this.schematic(canvasId)
          report = applyFirmwarePinCheck(report, schematic.pins)
        } catch (error) {
          report = {
            ...report,
            passed: false,
            errors: [
              ...report.errors,
              {
                code: 'FIRMWARE_SCHEMATIC_UNAVAILABLE',
                message: error instanceof Error ? error.message : String(error),
              },
            ],
          }
        }
      }
    }
    if (!report.passed) {
      throw new CanvasError(
        'CANVAS_FIRMWARE_GENERATION_FAILED',
        report.errors.map((error) => `${error.code}: ${error.message}`).join('; ') ||
          'The generated firmware project failed its manifest check.',
      )
    }

    const environment =
      typeof generation.details.environment === 'string'
        ? generation.details.environment
        : null
    const snapshot = this.#store.setContract(
      canvasId,
      {
        firmwarePath,
        firmwareCheck: report as unknown as JsonValue,
        firmwareBuildResult: null,
        ...(environment === null
          ? {}
          : { firmwareBuild: { projectDir: firmwarePath, environment } }),
        design: {
          version: spec.version,
          generatedAt,
          firmware: {
            path: firmwarePath,
            generatedAt,
            tool: generation.tool,
            library_version: generation.library_version,
            target: generation.details.target ?? null,
            language: generation.details.language ?? null,
            entry: generation.details.entry ?? null,
            environment,
            files: generation.details.files ?? [],
            bytes:
              typeof generation.details.bytes === 'number'
                ? generation.details.bytes
                : null,
            pinCount:
              typeof generation.details.pinCount === 'number'
                ? generation.details.pinCount
                : null,
            mcuRef:
              typeof generation.details.mcuRef === 'string'
                ? generation.details.mcuRef
                : null,
            template:
              typeof generation.details.template === 'string'
                ? generation.details.template
                : null,
            header:
              typeof generation.details.header === 'string'
                ? generation.details.header
                : null,
            usb:
              spec.firmware.usb === null
                ? null
                : {
                    class: spec.firmware.usb.class,
                    productName: spec.firmware.usb.productName,
                  },
            i2cDevices: spec.firmware.i2cDevices.map((device) => ({
              blockId: device.blockId,
              kind: device.kind,
              address: device.address,
            })),
            languageAdjusted: generation.details.languageAdjusted === true,
          },
        },
      },
      input.expectedRevision,
    )
    this.#emit('revised', `设计固件已生成：${firmwarePath}`, snapshot)
    return { snapshot, spec, generation, report, firmwarePath }
  }

  sync(): void {
    this.#store.syncFromPersistence()
  }

  diagnostics(canvasId: string): CanvasDiagnosticsOutcome {
    const canvas = this.#store.get(canvasId)
    return buildDiagnostics({
      canvas,
      workspace: this.workspace(canvasId),
      canvases: this.list(),
      ...(this.#store.path === undefined ? {} : { storePath: this.#store.path }),
      ...(this.#diagnostics === undefined ? {} : { extras: this.#diagnostics() }),
    })
  }

  knowledgeMetrics(): JsonValue {
    if (this.#knowledgeMetrics === undefined) {
      throw new CanvasError(
        'CANVAS_KNOWLEDGE_UNAVAILABLE',
        'The knowledge metrics service is not mounted; install Mimir.',
      )
    }
    let stats: unknown
    try {
      stats = this.#knowledgeMetrics()
    } catch (error) {
      throw new CanvasError(
        'CANVAS_KNOWLEDGE_UNAVAILABLE',
        error instanceof Error ? error.message : String(error),
      )
    }
    try {
      return JSON.parse(JSON.stringify(stats)) as JsonValue
    } catch {
      throw new CanvasError(
        'CANVAS_KNOWLEDGE_UNAVAILABLE',
        'Knowledge metrics are not JSON-serializable.',
      )
    }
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

  async answer(
    canvasId: string,
    nodeId: string,
    input: { optionId?: string; freeText?: string; fieldValue?: JsonValue },
    expectedRevision?: number,
  ): Promise<CanvasSnapshot> {
    const before = this.#store.get(canvasId)
    const pending = before.decisionNodes.find((candidate) => candidate.id === nodeId)
    const reviewCardId = pending === undefined ? undefined : selectionReviewCardId(pending)
    const reviewOption = parseSelectionReviewOption(input.optionId)
    if (reviewCardId !== undefined && reviewOption?.kind === 'switch') {
      // Validate before resolving so a failed switch never leaves a resolved
      // decision that disagrees with the card's actual primary selection.
      await this.#alternateCandidate(canvasId, reviewCardId, reviewOption.mpn)
    }

    const upgrade = pending?.upgrade
    const appliedUpgrade = before.tree?.cards.find(
      (card) => card.id === upgrade?.cardId,
    )
    const upgradeAlreadyApplied =
      upgrade !== undefined &&
      Array.isArray(appliedUpgrade?.contract.upgrades) &&
      appliedUpgrade.contract.upgrades.some(
        (entry) => isObject(entry) && entry.proposalId === upgrade.proposalId,
      )

    const result = this.#store.resolveDecision(canvasId, nodeId, input, expectedRevision)
    let snapshot = result.snapshot

    if (reviewCardId !== undefined && pending !== undefined) {
      snapshot = await this.#recordSelectionReviewOutcome(
        canvasId,
        pending,
        result.node,
        input,
      )
    }

    let reviewOpened = false
    const resolvedUpgrade = result.node.upgrade
    if (
      resolvedUpgrade !== undefined &&
      input.optionId === 'apply' &&
      !upgradeAlreadyApplied &&
      isSelectionReviewKind(resolvedUpgrade.kind)
    ) {
      const card = snapshot.tree?.cards.find(
        (candidate) => candidate.id === resolvedUpgrade.cardId,
      )
      if (card !== undefined) {
        const draft = buildSelectionReviewDraft(card, {
          proposalId: resolvedUpgrade.proposalId,
          proposalTitle: result.node.title,
          kind: resolvedUpgrade.kind,
        })
        if (draft !== undefined) {
          const review = this.#store.recordClarifications(canvasId, [draft])
          snapshot = review.snapshot
          reviewOpened = review.createdDecisionNodes.length > 0
        }
      }
    }

    let summary: string
    if (resolvedUpgrade !== undefined && input.optionId === 'apply') {
      summary = `Applied upgrade ${resolvedUpgrade.proposalId} to card ${resolvedUpgrade.cardId}.`
      if (reviewOpened) {
        summary += ` Opened a selection review for card ${resolvedUpgrade.cardId}.`
      }
    } else if (resolvedUpgrade !== undefined && input.optionId === 'defer') {
      summary = `Deferred upgrade ${resolvedUpgrade.proposalId} for card ${resolvedUpgrade.cardId}.`
    } else if (reviewCardId !== undefined) {
      summary = `Selection review ${nodeId} resolved with ${input.optionId ?? input.freeText ?? 'a field value'} for card ${reviewCardId}.`
    } else {
      summary = `Decision ${nodeId} resolved with ${input.optionId ?? input.freeText ?? 'a field value'}.`
    }
    this.#emit('decision-resolved', summary, snapshot)
    return snapshot
  }

  /** Apply keep/switch/defer/custom to the card and persist the audit record. */
  async #recordSelectionReviewOutcome(
    canvasId: string,
    pending: DecisionNode,
    resolved: DecisionNode,
    input: { optionId?: string; freeText?: string; fieldValue?: JsonValue },
  ): Promise<CanvasSnapshot> {
    const cardId = selectionReviewCardId(pending)
    if (cardId === undefined) return this.#store.get(canvasId)
    const card = this.#store.get(canvasId).tree?.cards.find((entry) => entry.id === cardId)
    const previousMpn = card?.selection?.mpn
    const optionId = resolved.resolution?.optionId ?? input.optionId
    const parsed = parseSelectionReviewOption(optionId)
    let snapshot: CanvasSnapshot
    let choice: 'keep' | 'switch' | 'defer' | 'custom'
    let selectedMpn: string | undefined = previousMpn
    let note: string | undefined = input.freeText?.trim()

    if (parsed?.kind === 'switch') {
      snapshot = await this.promoteAlternate(canvasId, cardId, parsed.mpn)
      choice = 'switch'
      selectedMpn = parsed.mpn
    } else {
      snapshot = this.#store.get(canvasId)
      if (parsed?.kind === 'keep') {
        choice = 'keep'
      } else if (parsed?.kind === 'defer') {
        choice = 'defer'
        selectedMpn = undefined
      } else {
        choice = 'custom'
        selectedMpn = undefined
        if (note === undefined && input.fieldValue !== undefined) {
          note = JSON.stringify(input.fieldValue)
        }
      }
    }

    return this.#store.recordSelectionReview(canvasId, {
      cardId,
      decisionId: resolved.id,
      choice,
      ...(previousMpn === undefined ? {} : { previousMpn }),
      ...(selectedMpn === undefined ? {} : { selectedMpn }),
      ...(note === undefined || note === '' ? {} : { note }),
    })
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

  async generateDrawing(
    canvasId: string,
    artifact: DrawingArtifact,
    expectedRevision?: number,
    signal?: AbortSignal,
  ): Promise<CanvasDrawingOutcome> {
    const canvas = this.#store.get(canvasId)
    const resolution = resolveDrawingSource(canvas.contract, artifact)
    if (!resolution.ok) {
      throw new CanvasError('DRAWING_SOURCE_MISSING', resolution.message)
    }
    if (this.#runDrawing === undefined) {
      throw new CanvasError(
        'DRAWING_EXECUTOR_UNAVAILABLE',
        'No drawing executor is wired; install Thor for electrical drawings and Magni for mechanical drawings.',
      )
    }

    let raw: unknown
    try {
      raw = await this.#runDrawing({
        artifact,
        source: resolution.source,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (signal?.aborted === true) signal.throwIfAborted()
      throw new CanvasError(
        'DRAWING_EXECUTOR_UNAVAILABLE',
        error instanceof Error ? error.message : String(error),
      )
    }

    let execution: ReturnType<typeof normalizeDrawingResult>
    try {
      execution = normalizeDrawingResult(raw)
    } catch (error) {
      throw new CanvasError(
        'DRAWING_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!execution.passed) {
      const codes = execution.errors
        .map((entry) => entry.code)
        .filter((code) => code.length > 0)
      throw new CanvasError(
        'DRAWING_GENERATION_FAILED',
        `${execution.tool} failed to generate the ${DRAWING_ARTIFACT_LABELS[artifact]} (${artifact})${codes.length > 0 ? `: ${codes.join(', ')}` : ''}.`,
      )
    }

    let record: ReturnType<typeof drawingRecord>
    try {
      record = drawingRecord(artifact, execution, new Date().toISOString())
    } catch (error) {
      throw new CanvasError(
        'DRAWING_GENERATION_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }

    const result = this.#store.revise(
      canvasId,
      drawingContractPatch(artifact, record),
      expectedRevision,
    )
    this.#emit(
      'revised',
      `Generated ${DRAWING_ARTIFACT_LABELS[artifact]} (${artifact}) with ${execution.tool}.`,
      result.snapshot,
    )
    return {
      artifact,
      tool: execution.tool,
      libraryVersion: execution.libraryVersion,
      path: record.path,
      ...(record.bytes === undefined ? {} : { bytes: record.bytes }),
      ...(record.format === undefined ? {} : { format: record.format }),
      at: record.at,
      canvas: result.snapshot,
    }
  }

  /** Re-check the recorded manufacturing package against the files on disk. */
  async checkManufacturing(
    canvasId: string,
    expectedRevision?: number,
  ): Promise<CanvasManufacturingCheckOutcome> {
    const canvas = this.#store.get(canvasId)
    const record = readManufacturing(canvas.contract)
    if (record === undefined) {
      throw new CanvasError(
        'CANVAS_MANUFACTURING_MISSING',
        `Canvas ${canvasId} has no manufacturing package; run manufacturing.generate first.`,
      )
    }
    const dfm = await this.#runDfmCheck(canvas)
    const check = this.#manufacturingCheck(record, canvas, dfm)
    const next: ManufacturingRecord = { ...record, check }
    if (dfm === undefined) delete next.dfm
    else next.dfm = dfm
    const result = this.#store.revise(
      canvasId,
      manufacturingContractPatch(next),
      expectedRevision,
    )
    this.#emit(
      'revised',
      `Manufacturing readiness ${check.passed ? 'passed' : 'failed'} (${check.totals.gerber} Gerber, ${check.totals.drill} drill, ${check.totals.positionRows} positions).`,
      result.snapshot,
    )
    return { record: next, check, snapshot: result.snapshot }
  }

  async manufacturingHandoff(
    canvasId: string,
    expectedRevision?: number,
  ): Promise<CanvasManufacturingHandoffOutcome> {
    const canvas = this.#store.get(canvasId)
    const record = readManufacturing(canvas.contract)
    if (record === undefined || record.check?.passed !== true) {
      throw new CanvasError(
        'CANVAS_MANUFACTURING_NOT_READY',
        `Canvas ${canvasId} has no ready manufacturing package; generate and pass readiness first.`,
      )
    }
    const entries = [
      { name: 'board.kicad_pcb', path: record.boardPath },
      ...record.files.gerber.files.map((file) => ({ name: file.name, path: file.path })),
      ...record.files.drill.files.map((file) => ({ name: file.name, path: file.path })),
      { name: 'position.csv', path: record.files.position.path },
    ]
    const files = entries.map((entry) => {
      let bytes: Buffer
      try {
        bytes = readFileSync(entry.path)
      } catch {
        throw new CanvasError(
          'CANVAS_MANUFACTURING_NOT_READY',
          `Handoff source is missing: ${entry.path}`,
        )
      }
      return {
        name: entry.name,
        path: entry.path,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }
    })
    const order = isObject(canvas.contract.manufacturingOrder)
      ? canvas.contract.manufacturingOrder
      : {}
    const requested = typeof order.quantity === 'number' ? Math.floor(order.quantity) : 5
    const quantity = Math.max(1, Math.min(100_000, requested))
    const panel = isObject(canvas.contract.manufacturingPanel)
      ? (canvas.contract.manufacturingPanel as Record<string, JsonValue>)
      : undefined
    const impedance = isObject(canvas.contract.manufacturingImpedance)
      ? (canvas.contract.manufacturingImpedance as Record<string, JsonValue>)
      : undefined
    const handoff: ManufacturingHandoff = {
      generatedAt: new Date().toISOString(),
      packageGeneratedAt: record.generatedAt,
      boardPath: record.boardPath,
      quantity,
      transport: 'local',
      checksumAlgorithm: 'sha256',
      files,
      totals: {
        files: files.length,
        bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      },
      ...(panel === undefined ? {} : { panel }),
      ...(impedance === undefined ? {} : { impedance }),
      note: '本地交付清单；尚未上传板厂。真实下单需配置板厂适配器与凭证。',
    }
    const result = this.#store.revise(
      canvasId,
      manufacturingHandoffPatch(handoff),
      expectedRevision,
    )
    this.#emit(
      'revised',
      `Built a local board-house handoff for ${files.length} files (${quantity} boards, SHA-256).`,
      result.snapshot,
    )
    return { handoff, snapshot: result.snapshot }
  }

  async generateManufacturing(
    canvasId: string,
    expectedRevision?: number,
    signal?: AbortSignal,
  ): Promise<CanvasManufacturingOutcome> {
    const canvas = this.#store.get(canvasId)
    const boardPath =
      typeof canvas.contract.boardPath === 'string' ? canvas.contract.boardPath.trim() : ''
    if (boardPath === '') {
      throw new CanvasError(
        'CANVAS_MANUFACTURING_SOURCE_MISSING',
        'Contract field "boardPath" is empty; set the KiCad PCB board before generating the manufacturing package.',
      )
    }
    if (this.#runManufacturing === undefined) {
      throw new CanvasError(
        'CANVAS_MANUFACTURING_UNAVAILABLE',
        'No manufacturing exporter is wired; install Thor.',
      )
    }

    let raw: unknown
    try {
      raw = await this.#runManufacturing({
        projectPath: boardPath,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (signal?.aborted === true) signal.throwIfAborted()
      throw new CanvasError(
        'CANVAS_MANUFACTURING_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }

    let execution: ReturnType<typeof normalizeManufacturingResult>
    try {
      execution = normalizeManufacturingResult(raw)
    } catch (error) {
      throw new CanvasError(
        'CANVAS_MANUFACTURING_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!execution.passed) {
      const codes = execution.errors.map((entry) => entry.code).filter((code) => code !== '')
      throw new CanvasError(
        'CANVAS_MANUFACTURING_FAILED',
        `${execution.tool} failed to export the manufacturing package${codes.length > 0 ? `: ${codes.join(', ')}` : ''}.`,
      )
    }

    let record: ManufacturingRecord
    try {
      record = manufacturingRecord(execution, boardPath, new Date().toISOString())
    } catch (error) {
      throw new CanvasError(
        'CANVAS_MANUFACTURING_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    record.dfm = await this.#runDfmCheck(canvas, signal)
    if (record.dfm === undefined) delete record.dfm
    const check = this.#manufacturingCheck(record, canvas, record.dfm)
    const next: ManufacturingRecord = { ...record, check }
    const result = this.#store.revise(
      canvasId,
      manufacturingContractPatch(next),
      expectedRevision,
    )
    this.#emit(
      'revised',
      `Generated manufacturing package with ${execution.tool} (${check.totals.gerber} Gerber, ${check.totals.drill} drill, ${check.totals.positionRows} positions).`,
      result.snapshot,
    )
    return { record: next, check, snapshot: result.snapshot }
  }

  async manufacturingQuote(
    canvasId: string,
    input: { quantity?: number; scenario?: string },
    expectedRevision?: number,
  ): Promise<CanvasBoardHouseQuoteOutcome> {
    const canvas = this.#store.get(canvasId)
    const record = readManufacturing(canvas.contract)
    const board = record?.dfm?.board
    if (record === undefined || board === undefined) {
      throw new CanvasError(
        'CANVAS_MANUFACTURING_NOT_READY',
        `Canvas ${canvasId} has no DFM board outline; generate the package with DFM first.`,
      )
    }
    const order = isObject(canvas.contract.manufacturingOrder)
      ? canvas.contract.manufacturingOrder
      : {}
    const requested =
      input.quantity ?? (typeof order.quantity === 'number' ? order.quantity : 5)
    const quantity = Math.max(1, Math.min(100_000, Math.floor(requested)))
    const scenario = input.scenario ?? 'normal'
    if (!isBoardHouseScenario(scenario)) {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        `Unknown board-house scenario ${scenario}; use normal, express or economy.`,
      )
    }
    const layers =
      typeof order.layers === 'number'
        ? Math.max(1, Math.min(32, Math.floor(order.layers)))
        : 2
    let quote: BoardHouseQuote
    try {
      quote = await this.#boardHouse.quote({
        widthMm: board.widthMm,
        heightMm: board.heightMm,
        quantity,
        layers,
        panelCount:
          record.dfm?.panel?.checked === true ? (record.dfm.panel.count ?? 1) : 1,
        scenario,
        packageBytes: record.totalBytes,
      })
    } catch (error) {
      throw new CanvasError(
        'CANVAS_BOARD_HOUSE_UNAVAILABLE',
        error instanceof Error ? error.message : String(error),
      )
    }
    const result = this.#store.revise(
      canvasId,
      boardHouseQuotePatch(quote),
      expectedRevision,
    )
    this.#emit(
      'revised',
      `Board-house quote: ${quote.quantity} boards at ${quote.unitPrice} ${quote.currency} (${quote.leadTimeDays} days, ${quote.supplier}).`,
      result.snapshot,
    )
    return { quote, snapshot: result.snapshot }
  }

  async manufacturingOrder(
    canvasId: string,
    expectedRevision?: number,
  ): Promise<CanvasBoardHouseOrderOutcome> {
    const canvas = this.#store.get(canvasId)
    const record = readManufacturing(canvas.contract)
    const handoff = readManufacturingHandoff(canvas.contract)
    const quote = readBoardHouseQuote(canvas.contract)
    if (
      record === undefined ||
      record.check?.passed !== true ||
      handoff === undefined ||
      quote === undefined
    ) {
      throw new CanvasError(
        'CANVAS_MANUFACTURING_NOT_READY',
        `Canvas ${canvasId} needs a ready package, a handoff manifest and a board-house quote before ordering.`,
      )
    }
    const order = isObject(canvas.contract.manufacturingOrder)
      ? canvas.contract.manufacturingOrder
      : {}
    const layers =
      typeof order.layers === 'number'
        ? Math.max(1, Math.min(32, Math.floor(order.layers)))
        : 2
    const packageSha256 = createHash('sha256')
      .update(handoff.files.map((file) => `${file.name}:${file.sha256}`).join('\n'))
      .digest('hex')
    let receipt: BoardHouseOrder
    try {
      receipt = await this.#boardHouse.placeOrder({
        widthMm: quote.boardWidthMm,
        heightMm: quote.boardHeightMm,
        quantity: quote.quantity,
        layers,
        panelCount: quote.panelCount,
        scenario: quote.scenario,
        quoteTotal: quote.totalPrice,
        packageSha256,
        fileCount: handoff.totals.files,
        packageBytes: handoff.totals.bytes,
      })
    } catch (error) {
      throw new CanvasError(
        'CANVAS_BOARD_HOUSE_UNAVAILABLE',
        error instanceof Error ? error.message : String(error),
      )
    }
    const result = this.#store.revise(
      canvasId,
      boardHouseOrderPatch(receipt),
      expectedRevision,
    )
    this.#emit(
      'revised',
      `Simulated board-house order ${receipt.orderId} for ${receipt.quantity} boards (no upload).`,
      result.snapshot,
    )
    return { order: receipt, snapshot: result.snapshot }
  }

  #runDfmCheck(
    canvas: CanvasSnapshot,
    signal?: AbortSignal,
  ): Promise<ManufacturingDfmReport | undefined> {
    if (this.#runDfm === undefined) return Promise.resolve(undefined)
    const boardPath =
      typeof canvas.contract.boardPath === 'string' ? canvas.contract.boardPath.trim() : ''
    if (boardPath === '') return Promise.resolve(undefined)
    const panel = isObject(canvas.contract.manufacturingPanel)
      ? (canvas.contract.manufacturingPanel as JsonValue)
      : undefined
    const impedance = isObject(canvas.contract.manufacturingImpedance)
      ? (canvas.contract.manufacturingImpedance as JsonValue)
      : undefined
    return this.#runDfm({
      projectPath: boardPath,
      ...(panel === undefined ? {} : { panel }),
      ...(impedance === undefined ? {} : { impedance }),
      ...(signal === undefined ? {} : { signal }),
    })
      .then((raw) => manufacturingDfmReport(raw, new Date().toISOString()))
      .catch((error: unknown) => {
        if (signal?.aborted === true) signal.throwIfAborted()
        return undefined
      })
  }

  #manufacturingCheck(
    record: ManufacturingRecord,
    canvas: CanvasSnapshot,
    dfm?: ManufacturingDfmReport,
  ): ManufacturingCheckReport {
    const bomErrors =
      canvas.tree === undefined ? undefined : this.bomCompleteness(canvas.id).errors.length
    const reports = [...canvas.gateReports].reverse()
    const drc = reports
      .flatMap((report) => report.checks)
      .find((check) => check.check === 'drc')
    const report = checkManufacturing(record, {
      probe: {
        stat: (path: string) => {
          try {
            const stat = statSync(path)
            return stat.isFile() ? stat.size : undefined
          } catch {
            return undefined
          }
        },
      },
      checkedAt: new Date().toISOString(),
      ...(bomErrors === undefined ? {} : { bomErrors }),
      ...(drc === undefined ? {} : { drcPassed: drc.passed }),
      ...(dfm === undefined ? {} : { dfm }),
    })
    if (dfm === undefined) {
      report.warnings.push({
        code: 'MANUFACTURING_DFM_UNAVAILABLE',
        message: 'DFM preflight is unavailable; install or upgrade Thor to check panelization and impedance.',
      })
    }
    return report
  }

  async previewDrawing(
    canvasId: string,
    artifact: DrawingArtifact,
    signal?: AbortSignal,
  ): Promise<CanvasDrawingPreview> {
    if (artifact === 'schematic') {
      const outcome = await this.schematic(canvasId, {
        ...(signal === undefined ? {} : { signal }),
      })
      return {
        artifact,
        path: outcome.svgPath,
        svg: outcome.svg,
        bytes: outcome.svgBytes,
      }
    }
    if (artifact !== 'pcb' && artifact !== 'mechanical-drawing') {
      throw new CanvasError(
        'DRAWING_PREVIEW_UNAVAILABLE',
        `${DRAWING_ARTIFACT_LABELS[artifact]} (${artifact}) has no inline SVG preview; use the BOM or geometry view.`,
      )
    }
    const canvas = this.#store.get(canvasId)
    const record = drawingFromContract(canvas.contract, artifact)
    if (record === undefined) {
      throw new CanvasError(
        'DRAWING_PREVIEW_UNAVAILABLE',
        `No generated ${artifact} drawing on ${canvasId}; run drawings.generate first.`,
      )
    }
    let svg: string
    try {
      svg = readFileSync(record.path, 'utf8')
    } catch (error) {
      throw new CanvasError(
        'DRAWING_PREVIEW_UNAVAILABLE',
        `Drawing file could not be read: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const bytes = Buffer.byteLength(svg, 'utf8')
    if (bytes > MAX_DRAWING_SVG_BYTES) {
      throw new CanvasError(
        'DRAWING_PREVIEW_UNAVAILABLE',
        `Drawing SVG is ${bytes} bytes; the canvas limit is ${MAX_DRAWING_SVG_BYTES}.`,
      )
    }
    return { artifact, path: record.path, svg, bytes }
  }

  /** Check the manifest, then build through Brokkr when a runner is configured. */
  async #firmwareReport(
    canvasId: string,
  ): Promise<{ report: FirmwareCheckReport; path: string }> {
    const canvas = this.#store.get(canvasId)
    const path =
      typeof canvas.contract.firmwarePath === 'string'
        ? canvas.contract.firmwarePath.trim()
        : ''
    if (path === '') {
      throw new CanvasError(
        'FIRMWARE_PATH_MISSING',
        `Canvas ${canvasId} has no firmwarePath; fill the firmware contract first.`,
      )
    }
    let report = checkFirmwareProject(path, new Date().toISOString())
    const declaredPins = report.manifest?.pins
    if (declaredPins !== undefined && declaredPins.length > 0) {
      const schematicPath =
        typeof canvas.contract.schematicPath === 'string'
          ? canvas.contract.schematicPath.trim()
          : ''
      if (schematicPath === '') {
        report = {
          ...report,
          passed: false,
          errors: [
            ...report.errors,
            {
              code: 'FIRMWARE_SCHEMATIC_MISSING',
              message:
                'manifest 声明了 pins[]，但契约缺少 schematicPath，无法交叉校验引脚。',
            },
          ],
        }
      } else {
        try {
          const schematic = await this.schematic(canvasId)
          report = applyFirmwarePinCheck(report, schematic.pins)
        } catch (error) {
          report = {
            ...report,
            passed: false,
            errors: [
              ...report.errors,
              {
                code: 'FIRMWARE_SCHEMATIC_UNAVAILABLE',
                message:
                  error instanceof Error
                    ? error.message
                    : String(error),
              },
            ],
          }
        }
      }
    }
    return { report, path }
  }

  async firmwareCheck(
    canvasId: string,
    expectedRevision?: number,
  ): Promise<CanvasFirmwareOutcome> {
    const { report, path } = await this.#firmwareReport(canvasId)
    const snapshot = this.#store.setContract(
      canvasId,
      { firmwareCheck: report as unknown as JsonValue },
      expectedRevision,
    )
    this.#emit(
      'revised',
      `固件检查${report.passed ? '通过' : '失败'}：${path}`,
      snapshot,
    )
    return { snapshot, report }
  }

  async firmwareBuild(
    canvasId: string,
    input: FirmwareBuildConfig = {},
    expectedRevision?: number,
    signal?: AbortSignal,
  ): Promise<CanvasFirmwareBuildOutcome> {
    const canvas = this.#store.get(canvasId)
    const { report, path } = await this.#firmwareReport(canvasId)

    const stored = isJsonObject(canvas.contract.firmwareBuild)
      ? canvas.contract.firmwareBuild
      : {}
    const merged: Record<string, JsonValue> = { ...stored }
    for (const key of [
      'projectDir',
      'environment',
      'clean',
      'timeoutSeconds',
      'pioPath',
    ] as const) {
      const value = input[key]
      if (value !== undefined) merged[key] = value
    }

    const projectDir =
      typeof merged.projectDir === 'string' && merged.projectDir.trim() !== ''
        ? merged.projectDir.trim()
        : path
    const environment = merged.environment
    if (environment !== undefined && typeof environment !== 'string') {
      throw new CanvasError('CANVAS_INVALID_INPUT', 'firmwareBuild.environment must be a string.')
    }
    const clean = merged.clean
    if (clean !== undefined && typeof clean !== 'boolean') {
      throw new CanvasError('CANVAS_INVALID_INPUT', 'firmwareBuild.clean must be a boolean.')
    }
    const timeoutSeconds = merged.timeoutSeconds
    if (
      timeoutSeconds !== undefined &&
      (typeof timeoutSeconds !== 'number' ||
        !Number.isFinite(timeoutSeconds) ||
        timeoutSeconds <= 0)
    ) {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        'firmwareBuild.timeoutSeconds must be a positive number.',
      )
    }
    const pioPath = merged.pioPath
    if (pioPath !== undefined && typeof pioPath !== 'string') {
      throw new CanvasError('CANVAS_INVALID_INPUT', 'firmwareBuild.pioPath must be a string.')
    }

    let build: FirmwareBuildResult | undefined
    if (report.passed) {
      const runner = this.#runFirmware
      if (runner === undefined) {
        throw new CanvasError(
          'CANVAS_FIRMWARE_UNAVAILABLE',
          'hermodFirmware service is not mounted (Brokkr missing); cannot build firmware.',
        )
      }
      const raw = await runner(
        {
          projectDir,
          ...(typeof environment === 'string' && environment.trim() !== ''
            ? { environment: environment.trim() }
            : {}),
          ...(typeof clean === 'boolean' ? { clean } : {}),
          ...(typeof timeoutSeconds === 'number' ? { timeoutSeconds } : {}),
          ...(typeof pioPath === 'string' && pioPath.trim() !== ''
            ? { pioPath: pioPath.trim() }
            : {}),
        },
        signal ?? new AbortController().signal,
      )
      const normalized = normalizeExecutorResult(
        { executor: 'brokkr', check: 'firmware', required: true, level: 'Critical' },
        raw,
      )
      build = {
        passed: normalized.passed,
        tool: normalized.tool,
        library_version: normalized.library_version,
        errors: normalized.errors.map((error) => ({
          code: error.code,
          message: error.message,
        })),
        evidence: normalized.evidence,
        details: normalized.details,
        completedAt: new Date().toISOString(),
      }
    }

    const patch: Record<string, JsonValue> = {
      firmwareCheck: report as unknown as JsonValue,
      firmwareBuildResult: build === undefined ? null : (build as unknown as JsonValue),
      ...(Object.keys(merged).length === 0 ? {} : { firmwareBuild: merged }),
    }
    const snapshot = this.#store.setContract(canvasId, patch, expectedRevision)
    this.#emit(
      'revised',
      build === undefined
        ? `固件检查失败，未执行构建：${path}`
        : `固件构建${build.passed ? '通过' : '失败'}：${projectDir}`,
      snapshot,
    )
    return {
      snapshot,
      report,
      ...(build === undefined ? {} : { build }),
    }
  }

  selectionTypes(): SelectionTypeSpec[] {
    return structuredClone(SELECTION_TYPES) as SelectionTypeSpec[]
  }

  async candidates(
    canvasId: string,
    input: {
      cardId?: string
      selectionType?: string
      text?: string
      mpn?: string
      limit?: number
      signal?: AbortSignal
    } = {},
  ): Promise<CanvasCandidateOutcome> {
    if (this.#runCandidates === undefined) {
      throw new CanvasError(
        'CANVAS_SELECTION_UNAVAILABLE',
        'The knowledge candidate service is not mounted; install Mimir.',
      )
    }
    const canvas = this.#store.get(canvasId)
    let selectionType = input.selectionType
    if (input.cardId !== undefined) {
      const card = canvas.tree?.cards.find((entry) => entry.id === input.cardId)
      if (card === undefined) {
        throw new CanvasError(
          'CANVAS_TREE_INVALID',
          `Canvas ${canvasId} has no card ${input.cardId}.`,
        )
      }
      selectionType = selectionType ?? card.selectionType
    }
    if (selectionType !== undefined && selectionTypeSpec(selectionType) === undefined) {
      // Multi-level user types are allowed even when not pre-registered.
      if (selectionType.split('.').some((part) => part.length === 0)) {
        throw new CanvasError(
          'CANVAS_SELECTION_INVALID',
          `Invalid selection type ${selectionType}.`,
        )
      }
    }
    try {
      const raw = await this.#runCandidates({
        ...(selectionType === undefined ? {} : { selectionType }),
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.mpn === undefined ? {} : { mpn: input.mpn }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        bom: contractBomRows(canvas.contract),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const outcome = toCandidateOutcome(raw, selectionType)
      if (input.cardId !== undefined) {
        const card = canvas.tree?.cards.find((entry) => entry.id === input.cardId)
        if (card !== undefined) {
          const spec =
            selectionType === undefined ? undefined : selectionTypeSpec(selectionType)
          const constraints = readSelectionConstraints(card.contract.selectionConstraints)
          outcome.candidates = outcome.candidates.map((candidate) => ({
            ...candidate,
            eligibility: evaluateSelectionEligibility(
              spec,
              candidate.attributes,
              candidate.ports,
              constraints,
            ),
          }))
        }
      }
      return outcome
    } catch (error) {
      if (error instanceof CanvasError) throw error
      throw new CanvasError(
        'CANVAS_SELECTION_UNAVAILABLE',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  async refreshQuotes(
    canvasId: string,
    input: { cardId?: string; scenario?: string },
    expectedRevision?: number,
  ): Promise<CanvasQuoteOutcome> {
    if (this.#runQuotes === undefined) {
      throw new CanvasError(
        'CANVAS_QUOTES_UNAVAILABLE',
        'The supplier quote service is not mounted; install Mimir.',
      )
    }
    const canvas = this.#store.get(canvasId)
    if (canvas.tree === undefined) {
      throw new CanvasError('CANVAS_TREE_INVALID', `Canvas ${canvasId} has no design tree.`)
    }
    const targets =
      input.cardId === undefined
        ? canvas.tree.cards.filter((card) => card.selection !== undefined)
        : canvas.tree.cards.filter((card) => card.id === input.cardId)
    if (input.cardId !== undefined && targets.length === 0) {
      throw new CanvasError(
        'CANVAS_TREE_INVALID',
        `Canvas ${canvasId} has no card ${input.cardId}.`,
      )
    }
    if (targets.length === 0) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        'No bound selections are available to quote.',
      )
    }

    const items: CanvasQuoteItem[] = []
    let supplier = 'SIMULATED'
    let scenario = input.scenario ?? 'normal'
    let retrievedAt = new Date().toISOString()
    for (const card of targets) {
      const selection = card.selection
      if (selection === undefined) continue
      let raw: unknown
      try {
        raw = await this.#runQuotes({
          mpn: selection.mpn,
          manufacturer: selection.manufacturer,
          quantity: selection.quantity,
          ...(input.scenario === undefined ? {} : { scenario: input.scenario }),
        })
      } catch (error) {
        if (error instanceof CanvasError) throw error
        throw new CanvasError(
          'CANVAS_QUOTES_UNAVAILABLE',
          error instanceof Error ? error.message : String(error),
        )
      }
      const quote = toQuoteOutcome(raw)
      supplier = quote.supplier
      scenario = quote.scenario
      retrievedAt = quote.retrievedAt
      items.push({
        cardId: card.id,
        mpn: selection.mpn,
        quantity: selection.quantity,
        offers: quote.quotes,
      })
    }

    const snapshot = this.#updateTree(
      canvasId,
      (tree) => {
        for (const item of items) {
          const card = tree.cards.find((entry) => entry.id === item.cardId)
          if (card?.selection !== undefined) {
            card.selection.offers = item.offers.map((offer) => ({ ...offer }))
          }
        }
        return tree
      },
      `已刷新 ${items.length} 个选型的模拟报价（${scenario}）。`,
      expectedRevision,
    )
    return {
      snapshot,
      supplier,
      scenario,
      retrievedAt,
      quotes: items,
    }
  }

  bindSelection(
    canvasId: string,
    input: {
      cardId: string
      candidate: SelectionCandidateInput
      quantity?: number
      rationale?: string
    },
    expectedRevision?: number,
  ): CanvasSnapshot {
    return this.#updateTree(
      canvasId,
      (tree) => {
        const card = tree.cards.find((entry) => entry.id === input.cardId)
        if (card === undefined) throw new Error(`unknown card ${input.cardId}`)
        if (card.selectionType === undefined) {
          throw new Error(`card ${input.cardId} has no selection type`)
        }
        if (card.selection !== undefined && card.selection.locked) {
          throw new Error('primary selection is locked; unlock it before replacing')
        }
        const candidate = toCandidate(input.candidate)
        if (candidate === undefined) throw new Error('candidate must have id, mpn and manufacturer')
        if (
          candidate.selectionTypes.length > 0 &&
          !candidate.selectionTypes.some((type) =>
            selectionTypeCompatible(type, card.selectionType!),
          )
        ) {
          throw new Error(
            `candidate ${candidate.mpn} is not compatible with ${card.selectionType}`,
          )
        }
        const eligibility = evaluateSelectionEligibility(
          selectionTypeSpec(card.selectionType),
          candidate.attributes,
          candidate.ports,
          readSelectionConstraints(card.contract.selectionConstraints),
        )
        if (!eligibility.eligible && candidate.source !== 'contract-bom') {
          const reasons = [
            ...eligibility.missingAttributes.map((attribute) => `缺少属性 ${attribute}`),
            ...eligibility.missingPorts.map((port) => `缺少端口 ${port}`),
            ...eligibility.unmetConstraints.map(
              (entry) => `${entry.attribute} ${entry.reason}`,
            ),
          ]
          throw new Error(
            `candidate ${candidate.mpn} fails selection constraints: ${reasons.join('；')}`,
          )
        }
        const quantity = input.quantity ?? 1
        if (!Number.isFinite(quantity) || quantity <= 0) {
          throw new Error('quantity must be a positive number')
        }
        card.selection = selectionFromCandidate(
          candidate,
          card.selectionType,
          quantity,
          new Date().toISOString(),
          input.rationale,
        )
        card.alternates = []
        return tree
      },
      `已绑定主选型 ${input.candidate.mpn}。`,
      expectedRevision,
    )
  }

  addAlternate(
    canvasId: string,
    input: {
      cardId: string
      candidate: SelectionCandidateInput
      reason?: string
    },
    expectedRevision?: number,
  ): CanvasSnapshot {
    return this.#updateTree(
      canvasId,
      (tree) => {
        const card = tree.cards.find((entry) => entry.id === input.cardId)
        if (card === undefined) throw new Error(`unknown card ${input.cardId}`)
        if (card.selection === undefined) {
          throw new Error('bind a primary selection before adding alternates')
        }
        const candidate = toCandidate(input.candidate)
        if (candidate === undefined) throw new Error('candidate must have id, mpn and manufacturer')
        if (
          candidate.selectionTypes.length > 0 &&
          !candidate.selectionTypes.some((type) =>
            selectionTypeCompatible(type, card.selection!.selectionType),
          )
        ) {
          throw new Error(
            `candidate ${candidate.mpn} is not compatible with ${card.selection.selectionType}`,
          )
        }
        const eligibility = evaluateSelectionEligibility(
          selectionTypeSpec(card.selection.selectionType),
          candidate.attributes,
          candidate.ports,
          readSelectionConstraints(card.contract.selectionConstraints),
        )
        if (!eligibility.eligible && candidate.source !== 'contract-bom') {
          const reasons = [
            ...eligibility.missingAttributes.map((attribute) => `缺少属性 ${attribute}`),
            ...eligibility.missingPorts.map((port) => `缺少端口 ${port}`),
            ...eligibility.unmetConstraints.map(
              (entry) => `${entry.attribute} ${entry.reason}`,
            ),
          ]
          throw new Error(
            `candidate ${candidate.mpn} fails selection constraints: ${reasons.join('；')}`,
          )
        }
        if (candidate.mpn.toLowerCase() === card.selection.mpn.toLowerCase()) {
          throw new Error('the primary selection cannot also be an alternate')
        }
        const alternates = card.alternates ?? []
        if (alternates.some((entry) => entry.mpn.toLowerCase() === candidate.mpn.toLowerCase())) {
          throw new Error(`alternate ${candidate.mpn} already exists`)
        }
        if (alternates.length >= 8) throw new Error('at most 8 alternates per card')
        const source = (['mimir', 'contract-bom', 'manual', 'lcsc', 'forum'] as readonly string[]).includes(
          candidate.source,
        )
          ? (candidate.source as DesignAlternate['source'])
          : 'manual'
        card.alternates = [
          ...alternates,
          {
            candidateId: candidate.id,
            mpn: candidate.mpn,
            manufacturer: candidate.manufacturer,
            selectionType: card.selection.selectionType,
            source,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
            addedAt: new Date().toISOString(),
          },
        ]
        return tree
      },
      `已添加替代料 ${input.candidate.mpn}。`,
      expectedRevision,
    )
  }

  removeAlternate(
    canvasId: string,
    cardId: string,
    mpn: string,
    expectedRevision?: number,
  ): CanvasSnapshot {
    return this.#updateTree(
      canvasId,
      (tree) => {
        const card = tree.cards.find((entry) => entry.id === cardId)
        if (card === undefined) throw new Error(`unknown card ${cardId}`)
        card.alternates = (card.alternates ?? []).filter(
          (entry) => entry.mpn.toLowerCase() !== mpn.toLowerCase(),
        )
        return tree
      },
      `已移除替代料 ${mpn}。`,
      expectedRevision,
    )
  }

  /** Resolve and validate one alternate against the card's hard constraints. */
  async #alternateCandidate(
    canvasId: string,
    cardId: string,
    mpn: string,
  ): Promise<CanvasCandidate> {
    const canvas = this.#store.get(canvasId)
    const card = canvas.tree?.cards.find((entry) => entry.id === cardId)
    if (card === undefined) {
      throw new CanvasError('CANVAS_TREE_INVALID', `Canvas ${canvasId} has no card ${cardId}.`)
    }
    if (card.selection === undefined) {
      throw new CanvasError('CANVAS_SELECTION_INVALID', 'bind a primary selection first')
    }
    if (card.selection.locked) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        'primary selection is locked; unlock it before promoting an alternate',
      )
    }
    const alternate = (card.alternates ?? []).find(
      (entry) => entry.mpn.toLowerCase() === mpn.toLowerCase(),
    )
    if (alternate === undefined) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        `card ${cardId} has no alternate ${mpn}`,
      )
    }
    const outcome = await this.candidates(canvasId, {
      cardId,
      mpn: alternate.mpn,
      limit: 20,
    })
    const match =
      outcome.candidates.find(
        (candidate) =>
          candidate.mpn.toLowerCase() === alternate.mpn.toLowerCase() &&
          candidate.manufacturer.toLowerCase() === alternate.manufacturer.toLowerCase(),
      ) ??
      outcome.candidates.find(
        (candidate) => candidate.mpn.toLowerCase() === alternate.mpn.toLowerCase(),
      )
    if (match === undefined) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        `No candidate details for alternate ${alternate.mpn}; re-add it from the candidate pool.`,
      )
    }
    if (match.eligibility !== undefined && !match.eligibility.eligible) {
      const reasons = [
        ...match.eligibility.missingAttributes.map((attribute) => `缺少属性 ${attribute}`),
        ...match.eligibility.missingPorts.map((port) => `缺少端口 ${port}`),
        ...match.eligibility.unmetConstraints.map(
          (entry) => `${entry.attribute} ${entry.reason}`,
        ),
      ]
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        `alternate ${alternate.mpn} fails selection constraints: ${reasons.join('；')}`,
      )
    }
    return match
  }

  async promoteAlternate(
    canvasId: string,
    cardId: string,
    mpn: string,
    expectedRevision?: number,
  ): Promise<CanvasSnapshot> {
    const canvas = this.#store.get(canvasId)
    const card = canvas.tree?.cards.find((entry) => entry.id === cardId)
    if (card === undefined) {
      throw new CanvasError('CANVAS_TREE_INVALID', `Canvas ${canvasId} has no card ${cardId}.`)
    }
    if (card.selection === undefined) {
      throw new CanvasError('CANVAS_SELECTION_INVALID', 'bind a primary selection first')
    }
    if (card.selection.locked) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        'primary selection is locked; unlock it before promoting an alternate',
      )
    }
    const alternate = (card.alternates ?? []).find(
      (entry) => entry.mpn.toLowerCase() === mpn.toLowerCase(),
    )
    if (alternate === undefined) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        `card ${cardId} has no alternate ${mpn}`,
      )
    }
    const match = await this.#alternateCandidate(canvasId, cardId, alternate.mpn)
    const at = new Date().toISOString()
    return this.#updateTree(
      canvasId,
      (tree) => {
        const current = tree.cards.find((entry) => entry.id === cardId)
        if (current === undefined) throw new Error(`unknown card ${cardId}`)
        if (current.selection === undefined) {
          throw new Error('bind a primary selection first')
        }
        if (current.selection.locked) {
          throw new Error('primary selection is locked; unlock it before promoting an alternate')
        }
        const alternates = current.alternates ?? []
        const index = alternates.findIndex(
          (entry) => entry.mpn.toLowerCase() === mpn.toLowerCase(),
        )
        if (index < 0) throw new Error(`card ${cardId} has no alternate ${mpn}`)
        const previous = current.selection
        current.selection = selectionFromCandidate(
          match,
          previous.selectionType,
          previous.quantity,
          at,
          `替代料晋升：${alternate.mpn}`,
        )
        current.alternates = alternates.filter((_, position) => position !== index)
        if (
          !current.alternates.some(
            (entry) => entry.mpn.toLowerCase() === previous.mpn.toLowerCase(),
          )
        ) {
          current.alternates.push({
            candidateId: previous.candidateId,
            mpn: previous.mpn,
            manufacturer: previous.manufacturer,
            selectionType: previous.selectionType,
            source: previous.source,
            reason: '原主选型',
            addedAt: at,
          })
        }
        return tree
      },
      `已将替代料 ${alternate.mpn} 设为主选型。`,
      expectedRevision,
    )
  }

  setSelectionLock(
    canvasId: string,
    cardId: string,
    locked: boolean,
    expectedRevision?: number,
  ): CanvasSnapshot {
    return this.#updateTree(
      canvasId,
      (tree) => {
        const card = tree.cards.find((entry) => entry.id === cardId)
        if (card === undefined) throw new Error(`unknown card ${cardId}`)
        if (card.selection === undefined) {
          throw new Error('bind a primary selection before locking it')
        }
        card.selection = { ...card.selection, locked }
        return tree
      },
      locked ? `已锁定卡片 ${cardId} 的主选型。` : `已解锁卡片 ${cardId} 的主选型。`,
      expectedRevision,
    )
  }

  setSelectionConstraints(
    canvasId: string,
    cardId: string,
    constraints: readonly SelectionConstraint[],
    expectedRevision?: number,
  ): CanvasSnapshot {
    const normalized = readSelectionConstraints(constraints)
    if (normalized.length !== constraints.length) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        'Each selection constraint needs an attribute and at least one of min/max/equals/includes.',
      )
    }
    return this.#updateTree(
      canvasId,
      (tree) => {
        const card = tree.cards.find((entry) => entry.id === cardId)
        if (card === undefined) throw new Error(`unknown card ${cardId}`)
        card.contract = {
          ...card.contract,
          selectionConstraints: normalized as unknown as JsonValue,
        }
        return tree
      },
      `已更新卡片 ${cardId} 的 ${normalized.length} 条选型约束。`,
      expectedRevision,
    )
  }

  selectionReviews(canvasId: string): SelectionReviewsOutcome {
    const canvas = this.#store.get(canvasId)
    const cards: SelectionReviewCardView[] = []
    for (const card of canvas.tree?.cards ?? []) {
      const reviews = readSelectionReviews(card.contract.selectionReviews)
      const pending = canvas.decisionNodes
        .filter(
          (node) =>
            node.resolution === undefined &&
            selectionReviewCardId(node) === card.id,
        )
        .map((node) => ({
          nodeId: node.id,
          cardId: card.id,
          cardTitle: card.title,
          title: node.title,
        }))
      if (reviews.length === 0 && pending.length === 0) continue
      const latest = latestUndoableSwitch(reviews)
      cards.push({
        cardId: card.id,
        cardTitle: card.title,
        ...(card.selection === undefined ? {} : { currentMpn: card.selection.mpn }),
        locked: card.selection?.locked === true,
        reviews,
        pending,
        ...(latest === undefined ||
        latest.previousMpn === undefined ||
        latest.selectedMpn === undefined
          ? {}
          : {
              undoable: {
                decisionId: latest.decisionId,
                previousMpn: latest.previousMpn,
                selectedMpn: latest.selectedMpn,
              },
            }),
      })
    }
    return {
      canvasId,
      revision: canvas.revision,
      cards,
      pendingCount: cards.reduce((count, card) => count + card.pending.length, 0),
    }
  }

  async batchSelectionReviews(
    canvasId: string,
    input: { action: 'keep' | 'defer'; cardIds?: string[]; nodeIds?: string[] },
    expectedRevision?: number,
  ): Promise<SelectionReviewBatchOutcome> {
    const canvas = this.#store.get(canvasId)
    if (expectedRevision !== undefined && canvas.revision !== expectedRevision) {
      throw new CanvasError(
        'CANVAS_REVISION_CONFLICT',
        `Canvas ${canvasId} is at revision ${canvas.revision}, expected ${expectedRevision}.`,
      )
    }
    if (input.action !== 'keep' && input.action !== 'defer') {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        'selection.review.batch supports only keep or defer; switch reviews must be answered individually.',
      )
    }
    const cardFilter = input.cardIds === undefined ? undefined : new Set(input.cardIds)
    const nodeFilter = input.nodeIds === undefined ? undefined : new Set(input.nodeIds)
    const targets = canvas.decisionNodes.filter((node) => {
      if (node.resolution !== undefined) return false
      const cardId = selectionReviewCardId(node)
      if (cardId === undefined) return false
      if (cardFilter !== undefined && !cardFilter.has(cardId)) return false
      if (nodeFilter !== undefined && !nodeFilter.has(node.id)) return false
      return true
    })
    for (const node of targets) {
      const cardId = selectionReviewCardId(node)!
      if (!canvas.tree?.cards.some((card) => card.id === cardId)) {
        throw new CanvasError(
          'CANVAS_TREE_INVALID',
          `Selection review ${node.id} references missing card ${cardId}.`,
        )
      }
    }
    if (targets.length === 0) {
      return { snapshot: canvas, resolved: [] }
    }

    let snapshot = canvas
    const resolved: { nodeId: string; cardId: string }[] = []
    for (const node of targets) {
      snapshot = await this.answer(canvasId, node.id, { optionId: input.action })
      resolved.push({
        nodeId: node.id,
        cardId: selectionReviewCardId(node)!,
      })
    }
    return { snapshot, resolved }
  }

  /** Resolve and validate one card's undoable switch without mutating it. */
  #selectionUndoTarget(
    canvas: CanvasSnapshot,
    cardId: string,
    decisionId?: string,
  ): { card: DesignCard; target: SelectionReviewRecord } {
    const card = canvas.tree?.cards.find((entry) => entry.id === cardId)
    if (card === undefined) {
      throw new CanvasError(
        'CANVAS_TREE_INVALID',
        `Canvas ${canvas.id} has no card ${cardId}.`,
      )
    }
    const reviews = readSelectionReviews(card.contract.selectionReviews)
    const target =
      decisionId === undefined
        ? latestUndoableSwitch(reviews)
        : reviews.find(
            (record) =>
              record.choice === 'switch' &&
              record.decisionId === decisionId &&
              !reviews.some(
                (later) =>
                  later.choice === 'undo' &&
                  later.undoesDecisionId === record.decisionId,
              ),
          )
    if (target === undefined || target.previousMpn === undefined) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        `Card ${cardId} has no undoable selection switch.`,
      )
    }
    if (card.selection === undefined) {
      throw new CanvasError('CANVAS_SELECTION_INVALID', 'bind a primary selection first')
    }
    if (card.selection.locked) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        'primary selection is locked; unlock it before undoing the switch',
      )
    }
    if (card.selection.mpn !== target.selectedMpn) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        `Current primary ${card.selection.mpn} no longer matches the reviewed switch to ${target.selectedMpn ?? 'unknown'}.`,
      )
    }
    if (
      !(card.alternates ?? []).some(
        (entry) => entry.mpn.toLowerCase() === target.previousMpn!.toLowerCase(),
      )
    ) {
      throw new CanvasError(
        'CANVAS_SELECTION_INVALID',
        `Previous primary ${target.previousMpn} is no longer an alternate on card ${cardId}.`,
      )
    }
    return { card, target }
  }

  async undoSelectionReview(
    canvasId: string,
    input: { cardId: string; decisionId?: string },
    expectedRevision?: number,
  ): Promise<SelectionReviewUndoOutcome> {
    const canvas = this.#store.get(canvasId)
    if (expectedRevision !== undefined && canvas.revision !== expectedRevision) {
      throw new CanvasError(
        'CANVAS_REVISION_CONFLICT',
        `Canvas ${canvasId} is at revision ${canvas.revision}, expected ${expectedRevision}.`,
      )
    }
    const { card, target } = this.#selectionUndoTarget(
      canvas,
      input.cardId,
      input.decisionId,
    )
    const currentMpn = card.selection!.mpn
    await this.promoteAlternate(canvasId, input.cardId, target.previousMpn!)
    const snapshot = this.#store.recordSelectionReview(canvasId, {
      cardId: input.cardId,
      decisionId: target.decisionId,
      choice: 'undo',
      previousMpn: currentMpn,
      selectedMpn: target.previousMpn,
      undoesDecisionId: target.decisionId,
      note: `撤销选型复核切换 ${target.decisionId}`,
    })
    this.#emit(
      'decision-resolved',
      `Selection review ${target.decisionId} undone on card ${input.cardId}; restored ${target.previousMpn}.`,
      snapshot,
    )
    return {
      snapshot,
      cardId: input.cardId,
      decisionId: target.decisionId,
      restoredMpn: target.previousMpn!,
    }
  }

  async undoSelectionReviews(
    canvasId: string,
    input: { cardIds?: string[] },
    expectedRevision?: number,
  ): Promise<SelectionReviewUndoBatchOutcome> {
    const canvas = this.#store.get(canvasId)
    if (expectedRevision !== undefined && canvas.revision !== expectedRevision) {
      throw new CanvasError(
        'CANVAS_REVISION_CONFLICT',
        `Canvas ${canvasId} is at revision ${canvas.revision}, expected ${expectedRevision}.`,
      )
    }
    const explicit = input.cardIds !== undefined
    const requested =
      input.cardIds ??
      (canvas.tree?.cards ?? [])
        .filter(
          (card) =>
            latestUndoableSwitch(readSelectionReviews(card.contract.selectionReviews)) !==
            undefined,
        )
        .map((card) => card.id)
    const cardIds = [...new Set(requested)]
    if (cardIds.length === 0) {
      return { snapshot: canvas, undone: [], skipped: [] }
    }

    // Validate every target before the first write so a batch is all-or-none.
    const skipped: { cardId: string; reason: string }[] = []
    const targets: { cardId: string; target: SelectionReviewRecord }[] = []
    for (const cardId of cardIds) {
      try {
        const { target } = this.#selectionUndoTarget(canvas, cardId)
        targets.push({ cardId, target })
      } catch (error) {
        if (explicit) throw error
        skipped.push({
          cardId,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (targets.length === 0) {
      return { snapshot: canvas, undone: [], skipped }
    }

    let snapshot = canvas
    const undone: SelectionReviewUndoBatchOutcome['undone'] = []
    for (const entry of targets) {
      const outcome = await this.undoSelectionReview(canvasId, {
        cardId: entry.cardId,
        decisionId: entry.target.decisionId,
      })
      snapshot = outcome.snapshot
      undone.push({
        cardId: outcome.cardId,
        decisionId: outcome.decisionId,
        restoredMpn: outcome.restoredMpn,
      })
    }
    return { snapshot, undone, skipped }
  }

  compareSelectionReviews(
    canvasIds: readonly string[],
  ): SelectionReviewCompareOutcome {
    const unique = [...new Set(canvasIds)]
    if (unique.length === 0) {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        'selection.reviews.compare needs at least one canvas id.',
      )
    }
    const titles = new Map(this.list().map((entry) => [entry.id, entry.title]))
    const canvases: SelectionReviewCompareCanvas[] = unique.map((canvasId) => {
      const canvas = this.#store.get(canvasId)
      const cards: SelectionReviewCompareCard[] = (canvas.tree?.cards ?? [])
        .map((card) => {
          const reviews = readSelectionReviews(card.contract.selectionReviews)
          if (card.selection === undefined && reviews.length === 0) return undefined
          const latest = reviews[reviews.length - 1]
          const undoable = latestUndoableSwitch(reviews)
          return {
            cardId: card.id,
            title: card.title,
            ...(card.selectionType === undefined
              ? {}
              : { selectionType: card.selectionType }),
            ...(card.selection === undefined ? {} : { mpn: card.selection.mpn }),
            reviewCount: reviews.length,
            ...(latest === undefined ? {} : { latestChoice: latest.choice }),
            ...(undoable === undefined ||
            undoable.previousMpn === undefined ||
            undoable.selectedMpn === undefined
              ? {}
              : {
                  undoable: {
                    previousMpn: undoable.previousMpn,
                    selectedMpn: undoable.selectedMpn,
                  },
                }),
          }
        })
        .filter((card): card is SelectionReviewCompareCard => card !== undefined)
      return {
        canvasId,
        title: titles.get(canvasId) ?? canvas.id,
        revision: canvas.revision,
        updatedAt: canvas.updatedAt,
        cards,
      }
    })

    const keyOf = (card: SelectionReviewCompareCard): string =>
      `${card.title}\u0000${card.selectionType ?? ''}`
    const keys = new Map<string, string>()
    for (const canvas of canvases) {
      for (const card of canvas.cards) {
        if (!keys.has(keyOf(card))) keys.set(keyOf(card), card.title)
      }
    }
    const differences: SelectionReviewCompareDifference[] = []
    for (const [key, title] of keys) {
      const rows = canvases.map((canvas) => {
        const card = canvas.cards.find((entry) => keyOf(entry) === key)
        return {
          canvasId: canvas.canvasId,
          found: card !== undefined,
          ...(card?.mpn === undefined ? {} : { mpn: card.mpn }),
          ...(card?.latestChoice === undefined
            ? {}
            : { latestChoice: card.latestChoice }),
        }
      })
      const present = rows.filter((row) => row.found)
      if (present.length < canvases.length) {
        differences.push({
          key,
          title,
          kind: 'missing',
          values: rows.map(({ found: _found, ...row }) => row),
        })
        continue
      }
      const mpns = new Set(present.map((row) => row.mpn))
      if (mpns.size > 1) {
        differences.push({
          key,
          title,
          kind: 'selection',
          values: rows.map(({ found: _found, ...row }) => row),
        })
        continue
      }
      const choices = new Set(present.map((row) => row.latestChoice))
      if (choices.size > 1) {
        differences.push({
          key,
          title,
          kind: 'history',
          values: rows.map(({ found: _found, ...row }) => row),
        })
      }
    }

    return {
      canvasIds: unique,
      canvases,
      differences,
      summary: {
        canvasCount: canvases.length,
        cardCount: keys.size,
        differingCards: differences.length,
      },
    }
  }

  /** Deterministic card key shared by comparison and replay. */
  #replayKey(title: string, selectionType: string | undefined): string {
    return `${title}\u0000${selectionType ?? ''}`
  }

  /**
   * Build a replay plan without mutating anything. A source card is copyable
   * when the target has a matching card (same title and selection type), the
   * target primary is unlocked, the source selection snapshot satisfies the
   * target card's selection type and hard constraints, and the result would
   * actually change something.
   */
  #replayPlan(
    targetCanvasId: string,
    sourceCanvasId: string,
    cardIds?: readonly string[],
  ): {
    plan: SelectionReplayPlan
    sources: Map<
      string,
      { card: DesignCard; selection: DesignSelection; alternates: DesignAlternate[] }
    >
  } {
    if (targetCanvasId === sourceCanvasId) {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        'Selection replay needs a source canvas different from the target.',
      )
    }
    const target = this.#store.get(targetCanvasId)
    const source = this.#store.get(sourceCanvasId)
    if (target.tree === undefined) {
      throw new CanvasError(
        'CANVAS_TREE_INVALID',
        `Canvas ${targetCanvasId} has no design tree.`,
      )
    }
    if (source.tree === undefined) {
      throw new CanvasError(
        'CANVAS_TREE_INVALID',
        `Canvas ${sourceCanvasId} has no design tree.`,
      )
    }
    const targetCards = target.tree.cards
    const filter = cardIds === undefined ? undefined : new Set(cardIds)
    const actions: SelectionReplayAction[] = []
    const sources = new Map<
      string,
      { card: DesignCard; selection: DesignSelection; alternates: DesignAlternate[] }
    >()
    const seen = new Set<string>()

    for (const sourceCard of source.tree?.cards ?? []) {
      const sourceSelection = sourceCard.selection
      if (sourceSelection === undefined) continue
      const key = this.#replayKey(sourceCard.title, sourceCard.selectionType)
      if (seen.has(key)) continue
      seen.add(key)
      const targetCard = targetCards.find(
        (card) => this.#replayKey(card.title, card.selectionType) === key,
      )
      if (
        filter !== undefined &&
        !filter.has(sourceCard.id) &&
        (targetCard === undefined || !filter.has(targetCard.id))
      ) {
        continue
      }
      const base = {
        key,
        cardId: targetCard?.id ?? '',
        sourceCardId: sourceCard.id,
        title: sourceCard.title,
        ...(targetCard?.selection === undefined
          ? {}
          : { previousMpn: targetCard.selection.mpn }),
        sourceMpn: sourceSelection.mpn,
        alternateCount: (sourceCard.alternates ?? []).filter(
          (entry) =>
            entry.mpn.toLowerCase() !== sourceSelection.mpn.toLowerCase(),
        ).length,
      }
      const skip = (reason: string): void => {
        actions.push({
          ...base,
          action: 'skip',
          reason,
          copySelection: false,
          copyAlternates: false,
        })
      }

      if (targetCard === undefined) {
        skip('目标画布缺少同名卡片')
        continue
      }
      if (targetCard.selection?.locked) {
        skip('目标主选型已锁定，需先解锁')
        continue
      }
      if (targetCard.selectionType === undefined) {
        skip('目标卡片未设置选型类型')
        continue
      }
      if (sourceSelection.selectionType !== targetCard.selectionType) {
        skip('源选型类型与目标卡片不一致')
        continue
      }
      const constraints = readSelectionConstraints(
        targetCard.contract.selectionConstraints,
      )
      const eligibility = evaluateSelectionEligibility(
        selectionTypeSpec(targetCard.selectionType),
        sourceSelection.attributes ?? {},
        sourceSelection.ports ?? [],
        constraints,
      )
      if (!eligibility.eligible) {
        const reasons = [
          ...eligibility.missingAttributes.map(
            (attribute) => `缺少属性 ${attribute}`,
          ),
          ...eligibility.missingPorts.map((port) => `缺少端口 ${port}`),
          ...eligibility.unmetConstraints.map(
            (entry) => `${entry.attribute} ${entry.reason}`,
          ),
        ]
        skip(`源选型不满足目标卡片约束：${reasons.join('；')}`)
        continue
      }
      const targetMpn = targetCard.selection?.mpn
      const copySelection =
        targetMpn === undefined ||
        targetMpn.toLowerCase() !== sourceSelection.mpn.toLowerCase()
      const mpnKey = (list: readonly { mpn: string }[]): string =>
        list
          .map((entry) => entry.mpn.toLowerCase())
          .sort()
          .join('\u0000')
      const copyAlternates =
        (sourceCard.alternates ?? []).length > 0 &&
        mpnKey(sourceCard.alternates ?? []) !== mpnKey(targetCard.alternates ?? [])
      if (!copySelection && !copyAlternates) {
        skip('已与源画布一致')
        continue
      }
      actions.push({
        ...base,
        action: 'copy',
        copySelection,
        copyAlternates,
      })
      sources.set(targetCard.id, {
        card: sourceCard,
        selection: sourceSelection,
        alternates: sourceCard.alternates ?? [],
      })
    }

    return {
      plan: {
        sourceCanvasId,
        targetCanvasId,
        sourceRevision: source.revision,
        targetRevision: target.revision,
        actions,
        summary: {
          matched: actions.length,
          copyable: actions.filter((action) => action.action === 'copy').length,
          skipped: actions.filter((action) => action.action === 'skip').length,
        },
      },
      sources,
    }
  }

  planSelectionReplay(
    targetCanvasId: string,
    sourceCanvasId: string,
    input?: { cardIds?: string[] },
  ): SelectionReplayPlan {
    return this.#replayPlan(targetCanvasId, sourceCanvasId, input?.cardIds).plan
  }

  applySelectionReplay(
    targetCanvasId: string,
    input: { sourceCanvasId: string; cardIds?: string[] },
    expectedRevision?: number,
  ): SelectionReplayOutcome {
    const target = this.#store.get(targetCanvasId)
    if (expectedRevision !== undefined && target.revision !== expectedRevision) {
      throw new CanvasError(
        'CANVAS_REVISION_CONFLICT',
        `Canvas ${targetCanvasId} is at revision ${target.revision}, expected ${expectedRevision}.`,
      )
    }
    const { plan, sources } = this.#replayPlan(
      targetCanvasId,
      input.sourceCanvasId,
      input.cardIds,
    )
    const copies = plan.actions.filter((action) => action.action === 'copy')
    const skipped = plan.actions.filter((action) => action.action === 'skip')
    if (copies.length === 0) {
      return { snapshot: target, applied: [], skipped }
    }

    const sourceTitle =
      this.list().find((entry) => entry.id === plan.sourceCanvasId)?.title ??
      plan.sourceCanvasId
    const at = new Date().toISOString()
    const applied: SelectionReplayOutcome['applied'] = []
    const recordOf = (card: DesignCard): Record<string, unknown>[] => {
      const raw: unknown = card.contract.selectionReviews
      if (!Array.isArray(raw)) return []
      return raw.filter(
        (entry): entry is Record<string, unknown> =>
          typeof entry === 'object' && entry !== null && !Array.isArray(entry),
      )
    }

    const snapshot = this.#updateTree(
      targetCanvasId,
      (tree) => {
        for (const action of copies) {
          const targetCard = tree.cards.find((card) => card.id === action.cardId)
          if (targetCard === undefined) {
            throw new Error(`unknown card ${action.cardId}`)
          }
          if (targetCard.selection?.locked) {
            throw new Error(
              `card ${action.cardId} primary selection became locked during replay`,
            )
          }
          const origin = sources.get(action.cardId)
          if (origin === undefined) {
            throw new Error(`no replay source for card ${action.cardId}`)
          }
          const primary = origin.selection.mpn.toLowerCase()
          if (action.copySelection) {
            targetCard.selection = {
              ...origin.selection,
              boundAt: at,
              rationale: `跨画布回放：${sourceTitle}${
                origin.selection.rationale === undefined
                  ? ''
                  : ` · ${origin.selection.rationale}`
              }`,
            }
          }
          if (action.copyAlternates) {
            const copied = origin.alternates
              .filter((entry) => entry.mpn.toLowerCase() !== primary)
              .map((entry) => ({ ...entry }))
            targetCard.alternates = copied.length === 0 ? undefined : copied
          } else if (action.copySelection && targetCard.alternates !== undefined) {
            const remainder = targetCard.alternates.filter(
              (entry) => entry.mpn.toLowerCase() !== primary,
            )
            targetCard.alternates = remainder.length === 0 ? undefined : remainder
          }
          const reviews = recordOf(targetCard)
          reviews.push({
            decisionId: `sync:${plan.sourceCanvasId}:${action.sourceCardId}`,
            cardId: targetCard.id,
            choice: 'sync',
            ...(action.previousMpn === undefined
              ? {}
              : { previousMpn: action.previousMpn }),
            selectedMpn: action.sourceMpn,
            note: `跨画布回放：${sourceTitle} / ${action.sourceCardId}`,
            reviewedAt: at,
          })
          targetCard.contract = {
            ...targetCard.contract,
            selectionReviews: reviews as unknown as JsonValue,
          }
          applied.push({
            cardId: targetCard.id,
            title: action.title,
            ...(action.previousMpn === undefined
              ? {}
              : { previousMpn: action.previousMpn }),
            selectedMpn: action.sourceMpn,
          })
        }
        return tree
      },
      `从画布「${sourceTitle}」回放了 ${copies.length} 张卡片的选型。`,
      expectedRevision,
    )
    return { snapshot, applied, skipped }
  }

  bom(canvasId: string): BomAggregate {
    const canvas = this.#store.get(canvasId)
    if (canvas.tree === undefined) {
      throw new CanvasError('CANVAS_TREE_INVALID', `Canvas ${canvasId} has no design tree.`)
    }
    return aggregateBom(canvas.tree, canvas.contract)
  }

  bomCompleteness(canvasId: string): BomCompleteness {
    return bomCompleteness(this.bom(canvasId))
  }

  bomExport(canvasId: string): BomExport {
    return bomCsv(this.bom(canvasId))
  }

  debugCases(canvasId: string): DebugCase[] {
    return this.#store.get(canvasId).debugCases ?? []
  }

  reportDebug(
    canvasId: string,
    input: { symptom: string; cardIds?: string[] },
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; case: DebugCase } {
    const canvas = this.#store.get(canvasId)
    if (canvas.tree === undefined) {
      throw new CanvasError('CANVAS_TREE_INVALID', `Canvas ${canvasId} has no design tree.`)
    }
    let debugCase: DebugCase
    try {
      debugCase = createDebugCase(canvas.tree, input.symptom, {
        ...(input.cardIds === undefined ? {} : { cardIds: input.cardIds }),
      })
    } catch (error) {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        error instanceof Error ? error.message : String(error),
      )
    }
    const snapshot = this.#store.setDebugCases(
      canvasId,
      [...(canvas.debugCases ?? []), debugCase],
      expectedRevision,
    )
    this.#emit(
      'debug-reported',
      `调试会话：${debugCase.symptom}（候选 ${debugCase.candidateCardIds.length} 张卡）`,
      snapshot,
    )
    return { snapshot, case: debugCase }
  }

  #updateDebugCase(
    canvasId: string,
    caseId: string,
    update: (entry: DebugCase) => DebugCase,
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; previous: DebugCase; case: DebugCase } {
    const canvas = this.#store.get(canvasId)
    const cases = canvas.debugCases ?? []
    const previous = cases.find((entry) => entry.id === caseId)
    if (previous === undefined) {
      throw new CanvasError('CANVAS_DEBUG_NOT_FOUND', `Canvas ${canvasId} has no debug case ${caseId}.`)
    }
    let updated: DebugCase
    try {
      updated = update(previous)
    } catch (error) {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        error instanceof Error ? error.message : String(error),
      )
    }
    const next = cases.map((entry) => (entry.id === caseId ? updated : entry))
    const snapshot = this.#store.setDebugCases(canvasId, next, expectedRevision)
    return { snapshot, previous, case: updated }
  }

  confirmDebugSuggestion(
    canvasId: string,
    caseId: string,
    suggestionId: string,
    evidence: string,
    passed: boolean,
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; case: DebugCase } {
    const { snapshot, previous, case: debugCase } = this.#updateDebugCase(
      canvasId,
      caseId,
      (entry) => confirmSuggestion(entry, suggestionId, evidence, passed),
      expectedRevision,
    )
    if (previous.status !== 'confirmed' && debugCase.status === 'confirmed') {
      this.#emit('debug-confirmed', `调试通过：${debugCase.symptom}`, snapshot)
    } else {
      this.#emit('revised', `调试建议已更新：${debugCase.symptom}`, snapshot)
    }
    return { snapshot, case: debugCase }
  }

  resolveDebugCase(
    canvasId: string,
    caseId: string,
    resolution: 'passed' | 'failed',
    evidence: string,
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; case: DebugCase } {
    const { snapshot, previous, case: debugCase } = this.#updateDebugCase(
      canvasId,
      caseId,
      (entry) => resolveCase(entry, resolution, evidence),
      expectedRevision,
    )
    if (previous.status !== 'confirmed' && debugCase.status === 'confirmed') {
      this.#emit('debug-confirmed', `调试通过：${debugCase.symptom}`, snapshot)
    } else {
      this.#emit('revised', `调试结果已更新：${debugCase.symptom}`, snapshot)
    }
    return { snapshot, case: debugCase }
  }

  debugUpgrades(canvasId: string, caseId: string): UpgradeProposal[] {
    const canvas = this.#store.get(canvasId)
    if (canvas.tree === undefined) {
      throw new CanvasError('CANVAS_TREE_INVALID', `Canvas ${canvasId} has no design tree.`)
    }
    const entry = (canvas.debugCases ?? []).find((candidate) => candidate.id === caseId)
    if (entry === undefined) {
      throw new CanvasError('CANVAS_DEBUG_NOT_FOUND', `Canvas ${canvasId} has no debug case ${caseId}.`)
    }
    return createUpgradeProposals(canvas.tree, entry)
  }

  applyDebugUpgrades(
    canvasId: string,
    caseId: string,
    upgradeIds: readonly string[],
    expectedRevision?: number,
  ): { snapshot: CanvasSnapshot; proposals: UpgradeProposal[]; decisionNodes: DecisionNode[] } {
    const canvas = this.#store.get(canvasId)
    if (expectedRevision !== undefined && canvas.revision !== expectedRevision) {
      throw new CanvasError(
        'CANVAS_REVISION_CONFLICT',
        `Canvas ${canvasId} revision ${canvas.revision} does not match expected ${expectedRevision}.`,
      )
    }
    if (canvas.tree === undefined) {
      throw new CanvasError('CANVAS_TREE_INVALID', `Canvas ${canvasId} has no design tree.`)
    }
    const entry = (canvas.debugCases ?? []).find((candidate) => candidate.id === caseId)
    if (entry === undefined) {
      throw new CanvasError('CANVAS_DEBUG_NOT_FOUND', `Canvas ${canvasId} has no debug case ${caseId}.`)
    }
    if (entry.status !== 'confirmed' || entry.resolution !== 'passed') {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        `Debug case ${caseId} must pass before proposing upgrades.`,
      )
    }
    const wanted = new Set(upgradeIds)
    const proposals = createUpgradeProposals(canvas.tree, entry).filter((entryProposal) =>
      wanted.has(entryProposal.id),
    )
    if (proposals.length === 0 || proposals.length !== wanted.size) {
      throw new CanvasError(
        'CANVAS_INVALID_INPUT',
        'upgradeIds must reference upgrade proposals of this confirmed debug case.',
      )
    }
    const drafts: ClarificationDraft[] = proposals.map((entryProposal) => ({
      field: `upgrade.${entryProposal.cardId}`,
      title: `升级提案：${entryProposal.title}`,
      evidence: `${entryProposal.rationale}（来源：调试会话 ${entry.id}）`,
      upgrade: {
        proposalId: entryProposal.id,
        caseId: entry.id,
        cardId: entryProposal.cardId,
        kind: entryProposal.kind,
      },
      options: [
        {
          id: 'apply',
          label: '纳入本轮升级',
          description: entryProposal.action,
          cost: 'medium',
          risk: 'low',
          downstream: entryProposal.downstream.map((preview) => ({ ...preview })),
        },
        {
          id: 'defer',
          label: '暂缓',
          description: '保留现有设计，记录为后续迭代候选。',
          cost: 'low',
          risk: 'medium',
          downstream: [],
        },
      ],
    }))
    const result = this.#store.recordClarifications(canvasId, drafts)
    this.#emit(
      'revised',
      `调试通过后生成 ${result.decisionNodes.length} 个升级提案决策节点。`,
      result.snapshot,
    )
    return {
      snapshot: result.snapshot,
      proposals,
      decisionNodes: result.decisionNodes,
    }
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

function readNumber(payload: Record<string, unknown>, key: string): number {
  const value = payload[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CanvasError('CANVAS_INVALID_INPUT', `Canvas RPC payload needs a numeric ${key}.`)
  }
  return value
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
    service.sync()
    switch (endpoint) {
      case 'list':
        return { ok: true, value: service.list() }
      case 'get':
        return { ok: true, value: service.get(readString(input, 'canvasId')) }
      case 'workspace':
        return {
          ok: true,
          value: service.workspace(readString(input, 'canvasId')) as unknown as JsonValue,
        }
      case 'design.spec':
        return {
          ok: true,
          value: service.designSpec(readString(input, 'canvasId')) as unknown as JsonValue,
        }
      case 'design.generate': {
        const request = {
          ...(typeof input.outputPath === 'string' ? { outputPath: input.outputPath } : {}),
          ...(readOptionalNumber(input, 'expectedRevision') === undefined
            ? {}
            : { expectedRevision: readOptionalNumber(input, 'expectedRevision') }),
        }
        const artifact =
          typeof input.artifact === 'string' && input.artifact.trim() !== ''
            ? input.artifact
            : 'schematic'
        if (
          artifact !== 'schematic' &&
          artifact !== 'board' &&
          artifact !== 'step' &&
          artifact !== 'enclosure' &&
          artifact !== 'firmware'
        ) {
          throw new CanvasError(
            'CANVAS_INVALID_INPUT',
            'artifact must be "schematic", "board", "step", "enclosure" or "firmware".',
          )
        }
        const value =
          artifact === 'board'
            ? await service.generateBoard(readString(input, 'canvasId'), request)
            : artifact === 'step'
              ? await service.generateStep(readString(input, 'canvasId'), request)
              : artifact === 'enclosure'
                ? await service.generateEnclosure(readString(input, 'canvasId'), request)
                : artifact === 'firmware'
                  ? await service.generateFirmware(readString(input, 'canvasId'), request)
                  : await service.generateDesign(readString(input, 'canvasId'), request)
        return { ok: true, value: value as unknown as JsonValue }
      }
      case 'diagnostics':
        return {
          ok: true,
          value: service.diagnostics(readString(input, 'canvasId')) as unknown as JsonValue,
        }
      case 'knowledge.metrics':
        return { ok: true, value: service.knowledgeMetrics() }
      case 'watch': {
        const timeoutMs = readOptionalNumber(input, 'timeoutMs')
        const result = await service.watch(readString(input, 'canvasId'), readNumber(input, 'since'), {
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        })
        return { ok: true, value: result as unknown as JsonValue }
      }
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
      case 'debug.cases':
        return {
          ok: true,
          value: service.debugCases(readString(input, 'canvasId')) as unknown as JsonValue,
        }
      case 'debug.report': {
        const result = service.reportDebug(
          readString(input, 'canvasId'),
          {
            symptom: readString(input, 'symptom'),
            ...(Array.isArray(input.cardIds)
              ? {
                  cardIds: input.cardIds.filter(
                    (entry): entry is string => typeof entry === 'string',
                  ),
                }
              : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: result as unknown as JsonValue }
      }
      case 'debug.confirm': {
        const result = service.confirmDebugSuggestion(
          readString(input, 'canvasId'),
          readString(input, 'caseId'),
          readString(input, 'suggestionId'),
          readString(input, 'evidence'),
          input.passed === true,
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: result as unknown as JsonValue }
      }
      case 'debug.resolve': {
        const result = service.resolveDebugCase(
          readString(input, 'canvasId'),
          readString(input, 'caseId'),
          input.resolution === 'failed' ? 'failed' : 'passed',
          typeof input.evidence === 'string' ? input.evidence : '',
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: result as unknown as JsonValue }
      }
      case 'debug.upgrades':
        return {
          ok: true,
          value: service.debugUpgrades(
            readString(input, 'canvasId'),
            readString(input, 'caseId'),
          ) as unknown as JsonValue,
        }
      case 'debug.apply-upgrades': {
        const upgradeIds = Array.isArray(input.upgradeIds)
          ? input.upgradeIds.filter((entry): entry is string => typeof entry === 'string')
          : []
        return {
          ok: true,
          value: service.applyDebugUpgrades(
            readString(input, 'canvasId'),
            readString(input, 'caseId'),
            upgradeIds,
            readOptionalNumber(input, 'expectedRevision'),
          ) as unknown as JsonValue,
        }
      }
      case 'bom.aggregate':
        return { ok: true, value: service.bom(readString(input, 'canvasId')) as unknown as JsonValue }
      case 'bom.completeness':
        return {
          ok: true,
          value: service.bomCompleteness(readString(input, 'canvasId')) as unknown as JsonValue,
        }
      case 'bom.export':
        return {
          ok: true,
          value: service.bomExport(readString(input, 'canvasId')) as unknown as JsonValue,
        }
      case 'firmware.check': {
        const outcome = await service.firmwareCheck(
          readString(input, 'canvasId'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'firmware.build': {
        const raw = isObject(input.build) ? input.build : {}
        const outcome = await service.firmwareBuild(
          readString(input, 'canvasId'),
          {
            ...(typeof raw.projectDir === 'string' ? { projectDir: raw.projectDir } : {}),
            ...(typeof raw.environment === 'string' ? { environment: raw.environment } : {}),
            ...(typeof raw.clean === 'boolean' ? { clean: raw.clean } : {}),
            ...(typeof raw.timeoutSeconds === 'number'
              ? { timeoutSeconds: raw.timeoutSeconds }
              : {}),
            ...(typeof raw.pioPath === 'string' ? { pioPath: raw.pioPath } : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'quotes.refresh': {
        const outcome = await service.refreshQuotes(
          readString(input, 'canvasId'),
          {
            ...(typeof input.cardId === 'string' ? { cardId: input.cardId } : {}),
            ...(typeof input.scenario === 'string' ? { scenario: input.scenario } : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'manufacturing.generate': {
        const outcome = await service.generateManufacturing(
          readString(input, 'canvasId'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'manufacturing.check': {
        const outcome = await service.checkManufacturing(
          readString(input, 'canvasId'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'manufacturing.handoff': {
        const outcome = await service.manufacturingHandoff(
          readString(input, 'canvasId'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'manufacturing.quote': {
        const outcome = await service.manufacturingQuote(
          readString(input, 'canvasId'),
          {
            ...(readOptionalNumber(input, 'quantity') === undefined
              ? {}
              : { quantity: readOptionalNumber(input, 'quantity') }),
            ...(typeof input.scenario === 'string' ? { scenario: input.scenario } : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'manufacturing.order': {
        const outcome = await service.manufacturingOrder(
          readString(input, 'canvasId'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'selection.types':
        return { ok: true, value: service.selectionTypes() as unknown as JsonValue }
      case 'selection.candidates': {
        const outcome = await service.candidates(readString(input, 'canvasId'), {
          ...(typeof input.cardId === 'string' ? { cardId: input.cardId } : {}),
          ...(typeof input.selectionType === 'string'
            ? { selectionType: input.selectionType }
            : {}),
          ...(typeof input.text === 'string' ? { text: input.text } : {}),
          ...(typeof input.mpn === 'string' ? { mpn: input.mpn } : {}),
          ...(readOptionalNumber(input, 'limit') === undefined
            ? {}
            : { limit: readOptionalNumber(input, 'limit') }),
        })
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'selection.bind': {
        const candidate = isObject(input.candidate) ? input.candidate : {}
        const canvas = service.bindSelection(
          readString(input, 'canvasId'),
          {
            cardId: readString(input, 'cardId'),
            candidate: candidate as unknown as SelectionCandidateInput,
            ...(readOptionalNumber(input, 'quantity') === undefined
              ? {}
              : { quantity: readOptionalNumber(input, 'quantity') }),
            ...(typeof input.rationale === 'string' ? { rationale: input.rationale } : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'selection.alternate': {
        const candidate = isObject(input.candidate) ? input.candidate : {}
        const canvas = service.addAlternate(
          readString(input, 'canvasId'),
          {
            cardId: readString(input, 'cardId'),
            candidate: candidate as unknown as SelectionCandidateInput,
            ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'selection.alternate.remove': {
        const canvas = service.removeAlternate(
          readString(input, 'canvasId'),
          readString(input, 'cardId'),
          readString(input, 'mpn'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'selection.alternate.promote': {
        const canvas = await service.promoteAlternate(
          readString(input, 'canvasId'),
          readString(input, 'cardId'),
          readString(input, 'mpn'),
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'selection.lock': {
        if (typeof input.locked !== 'boolean') {
          throw new CanvasError(
            'CANVAS_INVALID_INPUT',
            'selection.lock needs a boolean locked.',
          )
        }
        const canvas = service.setSelectionLock(
          readString(input, 'canvasId'),
          readString(input, 'cardId'),
          input.locked,
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'selection.constraints': {
        if (!Array.isArray(input.constraints)) {
          throw new CanvasError(
            'CANVAS_INVALID_INPUT',
            'selection.constraints needs a constraints array.',
          )
        }
        const canvas = service.setSelectionConstraints(
          readString(input, 'canvasId'),
          readString(input, 'cardId'),
          input.constraints as unknown as SelectionConstraint[],
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: canvas as unknown as JsonValue }
      }
      case 'selection.reviews':
        return {
          ok: true,
          value: service.selectionReviews(
            readString(input, 'canvasId'),
          ) as unknown as JsonValue,
        }
      case 'selection.review.batch': {
        const action = readString(input, 'action')
        if (action !== 'keep' && action !== 'defer') {
          throw new CanvasError(
            'CANVAS_INVALID_INPUT',
            'selection.review.batch action must be keep or defer.',
          )
        }
        const outcome = await service.batchSelectionReviews(
          readString(input, 'canvasId'),
          {
            action,
            ...(Array.isArray(input.cardIds)
              ? {
                  cardIds: input.cardIds.filter(
                    (entry): entry is string => typeof entry === 'string',
                  ),
                }
              : {}),
            ...(Array.isArray(input.nodeIds)
              ? {
                  nodeIds: input.nodeIds.filter(
                    (entry): entry is string => typeof entry === 'string',
                  ),
                }
              : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'selection.review.undo': {
        const outcome = await service.undoSelectionReview(
          readString(input, 'canvasId'),
          {
            cardId: readString(input, 'cardId'),
            ...(typeof input.decisionId === 'string'
              ? { decisionId: input.decisionId }
              : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'selection.review.undo.batch': {
        const outcome = await service.undoSelectionReviews(
          readString(input, 'canvasId'),
          {
            ...(Array.isArray(input.cardIds)
              ? {
                  cardIds: input.cardIds.filter(
                    (entry): entry is string => typeof entry === 'string',
                  ),
                }
              : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
      }
      case 'selection.reviews.compare': {
        if (!Array.isArray(input.canvasIds)) {
          throw new CanvasError(
            'CANVAS_INVALID_INPUT',
            'selection.reviews.compare needs a canvasIds array.',
          )
        }
        const canvasIds = input.canvasIds.filter(
          (entry): entry is string => typeof entry === 'string',
        )
        return {
          ok: true,
          value: service.compareSelectionReviews(
            canvasIds,
          ) as unknown as JsonValue,
        }
      }
      case 'selection.reviews.replay.plan': {
        const plan = service.planSelectionReplay(
          readString(input, 'canvasId'),
          readString(input, 'sourceCanvasId'),
          Array.isArray(input.cardIds)
            ? {
                cardIds: input.cardIds.filter(
                  (entry): entry is string => typeof entry === 'string',
                ),
              }
            : undefined,
        )
        return { ok: true, value: plan as unknown as JsonValue }
      }
      case 'selection.reviews.replay.apply': {
        const outcome = service.applySelectionReplay(
          readString(input, 'canvasId'),
          {
            sourceCanvasId: readString(input, 'sourceCanvasId'),
            ...(Array.isArray(input.cardIds)
              ? {
                  cardIds: input.cardIds.filter(
                    (entry): entry is string => typeof entry === 'string',
                  ),
                }
              : {}),
          },
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: outcome as unknown as JsonValue }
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
      case 'tree.card.selection-type': {
        const canvas = service.setTreeCardSelectionType(
          readString(input, 'canvasId'),
          readString(input, 'cardId'),
          readString(input, 'selectionType'),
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
        const canvas = await service.answer(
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
      case 'drawings.generate': {
        const artifact = readString(input, 'artifact')
        if (!isDrawingArtifact(artifact)) {
          throw new CanvasError('CANVAS_INVALID_INPUT', `Unknown drawing artifact: ${artifact}.`)
        }
        const value = await service.generateDrawing(
          readString(input, 'canvasId'),
          artifact,
          readOptionalNumber(input, 'expectedRevision'),
        )
        return { ok: true, value: value as unknown as JsonValue }
      }
      case 'drawings.preview': {
        const artifact = readString(input, 'artifact')
        if (!isDrawingArtifact(artifact)) {
          throw new CanvasError('CANVAS_INVALID_INPUT', `Unknown drawing artifact: ${artifact}.`)
        }
        const value = await service.previewDrawing(readString(input, 'canvasId'), artifact)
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

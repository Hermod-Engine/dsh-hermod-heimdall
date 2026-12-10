/**
 * Deterministic, read-only engineering workspace projection.
 *
 * The design tree is the functional backbone; the canvas snapshot carries the
 * evidence layer. This module binds the two for the graph workspace without
 * persisting a second source of truth: every node, edge, badge, and next
 * action is derived from one immutable snapshot.
 */

import type {
  CanvasSnapshot,
  CanvasState,
  DecisionNode,
  RiskHotspot,
} from './canvas.js'
import {
  cardReadiness,
  type DesignCard,
  type DesignCardPort,
  type DesignCardStatus,
  type DesignEdgeKind,
  type DesignTree,
} from './design-tree.js'
import { readSelectionConstraints } from './selection.js'
import type { DesignAlternate, DesignSelection, SelectionConstraint } from './selection.js'
import { aggregateBom, bomCompleteness, type BomAggregate } from './bom.js'
import {
  DESIGN_STAGES,
  DEFAULT_STAGE_REQUIREMENTS,
  missingContractFields,
  readContractPath,
  requirementsForStage,
  type DesignStage,
} from './stages.js'
import type { StageEvidenceRule } from './executors.js'
import { resolveDrawingSource } from './drawings.js'
import { readFirmwareCheck, readFirmwareBuildResult, type FirmwareBuildResult, type FirmwareCheckReport } from './firmware.js'
import { readManufacturing, type ManufacturingRecord } from './manufacturing.js'
import { SELECTION_REVIEW_FIELD_PREFIX, readSelectionReviews, type SelectionReviewRecord } from './selection-review.js'

export type WorkspaceNodeKind = 'product' | 'domain' | 'card' | 'artifact'
export type WorkspaceLayer = 0 | 1 | 2 | 3
export type WorkspaceArtifactKind =
  | 'schematic'
  | 'pcb'
  | 'step'
  | 'enclosure'
  | 'mechanical-drawing'
  | 'bom'
  | 'firmware'
  | 'manufacturing'

export const WORKSPACE_ARTIFACTS: readonly WorkspaceArtifactKind[] = [
  'schematic',
  'pcb',
  'step',
  'enclosure',
  'mechanical-drawing',
  'bom',
  'firmware',
  'manufacturing',
]

export const WORKSPACE_ARTIFACT_LABELS: Record<WorkspaceArtifactKind, string> = {
  schematic: '原理图',
  pcb: 'PCB 图',
  step: 'STEP 装配',
  enclosure: '外壳',
  'mechanical-drawing': '机械图纸',
  bom: 'BOM',
  firmware: '固件',
  manufacturing: '制造包',
}

export interface WorkspaceGateCheckRef {
  stage: DesignStage
  check: string
  tool: string
  passed: boolean
  at: string
}

export interface WorkspaceBadges {
  decisions: number
  risks: { critical: number; warning: number; info: number }
  evidence: { passed: number; failed: number }
  debugCases: number
  upgrades: number
  bomRisks: number
}

export interface WorkspaceDrawingRecord {
  path: string
  at: string
  tool: string
  passed: boolean
  bytes?: number
  format?: string
}

export interface WorkspaceNode {
  id: string
  kind: WorkspaceNodeKind
  layer: WorkspaceLayer
  title: string
  parentId?: string
  cardId?: string
  stages?: DesignStage[]
  status: DesignCardStatus | 'planned' | 'ready' | 'failed'
  summary?: string
  artifactKind?: WorkspaceArtifactKind
  generatedAt?: string
  evidenceAt?: string
  /** Resolved drawing-generation source for artifact nodes. */
  source?: { field: string; path: string }
  /** Persisted `contract.drawings[artifact]` record for artifact nodes. */
  drawing?: WorkspaceDrawingRecord
  /** Persisted firmware check report for the firmware artifact. */
  firmwareCheck?: FirmwareCheckReport
  /** Persisted PlatformIO build result for the firmware artifact. */
  firmwareBuild?: FirmwareBuildResult
  /** Persisted manufacturing package index for the manufacturing artifact. */
  manufacturing?: ManufacturingRecord
  orphaned?: boolean
  derived?: boolean
  ports: DesignCardPort[]
  readiness?: {
    ready: boolean
    blockers: string[]
    progress?: { settled: number; total: number }
  }
  selectionType?: string
  selection?: DesignSelection
  alternates?: DesignAlternate[]
  /** Authored hard constraints on candidate attributes for this card. */
  selectionConstraints?: SelectionConstraint[]
  /** Persisted selection-review audit entries for this card. */
  selectionReviews?: SelectionReviewRecord[]
  missingSelection?: boolean
  badges: WorkspaceBadges
  refs: {
    decisionIds: string[]
    hotspotIds: string[]
    gateChecks: WorkspaceGateCheckRef[]
    debugCaseIds: string[]
  }
}

export interface WorkspaceEdge {
  id: string
  from: string
  to: string
  kind: DesignEdgeKind | 'hierarchy' | 'produces'
  fromPort?: string
  toPort?: string
  label?: string
  status?: 'ok' | 'warning' | 'blocked'
}

export type WorkspaceActionCommand =
  | { type: 'answer-decision'; nodeId: string }
  | { type: 'fill-contract'; stage: DesignStage; field: string }
  | { type: 'select-card'; cardId: string; tab?: string }
  | { type: 'run-gate'; stage: DesignStage }
  | { type: 'generate-drawing'; artifact: WorkspaceArtifactKind }
  | { type: 'generate-enclosure' }
  | { type: 'generate-firmware' }
  | { type: 'generate-manufacturing' }
  | { type: 'check-firmware' }
  | { type: 'build-firmware' }
  | { type: 'open-debug'; caseId: string }
  | { type: 'review-bom'; mpn?: string }
  | { type: 'propose-tree' }

export interface WorkspaceAction {
  id: string
  priority: 'critical' | 'high' | 'normal'
  kind:
    | 'decision'
    | 'contract'
    | 'selection'
    | 'gate'
    | 'drawing'
    | 'firmware'
    | 'debug'
    | 'upgrade'
    | 'bom'
    | 'proposal'
  title: string
  detail: string
  targetId: string
  stage?: DesignStage
  command: WorkspaceActionCommand
  expectedRevision: number
}

export interface WorkspaceProjection {
  canvasId: string
  revision: number
  state: CanvasState
  stage: DesignStage
  updatedAt: string
  nodes: WorkspaceNode[]
  edges: WorkspaceEdge[]
  nextActions: WorkspaceAction[]
  summary: {
    domains: number
    cards: number
    artifacts: number
    decisions: number
    missingSelections: number
    failedChecks: number
    debugCases: number
  }
}

export interface WorkspaceBuildOptions {
  stageRequirements?: Record<string, string[]>
  stageEvidence?: Record<string, StageEvidenceRule[]>
}

const PRODUCT_NODE_ID = 'node:product'
const CARD_PREFIX = 'node:card:'
const ARTIFACT_PREFIX = 'node:artifact:'

function cardNodeId(cardId: string): string {
  return `${CARD_PREFIX}${cardId}`
}

function artifactNodeId(kind: WorkspaceArtifactKind): string {
  return `${ARTIFACT_PREFIX}${kind}`
}

function emptyBadges(): WorkspaceBadges {
  return {
    decisions: 0,
    risks: { critical: 0, warning: 0, info: 0 },
    evidence: { passed: 0, failed: 0 },
    debugCases: 0,
    upgrades: 0,
    bomRisks: 0,
  }
}

function emptyRefs(): WorkspaceNode['refs'] {
  return { decisionIds: [], hotspotIds: [], gateChecks: [], debugCaseIds: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringAt(value: unknown, path: readonly string[]): string | undefined {
  let current: unknown = value
  for (const key of path) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return typeof current === 'string' && current.trim() !== '' ? current : undefined
}

function requirementName(contract: Record<string, unknown>): string | undefined {
  return (
    stringAt(contract, ['requirement', 'name']) ??
    stringAt(contract, ['title']) ??
    stringAt(contract, ['name'])
  )
}

function stageIndex(stage: DesignStage): number {
  return DESIGN_STAGES.indexOf(stage)
}

function stageRank(stage: DesignStage | undefined): number {
  return stage === undefined ? DESIGN_STAGES.length : stageIndex(stage)
}

function priorityRank(priority: WorkspaceAction['priority']): number {
  return priority === 'critical' ? 0 : priority === 'high' ? 1 : 2
}

function actionKindRank(kind: WorkspaceAction['kind']): number {
  const order: WorkspaceAction['kind'][] = [
    'decision',
    'upgrade',
    'contract',
    'selection',
    'gate',
    'drawing',
    'debug',
    'bom',
    'proposal',
  ]
  return order.indexOf(kind)
}

function isDomain(card: DesignCard, tree: DesignTree): boolean {
  return card.parentId === tree.rootId
}

function stagesForCard(card: DesignCard): DesignStage[] | undefined {
  const type = card.selectionType ?? ''
  if (type.startsWith('power.')) return ['sourcing']
  if (card.kind === 'electrical' || card.kind === 'interface') return ['electrical']
  if (card.kind === 'mechanical') return ['mechanical']
  if (card.kind === 'code' || card.kind === 'test') return ['debug']
  if (type.startsWith('compute.') || type.startsWith('sense.')) return ['electrical']
  return undefined
}

function cardStageSet(card: DesignCard): Set<DesignStage> {
  return new Set(stagesForCard(card) ?? [])
}

const FIELD_ARTIFACT_HINTS: Record<string, WorkspaceArtifactKind> = {
  schematicPath: 'schematic',
  netlist: 'schematic',
  components: 'bom',
  bom: 'bom',
  sourcingBom: 'bom',
  boardPath: 'pcb',
  stepPath: 'step',
  parts: 'step',
  enclosure: 'enclosure',
  mounting: 'step',
  mechanicalTolerance: 'step',
}

const CHECK_ARTIFACT_HINTS: Record<string, WorkspaceArtifactKind> = {
  erc: 'schematic',
  drc: 'pcb',
  geometry: 'step',
  fea: 'step',
  thermal: 'step',
  tolerance: 'step',
}

function artifactForField(field: string): WorkspaceArtifactKind | undefined {
  const root = field.split('.')[0] ?? ''
  return FIELD_ARTIFACT_HINTS[root]
}

function latestReport(snapshot: CanvasSnapshot, stage: DesignStage) {
  return snapshot.gateReports.find((report) => report.stage === stage)
}

function drawingRecord(
  snapshot: CanvasSnapshot,
  kind: WorkspaceArtifactKind,
): WorkspaceDrawingRecord | undefined {
  const drawings = snapshot.contract.drawings
  if (!isRecord(drawings)) return undefined
  const record = drawings[kind]
  if (!isRecord(record)) return undefined
  if (
    typeof record.path !== 'string' ||
    typeof record.at !== 'string' ||
    typeof record.tool !== 'string' ||
    typeof record.passed !== 'boolean'
  ) {
    return undefined
  }
  return {
    path: record.path,
    at: record.at,
    tool: record.tool,
    passed: record.passed,
    ...(typeof record.bytes === 'number' ? { bytes: record.bytes } : {}),
    ...(typeof record.format === 'string' ? { format: record.format } : {}),
  }
}

function artifactSource(
  snapshot: CanvasSnapshot,
  kind: WorkspaceArtifactKind,
): string | undefined {
  switch (kind) {
    case 'schematic':
      return stringAt(snapshot.contract, ['schematicPath'])
    case 'pcb':
      return stringAt(snapshot.contract, ['boardPath'])
    case 'step':
      return stringAt(snapshot.contract, ['stepPath']) ?? partsSource(snapshot)
    case 'enclosure':
      return stringAt(snapshot.contract, ['enclosure', 'path'])
    case 'mechanical-drawing':
      return stringAt(snapshot.contract, ['stepPath']) ?? partsSource(snapshot)
    case 'bom':
      return stringAt(snapshot.contract, ['schematicPath'])
    case 'firmware':
      return stringAt(snapshot.contract, ['firmwarePath'])
    case 'manufacturing':
      return stringAt(snapshot.contract, ['boardPath'])
  }
}

function partsSource(snapshot: CanvasSnapshot): string | undefined {
  const parts = snapshot.contract.parts
  if (!Array.isArray(parts) || parts.length === 0) return undefined
  return `parts:${parts.length}`
}

function designSchematic(
  contract: Record<string, unknown>,
): { generatedAt?: string; ercPassed: boolean } | undefined {
  const design = isRecord(contract.design) ? contract.design : undefined
  const schematic = design !== undefined && isRecord(design.schematic)
    ? design.schematic
    : undefined
  if (design === undefined || schematic === undefined) return undefined
  const erc = isRecord(schematic.erc) ? schematic.erc : undefined
  const generatedAt =
    typeof schematic.generatedAt === 'string'
      ? schematic.generatedAt
      : typeof design.generatedAt === 'string'
        ? design.generatedAt
        : undefined
  return {
    ...(generatedAt === undefined ? {} : { generatedAt }),
    ercPassed: erc?.passed === true,
  }
}

function designBoard(
  contract: Record<string, unknown>,
): { generatedAt?: string; drcPassed: boolean } | undefined {
  const design = isRecord(contract.design) ? contract.design : undefined
  const board = design !== undefined && isRecord(design.board) ? design.board : undefined
  if (design === undefined || board === undefined) return undefined
  const drc = isRecord(board.drc) ? board.drc : undefined
  const generatedAt =
    typeof board.generatedAt === 'string'
      ? board.generatedAt
      : typeof design.generatedAt === 'string'
        ? design.generatedAt
        : undefined
  return {
    ...(generatedAt === undefined ? {} : { generatedAt }),
    drcPassed: drc?.passed === true,
  }
}

function designStep(
  contract: Record<string, unknown>,
): { generatedAt?: string; exported: boolean } | undefined {
  const design = isRecord(contract.design) ? contract.design : undefined
  const step = design !== undefined && isRecord(design.step) ? design.step : undefined
  if (design === undefined || step === undefined) return undefined
  const generatedAt =
    typeof step.generatedAt === 'string'
      ? step.generatedAt
      : typeof design.generatedAt === 'string'
        ? design.generatedAt
        : undefined
  return {
    ...(generatedAt === undefined ? {} : { generatedAt }),
    exported: typeof step.path === 'string' && step.path.trim() !== '',
  }
}

function designEnclosure(
  contract: Record<string, unknown>,
): { generatedAt?: string; generated: boolean } | undefined {
  const design = isRecord(contract.design) ? contract.design : undefined
  const enclosure =
    design !== undefined && isRecord(design.enclosure) ? design.enclosure : undefined
  if (design === undefined || enclosure === undefined) return undefined
  const generatedAt =
    typeof enclosure.generatedAt === 'string'
      ? enclosure.generatedAt
      : typeof design.generatedAt === 'string'
        ? design.generatedAt
        : undefined
  return {
    ...(generatedAt === undefined ? {} : { generatedAt }),
    generated: typeof enclosure.path === 'string' && enclosure.path.trim() !== '',
  }
}

function artifactStatus(
  snapshot: CanvasSnapshot,
  kind: WorkspaceArtifactKind,
  aggregate: BomAggregate,
): Pick<WorkspaceNode, 'status' | 'generatedAt' | 'evidenceAt'> {
  if (kind === 'manufacturing') {
    const record = readManufacturing(snapshot.contract)
    if (record === undefined || artifactSource(snapshot, kind) === undefined) {
      return { status: 'planned' }
    }
    return {
      status: record.check?.passed === false ? 'failed' : 'ready',
      generatedAt: record.generatedAt,
      ...(record.check === undefined ? {} : { evidenceAt: record.check.checkedAt }),
    }
  }
  const record = drawingRecord(snapshot, kind)
  if (kind === 'firmware') {
    const check = readFirmwareCheck(snapshot.contract.firmwareCheck)
    const build = readFirmwareBuildResult(snapshot.contract.firmwareBuildResult)
    if (
      (check === undefined && build === undefined) ||
      artifactSource(snapshot, 'firmware') === undefined
    ) {
      return { status: 'planned' }
    }
    const failed = check?.passed === false || build?.passed === false
    const ready = check?.passed === true && (build === undefined || build.passed)
    const at = build?.completedAt ?? check?.checkedAt
    return {
      status: failed ? 'failed' : ready ? 'ready' : 'planned',
      ...(at === undefined ? {} : { generatedAt: at, evidenceAt: at }),
    }
  }
  if (kind === 'bom') {
    if (aggregate.rows.length === 0) {
      return { status: 'planned' }
    }
    const completeness = bomCompleteness(aggregate)
    return {
      status: completeness.errors.length > 0 ? 'failed' : 'ready',
      ...(record?.at === undefined ? {} : { generatedAt: record.at }),
    }
  }
  const stage: DesignStage =
    kind === 'schematic' || kind === 'pcb' ? 'electrical' : 'mechanical'
  const report = latestReport(snapshot, stage)
  const design =
    kind === 'schematic'
      ? designSchematic(snapshot.contract)
      : kind === 'pcb'
        ? designBoard(snapshot.contract)
        : kind === 'step'
          ? designStep(snapshot.contract)
          : kind === 'enclosure'
            ? designEnclosure(snapshot.contract)
            : undefined
  const designPassed =
    design === undefined
      ? false
      : 'ercPassed' in design
        ? design.ercPassed
        : 'drcPassed' in design
          ? design.drcPassed
          : 'exported' in design
            ? design.exported
            : design.generated
  const failed = record?.passed === false || (report !== undefined && !report.passed)
  if (failed) {
    return {
      status: 'failed',
      ...(record?.at === undefined ? {} : { generatedAt: record.at }),
      ...(report === undefined ? {} : { evidenceAt: report.at }),
    }
  }
  const source = artifactSource(snapshot, kind)
  if (
    source !== undefined &&
    (record?.passed === true || report?.passed === true || designPassed)
  ) {
    const generatedAt = record?.at ?? design?.generatedAt
    return {
      status: 'ready',
      ...(generatedAt === undefined ? {} : { generatedAt }),
      ...(report === undefined ? {} : { evidenceAt: report.at }),
    }
  }
  if (record?.passed === true) {
    return {
      status: 'ready',
      ...(record.at === undefined ? {} : { generatedAt: record.at }),
    }
  }
  return { status: 'planned' }
}

function nodeForCard(
  card: DesignCard,
  tree: DesignTree,
  rootId: string,
): WorkspaceNode {
  const domain = isDomain(card, tree)
  const kind: WorkspaceNodeKind =
    card.id === rootId ? 'product' : domain ? 'domain' : 'card'
  const layer: WorkspaceLayer = card.id === rootId ? 0 : domain ? 1 : 2
  const stages = kind === 'product' || kind === 'domain' ? undefined : stagesForCard(card)
  const readiness = cardReadiness(tree, card.id)
  const selectionConstraints = readSelectionConstraints(card.contract.selectionConstraints)
  const selectionReviews = readSelectionReviews(card.contract.selectionReviews)
  return {
    id: cardNodeId(card.id),
    kind,
    layer,
    title: card.title,
    ...(card.parentId === null ? {} : { parentId: cardNodeId(card.parentId) }),
    cardId: card.id,
    ...(stages === undefined ? {} : { stages }),
    status: card.status,
    ...(card.summary === undefined ? {} : { summary: card.summary }),
    ports: card.ports.map((port) => ({ ...port })),
    readiness: { ready: readiness.ready, blockers: [...readiness.blockers] },
    ...(card.selectionType === undefined ? {} : { selectionType: card.selectionType }),
    ...(card.selection === undefined ? {} : { selection: card.selection }),
    ...(card.alternates === undefined
      ? {}
      : { alternates: card.alternates.map((entry) => ({ ...entry })) }),
    ...(selectionConstraints.length === 0 ? {} : { selectionConstraints }),
    ...(selectionReviews.length === 0 ? {} : { selectionReviews }),
    ...(card.selectionType !== undefined &&
    card.selection === undefined &&
    card.status !== 'Rejected'
      ? { missingSelection: true }
      : {}),
    badges: emptyBadges(),
    refs: emptyRefs(),
  }
}

function domainCards(tree: DesignTree): DesignCard[] {
  return tree.cards.filter((card) => card.parentId === tree.rootId)
}

function domainProgress(tree: DesignTree, domain: DesignCard): { settled: number; total: number } {
  const children = tree.cards.filter((card) => card.parentId === domain.id)
  const settled = children.filter(
    (card) =>
      card.status === 'Accepted' || card.status === 'Verified' || card.status === 'Frozen',
  ).length
  return { settled, total: children.length }
}

function addDecision(node: WorkspaceNode, decision: DecisionNode): void {
  if (!node.refs.decisionIds.includes(decision.id)) node.refs.decisionIds.push(decision.id)
  if (decision.resolution === undefined) {
    node.badges.decisions += 1
    if (decision.field.startsWith('upgrade.')) node.badges.upgrades += 1
  }
}

function addHotspot(node: WorkspaceNode, hotspot: RiskHotspot): void {
  if (!node.refs.hotspotIds.includes(hotspot.id)) node.refs.hotspotIds.push(hotspot.id)
  if (hotspot.level === 'Critical') node.badges.risks.critical += 1
  else if (hotspot.level === 'Warning') node.badges.risks.warning += 1
  else node.badges.risks.info += 1
}

function addGateCheck(
  node: WorkspaceNode,
  stage: DesignStage,
  check: string,
  tool: string,
  passed: boolean,
  at: string,
): void {
  if (
    node.refs.gateChecks.some(
      (entry) => entry.stage === stage && entry.check === check && entry.at === at,
    )
  ) {
    return
  }
  node.refs.gateChecks.push({ stage, check, tool, passed, at })
  if (passed) node.badges.evidence.passed += 1
  else node.badges.evidence.failed += 1
}

function addBomRisk(node: WorkspaceNode, riskCount: number): void {
  node.badges.bomRisks += riskCount
}

function action(
  snapshot: CanvasSnapshot,
  id: string,
  priority: WorkspaceAction['priority'],
  kind: WorkspaceAction['kind'],
  title: string,
  detail: string,
  targetId: string,
  command: WorkspaceActionCommand,
  stage?: DesignStage,
): WorkspaceAction {
  return {
    id,
    priority,
    kind,
    title,
    detail,
    targetId,
    ...(stage === undefined ? {} : { stage }),
    command,
    expectedRevision: snapshot.revision,
  }
}

function fieldTarget(
  snapshot: CanvasSnapshot,
  field: string,
  cardNodeByCardId: Map<string, string>,
  powerDomainId: string | undefined,
): { nodeId: string; artifact?: WorkspaceArtifactKind } {
  const artifact = artifactForField(field)
  if (artifact !== undefined) {
    return { nodeId: artifactNodeId(artifact), artifact }
  }
  if (field.startsWith('upgrade.')) {
    const cardId = field.slice('upgrade.'.length)
    const nodeId = cardNodeByCardId.get(cardId)
    if (nodeId !== undefined) return { nodeId }
    return { nodeId: PRODUCT_NODE_ID }
  }
  if (field.startsWith(SELECTION_REVIEW_FIELD_PREFIX)) {
    const cardId = field.slice(SELECTION_REVIEW_FIELD_PREFIX.length)
    const nodeId = cardNodeByCardId.get(cardId)
    if (nodeId !== undefined) return { nodeId }
    return { nodeId: PRODUCT_NODE_ID }
  }
  const first = field.split('.')[0] ?? ''
  if (first === 'powerBudget' && powerDomainId !== undefined) {
    return { nodeId: powerDomainId }
  }
  return { nodeId: PRODUCT_NODE_ID }
}

function compareActions(left: WorkspaceAction, right: WorkspaceAction): number {
  return (
    priorityRank(left.priority) - priorityRank(right.priority) ||
    actionKindRank(left.kind) - actionKindRank(right.kind) ||
    stageRank(left.stage) - stageRank(right.stage) ||
    left.id.localeCompare(right.id)
  )
}

function productNode(snapshot: CanvasSnapshot): WorkspaceNode {
  return {
    id: PRODUCT_NODE_ID,
    kind: 'product',
    layer: 0,
    title: requirementName(snapshot.contract) ?? '未命名产品',
    status: 'Proposed',
    ports: [],
    badges: emptyBadges(),
    refs: emptyRefs(),
  }
}

/**
 * Build one immutable workspace projection. Reads only; never mutates the
 * snapshot, emits no events, and uses snapshot.revision for every action.
 */
export function buildWorkspaceProjection(
  snapshot: CanvasSnapshot,
  options: WorkspaceBuildOptions = {},
): WorkspaceProjection {
  const nodes: WorkspaceNode[] = []
  const edges: WorkspaceEdge[] = []
  const nextActions: WorkspaceAction[] = []
  const tree = snapshot.tree
  const requirements = requirementsForStage(
    snapshot.stage,
    options.stageRequirements ?? DEFAULT_STAGE_REQUIREMENTS,
  )

  let aggregate: BomAggregate = {
    rows: [],
    totals: { rowCount: 0, quantity: 0, missingSelections: 0, riskRows: 0, cost: [] },
    missing: [],
  }
  if (tree !== undefined) {
    aggregate = aggregateBom(tree, snapshot.contract)
  }

  if (tree === undefined) {
    const product = productNode(snapshot)
    nodes.push(product)
    for (const decision of snapshot.decisionNodes) {
      addDecision(product, decision)
    }
    for (const hotspot of snapshot.riskHotspots) {
      addHotspot(product, hotspot)
    }
    for (const missing of missingContractFields(snapshot.contract, requirements)) {
      nextActions.push(
        action(
          snapshot,
          `contract:${snapshot.stage}:${missing}`,
          'high',
          'contract',
          `补充 ${missing}`,
          `当前阶段 ${snapshot.stage} 缺少必填契约字段。`,
          product.id,
          { type: 'fill-contract', stage: snapshot.stage, field: missing },
          snapshot.stage,
        ),
      )
    }
    nextActions.push(
      action(
        snapshot,
        'proposal:tree',
        'normal',
        'proposal',
        '生成工程建议树',
        '从产品需求生成 17 张功能卡与领域结构。',
        product.id,
        { type: 'propose-tree' },
      ),
    )
    return {
      canvasId: snapshot.id,
      revision: snapshot.revision,
      state: snapshot.state,
      stage: snapshot.stage,
      updatedAt: snapshot.updatedAt,
      nodes,
      edges,
      nextActions: nextActions.sort(compareActions).slice(0, 12),
      summary: {
        domains: 0,
        cards: 0,
        artifacts: 0,
        decisions: product.badges.decisions,
        missingSelections: 0,
        failedChecks: 0,
        debugCases: 0,
      },
    }
  }

  const cardNodes = new Map<string, WorkspaceNode>()
  const nodeByCardId = new Map<string, string>()
  const domainIdByTitle = new Map<string, string>()
  const domainIdByCardId = new Map<string, string>()
  for (const card of tree.cards) {
    const node = nodeForCard(card, tree, tree.rootId)
    nodes.push(node)
    cardNodes.set(card.id, node)
    nodeByCardId.set(card.id, node.id)
    if (node.kind === 'domain') {
      domainIdByTitle.set(card.title, node.id)
      domainIdByCardId.set(card.id, node.id)
    }
  }

  for (const domain of domainCards(tree)) {
    const node = cardNodes.get(domain.id)
    if (node === undefined) continue
    node.readiness = {
      ...(node.readiness ?? { ready: false, blockers: [] }),
      progress: domainProgress(tree, domain),
    }
  }

  // Fixed artifacts, connected by produces edges rather than fake parenting.
  const artifactNodes = new Map<WorkspaceArtifactKind, WorkspaceNode>()
  for (const kind of WORKSPACE_ARTIFACTS) {
    const status = artifactStatus(snapshot, kind, aggregate)
    const drawing = drawingRecord(snapshot, kind)
    const source =
      kind === 'firmware'
        ? (() => {
            const path = artifactSource(snapshot, 'firmware')
            return path === undefined ? undefined : { field: 'firmwarePath', path }
          })()
        : kind === 'manufacturing'
          ? (() => {
              const path = artifactSource(snapshot, 'manufacturing')
              return path === undefined ? undefined : { field: 'boardPath', path }
            })()
          : kind === 'enclosure'
            ? (() => {
                const path = stringAt(snapshot.contract, ['stepPath'])
                return path === undefined ? undefined : { field: 'stepPath', path }
              })()
            : (() => {
              const resolution = resolveDrawingSource(snapshot.contract, kind)
              return resolution.ok
                ? {
                    field: resolution.source.field,
                    path:
                      resolution.source.projectPath ??
                      resolution.source.stepPath ??
                      `parts:${resolution.source.parts?.length ?? 0}`,
                  }
                : undefined
            })()
    const firmwareCheck =
      kind === 'firmware' ? readFirmwareCheck(snapshot.contract.firmwareCheck) : undefined
    const firmwareBuild =
      kind === 'firmware'
        ? readFirmwareBuildResult(snapshot.contract.firmwareBuildResult)
        : undefined
    const manufacturing =
      kind === 'manufacturing' ? readManufacturing(snapshot.contract) : undefined
    const node: WorkspaceNode = {
      id: artifactNodeId(kind),
      kind: 'artifact',
      layer: 3,
      title: WORKSPACE_ARTIFACT_LABELS[kind],
      artifactKind: kind,
      stages:
        kind === 'schematic' || kind === 'pcb'
          ? ['electrical']
          : kind === 'bom'
            ? ['sourcing']
            : kind === 'firmware'
              ? ['debug']
              : ['mechanical', 'cross_domain'],
      ...status,
      ...(source === undefined ? {} : { source }),
      ...(drawing === undefined ? {} : { drawing }),
      ...(firmwareCheck === undefined ? {} : { firmwareCheck }),
      ...(firmwareBuild === undefined ? {} : { firmwareBuild }),
      ...(manufacturing === undefined ? {} : { manufacturing }),
      ports: [],
      badges: emptyBadges(),
      refs: emptyRefs(),
    }
    artifactNodes.set(kind, node)
    nodes.push(node)
  }



  // Decision attachments.
  const decisionOwner = new Map<string, string>()
  for (const decision of snapshot.decisionNodes) {
    let target = fieldTarget(
      snapshot,
      decision.field,
      nodeByCardId,
      domainIdByTitle.get('供电与能源'),
    )
    if (decision.field.startsWith('upgrade.')) {
      const cardId = decision.field.slice('upgrade.'.length)
      if (!nodeByCardId.has(cardId)) {
        target = { nodeId: PRODUCT_NODE_ID }
        const product = nodes.find((node) => node.id === PRODUCT_NODE_ID)
        if (product !== undefined) product.orphaned = true
      }
    } else if (decision.field.startsWith(SELECTION_REVIEW_FIELD_PREFIX)) {
      const cardId = decision.field.slice(SELECTION_REVIEW_FIELD_PREFIX.length)
      if (!nodeByCardId.has(cardId)) {
        target = { nodeId: PRODUCT_NODE_ID }
        const product = nodes.find((node) => node.id === PRODUCT_NODE_ID)
        if (product !== undefined) product.orphaned = true
      }
    }
    decisionOwner.set(decision.id, target.nodeId)
    const node = nodes.find((entry) => entry.id === target.nodeId)
    if (node !== undefined) addDecision(node, decision)
  }

  // Hotspot attachments.
  for (const hotspot of snapshot.riskHotspots) {
    let nodeId: string
    if (hotspot.target.kind === 'decision-node') {
      nodeId = decisionOwner.get(hotspot.target.nodeId) ?? PRODUCT_NODE_ID
    } else {
      nodeId = fieldTarget(
        snapshot,
        hotspot.target.path,
        nodeByCardId,
        domainIdByTitle.get('供电与能源'),
      ).nodeId
    }
    const node = nodes.find((entry) => entry.id === nodeId)
    if (node !== undefined) addHotspot(node, hotspot)
  }

  // Gate checks attach to artifacts and to cards whose derived stage matches.
  for (const report of snapshot.gateReports) {
    for (const check of report.checks) {
      const artifactKind = CHECK_ARTIFACT_HINTS[check.check]
      if (artifactKind !== undefined) {
        const artifact = artifactNodes.get(artifactKind)
        if (artifact !== undefined) {
          addGateCheck(
            artifact,
            report.stage,
            check.check,
            check.tool,
            check.passed,
            report.at,
          )
        }
      }
      if (check.check === 'dc') {
        // DC budgets are a power-tree property, not an artifact: show the
        // evidence on the power domain (fallback: the product root).
        const targetId = domainIdByTitle.get('供电与能源') ?? PRODUCT_NODE_ID
        const target = nodes.find((node) => node.id === targetId)
        if (target !== undefined) {
          addGateCheck(
            target,
            report.stage,
            check.check,
            check.tool,
            check.passed,
            report.at,
          )
        }
      }
      for (const card of tree.cards) {
        const stages = cardStageSet(card)
        if (!stages.has(report.stage)) continue
        const node = cardNodes.get(card.id)
        if (node !== undefined) {
          addGateCheck(node, report.stage, check.check, check.tool, check.passed, report.at)
        }
      }
    }
  }

  // Debug cases attach to candidate cards and the active badge.
  for (const debugCase of snapshot.debugCases ?? []) {
    for (const cardId of debugCase.candidateCardIds) {
      const node = cardNodes.get(cardId)
      if (node === undefined) continue
      if (!node.refs.debugCaseIds.includes(debugCase.id)) {
        node.refs.debugCaseIds.push(debugCase.id)
      }
      if (debugCase.status === 'open' || debugCase.status === 'diagnosing') {
        node.badges.debugCases += 1
      }
    }
  }

  // BOM rows attach risks to contributing cards and the BOM artifact.
  for (const row of aggregate.rows) {
    if (row.risks.length === 0) continue
    const bomNode = artifactNodes.get('bom')
    if (bomNode !== undefined) addBomRisk(bomNode, row.risks.length)
    for (const cardId of row.cardIds) {
      const node = cardNodes.get(cardId)
      if (node !== undefined) node.badges.bomRisks += row.risks.length
    }
  }
  for (const missing of aggregate.missing) {
    const node = cardNodes.get(missing.cardId)
    if (node !== undefined) node.badges.bomRisks += 1
  }

  // Hierarchy edges from card parents.
  for (const card of tree.cards) {
    if (card.parentId === null) continue
    const from = nodeByCardId.get(card.parentId)
    const to = nodeByCardId.get(card.id)
    if (from === undefined || to === undefined) continue
    edges.push({
      id: `edge:hierarchy:${card.parentId}:${card.id}`,
      from,
      to,
      kind: 'hierarchy',
    })
  }

  // Typed relation edges from the design tree.
  for (const edge of tree.edges) {
    const from = nodeByCardId.get(edge.from)
    const to = nodeByCardId.get(edge.to)
    if (from === undefined || to === undefined) continue
    const source = cardNodes.get(edge.from)
    const target = cardNodes.get(edge.to)
    const status: WorkspaceEdge['status'] =
      source?.status === 'Rejected' || target?.status === 'Rejected'
        ? 'blocked'
        : (source?.readiness?.ready === false || target?.readiness?.ready === false) &&
            (source?.badges.decisions ?? 0) + (target?.badges.decisions ?? 0) > 0
          ? 'warning'
          : 'ok'
    edges.push({
      id: edge.id,
      from,
      to,
      kind: edge.kind,
      ...(edge.fromPort === undefined ? {} : { fromPort: edge.fromPort }),
      ...(edge.toPort === undefined ? {} : { toPort: edge.toPort }),
      ...(edge.label === undefined ? {} : { label: edge.label }),
      status,
    })
  }

  // Produces edges: artifacts are connected, never parented.
  const contributors = (kind: WorkspaceArtifactKind): DesignCard[] => {
    switch (kind) {
      case 'schematic':
      case 'pcb':
        return tree.cards.filter((card) => cardStageSet(card).has('electrical'))
      case 'step':
      case 'enclosure':
      case 'mechanical-drawing':
        return tree.cards.filter((card) => card.kind === 'mechanical')
      case 'bom':
        return tree.cards.filter((card) => card.selectionType !== undefined)
      case 'firmware':
        return tree.cards.filter((card) => card.kind === 'code' || card.kind === 'test')
      case 'manufacturing':
        return tree.cards.filter((card) => cardStageSet(card).has('electrical'))
    }
  }
  for (const kind of WORKSPACE_ARTIFACTS) {
    const target = artifactNodeId(kind)
    for (const card of contributors(kind)) {
      const from = nodeByCardId.get(card.id)
      if (from === undefined) continue
      edges.push({
        id: `edge:produces:${kind}:${card.id}`,
        from,
        to: target,
        kind: 'produces',
      })
    }
  }

  // Next actions.
  const decisionFields = new Set<string>()
  for (const decision of snapshot.decisionNodes) {
    if (decision.resolution !== undefined) continue
    decisionFields.add(decision.field)
    const owner = decisionOwner.get(decision.id) ?? PRODUCT_NODE_ID
    const node = nodes.find((entry) => entry.id === owner)
    const upgrade = decision.field.startsWith('upgrade.')
    const selectionReview = decision.field.startsWith(SELECTION_REVIEW_FIELD_PREFIX)
    nextActions.push(
      action(
        snapshot,
        `decision:${decision.id}`,
        'high',
        upgrade ? 'upgrade' : 'decision',
        upgrade
          ? `处理升级提案：${node?.title ?? decision.field}`
          : selectionReview
            ? `完成选型复核：${node?.title ?? decision.field}`
            : decision.title,
        decision.evidence,
        owner,
        { type: 'answer-decision', nodeId: decision.id },
      ),
    )
  }

  for (const missing of missingContractFields(snapshot.contract, requirements)) {
    if (decisionFields.has(missing)) continue
    nextActions.push(
      action(
        snapshot,
        `contract:${snapshot.stage}:${missing}`,
        'high',
        'contract',
        `补充 ${missing}`,
        `当前阶段 ${snapshot.stage} 缺少必填契约字段。`,
        PRODUCT_NODE_ID,
        { type: 'fill-contract', stage: snapshot.stage, field: missing },
        snapshot.stage,
      ),
    )
  }

  for (const missing of aggregate.missing) {
    if (decisionFields.has(missing.selectionType)) continue
    nextActions.push(
      action(
        snapshot,
        `selection:${missing.cardId}`,
        'high',
        'selection',
        `为「${missing.title}」选择主选型`,
        `缺少 ${missing.selectionType} 主选型，BOM 不完整。`,
        nodeByCardId.get(missing.cardId) ?? PRODUCT_NODE_ID,
        { type: 'select-card', cardId: missing.cardId, tab: 'selection' },
        'sourcing',
      ),
    )
  }

  for (const report of snapshot.gateReports) {
    if (report.passed) continue
    nextActions.push(
      action(
        snapshot,
        `gate:${report.stage}:latest`,
        'critical',
        'gate',
        `修复 ${report.stage} 门禁失败`,
        report.blockingReason ?? '门禁未通过。',
        artifactNodeId(CHECK_ARTIFACT_HINTS[report.checks[0]?.check ?? ''] ?? 'schematic'),
        { type: 'run-gate', stage: report.stage },
        report.stage,
      ),
    )
  }

  for (const kind of WORKSPACE_ARTIFACTS) {
    const node = artifactNodes.get(kind)
    if (node === undefined) continue
    if (node.status === 'ready') continue
    const source = artifactSource(snapshot, kind)
    if (kind === 'manufacturing') {
      nextActions.push(
        action(
          snapshot,
          'manufacturing:generate',
          node.status === 'failed' ? 'critical' : source === undefined ? 'normal' : 'high',
          'drawing',
          '生成制造包',
          source === undefined
            ? '缺少 boardPath；先设置 KiCad PCB。'
            : node.status === 'failed'
              ? '制造包就绪检查未通过，请检查文件后重试。'
              : 'PCB 已就绪，可导出 Gerber、钻孔与贴片坐标。',
          node.id,
          source === undefined
            ? { type: 'fill-contract', stage: snapshot.stage, field: 'boardPath' }
            : { type: 'generate-manufacturing' },
          'mechanical',
        ),
      )
      continue
    }
    if (kind === 'firmware') {
      if (source === undefined && isRecord(snapshot.contract.design)) {
        nextActions.push(
          action(
            snapshot,
            'firmware:generate',
            'normal',
            'firmware',
            '生成固件工程',
            '设计规格已编译；可生成 PlatformIO 工程、清单并启用构建门禁。',
            node.id,
            { type: 'generate-firmware' },
            'debug',
          ),
        )
        continue
      }
      const buildConfig = isRecord(snapshot.contract.firmwareBuild)
        ? snapshot.contract.firmwareBuild
        : undefined
      const build = node.firmwareBuild
      const buildFailed = build?.passed === false
      const needsBuild = buildConfig !== undefined && build === undefined
      nextActions.push(
        action(
          snapshot,
          buildFailed ? 'firmware:build' : needsBuild ? 'firmware:build' : 'firmware:check',
          node.status === 'failed' ? 'critical' : 'normal',
          'firmware',
          buildFailed
            ? '修复并重新构建固件'
            : needsBuild
              ? '运行固件构建'
              : '运行固件检查',
          source === undefined
            ? '缺少 firmwarePath；先补充固件项目路径。'
            : buildFailed
              ? `最近固件构建失败（${build.errors[0]?.code ?? 'FIRMWARE_BUILD_FAILED'}），请修复后重试。`
              : needsBuild
                ? '已配置 firmwareBuild；运行 PlatformIO 构建并记录产物。'
                : node.status === 'failed'
                  ? '最近固件检查失败，请修复后重试。'
                  : '固件项目已就绪，可运行清单检查。',
          node.id,
          buildFailed || needsBuild ? { type: 'build-firmware' } : { type: 'check-firmware' },
          'debug',
        ),
      )
      continue
    }
    if (kind === 'enclosure') {
      nextActions.push(
        action(
          snapshot,
          'enclosure:generate',
          node.status === 'failed' ? 'critical' : source === undefined ? 'normal' : 'high',
          'drawing',
          '生成外壳',
          source === undefined
            ? '缺少 stepPath；先生成板 STEP。'
            : node.status === 'failed'
              ? '最近外壳生成失败，请检查包络后重试。'
              : '板 STEP 已就绪，可在需求包络内生成开放顶壳。',
          node.id,
          source === undefined
            ? { type: 'fill-contract', stage: snapshot.stage, field: 'stepPath' }
            : { type: 'generate-enclosure' },
          'mechanical',
        ),
      )
      continue
    }
    const priority: WorkspaceAction['priority'] =
      node.status === 'failed' ? 'critical' : 'normal'
    nextActions.push(
      action(
        snapshot,
        `drawing:${kind}`,
        priority,
        'drawing',
        `生成${WORKSPACE_ARTIFACT_LABELS[kind]}`,
        source === undefined
          ? '缺少源路径；先补充契约字段。'
          : node.status === 'failed'
            ? '最近生成或检查失败，请修复后重试。'
            : '源路径已就绪，可生成并预览。',
        node.id,
        source === undefined
          ? { type: 'fill-contract', stage: snapshot.stage, field: artifactSourceField(kind) }
          : { type: 'generate-drawing', artifact: kind },
        kind === 'bom' || kind === 'schematic' || kind === 'pcb'
          ? 'electrical'
          : 'mechanical',
      ),
    )
  }

  for (const debugCase of snapshot.debugCases ?? []) {
    if (debugCase.status !== 'open' && debugCase.status !== 'diagnosing') continue
    nextActions.push(
      action(
        snapshot,
        `debug:${debugCase.id}`,
        'high',
        'debug',
        `继续调试：${debugCase.symptom}`,
        `${debugCase.suggestions.filter((entry) => entry.status === 'pending').length} 条建议待确认。`,
        nodeByCardId.get(debugCase.candidateCardIds[0] ?? '') ?? PRODUCT_NODE_ID,
        { type: 'open-debug', caseId: debugCase.id },
        'debug',
      ),
    )
  }

  for (const row of aggregate.rows) {
    if (row.risks.length === 0) continue
    nextActions.push(
      action(
        snapshot,
        `bom:${row.mpn}\u0000${row.manufacturer}`,
        'normal',
        'bom',
        `复核 BOM：${row.mpn}`,
        row.risks.join(', '),
        artifactNodeId('bom'),
        { type: 'review-bom', mpn: row.mpn },
        'sourcing',
      ),
    )
  }

  const deduped = new Map<string, WorkspaceAction>()
  for (const entry of nextActions) {
    if (!deduped.has(entry.id)) deduped.set(entry.id, entry)
  }
  const ordered = [...deduped.values()].sort(compareActions).slice(0, 12)

  const failedChecks = snapshot.gateReports.reduce(
    (count, report) => count + report.checks.filter((check) => !check.passed).length,
    0,
  )
  return {
    canvasId: snapshot.id,
    revision: snapshot.revision,
    state: snapshot.state,
    stage: snapshot.stage,
    updatedAt: snapshot.updatedAt,
    nodes,
    edges,
    nextActions: ordered,
    summary: {
      domains: nodes.filter((node) => node.kind === 'domain').length,
      cards: nodes.filter((node) => node.kind === 'card').length,
      artifacts: nodes.filter((node) => node.kind === 'artifact').length,
      decisions: snapshot.decisionNodes.filter((node) => node.resolution === undefined).length,
      missingSelections: aggregate.missing.length,
      failedChecks,
      debugCases: (snapshot.debugCases ?? []).filter(
        (entry) => entry.status === 'open' || entry.status === 'diagnosing',
      ).length,
    },
  }
}

function artifactSourceField(kind: WorkspaceArtifactKind): string {
  switch (kind) {
    case 'schematic':
    case 'bom':
      return 'schematicPath'
    case 'pcb':
    case 'step':
      return 'boardPath'
    case 'enclosure':
      return 'stepPath'
    case 'mechanical-drawing':
      return 'stepPath'
    case 'firmware':
      return 'firmwarePath'
    case 'manufacturing':
      return 'boardPath'
  }
}

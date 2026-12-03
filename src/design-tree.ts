/**
 * Design tree: the engineering-suggestion backbone the canvas edits.
 *
 * A pure tree cannot express shared power rails, buses or assembly
 * constraints, so the model is a tree of functional cards plus typed
 * dependency edges. Parent links answer "how is the product decomposed";
 * edges answer "how do the pieces connect".
 */

import { randomUUID } from 'node:crypto'
import type { JsonValue } from './canvas.js'
import {
  isDesignAlternate,
  isDesignSelection,
  type DesignAlternate,
  type DesignSelection,
} from './selection.js'

export const DESIGN_CARD_KINDS = [
  'function',
  'interface',
  'selection',
  'electrical',
  'mechanical',
  'code',
  'test',
  'risk',
] as const
export type DesignCardKind = (typeof DESIGN_CARD_KINDS)[number]

export const DESIGN_CARD_STATUSES = [
  'Proposed',
  'Accepted',
  'Ready',
  'InDesign',
  'Designed',
  'Verified',
  'Frozen',
  'Blocked',
  'Rejected',
  'Reopened',
] as const
export type DesignCardStatus = (typeof DESIGN_CARD_STATUSES)[number]

export const DESIGN_PORT_KINDS = ['power', 'data', 'mechanical'] as const
export type DesignPortKind = (typeof DESIGN_PORT_KINDS)[number]

export const DESIGN_PORT_DIRECTIONS = ['in', 'out', 'bidir'] as const
export type DesignPortDirection = (typeof DESIGN_PORT_DIRECTIONS)[number]

export const DESIGN_EDGE_KINDS = [
  'depends',
  'provides',
  'interface',
  'mechanical',
] as const
export type DesignEdgeKind = (typeof DESIGN_EDGE_KINDS)[number]

export interface DesignCardPort {
  id: string
  kind: DesignPortKind
  direction: DesignPortDirection
  label?: string
}

/** One functional card; survives proposal, design, debug and upgrade. */
export interface DesignCard {
  id: string
  parentId: string | null
  kind: DesignCardKind
  title: string
  summary?: string
  contract: Record<string, JsonValue>
  ports: DesignCardPort[]
  status: DesignCardStatus
  /** Sibling order under the same parent. */
  order: number
  /** Dotted selection type; multi-level types are allowed. */
  selectionType?: string
  /** One primary component bound to this card. */
  selection?: DesignSelection
  /** Alternate parts kept beside the primary selection. */
  alternates?: DesignAlternate[]
}

/** A typed cross-link between cards; the graph half of the model. */
export interface DesignTreeEdge {
  id: string
  from: string
  to: string
  kind: DesignEdgeKind
  fromPort?: string
  toPort?: string
  label?: string
}

export interface DesignTree {
  rootId: string
  cards: DesignCard[]
  edges: DesignTreeEdge[]
  /** The requirement revision this suggestion tree was generated from. */
  source?: {
    name?: string
    form?: string
    power?: string
    interfaces?: string
    environment?: string
    cost?: string
  }
}

/** Requirement fields accepted by the deterministic tree template. */
export interface DesignProposal {
  name?: string
  form?: string
  power?: string
  interfaces?: string
  environment?: string
  cost?: string
}

const PROPOSAL_FIELDS = [
  'name',
  'form',
  'power',
  'interfaces',
  'environment',
  'cost',
] as const

export interface DesignTreeOptions {
  newId?: () => string
}

function makeIdFactory(options: DesignTreeOptions): () => string {
  if (options.newId !== undefined) {
    let counter = 0
    const generate = options.newId
    return () => `dt_${++counter}_${generate()}`
  }
  return () => `dt_${randomUUID()}`
}

function filterProposal(contract: Record<string, unknown>): DesignProposal {
  const requirement = contract.requirement
  const source = isObject(requirement) ? requirement : contract
  const proposal: DesignProposal = {}
  for (const field of PROPOSAL_FIELDS) {
    const value = source[field]
    if (typeof value === 'string' && value.trim().length > 0) proposal[field] = value
  }
  return proposal
}

/** Read the proposal fields the canvas form writes into `contract.requirement`. */
export function proposalFromContract(
  contract: Record<string, unknown>,
): DesignProposal {
  return filterProposal(contract)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isDesignCardKind(value: unknown): value is DesignCardKind {
  return typeof value === 'string' && (DESIGN_CARD_KINDS as readonly string[]).includes(value)
}

export function isDesignCardStatus(value: unknown): value is DesignCardStatus {
  return (
    typeof value === 'string' && (DESIGN_CARD_STATUSES as readonly string[]).includes(value)
  )
}

export function isDesignEdgeKind(value: unknown): value is DesignEdgeKind {
  return typeof value === 'string' && (DESIGN_EDGE_KINDS as readonly string[]).includes(value)
}

function isPort(value: unknown): value is DesignCardPort {
  if (!isObject(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    (DESIGN_PORT_KINDS as readonly string[]).includes(String(value.kind)) &&
    (DESIGN_PORT_DIRECTIONS as readonly string[]).includes(String(value.direction)) &&
    (value.label === undefined || typeof value.label === 'string')
  )
}

/** Public port validator for selection eligibility checks. */
export function isDesignCardPort(value: unknown): value is DesignCardPort {
  return isPort(value)
}

export function isDesignCard(value: unknown): value is DesignCard {
  if (!isObject(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    (value.parentId === null || typeof value.parentId === 'string') &&
    isDesignCardKind(value.kind) &&
    typeof value.title === 'string' &&
    value.title.trim().length > 0 &&
    (value.summary === undefined || typeof value.summary === 'string') &&
    isObject(value.contract) &&
    Array.isArray(value.ports) &&
    value.ports.every(isPort) &&
    isDesignCardStatus(value.status) &&
    typeof value.order === 'number' &&
    Number.isFinite(value.order) &&
    (value.selectionType === undefined ||
      (typeof value.selectionType === 'string' && value.selectionType.trim().length > 0)) &&
    (value.selection === undefined || isDesignSelection(value.selection)) &&
    (value.alternates === undefined ||
      (Array.isArray(value.alternates) && value.alternates.every(isDesignAlternate)))
  )
}

function isEdge(value: unknown): value is DesignTreeEdge {
  if (!isObject(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.from === 'string' &&
    typeof value.to === 'string' &&
    value.from !== value.to &&
    isDesignEdgeKind(value.kind) &&
    (value.fromPort === undefined || typeof value.fromPort === 'string') &&
    (value.toPort === undefined || typeof value.toPort === 'string') &&
    (value.label === undefined || typeof value.label === 'string')
  )
}

/**
 * Validate a tree and report every structural problem.
 * Empty array means the tree is safe to persist and render.
 */
export function designTreeErrors(value: unknown): string[] {
  const errors: string[] = []
  if (!isObject(value)) return ['design tree must be an object']
  if (typeof value.rootId !== 'string') errors.push('rootId must be a string')
  if (!Array.isArray(value.cards)) errors.push('cards must be an array')
  if (!Array.isArray(value.edges)) errors.push('edges must be an array')
  if (errors.length > 0) return errors

  const cards = value.cards as unknown[]
  if (!cards.every(isDesignCard)) {
    errors.push('every card must have a valid id, kind, status, ports and parentId')
    return errors
  }
  const typedCards = cards as DesignCard[]
  const byId = new Map<string, DesignCard>()
  for (const card of typedCards) {
    if (byId.has(card.id)) {
      errors.push(`duplicate card id: ${card.id}`)
      continue
    }
    byId.set(card.id, card)
  }
  if (typedCards.length === 0) errors.push('design tree must contain at least one card')

  const roots = typedCards.filter((card) => card.parentId === null)
  if (roots.length !== 1) {
    errors.push(`design tree must have exactly one root, found ${roots.length}`)
  } else if (roots[0]?.id !== value.rootId) {
    errors.push(`rootId ${String(value.rootId)} does not match the root card`)
  }

  for (const card of typedCards) {
    if (card.parentId !== null && !byId.has(card.parentId)) {
      errors.push(`card ${card.id} references missing parent ${card.parentId}`)
      continue
    }
    const seen = new Set<string>([card.id])
    let current = card.parentId
    while (current !== null) {
      if (seen.has(current)) {
        errors.push(`parent cycle detected at card ${card.id}`)
        break
      }
      seen.add(current)
      current = byId.get(current)?.parentId ?? null
    }
    const ports = new Set<string>()
    for (const port of card.ports) {
      if (ports.has(port.id)) errors.push(`duplicate port ${port.id} on card ${card.id}`)
      ports.add(port.id)
    }
  }

  const edgeIds = new Set<string>()
  for (const edge of value.edges as unknown[]) {
    if (!isEdge(edge)) {
      errors.push('every edge must have valid endpoints and kind')
      continue
    }
    if (edgeIds.has(edge.id)) errors.push(`duplicate edge id: ${edge.id}`)
    edgeIds.add(edge.id)
    const from = byId.get(edge.from)
    const to = byId.get(edge.to)
    if (from === undefined) errors.push(`edge ${edge.id} references missing card ${edge.from}`)
    if (to === undefined) errors.push(`edge ${edge.id} references missing card ${edge.to}`)
    if (from !== undefined && edge.fromPort !== undefined) {
      if (!from.ports.some((port) => port.id === edge.fromPort)) {
        errors.push(`edge ${edge.id} references missing port ${edge.fromPort}`)
      }
    }
    if (to !== undefined && edge.toPort !== undefined) {
      if (!to.ports.some((port) => port.id === edge.toPort)) {
        errors.push(`edge ${edge.id} references missing port ${edge.toPort}`)
      }
    }
  }

  return errors
}

export function isDesignTree(value: unknown): value is DesignTree {
  return designTreeErrors(value).length === 0
}

function card(
  id: string,
  parentId: string | null,
  kind: DesignCardKind,
  title: string,
  order: number,
  options: {
    summary?: string
    ports?: DesignCardPort[]
    contract?: Record<string, JsonValue>
    selectionType?: string
  } = {},
): DesignCard {
  return {
    id,
    parentId,
    kind,
    title,
    order,
    ...(options.summary === undefined ? {} : { summary: options.summary }),
    contract: options.contract ?? {},
    ports: options.ports ?? [],
    status: 'Proposed',
    ...(options.selectionType === undefined ? {} : { selectionType: options.selectionType }),
  }
}

/**
 * Build the deterministic suggestion tree shown to the engineer.
 *
 * This is intentionally template-driven rather than model-driven: the same
 * requirement always produces the same backbone, so later edits produce a
 * reviewable diff instead of an opaque regeneration.
 */
export function createDesignTree(
  input: DesignProposal | Record<string, unknown>,
  options: DesignTreeOptions = {},
): DesignTree {
  const proposal = filterProposal(input as Record<string, unknown>)
  const nextId = makeIdFactory(options)
  const id = (): string => `dc_${nextId()}`
  const edgeId = (): string => `de_${nextId()}`
  const name = proposal.name ?? '产品功能'

  const root = card(id(), null, 'function', `功能：${name}`, 0, {
    summary: proposal.form ?? proposal.environment,
    contract: { requirement: { ...proposal } },
  })

  const power = card(id(), root.id, 'function', '供电与能源', 0, {
    summary: proposal.power,
  })
  const powerIn = card(id(), power.id, 'function', '电源输入', 0, {
    summary: proposal.power,
    ports: [{ id: 'power-out', kind: 'power', direction: 'out', label: '原始电源' }],
    selectionType: 'power.input',
  })
  const battery = card(id(), power.id, 'function', '电池与保护', 1, {
    ports: [{ id: 'power-out', kind: 'power', direction: 'out', label: '电池输出' }],
    selectionType: 'power.protection',
  })
  const distribution = card(id(), power.id, 'electrical', '电源分配', 2, {
    selectionType: 'power.distribution',
    ports: [
      { id: 'power-in', kind: 'power', direction: 'in', label: '输入' },
      { id: '5v-out', kind: 'power', direction: 'out', label: '5V' },
      { id: '3v3-out', kind: 'power', direction: 'out', label: '3.3V' },
    ],
  })

  const control = card(id(), root.id, 'function', '主控与感知', 1)
  const mcu = card(id(), control.id, 'function', '主控单元', 0, {
    selectionType: 'compute.mcu',
    ports: [
      { id: 'power-in', kind: 'power', direction: 'in' },
      { id: 'i2c', kind: 'data', direction: 'bidir', label: 'I2C' },
      { id: 'uart', kind: 'data', direction: 'bidir', label: 'UART' },
      { id: 'gpio', kind: 'data', direction: 'bidir', label: 'GPIO' },
    ],
  })
  const sensors = card(id(), control.id, 'function', '传感器采集', 1, {
    selectionType: 'sense.temperature',
    ports: [
      { id: 'power-in', kind: 'power', direction: 'in' },
      { id: 'i2c', kind: 'data', direction: 'bidir', label: 'I2C' },
    ],
  })

  const interaction = card(id(), root.id, 'function', '人机交互', 2, {
    summary: proposal.interfaces,
  })
  const display = card(id(), interaction.id, 'function', '显示与输入', 0, {
    selectionType: 'interface.display',
    ports: [
      { id: 'power-in', kind: 'power', direction: 'in' },
      { id: 'i2c', kind: 'data', direction: 'bidir', label: 'I2C' },
    ],
  })
  const comm = card(id(), interaction.id, 'interface', '通信接口', 1, {
    summary: proposal.interfaces,
    selectionType: 'interface.usb',
    ports: [
      { id: 'power-in', kind: 'power', direction: 'in' },
      { id: 'uart', kind: 'data', direction: 'bidir', label: 'UART' },
    ],
  })

  const structure = card(id(), root.id, 'function', '结构与装配', 3, {
    summary: proposal.form,
  })
  const enclosure = card(id(), structure.id, 'mechanical', '外壳', 0, {
    ports: [{ id: 'mech', kind: 'mechanical', direction: 'bidir', label: '安装面' }],
    selectionType: 'mechanical.enclosure',
  })
  const assembly = card(id(), structure.id, 'mechanical', '装配与固定', 1, {
    ports: [{ id: 'mech', kind: 'mechanical', direction: 'bidir', label: '安装面' }],
    selectionType: 'mechanical.mount',
  })

  const firmware = card(id(), root.id, 'function', '固件与逻辑', 4)
  const architecture = card(id(), firmware.id, 'code', '固件架构', 0, {
    selectionType: 'firmware.application',
  })
  const testing = card(id(), firmware.id, 'test', '调试与测试', 1, {
    contract: { evidence: ['build', 'unit-test', 'bench-test'] },
  })

  const edges: DesignTreeEdge[] = [
    {
      id: edgeId(),
      from: distribution.id,
      to: mcu.id,
      kind: 'provides',
      fromPort: '5v-out',
      toPort: 'power-in',
      label: '5V',
    },
    {
      id: edgeId(),
      from: distribution.id,
      to: sensors.id,
      kind: 'provides',
      fromPort: '3v3-out',
      toPort: 'power-in',
      label: '3.3V',
    },
    {
      id: edgeId(),
      from: distribution.id,
      to: display.id,
      kind: 'provides',
      fromPort: '3v3-out',
      toPort: 'power-in',
      label: '3.3V',
    },
    {
      id: edgeId(),
      from: distribution.id,
      to: comm.id,
      kind: 'provides',
      fromPort: '3v3-out',
      toPort: 'power-in',
      label: '3.3V',
    },
    {
      id: edgeId(),
      from: sensors.id,
      to: mcu.id,
      kind: 'interface',
      fromPort: 'i2c',
      toPort: 'i2c',
      label: 'I2C',
    },
    {
      id: edgeId(),
      from: display.id,
      to: mcu.id,
      kind: 'interface',
      fromPort: 'i2c',
      toPort: 'i2c',
      label: 'I2C',
    },
    {
      id: edgeId(),
      from: comm.id,
      to: mcu.id,
      kind: 'interface',
      fromPort: 'uart',
      toPort: 'uart',
      label: 'UART',
    },
    {
      id: edgeId(),
      from: enclosure.id,
      to: assembly.id,
      kind: 'mechanical',
      fromPort: 'mech',
      toPort: 'mech',
      label: '安装',
    },
    { id: edgeId(), from: testing.id, to: mcu.id, kind: 'depends', label: '验证主控' },
    {
      id: edgeId(),
      from: testing.id,
      to: distribution.id,
      kind: 'depends',
      label: '验证供电',
    },
  ]

  return {
    rootId: root.id,
    cards: [
      root,
      power,
      powerIn,
      battery,
      distribution,
      control,
      mcu,
      sensors,
      interaction,
      display,
      comm,
      structure,
      enclosure,
      assembly,
      firmware,
      architecture,
      testing,
    ],
    edges,
    ...(Object.keys(proposal).length === 0 ? {} : { source: proposal }),
  }
}

const CARD_STATUS_TRANSITIONS: Record<DesignCardStatus, readonly DesignCardStatus[]> = {
  Proposed: ['Accepted', 'Rejected'],
  Accepted: ['Proposed', 'Reopened'],
  Rejected: ['Proposed'],
  Ready: ['Proposed'],
  InDesign: ['Proposed'],
  Designed: ['Proposed'],
  Verified: ['Proposed'],
  Frozen: ['Proposed'],
  Blocked: ['Proposed'],
  Reopened: ['Proposed'],
}

function cloneTree(tree: DesignTree): DesignTree {
  return structuredClone(tree)
}

function requireCard(tree: DesignTree, cardId: string): DesignCard {
  const card = tree.cards.find((entry) => entry.id === cardId)
  if (card === undefined) throw new Error(`unknown card ${cardId}`)
  return card
}

function isDescendant(tree: DesignTree, candidateId: string, ancestorId: string): boolean {
  let current: string | null = candidateId
  const seen = new Set<string>()
  while (current !== null && !seen.has(current)) {
    if (current === ancestorId) return true
    seen.add(current)
    current = tree.cards.find((card) => card.id === current)?.parentId ?? null
  }
  return false
}

/** Re-parent or reorder one card; the root is immutable. */
export function moveCard(
  tree: DesignTree,
  cardId: string,
  parentId: string,
  index?: number,
): DesignTree {
  const card = requireCard(tree, cardId)
  if (card.id === tree.rootId) throw new Error('the root card cannot be moved')
  requireCard(tree, parentId)
  if (parentId === cardId) throw new Error('a card cannot become its own parent')
  if (isDescendant(tree, parentId, cardId)) {
    throw new Error('a card cannot move under one of its descendants')
  }

  const next = cloneTree(tree)
  const moving = requireCard(next, cardId)
  const previousParent = moving.parentId
  moving.parentId = parentId

  const renumber = (ownerId: string | null): void => {
    const siblings = next.cards
      .filter((entry) => entry.parentId === ownerId && entry.id !== cardId)
      .sort((left, right) => left.order - right.order)
    siblings.forEach((entry, position) => {
      entry.order = position
    })
    return
  }

  const targetSiblings = next.cards
    .filter((entry) => entry.parentId === parentId && entry.id !== cardId)
    .sort((left, right) => left.order - right.order)
  const position = Math.max(0, Math.min(index ?? targetSiblings.length, targetSiblings.length))
  targetSiblings.splice(position, 0, moving)
  targetSiblings.forEach((entry, order) => {
    entry.order = order
  })
  if (previousParent !== parentId) renumber(previousParent)
  return next
}

export interface DesignConnectionInput {
  from: string
  to: string
  kind: DesignEdgeKind
  fromPort?: string
  toPort?: string
  label?: string
}

const EDGE_PORT_KIND: Partial<Record<DesignEdgeKind, DesignPortKind>> = {
  provides: 'power',
  interface: 'data',
  mechanical: 'mechanical',
}

/** Add a typed connection after checking endpoints, ports and direction. */
export function connectCards(
  tree: DesignTree,
  input: DesignConnectionInput,
): DesignTree {
  const from = requireCard(tree, input.from)
  const to = requireCard(tree, input.to)
  if (from.id === to.id) throw new Error('a card cannot connect to itself')
  if (!isDesignEdgeKind(input.kind)) throw new Error(`unknown edge kind ${String(input.kind)}`)

  const expectedKind = EDGE_PORT_KIND[input.kind]
  const fromPort =
    input.fromPort === undefined
      ? undefined
      : from.ports.find((port) => port.id === input.fromPort)
  const toPort =
    input.toPort === undefined ? undefined : to.ports.find((port) => port.id === input.toPort)
  if (input.fromPort !== undefined && fromPort === undefined) {
    throw new Error(`card ${from.id} has no port ${input.fromPort}`)
  }
  if (input.toPort !== undefined && toPort === undefined) {
    throw new Error(`card ${to.id} has no port ${input.toPort}`)
  }
  if (expectedKind !== undefined) {
    if (fromPort !== undefined && fromPort.kind !== expectedKind) {
      throw new Error(`${input.kind} requires a ${expectedKind} port on the source card`)
    }
    if (toPort !== undefined && toPort.kind !== expectedKind) {
      throw new Error(`${input.kind} requires a ${expectedKind} port on the target card`)
    }
  }
  if (input.kind === 'provides' || input.kind === 'interface') {
    if (fromPort?.direction === 'in') throw new Error('the source port must not be an input')
    if (toPort?.direction === 'out') throw new Error('the target port must not be an output')
  }
  const duplicate = tree.edges.some(
    (edge) =>
      edge.from === input.from &&
      edge.to === input.to &&
      edge.kind === input.kind &&
      edge.fromPort === input.fromPort &&
      edge.toPort === input.toPort,
  )
  if (duplicate) throw new Error('an identical connection already exists')

  const next = cloneTree(tree)
  next.edges.push({
    id: `de_${randomUUID()}`,
    from: input.from,
    to: input.to,
    kind: input.kind,
    ...(input.fromPort === undefined ? {} : { fromPort: input.fromPort }),
    ...(input.toPort === undefined ? {} : { toPort: input.toPort }),
    ...(input.label === undefined ? {} : { label: input.label }),
  })
  return next
}

/** Remove one connection; an unknown id is a no-op. */
export function disconnectEdge(tree: DesignTree, edgeId: string): DesignTree {
  if (!tree.edges.some((edge) => edge.id === edgeId)) return tree
  const next = cloneTree(tree)
  next.edges = next.edges.filter((edge) => edge.id !== edgeId)
  return next
}

/** Move a card through its explicit status transitions. */
export function setCardStatus(
  tree: DesignTree,
  cardId: string,
  status: DesignCardStatus,
): DesignTree {
  const card = requireCard(tree, cardId)
  if (!isDesignCardStatus(status)) throw new Error(`unknown card status ${String(status)}`)
  if (card.status === status) return tree
  if (!CARD_STATUS_TRANSITIONS[card.status].includes(status)) {
    throw new Error(`cannot move card ${cardId} from ${card.status} to ${status}`)
  }
  const next = cloneTree(tree)
  requireCard(next, cardId).status = status
  return next
}

export interface CardReadiness {
  ready: boolean
  blockers: string[]
}

const SETTLED_STATUSES: readonly DesignCardStatus[] = ['Accepted', 'Verified', 'Frozen']

/** Deterministic readiness: parent and every incoming dependency must settle. */
export function cardReadiness(tree: DesignTree, cardId: string): CardReadiness {
  const card = tree.cards.find((entry) => entry.id === cardId)
  if (card === undefined) return { ready: false, blockers: [`unknown card ${cardId}`] }
  const blockers: string[] = []
  if (card.status === 'Rejected') blockers.push('卡片已拒绝')
  if (card.parentId !== null) {
    const parent = tree.cards.find((entry) => entry.id === card.parentId)
    if (parent !== undefined && !SETTLED_STATUSES.includes(parent.status)) {
      blockers.push(`等待父卡片「${parent.title}」接受`)
    }
  }
  for (const edge of tree.edges) {
    if (edge.to !== cardId) continue
    const source = tree.cards.find((entry) => entry.id === edge.from)
    if (source !== undefined && !SETTLED_STATUSES.includes(source.status)) {
      blockers.push(`等待依赖「${source.title}」接受`)
    }
  }
  return { ready: blockers.length === 0, blockers }
}

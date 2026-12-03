/**
 * Selection types and bound-component contracts for the design tree.
 *
 * Like Ansys Engineering Data, a selection type declares what a functional
 * card needs from a candidate: attributes, ports, downstream checks and BOM
 * columns. Types are dotted and hierarchical, so a card may use a general
 * type (`sense.temperature`) and still match candidates declared with a more
 * specific one (`sense.temperature.i2c`).
 */

import type { DesignCardKind, DesignCardPort } from './design-tree.js'
import type { JsonValue } from './canvas.js'

export const SELECTION_SOURCES = [
  'mimir',
  'contract-bom',
  'manual',
  'lcsc',
  'forum',
] as const
export type SelectionSource = (typeof SELECTION_SOURCES)[number]

export interface SelectionOffer {
  supplier: string
  sku?: string
  stock?: number
  moq?: number
  leadTimeDays?: number
  unitPrice?: number
  currency?: string
  url?: string
  retrievedAt?: string
}

export interface SelectionEvidence {
  kind: 'datasheet' | 'distributor' | 'forum' | 'manual'
  url?: string
  retrievedAt?: string
  license?: string
  note?: string
}

/** The one primary component bound to a functional card. */
export interface DesignSelection {
  candidateId: string
  mpn: string
  manufacturer: string
  selectionType: string
  source: SelectionSource
  quantity: number
  locked: boolean
  rationale?: string
  offers: SelectionOffer[]
  evidence: SelectionEvidence[]
  /** Candidate attribute snapshot captured at bind time for constraint checks. */
  attributes?: Record<string, JsonValue>
  /** Candidate port snapshot captured at bind time. */
  ports?: DesignCardPort[]
  boundAt: string
}

/** One generic, engineer-authored hard constraint on a candidate attribute. */
export interface SelectionConstraint {
  attribute: string
  min?: number
  max?: number
  equals?: string | number | boolean
  /** Case-insensitive substring match for string attributes (e.g. interfaces). */
  includes?: string
}

export interface CandidateEligibility {
  eligible: boolean
  missingAttributes: string[]
  missingPorts: string[]
  unmetConstraints: { attribute: string; reason: string }[]
}

/** An alternate part kept beside the primary selection. */
export interface DesignAlternate {
  candidateId: string
  mpn: string
  manufacturer: string
  selectionType: string
  source: SelectionSource
  reason?: string
  addedAt: string
}

export interface SelectionTypeSpec {
  id: string
  label: string
  category: string
  parentId?: string
  appliesTo: DesignCardKind[]
  requiredAttributes: string[]
  ports: DesignCardPort[]
  checks: { executor: 'thor' | 'magni'; check: string }[]
  bomColumns: string[]
}

const BOM_COLUMNS = [
  'MPN',
  'Manufacturer',
  'Quantity',
  'Supplier',
  'UnitPrice',
  'Currency',
  'LeadTimeDays',
  'Stock',
]

function spec(
  id: string,
  label: string,
  category: string,
  appliesTo: DesignCardKind[],
  requiredAttributes: string[],
  ports: DesignCardPort[],
  checks: { executor: 'thor' | 'magni'; check: string }[],
  parentId?: string,
): SelectionTypeSpec {
  return {
    id,
    label,
    category,
    ...(parentId === undefined ? {} : { parentId }),
    appliesTo,
    requiredAttributes,
    ports,
    checks,
    bomColumns: BOM_COLUMNS,
  }
}

const powerIn: DesignCardPort = {
  id: 'power-in',
  kind: 'power',
  direction: 'in',
  label: '输入',
}
const powerOut: DesignCardPort = {
  id: 'power-out',
  kind: 'power',
  direction: 'out',
  label: '输出',
}
const i2c: DesignCardPort = {
  id: 'i2c',
  kind: 'data',
  direction: 'bidir',
  label: 'I2C',
}
const uart: DesignCardPort = {
  id: 'uart',
  kind: 'data',
  direction: 'bidir',
  label: 'UART',
}

/** Built-in selection types; future user-defined types extend this registry. */
export const SELECTION_TYPES: readonly SelectionTypeSpec[] = [
  spec('power.input', '电源输入', 'power', ['function', 'interface'], ['voltageMax', 'currentMax'], [powerOut], [
    { executor: 'thor', check: 'erc' },
    { executor: 'thor', check: 'drc' },
  ]),
  spec('power.protection', '电池与保护', 'power', ['function', 'electrical'], ['voltageMax', 'chargeCurrentMax'], [powerIn, powerOut], [
    { executor: 'thor', check: 'erc' },
    { executor: 'thor', check: 'drc' },
  ]),
  spec('power.regulation', '电源稳压', 'power', ['function', 'electrical'], ['voltageOut', 'currentMax'], [powerIn, powerOut], [
    { executor: 'thor', check: 'erc' },
    { executor: 'thor', check: 'drc' },
    { executor: 'magni', check: 'thermal' },
  ]),
  spec('power.distribution', '电源分配', 'power', ['electrical'], ['voltageOut', 'currentMax'], [powerIn, powerOut], [
    { executor: 'thor', check: 'erc' },
    { executor: 'thor', check: 'drc' },
    { executor: 'magni', check: 'thermal' },
  ]),
  spec('compute.mcu', '主控 MCU', 'compute', ['function'], ['voltageMin', 'voltageMax', 'interfaces'], [powerIn, i2c, uart], [
    { executor: 'thor', check: 'erc' },
    { executor: 'thor', check: 'drc' },
  ]),
  spec('compute.soc', '主控 SoC', 'compute', ['function'], ['voltageMin', 'voltageMax', 'interfaces'], [powerIn, i2c, uart], [
    { executor: 'thor', check: 'erc' },
    { executor: 'thor', check: 'drc' },
  ]),
  spec('sense.environment', '环境感知', 'sense', ['function'], ['voltageMin', 'voltageMax', 'interfaces'], [powerIn, i2c], [
    { executor: 'thor', check: 'erc' },
  ]),
  spec('sense.temperature', '温度感知', 'sense', ['function'], ['voltageMin', 'voltageMax', 'interfaces'], [powerIn, i2c], [
    { executor: 'thor', check: 'erc' },
  ], 'sense.environment'),
  spec('sense.temperature.i2c', 'I2C 温度感知', 'sense', ['function'], ['voltageMin', 'voltageMax', 'interfaces'], [powerIn, i2c], [
    { executor: 'thor', check: 'erc' },
  ], 'sense.temperature'),
  spec('sense.humidity', '湿度感知', 'sense', ['function'], ['voltageMin', 'voltageMax', 'interfaces'], [powerIn, i2c], [
    { executor: 'thor', check: 'erc' },
  ], 'sense.environment'),
  spec('sense.imu', '姿态感知', 'sense', ['function'], ['voltageMin', 'voltageMax', 'interfaces'], [powerIn, i2c], [
    { executor: 'thor', check: 'erc' },
  ], 'sense.environment'),
  spec('interface.usb', 'USB 接口', 'interface', ['interface'], ['interfaces'], [powerIn, { id: 'usb', kind: 'data', direction: 'bidir', label: 'USB' }], [
    { executor: 'thor', check: 'drc' },
  ]),
  spec('interface.uart', 'UART 接口', 'interface', ['interface'], ['interfaces'], [powerIn, uart], [
    { executor: 'thor', check: 'erc' },
  ]),
  spec('interface.i2c', 'I2C 接口', 'interface', ['interface'], ['interfaces'], [powerIn, i2c], [
    { executor: 'thor', check: 'erc' },
  ]),
  spec('interface.display', '显示与输入', 'interface', ['function'], ['interfaces', 'voltageMin', 'voltageMax'], [powerIn, i2c], [
    { executor: 'thor', check: 'erc' },
    { executor: 'magni', check: 'geometry' },
  ]),
  spec('mechanical.enclosure', '外壳', 'mechanical', ['mechanical'], ['dimensions', 'material'], [
    { id: 'mech', kind: 'mechanical', direction: 'bidir', label: '安装面' },
  ], [{ executor: 'magni', check: 'geometry' }]),
  spec('mechanical.mount', '装配与固定', 'mechanical', ['mechanical'], ['dimensions', 'material'], [
    { id: 'mech', kind: 'mechanical', direction: 'bidir', label: '安装面' },
  ], [{ executor: 'magni', check: 'geometry' }]),
  spec('mechanical.fastener', '紧固件', 'mechanical', ['mechanical'], ['thread', 'length'], [], [
    { executor: 'magni', check: 'geometry' },
  ]),
  spec('firmware.application', '应用固件', 'firmware', ['code'], ['language', 'target'], [], []),
  spec('firmware.driver', '驱动固件', 'firmware', ['code'], ['language', 'target', 'interfaces'], [], []),
]

const BY_ID = new Map(SELECTION_TYPES.map((entry) => [entry.id, entry]))

export function selectionTypeSpec(id: string): SelectionTypeSpec | undefined {
  return BY_ID.get(id)
}

export function isKnownSelectionType(id: unknown): id is string {
  return typeof id === 'string' && BY_ID.has(id)
}

function normalizeType(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '.')
    .replace(/\.+/g, '.')
    .replace(/^\.|\.$/g, '')
}

/** True when two dotted selection types are equal or one extends the other. */
export function selectionTypeCompatible(left: string, right: string): boolean {
  const a = normalizeType(left)
  const b = normalizeType(right)
  if (a === '' || b === '') return false
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`)
}

/** Ancestors from the root category down to the type's parent. */
export function selectionTypeLineage(id: string): string[] {
  const parts = normalizeType(id).split('.').filter((part) => part !== '')
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('.'))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOffer(value: unknown): value is SelectionOffer {
  if (!isRecord(value)) return false
  return (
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

function isPortShape(value: unknown): value is DesignCardPort {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.trim() !== '' &&
    (value.kind === 'power' || value.kind === 'data' || value.kind === 'mechanical') &&
    (value.direction === 'in' || value.direction === 'out' || value.direction === 'bidir') &&
    (value.label === undefined || typeof value.label === 'string')
  )
}

function isAttributeRecord(value: unknown): value is Record<string, JsonValue> {
  if (!isRecord(value)) return false
  return Object.values(value).every(
    (entry) =>
      entry === null ||
      typeof entry === 'string' ||
      typeof entry === 'number' ||
      typeof entry === 'boolean',
  )
}

function isEvidence(value: unknown): value is SelectionEvidence {
  if (!isRecord(value)) return false
  return (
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

export function isDesignSelection(value: unknown): value is DesignSelection {
  if (!isRecord(value)) return false
  return (
    typeof value.candidateId === 'string' &&
    typeof value.mpn === 'string' &&
    value.mpn.trim().length > 0 &&
    typeof value.manufacturer === 'string' &&
    typeof value.selectionType === 'string' &&
    (SELECTION_SOURCES as readonly string[]).includes(String(value.source)) &&
    typeof value.quantity === 'number' &&
    Number.isFinite(value.quantity) &&
    value.quantity > 0 &&
    typeof value.locked === 'boolean' &&
    (value.rationale === undefined || typeof value.rationale === 'string') &&
    Array.isArray(value.offers) &&
    value.offers.every(isOffer) &&
    Array.isArray(value.evidence) &&
    value.evidence.every(isEvidence) &&
    (value.attributes === undefined || isAttributeRecord(value.attributes)) &&
    (value.ports === undefined ||
      (Array.isArray(value.ports) && value.ports.every(isPortShape))) &&
    typeof value.boundAt === 'string'
  )
}

export function isDesignAlternate(value: unknown): value is DesignAlternate {
  if (!isRecord(value)) return false
  return (
    typeof value.candidateId === 'string' &&
    typeof value.mpn === 'string' &&
    value.mpn.trim().length > 0 &&
    typeof value.manufacturer === 'string' &&
    typeof value.selectionType === 'string' &&
    (SELECTION_SOURCES as readonly string[]).includes(String(value.source)) &&
    (value.reason === undefined || typeof value.reason === 'string') &&
    typeof value.addedAt === 'string'
  )
}

function attributeValuePresent(value: JsonValue | undefined): boolean {
  return (
    value !== undefined &&
    value !== null &&
    !(typeof value === 'string' && value.trim() === '')
  )
}

/** Parse engineer-authored constraints from a card contract value. */
export function readSelectionConstraints(value: unknown): SelectionConstraint[] {
  if (!Array.isArray(value)) return []
  const constraints: SelectionConstraint[] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.attribute !== 'string') continue
    const attribute = entry.attribute.trim()
    if (attribute === '') continue
    const constraint: SelectionConstraint = { attribute }
    if (typeof entry.min === 'number' && Number.isFinite(entry.min)) constraint.min = entry.min
    if (typeof entry.max === 'number' && Number.isFinite(entry.max)) constraint.max = entry.max
    if (
      typeof entry.equals === 'string' ||
      typeof entry.equals === 'number' ||
      typeof entry.equals === 'boolean'
    ) {
      constraint.equals = entry.equals
    }
    if (typeof entry.includes === 'string' && entry.includes.trim() !== '') {
      constraint.includes = entry.includes.trim()
    }
    if (
      constraint.min === undefined &&
      constraint.max === undefined &&
      constraint.equals === undefined &&
      constraint.includes === undefined
    ) {
      continue
    }
    constraints.push(constraint)
  }
  return constraints
}

/**
 * Deterministic hard-constraint evaluation for one candidate: the selection
 * type's required attributes and ports, plus the card's authored constraints.
 */
export function evaluateSelectionEligibility(
  spec: SelectionTypeSpec | undefined,
  attributes: Record<string, JsonValue>,
  ports: readonly DesignCardPort[],
  constraints: readonly SelectionConstraint[],
): CandidateEligibility {
  const missingAttributes =
    spec === undefined
      ? []
      : spec.requiredAttributes.filter((attribute) => !attributeValuePresent(attributes[attribute]))
  const missingPorts =
    spec === undefined
      ? []
      : spec.ports
          .filter((port) => !ports.some((entry) => entry.id === port.id))
          .map((port) => port.id)
  const unmetConstraints: { attribute: string; reason: string }[] = []
  for (const constraint of constraints) {
    const value = attributes[constraint.attribute]
    if (value === undefined || value === null) {
      unmetConstraints.push({ attribute: constraint.attribute, reason: '缺少属性值' })
      continue
    }
    if (constraint.min !== undefined || constraint.max !== undefined) {
      if (typeof value !== 'number') {
        unmetConstraints.push({ attribute: constraint.attribute, reason: '不是数值' })
        continue
      }
      if (constraint.min !== undefined && value < constraint.min) {
        unmetConstraints.push({
          attribute: constraint.attribute,
          reason: `低于最小值 ${constraint.min}`,
        })
      }
      if (constraint.max !== undefined && value > constraint.max) {
        unmetConstraints.push({
          attribute: constraint.attribute,
          reason: `高于最大值 ${constraint.max}`,
        })
      }
    }
    if (
      constraint.equals !== undefined &&
      String(value).toLowerCase() !== String(constraint.equals).toLowerCase()
    ) {
      unmetConstraints.push({
        attribute: constraint.attribute,
        reason: `不等于 ${String(constraint.equals)}`,
      })
    }
    if (
      constraint.includes !== undefined &&
      (typeof value !== 'string' ||
        !value.toLowerCase().includes(constraint.includes.toLowerCase()))
    ) {
      unmetConstraints.push({
        attribute: constraint.attribute,
        reason: `不包含「${constraint.includes}」`,
      })
    }
  }
  return {
    eligible:
      missingAttributes.length === 0 &&
      missingPorts.length === 0 &&
      unmetConstraints.length === 0,
    missingAttributes,
    missingPorts,
    unmetConstraints,
  }
}

/** Build a locked selection from a candidate-shaped payload. */
export function selectionFromCandidate(
  candidate: {
    id: string
    mpn: string
    manufacturer: string
    selectionTypes?: string[]
    source?: string
    attributes?: Record<string, JsonValue>
    ports?: DesignCardPort[]
    offers?: SelectionOffer[]
    evidence?: SelectionEvidence[]
  },
  selectionType: string,
  quantity: number,
  boundAt: string,
  rationale?: string,
): DesignSelection {
  return {
    candidateId: candidate.id,
    mpn: candidate.mpn,
    manufacturer: candidate.manufacturer,
    selectionType,
    source: (SELECTION_SOURCES as readonly string[]).includes(candidate.source ?? '')
      ? (candidate.source as SelectionSource)
      : 'manual',
    quantity,
    locked: true,
    ...(rationale === undefined ? {} : { rationale }),
    offers: Array.isArray(candidate.offers) ? candidate.offers : [],
    evidence: Array.isArray(candidate.evidence) ? candidate.evidence : [],
    ...(candidate.attributes === undefined ? {} : { attributes: { ...candidate.attributes } }),
    ...(candidate.ports === undefined ? {} : { ports: candidate.ports.map((port) => ({ ...port })) }),
    boundAt,
  }
}

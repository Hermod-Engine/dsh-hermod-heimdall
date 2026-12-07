/**
 * Deterministic BOM rollup and procurement completeness checks.
 *
 * Rows are keyed by MPN + manufacturer across all cards, so a part reused by
 * several functions appears once with the summed quantity. Locked contract BOM
 * rows that are not bound to a card still appear (with no card references) so
 * the rollup never hides committed purchases.
 */

import type { JsonValue } from './canvas.js'
import type { DesignTree } from './design-tree.js'
import {
  evaluateSelectionEligibility,
  readSelectionConstraints,
  selectionTypeSpec,
  type SelectionOffer,
} from './selection.js'

export interface BomConstraintIssue {
  cardId: string
  cardTitle: string
  reasons: string[]
}

/** A fallback part registered next to one card's primary selection. */
export interface BomAlternate {
  mpn: string
  manufacturer: string
  cardId: string
  cardTitle: string
  source: string
}

export interface BomRow {
  key: string
  mpn: string
  manufacturer: string
  quantity: number
  cardIds: string[]
  cardTitles: string[]
  sources: string[]
  offers: SelectionOffer[]
  locked: boolean
  risks: string[]
  /** Alternate parts kept beside the primary selection for procurement. */
  alternates: BomAlternate[]
  /** Bound selections that no longer satisfy their card constraints. */
  constraintIssues: BomConstraintIssue[]
}

export interface BomMissingSelection {
  cardId: string
  title: string
  selectionType: string
}

export interface BomCostTotal {
  currency: string
  amount: number
}

export interface BomAggregate {
  rows: BomRow[]
  totals: {
    rowCount: number
    quantity: number
    missingSelections: number
    riskRows: number
    cost: BomCostTotal[]
  }
  missing: BomMissingSelection[]
}

export interface BomIssue {
  code: string
  message: string
  cardId?: string
  mpn?: string
}

export interface BomCompleteness {
  passed: boolean
  errors: BomIssue[]
  warnings: BomIssue[]
  aggregate: BomAggregate
}

export interface BomExport {
  filename: string
  rowCount: number
  bytes: number
  csv: string
}

interface ContractRow {
  mpn?: unknown
  manufacturer?: unknown
  quantity?: unknown
  supplier?: unknown
  unitPrice?: unknown
  currency?: unknown
  leadTimeDays?: unknown
  stock?: unknown
  moq?: unknown
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function contractRows(contract: Record<string, JsonValue>): ContractRow[] {
  const rows: ContractRow[] = []
  for (const field of ['bom', 'sourcingBom'] as const) {
    const value = contract[field]
    if (!Array.isArray(value)) continue
    for (const entry of value) {
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        rows.push(entry as ContractRow)
      }
    }
  }
  return rows
}

function riskFor(row: Omit<BomRow, 'risks'>): string[] {
  const risks: string[] = []
  const offer = row.offers[0]
  if (offer === undefined) {
    risks.push('NO_OFFER')
    return risks
  }
  if (offer.stock !== undefined && offer.stock < row.quantity) risks.push('INSUFFICIENT_STOCK')
  if (offer.moq !== undefined && offer.moq > row.quantity) risks.push('BELOW_MOQ')
  if (offer.leadTimeDays !== undefined && offer.leadTimeDays > 30) risks.push('LONG_LEAD_TIME')
  return risks
}

function offerFromContract(row: ContractRow): SelectionOffer | undefined {
  const supplier = asString(row.supplier)
  if (supplier === undefined) return undefined
  return {
    supplier,
    ...(asNumber(row.stock) === undefined ? {} : { stock: asNumber(row.stock) }),
    ...(asNumber(row.moq) === undefined ? {} : { moq: asNumber(row.moq) }),
    ...(asNumber(row.leadTimeDays) === undefined
      ? {}
      : { leadTimeDays: asNumber(row.leadTimeDays) }),
    ...(asNumber(row.unitPrice) === undefined
      ? {}
      : { unitPrice: asNumber(row.unitPrice) }),
    ...(asString(row.currency) === undefined ? {} : { currency: asString(row.currency) }),
  }
}

function fingerprint(mpn: string, manufacturer: string): string {
  return `${mpn.toLowerCase()}\u0000${manufacturer.toLowerCase()}`
}

function mergeOffer(row: BomRow, offer: SelectionOffer): void {
  if (row.offers.some((entry) => entry.supplier === offer.supplier)) return
  row.offers.push(offer)
}

/** Aggregate selected parts and locked contract BOM rows into one BOM. */
export function aggregateBom(
  tree: DesignTree,
  contract: Record<string, JsonValue>,
): BomAggregate {
  const rows = new Map<string, BomRow>()
  const missing: BomMissingSelection[] = []

  for (const card of tree.cards) {
    if (card.selectionType === undefined) continue
    if (card.selection === undefined) {
      if (card.status !== 'Rejected') {
        missing.push({
          cardId: card.id,
          title: card.title,
          selectionType: card.selectionType,
        })
      }
      continue
    }
    const selection = card.selection
    const key = fingerprint(selection.mpn, selection.manufacturer)
    let row = rows.get(key)
    if (row === undefined) {
      row = {
        key,
        mpn: selection.mpn,
        manufacturer: selection.manufacturer,
        quantity: 0,
        cardIds: [],
        cardTitles: [],
        sources: [],
        offers: [],
        locked: selection.locked,
        risks: [],
        alternates: [],
        constraintIssues: [],
      }
      rows.set(key, row)
    }
    row.quantity += selection.quantity
    row.cardIds.push(card.id)
    row.cardTitles.push(card.title)
    if (!row.sources.includes(selection.source)) row.sources.push(selection.source)
    row.locked = row.locked && selection.locked
    for (const offer of selection.offers) mergeOffer(row, offer)
    for (const alternate of card.alternates ?? []) {
      if (
        row.alternates.some(
          (entry) =>
            entry.mpn.toLowerCase() === alternate.mpn.toLowerCase() &&
            entry.manufacturer.toLowerCase() === alternate.manufacturer.toLowerCase(),
        )
      ) {
        continue
      }
      row.alternates.push({
        mpn: alternate.mpn,
        manufacturer: alternate.manufacturer,
        cardId: card.id,
        cardTitle: card.title,
        source: alternate.source,
      })
    }
    // Selections bound before M17-B have no attribute snapshot; those stay
    // unchecked rather than being flagged as violations on every BOM read.
    if (selection.attributes !== undefined) {
      const eligibility = evaluateSelectionEligibility(
        selectionTypeSpec(selection.selectionType),
        selection.attributes,
        selection.ports ?? [],
        readSelectionConstraints(card.contract.selectionConstraints),
      )
      if (!eligibility.eligible) {
        row.constraintIssues.push({
          cardId: card.id,
          cardTitle: card.title,
          reasons: [
            ...eligibility.missingAttributes.map((attribute) => `缺少属性 ${attribute}`),
            ...eligibility.missingPorts.map((port) => `缺少端口 ${port}`),
            ...eligibility.unmetConstraints.map(
              (entry) => `${entry.attribute} ${entry.reason}`,
            ),
          ],
        })
      }
    }
  }

  for (const entry of contractRows(contract)) {
    const mpn = asString(entry.mpn)
    if (mpn === undefined) continue
    const manufacturer = asString(entry.manufacturer) ?? '未知厂商'
    const key = fingerprint(mpn, manufacturer)
    const quantity = Math.max(1, asNumber(entry.quantity) ?? 1)
    const existing = rows.get(key)
    if (existing !== undefined) {
      if (!existing.sources.includes('contract-bom')) existing.sources.push('contract-bom')
      const offer = offerFromContract(entry)
      if (offer !== undefined) mergeOffer(existing, offer)
      continue
    }
    const row: BomRow = {
      key,
      mpn,
      manufacturer,
      quantity,
      cardIds: [],
      cardTitles: [],
      sources: ['contract-bom'],
      offers: [],
      locked: true,
      risks: [],
      alternates: [],
      constraintIssues: [],
    }
    const offer = offerFromContract(entry)
    if (offer !== undefined) row.offers.push(offer)
    rows.set(key, row)
  }

  const result: BomRow[] = [...rows.values()].map((row) => ({
    ...row,
    risks: [
      ...riskFor(row),
      ...(row.constraintIssues.length > 0 ? ['CONSTRAINT_VIOLATION'] : []),
    ],
  }))
  result.sort((left, right) => left.mpn.localeCompare(right.mpn))

  const costByCurrency = new Map<string, number>()
  for (const row of result) {
    const offer = row.offers[0]
    if (offer?.unitPrice === undefined) continue
    const currency = offer.currency ?? 'CNY'
    costByCurrency.set(
      currency,
      (costByCurrency.get(currency) ?? 0) + offer.unitPrice * row.quantity,
    )
  }

  return {
    rows: result,
    totals: {
      rowCount: result.length,
      quantity: result.reduce((sum, row) => sum + row.quantity, 0),
      missingSelections: missing.length,
      riskRows: result.filter((row) => row.risks.length > 0).length,
      cost: [...costByCurrency.entries()].map(([currency, amount]) => ({
        currency,
        amount: Math.round(amount * 100) / 100,
      })),
    },
    missing,
  }
}

/** Deterministic procurement gate over one BOM rollup. */
export function bomCompleteness(aggregate: BomAggregate): BomCompleteness {
  const errors: BomIssue[] = []
  const warnings: BomIssue[] = []
  for (const missing of aggregate.missing) {
    errors.push({
      code: 'SELECTION_MISSING',
      message: `功能卡「${missing.title}」缺少主选型（${missing.selectionType}）。`,
      cardId: missing.cardId,
    })
  }
  for (const row of aggregate.rows) {
    for (const issue of row.constraintIssues) {
      warnings.push({
        code: 'BOM_CONSTRAINT_VIOLATION',
        message: `${row.mpn} 在「${issue.cardTitle}」上不满足选型约束：${issue.reasons.join('；')}。`,
        cardId: issue.cardId,
        mpn: row.mpn,
      })
    }
    if (row.risks.includes('NO_OFFER')) {
      warnings.push({
        code: 'BOM_NO_OFFER',
        message: `${row.mpn} 没有可采购报价。`,
        mpn: row.mpn,
      })
    }
    if (row.risks.includes('INSUFFICIENT_STOCK')) {
      warnings.push({
        code: 'BOM_INSUFFICIENT_STOCK',
        message: `${row.mpn} 库存低于需求数量 ${row.quantity}。`,
        mpn: row.mpn,
      })
    }
    if (row.risks.includes('BELOW_MOQ')) {
      warnings.push({
        code: 'BOM_BELOW_MOQ',
        message: `${row.mpn} 的需求数量低于供应商 MOQ。`,
        mpn: row.mpn,
      })
    }
    if (row.risks.includes('LONG_LEAD_TIME')) {
      warnings.push({
        code: 'BOM_LONG_LEAD_TIME',
        message: `${row.mpn} 交期超过 30 天。`,
        mpn: row.mpn,
      })
    }
  }
  return { passed: errors.length === 0, errors, warnings, aggregate }
}

function csvCell(value: string | number | boolean | undefined): string {
  const text = value === undefined ? '' : String(value)
  return `"${text.replace(/"/g, '""')}"`
}

/**
 * Deterministic procurement CSV. It carries alternates and constraint
 * reasons so a buyer can act on the same evidence the canvas shows.
 */
export function bomCsv(
  aggregate: BomAggregate,
  generatedAt = new Date().toISOString(),
): BomExport {
  const header = [
    'MPN',
    'Manufacturer',
    'Quantity',
    'Cards',
    'Sources',
    'Supplier',
    'UnitPrice',
    'Currency',
    'Stock',
    'MOQ',
    'LeadTimeDays',
    'Locked',
    'Risks',
    'ConstraintIssues',
    'Alternates',
  ]
  const lines = [header.map(csvCell).join(',')]
  for (const row of aggregate.rows) {
    const offer = row.offers[0]
    lines.push(
      [
        row.mpn,
        row.manufacturer,
        row.quantity,
        row.cardTitles.join('; '),
        row.sources.join('; '),
        offer?.supplier,
        offer?.unitPrice,
        offer?.currency,
        offer?.stock,
        offer?.moq,
        offer?.leadTimeDays,
        row.locked,
        row.risks.join('; '),
        row.constraintIssues
          .map((issue) => `${issue.cardTitle}: ${issue.reasons.join(' / ')}`)
          .join('; '),
        row.alternates
          .map(
            (alternate) =>
              `${alternate.mpn} (${alternate.manufacturer}) [${alternate.cardTitle}]`,
          )
          .join('; '),
      ]
        .map(csvCell)
        .join(','),
    )
  }
  const csv = `${lines.join('\n')}\n`
  return {
    filename: `hermod-bom-${generatedAt.slice(0, 10)}.csv`,
    rowCount: aggregate.rows.length,
    bytes: Buffer.byteLength(csv, 'utf8'),
    csv,
  }
}

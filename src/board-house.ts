/**
 * Board-house adapter contract.
 *
 * Live supplier credentials are deferred, so the default adapter is a
 * deterministic simulator. It exercises the same quote/order shape a real
 * board-house API will return, without network access. Swapping in a live
 * adapter only requires implementing `BoardHouseAdapter`.
 */

import type { JsonValue } from './canvas.js'

export const BOARD_HOUSE_LIBRARY_VERSION = 'hermod-board-house@0.1.0'
export const SIMULATED_BOARD_HOUSE = 'SIMULATED_BOARD_HOUSE'
export const BOARD_HOUSE_SCENARIOS = ['normal', 'express', 'economy'] as const
export type BoardHouseScenario = (typeof BOARD_HOUSE_SCENARIOS)[number]

export interface BoardHouseQuoteRequest {
  widthMm: number
  heightMm: number
  quantity: number
  layers?: number
  panelCount?: number
  scenario?: BoardHouseScenario
  packageBytes?: number
}

export interface BoardHouseQuote {
  supplier: string
  scenario: BoardHouseScenario
  currency: 'CNY'
  quantity: number
  panelCount: number
  boardWidthMm: number
  boardHeightMm: number
  areaMm2: number
  unitPrice: number
  totalPrice: number
  leadTimeDays: number
  retrievedAt: string
  libraryVersion: string
  note: string
}

export interface BoardHouseOrderRequest extends BoardHouseQuoteRequest {
  quoteTotal: number
  packageSha256: string
  fileCount: number
  packageBytes: number
}

export interface BoardHouseOrder {
  orderId: string
  supplier: string
  status: 'simulated'
  currency: 'CNY'
  quantity: number
  totalPrice: number
  leadTimeDays: number
  submittedAt: string
  packageSha256: string
  libraryVersion: string
  note: string
}

export interface BoardHouseAdapter {
  quote(request: BoardHouseQuoteRequest): Promise<BoardHouseQuote> | BoardHouseQuote
  placeOrder(request: BoardHouseOrderRequest): Promise<BoardHouseOrder> | BoardHouseOrder
}

export class BoardHouseError extends Error {
  readonly code = 'BOARD_HOUSE_INVALID'

  constructor(message: string) {
    super(message)
    this.name = 'BoardHouseError'
  }
}

export function isBoardHouseScenario(value: string): value is BoardHouseScenario {
  return (BOARD_HOUSE_SCENARIOS as readonly string[]).includes(value)
}

function hash(input: string): number {
  let value = 2166136261
  for (let index = 0; index < input.length; index += 1) {
    value ^= input.charCodeAt(index)
    value = Math.imul(value, 16777619)
  }
  return value >>> 0
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function positive(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new BoardHouseError(`${name} must be a positive number.`)
  }
  return value
}

export interface SimulatedBoardHouseOptions {
  /** Injectable clock keeps tests and diagnostics deterministic. */
  now?: () => string
}

/**
 * Deterministic board-house simulator. Price/lead time derive from board
 * dimensions, layer count, quantity and scenario, so identical requests always
 * yield identical quotes.
 */
export class SimulatedBoardHouse implements BoardHouseAdapter {
  readonly #now: () => string

  constructor(options: SimulatedBoardHouseOptions = {}) {
    this.#now = options.now ?? (() => new Date().toISOString())
  }

  quote(request: BoardHouseQuoteRequest): BoardHouseQuote {
    const width = positive(request.widthMm, 'widthMm')
    const height = positive(request.heightMm, 'heightMm')
    const quantity = Math.max(1, Math.min(100_000, Math.floor(positive(request.quantity, 'quantity'))))
    const layers = Math.max(1, Math.min(32, Math.floor(request.layers ?? 2)))
    const scenario = request.scenario ?? 'normal'
    if (!isBoardHouseScenario(scenario)) {
      throw new BoardHouseError(`unknown board-house scenario ${scenario}.`)
    }
    const area = width * height
    const seed = hash(
      `${width.toFixed(2)}\0${height.toFixed(2)}\0${layers}\0${quantity}\0${scenario}`,
    )
    const setup = 40 + (seed % 20)
    const perBoard = area * 0.35 + layers * 6 + (seed % 300) / 100
    const discount = quantity >= 1000 ? 0.7 : quantity >= 100 ? 0.82 : 1
    const multiplier = scenario === 'express' ? 1.8 : scenario === 'economy' ? 0.8 : 1
    const unitPrice = round2(perBoard * discount * multiplier)
    const totalPrice = round2(unitPrice * quantity + setup)
    const leadTimeDays =
      scenario === 'express'
        ? 2 + (seed % 2)
        : scenario === 'economy'
          ? 9 + (seed % 4)
          : 4 + (seed % 4)
    return {
      supplier: SIMULATED_BOARD_HOUSE,
      scenario,
      currency: 'CNY',
      quantity,
      panelCount: Math.max(0, Math.floor(request.panelCount ?? 1)),
      boardWidthMm: round2(width),
      boardHeightMm: round2(height),
      areaMm2: round2(area),
      unitPrice,
      totalPrice,
      leadTimeDays,
      retrievedAt: this.#now(),
      libraryVersion: BOARD_HOUSE_LIBRARY_VERSION,
      note: '确定性模拟报价，不代表真实板厂价格或交期。',
    }
  }

  placeOrder(request: BoardHouseOrderRequest): BoardHouseOrder {
    const quote = this.quote(request)
    const totalPrice =
      typeof request.quoteTotal === 'number' && Number.isFinite(request.quoteTotal)
        ? round2(request.quoteTotal)
        : quote.totalPrice
    const checksum = typeof request.packageSha256 === 'string' ? request.packageSha256 : ''
    if (checksum === '') {
      throw new BoardHouseError('placeOrder requires a package checksum.')
    }
    const orderId = `SIM-${hash(`${checksum}\0${quote.quantity}\0${totalPrice}`)
      .toString(16)
      .toUpperCase()
      .padStart(8, '0')}`
    return {
      orderId,
      supplier: SIMULATED_BOARD_HOUSE,
      status: 'simulated',
      currency: 'CNY',
      quantity: quote.quantity,
      totalPrice,
      leadTimeDays: quote.leadTimeDays,
      submittedAt: this.#now(),
      packageSha256: checksum,
      libraryVersion: BOARD_HOUSE_LIBRARY_VERSION,
      note: '模拟下单；订单未发送给任何板厂，也未产生费用。',
    }
  }
}

/** Persisted `contract.manufacturingQuote` shape. */
export function boardHouseQuotePatch(quote: BoardHouseQuote): Record<string, JsonValue> {
  return {
    manufacturingQuote: {
      supplier: quote.supplier,
      scenario: quote.scenario,
      currency: quote.currency,
      quantity: quote.quantity,
      panelCount: quote.panelCount,
      boardWidthMm: quote.boardWidthMm,
      boardHeightMm: quote.boardHeightMm,
      areaMm2: quote.areaMm2,
      unitPrice: quote.unitPrice,
      totalPrice: quote.totalPrice,
      leadTimeDays: quote.leadTimeDays,
      retrievedAt: quote.retrievedAt,
      libraryVersion: quote.libraryVersion,
      note: quote.note,
    },
  }
}

/** Persisted `contract.manufacturingOrderReceipt` shape. */
export function boardHouseOrderPatch(order: BoardHouseOrder): Record<string, JsonValue> {
  return {
    manufacturingOrderReceipt: {
      orderId: order.orderId,
      supplier: order.supplier,
      status: order.status,
      currency: order.currency,
      quantity: order.quantity,
      totalPrice: order.totalPrice,
      leadTimeDays: order.leadTimeDays,
      submittedAt: order.submittedAt,
      packageSha256: order.packageSha256,
      libraryVersion: order.libraryVersion,
      note: order.note,
    },
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Read `contract.manufacturingQuote`; malformed records are ignored. */
export function readBoardHouseQuote(
  contract: Record<string, JsonValue>,
): BoardHouseQuote | undefined {
  const raw = recordOf(contract.manufacturingQuote)
  if (raw === undefined) return undefined
  if (
    typeof raw.supplier !== 'string' ||
    typeof raw.scenario !== 'string' ||
    !isBoardHouseScenario(raw.scenario) ||
    typeof raw.quantity !== 'number' ||
    typeof raw.boardWidthMm !== 'number' ||
    typeof raw.boardHeightMm !== 'number' ||
    typeof raw.unitPrice !== 'number' ||
    typeof raw.totalPrice !== 'number' ||
    typeof raw.leadTimeDays !== 'number' ||
    typeof raw.retrievedAt !== 'string' ||
    typeof raw.libraryVersion !== 'string'
  ) {
    return undefined
  }
  return {
    supplier: raw.supplier,
    scenario: raw.scenario,
    currency: 'CNY',
    quantity: raw.quantity,
    panelCount: typeof raw.panelCount === 'number' ? raw.panelCount : 0,
    boardWidthMm: raw.boardWidthMm,
    boardHeightMm: raw.boardHeightMm,
    areaMm2: typeof raw.areaMm2 === 'number' ? raw.areaMm2 : 0,
    unitPrice: raw.unitPrice,
    totalPrice: raw.totalPrice,
    leadTimeDays: raw.leadTimeDays,
    retrievedAt: raw.retrievedAt,
    libraryVersion: raw.libraryVersion,
    note: typeof raw.note === 'string' ? raw.note : '',
  }
}

import { describe, expect, it } from 'vitest'
import {
  BOARD_HOUSE_LIBRARY_VERSION,
  BoardHouseError,
  SimulatedBoardHouse,
  boardHouseOrderPatch,
  boardHouseQuotePatch,
  isBoardHouseScenario,
  readBoardHouseQuote,
} from '../src/board-house.js'

const now = () => '2026-12-08T00:00:00.000Z'

describe('SimulatedBoardHouse', () => {
  it('quotes deterministically from board geometry and quantity', () => {
    const house = new SimulatedBoardHouse({ now })
    const request = {
      widthMm: 20,
      heightMm: 20,
      quantity: 100,
      layers: 2,
      panelCount: 16,
      scenario: 'normal' as const,
    }
    const first = house.quote(request)
    const second = new SimulatedBoardHouse({ now }).quote(request)
    expect(first).toEqual(second)
    expect(first).toMatchObject({
      supplier: 'SIMULATED_BOARD_HOUSE',
      currency: 'CNY',
      quantity: 100,
      panelCount: 16,
      boardWidthMm: 20,
      boardHeightMm: 20,
      areaMm2: 400,
      retrievedAt: now(),
      libraryVersion: BOARD_HOUSE_LIBRARY_VERSION,
    })
    expect(first.unitPrice).toBeGreaterThan(0)
    expect(first.totalPrice).toBeGreaterThan(first.unitPrice)
    expect(first.leadTimeDays).toBeGreaterThanOrEqual(4)
    expect(first.note).toContain('模拟')
  })

  it('scales price and lead time by scenario and quantity', () => {
    const house = new SimulatedBoardHouse({ now })
    const base = { widthMm: 30, heightMm: 40, quantity: 10, layers: 4 }
    const normal = house.quote({ ...base, scenario: 'normal' })
    const express = house.quote({ ...base, scenario: 'express' })
    const economy = house.quote({ ...base, scenario: 'economy' })
    const bulk = house.quote({ ...base, quantity: 1000, scenario: 'normal' })

    expect(express.unitPrice).toBeGreaterThan(normal.unitPrice)
    expect(economy.unitPrice).toBeLessThan(normal.unitPrice)
    expect(express.leadTimeDays).toBeLessThan(economy.leadTimeDays)
    expect(bulk.unitPrice).toBeLessThan(normal.unitPrice)
  })

  it('rejects invalid geometry and unknown scenarios', () => {
    const house = new SimulatedBoardHouse({ now })
    expect(() => house.quote({ widthMm: 0, heightMm: 10, quantity: 1 })).toThrow(
      BoardHouseError,
    )
    expect(() => house.quote({ widthMm: 10, heightMm: 10, quantity: 0 })).toThrow(
      /quantity/,
    )
    expect(() =>
      house.quote({
        widthMm: 10,
        heightMm: 10,
        quantity: 1,
        scenario: 'overnight' as never,
      }),
    ).toThrow(/scenario/)
    expect(isBoardHouseScenario('express')).toBe(true)
    expect(isBoardHouseScenario('overnight')).toBe(false)
  })

  it('places a simulated order without network access', () => {
    const house = new SimulatedBoardHouse({ now })
    const geometry = { widthMm: 20, heightMm: 20, quantity: 50, layers: 2, scenario: 'normal' as const }
    const request = {
      ...geometry,
      packageSha256: 'a'.repeat(64),
      fileCount: 5,
      packageBytes: 4096,
    }
    const quote = house.quote(geometry)
    const order = house.placeOrder({ ...request, quoteTotal: quote.totalPrice })
    expect(order).toMatchObject({
      supplier: 'SIMULATED_BOARD_HOUSE',
      status: 'simulated',
      quantity: 50,
      totalPrice: quote.totalPrice,
      leadTimeDays: quote.leadTimeDays,
      packageSha256: 'a'.repeat(64),
      submittedAt: now(),
      libraryVersion: BOARD_HOUSE_LIBRARY_VERSION,
    })
    expect(order.orderId).toMatch(/^SIM-[0-9A-F]{8}$/)
    expect(house.placeOrder({ ...request, quoteTotal: quote.totalPrice })).toEqual(order)
    expect(order.note).toContain('未发送')
    expect(() =>
      house.placeOrder({ ...request, quoteTotal: quote.totalPrice, packageSha256: '' }),
    ).toThrow(
      /checksum/,
    )
  })

  it('round-trips the persisted quote and ignores malformed records', () => {
    const quote = new SimulatedBoardHouse({ now }).quote({
      widthMm: 20,
      heightMm: 20,
      quantity: 100,
      scenario: 'economy',
    })
    const patched = boardHouseQuotePatch(quote)
    expect(readBoardHouseQuote(patched)).toEqual(quote)
    expect(readBoardHouseQuote({})).toBeUndefined()
    expect(
      readBoardHouseQuote({ manufacturingQuote: { supplier: 'x', scenario: 'overnight' } }),
    ).toBeUndefined()
    expect(boardHouseOrderPatch).toBeTypeOf('function')
  })
})

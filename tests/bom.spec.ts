import { describe, expect, it } from 'vitest'
import { aggregateBom, bomCompleteness, bomCsv } from '../src/bom.js'
import type { DesignTree } from '../src/design-tree.js'
import type { DesignSelection } from '../src/selection.js'

const SELECTION: DesignSelection = {
  candidateId: 'lcsc_C2913203',
  mpn: 'ESP32-S3-WROOM-1-N8R8',
  manufacturer: 'Espressif',
  selectionType: 'compute.mcu',
  source: 'lcsc',
  quantity: 2,
  locked: true,
  offers: [{ supplier: 'LCSC', stock: 1, unitPrice: 18.5, currency: 'CNY' }],
  evidence: [],
  boundAt: '2026-12-03T00:00:00.000Z',
}

function tree(extra?: { missingSelection?: boolean }): DesignTree {
  return {
    rootId: 'r',
    cards: [
      {
        id: 'r',
        parentId: null,
        kind: 'function',
        title: 'root',
        contract: {},
        ports: [],
        status: 'Accepted',
        order: 0,
      },
      {
        id: 'u',
        parentId: 'r',
        kind: 'function',
        title: '主控单元',
        contract: {},
        ports: [],
        status: 'Accepted',
        order: 0,
        selectionType: 'compute.mcu',
        selection: SELECTION,
      },
      ...(extra?.missingSelection
        ? [
            {
              id: 's',
              parentId: 'r',
              kind: 'function' as const,
              title: '传感器采集',
              contract: {},
              ports: [],
              status: 'Accepted' as const,
              order: 1,
              selectionType: 'sense.temperature',
            },
          ]
        : []),
    ],
    edges: [],
  }
}

describe('BOM rollup', () => {
  it('aggregates selected parts with locked contract rows and stock risks', () => {
    const aggregate = aggregateBom(tree(), {
      bom: [
        {
          mpn: 'ESP32-S3-WROOM-1-N8R8',
          manufacturer: 'Espressif',
          quantity: 5,
          supplier: 'LCSC',
          unitPrice: 17.9,
          currency: 'CNY',
        },
        { mpn: 'CUSTOM-MCU', manufacturer: 'Acme', quantity: 2, supplier: 'LCSC' },
      ],
    })

    expect(aggregate.rows).toHaveLength(2)
    const esp = aggregate.rows.find((row) => row.mpn === 'ESP32-S3-WROOM-1-N8R8')!
    expect(esp.quantity).toBe(2)
    expect(esp.sources).toEqual(['lcsc', 'contract-bom'])
    expect(esp.offers).toHaveLength(1)
    expect(esp.risks).toContain('INSUFFICIENT_STOCK')
    expect(esp.cardTitles).toEqual(['主控单元'])
    expect(aggregate.rows.find((row) => row.mpn === 'CUSTOM-MCU')?.locked).toBe(true)
    expect(aggregate.totals).toMatchObject({
      rowCount: 2,
      quantity: 4,
      missingSelections: 0,
      riskRows: 1,
    })
    expect(aggregate.totals.cost).toEqual([{ currency: 'CNY', amount: 37 }])
  })

  it('fails completeness when a selection type has no primary choice', () => {
    const aggregate = aggregateBom(tree({ missingSelection: true }), {})
    const result = bomCompleteness(aggregate)
    expect(result.passed).toBe(false)
    expect(result.errors).toEqual([
      expect.objectContaining({ code: 'SELECTION_MISSING', cardId: 's' }),
    ])
    expect(result.warnings.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['BOM_INSUFFICIENT_STOCK']),
    )
  })

  it('passes when every typed card is bound, even with procurement warnings', () => {
    const result = bomCompleteness(aggregateBom(tree(), {}))
    expect(result.passed).toBe(true)
    expect(result.errors).toEqual([])
    expect(result.warnings[0]).toMatchObject({ code: 'BOM_INSUFFICIENT_STOCK' })
  })

  it('carries alternates into the rollup and deterministic CSV export', () => {
    const withAlternate = tree()
    withAlternate.cards[1]!.alternates = [
      {
        candidateId: 'lcsc_C2040',
        mpn: 'RP2040',
        manufacturer: 'Raspberry Pi',
        selectionType: 'compute.mcu',
        source: 'lcsc',
        reason: '缺货替代',
        addedAt: '2026-12-07T00:00:00.000Z',
      },
    ]
    const aggregate = aggregateBom(withAlternate, {})
    const esp = aggregate.rows.find((row) => row.mpn === 'ESP32-S3-WROOM-1-N8R8')!
    expect(esp.alternates).toEqual([
      {
        mpn: 'RP2040',
        manufacturer: 'Raspberry Pi',
        cardId: 'u',
        cardTitle: '主控单元',
        source: 'lcsc',
      },
    ])

    const exported = bomCsv(aggregate, '2026-12-07T08:00:00.000Z')
    expect(exported.filename).toBe('hermod-bom-2026-12-07.csv')
    expect(exported.rowCount).toBe(1)
    expect(exported.bytes).toBeGreaterThan(0)
    const lines = exported.csv.trim().split('\n')
    expect(lines[0]).toContain('"Alternates"')
    expect(lines[1]).toContain('"ESP32-S3-WROOM-1-N8R8"')
    expect(lines[1]).toContain('RP2040 (Raspberry Pi) [主控单元]')
    expect(lines[1]).toContain('"INSUFFICIENT_STOCK"')
  })
})

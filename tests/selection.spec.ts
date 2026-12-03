import { describe, expect, it } from 'vitest'
import { createDesignTree } from '../src/design-tree.js'
import {
  SELECTION_TYPES,
  isDesignSelection,
  selectionFromCandidate,
  selectionTypeCompatible,
  selectionTypeLineage,
  selectionTypeSpec,
} from '../src/selection.js'

describe('selection types', () => {
  it('registers the built-in types used by the suggestion tree', () => {
    const tree = createDesignTree({ name: '类型测试' })
    const types = tree.cards
      .map((card) => card.selectionType)
      .filter((value): value is string => value !== undefined)
    expect(types).toEqual(
      expect.arrayContaining([
        'power.input',
        'power.protection',
        'power.distribution',
        'compute.mcu',
        'sense.temperature',
        'interface.display',
        'interface.usb',
        'mechanical.enclosure',
        'mechanical.mount',
        'firmware.application',
      ]),
    )
    for (const type of types) {
      expect(selectionTypeSpec(type), type).toBeDefined()
    }
    expect(SELECTION_TYPES.length).toBeGreaterThanOrEqual(18)
  })

  it('supports multi-level compatibility and lineage', () => {
    expect(selectionTypeCompatible('sense.temperature', 'sense.temperature.i2c')).toBe(true)
    expect(selectionTypeCompatible('sense.temperature.i2c', 'sense.temperature')).toBe(true)
    expect(selectionTypeCompatible('sense.temperature', 'sense.humidity')).toBe(false)
    expect(selectionTypeLineage('sense.temperature.i2c')).toEqual([
      'sense',
      'sense.temperature',
    ])
    expect(selectionTypeSpec('sense.temperature.i2c')?.parentId).toBe('sense.temperature')
  })

  it('builds a valid primary selection from a candidate', () => {
    const selection = selectionFromCandidate(
      {
        id: 'lcsc_C2909890',
        mpn: 'SHT40-AD1B-R2',
        manufacturer: 'Sensirion',
        selectionTypes: ['sense.temperature'],
        source: 'lcsc',
        offers: [{ supplier: 'LCSC', stock: 430, unitPrice: 12.3, currency: 'CNY' }],
        evidence: [{ kind: 'datasheet', url: 'https://example.test/sht40.pdf' }],
      },
      'sense.temperature',
      2,
      '2026-12-03T00:00:00.000Z',
      '精度满足室内监测',
    )
    expect(selection).toMatchObject({
      mpn: 'SHT40-AD1B-R2',
      quantity: 2,
      locked: true,
      source: 'lcsc',
      rationale: '精度满足室内监测',
    })
    expect(isDesignSelection(selection)).toBe(true)
    expect(isDesignSelection({ ...selection, quantity: 0 })).toBe(false)
  })
})

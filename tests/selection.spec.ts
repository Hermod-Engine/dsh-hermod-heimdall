import { describe, expect, it } from 'vitest'
import { createDesignTree } from '../src/design-tree.js'
import {
  SELECTION_TYPES,
  evaluateSelectionEligibility,
  isDesignSelection,
  readSelectionConstraints,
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

  it('evaluates required attributes, ports and authored constraints', () => {
    expect(
      readSelectionConstraints([
        { attribute: 'voltageMax', max: 3 },
        { attribute: 'package', equals: 'QFN-56' },
        { attribute: 'interfaces', includes: 'i2c' },
        { attribute: 'ignored' },
      ]),
    ).toEqual([
      { attribute: 'voltageMax', max: 3 },
      { attribute: 'package', equals: 'QFN-56' },
      { attribute: 'interfaces', includes: 'i2c' },
    ])

    const spec = selectionTypeSpec('compute.mcu')
    if (spec === undefined) throw new Error('missing compute.mcu spec')
    const missing = evaluateSelectionEligibility(spec, {}, [], [])
    expect(missing.missingAttributes).toEqual(['voltageMin', 'voltageMax', 'interfaces'])
    expect(missing.missingPorts).toEqual(['power-in', 'i2c', 'uart'])
    expect(missing.eligible).toBe(false)

    const ports = [
      { id: 'power-in', kind: 'power' as const, direction: 'in' as const },
      { id: 'i2c', kind: 'data' as const, direction: 'bidir' as const },
      { id: 'uart', kind: 'data' as const, direction: 'bidir' as const },
    ]
    const eligible = evaluateSelectionEligibility(
      spec,
      { voltageMin: 3, voltageMax: 3.6, interfaces: 'I2C,UART' },
      ports,
      [],
    )
    expect(eligible).toEqual({
      eligible: true,
      missingAttributes: [],
      missingPorts: [],
      unmetConstraints: [],
    })

    const violated = evaluateSelectionEligibility(
      spec,
      { voltageMin: 3, voltageMax: 3.6, interfaces: 'I2C' },
      ports,
      [
        { attribute: 'voltageMax', max: 3 },
        { attribute: 'interfaces', includes: 'SPI' },
      ],
    )
    expect(violated.eligible).toBe(false)
    expect(violated.unmetConstraints).toEqual([
      { attribute: 'voltageMax', reason: '高于最大值 3' },
      { attribute: 'interfaces', reason: '不包含「SPI」' },
    ])
  })
})

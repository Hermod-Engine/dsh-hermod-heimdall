import { describe, expect, it } from 'vitest'
import { checkCrossDomain } from '../src/cross-domain.js'
import type {
  DesignCard,
  DesignCardPort,
  DesignTree,
  DesignTreeEdge,
} from '../src/design-tree.js'
import { selectionFromCandidate } from '../src/selection.js'
import type { JsonValue } from '../src/canvas.js'

const POWER_OUT: DesignCardPort = {
  id: 'power-out',
  kind: 'power',
  direction: 'out',
  label: '输出',
}
const POWER_IN: DesignCardPort = {
  id: 'power-in',
  kind: 'power',
  direction: 'in',
  label: '输入',
}
const I2C: DesignCardPort = { id: 'i2c', kind: 'data', direction: 'bidir', label: 'I2C' }
const UART: DesignCardPort = { id: 'uart', kind: 'data', direction: 'bidir', label: 'UART' }

function card(
  id: string,
  title: string,
  ports: DesignCardPort[],
  selectionType?: string,
  attributes?: Record<string, JsonValue>,
): DesignCard {
  return {
    id,
    parentId: id === 'root' ? null : 'root',
    kind: 'function',
    title,
    order: 0,
    contract: {},
    ports,
    status: 'Proposed',
    ...(selectionType === undefined ? {} : { selectionType }),
    ...(selectionType === undefined || attributes === undefined
      ? {}
      : {
          selection: selectionFromCandidate(
            {
              id: `c_${id}`,
              mpn: `MPN-${id}`,
              manufacturer: 'Test',
              attributes,
            },
            selectionType,
            1,
            '2026-12-08T00:00:00.000Z',
          ),
        }),
  }
}

const ROOT = card('root', '产品', [])

function edge(
  id: string,
  from: string,
  to: string,
  kind: DesignTreeEdge['kind'],
  fromPort?: string,
  toPort?: string,
): DesignTreeEdge {
  return {
    id,
    from,
    to,
    kind,
    ...(fromPort === undefined ? {} : { fromPort }),
    ...(toPort === undefined ? {} : { toPort }),
  }
}

function tree(cards: DesignCard[], edges: DesignTreeEdge[]): DesignTree {
  return { rootId: 'root', cards: [ROOT, ...cards], edges }
}

describe('checkCrossDomain', () => {
  it('passes a matching power rail and I2C edge', () => {
    const report = checkCrossDomain(
      tree(
        [
          card('power', '电源', [POWER_OUT], 'power.distribution', {
            voltageOut: 3.3,
            currentMax: 1,
          }),
          card('mcu', '主控', [POWER_IN, I2C], 'compute.mcu', {
            voltageMin: 3,
            voltageMax: 3.6,
            interfaces: 'I2C,UART',
          }),
          card('sensor', '传感器', [I2C], 'sense.temperature.i2c', {
            interfaces: 'I2C',
          }),
        ],
        [
          edge('e1', 'power', 'mcu', 'provides', 'power-out', 'power-in'),
          edge('e2', 'sensor', 'mcu', 'interface', 'i2c', 'i2c'),
        ],
      ),
      {},
    )

    expect(report.passed).toBe(true)
    expect(report.errors).toEqual([])
    expect(report.checks.map((check) => check.kind)).toEqual([
      'direction',
      'kind',
      'voltage',
      'direction',
      'kind',
      'protocol',
    ])
  })

  it('reports a voltage mismatch when the source output is outside the target range', () => {
    const report = checkCrossDomain(
      tree(
        [
          card('power', '电源', [POWER_OUT], 'power.distribution', {
            voltageOut: 5,
            currentMax: 2,
          }),
          card('mcu', '主控', [POWER_IN], 'compute.mcu', {
            voltageMin: 3,
            voltageMax: 3.6,
          }),
        ],
        [edge('e1', 'power', 'mcu', 'provides', 'power-out', 'power-in')],
      ),
      {},
    )

    expect(report.passed).toBe(false)
    expect(report.errors.map((error) => error.code)).toEqual([
      'INTERFACE_VOLTAGE_MISMATCH',
    ])
    expect(report.errors[0]?.edgeId).toBe('e1')
  })

  it('reports a protocol mismatch between a UART source and an I2C target', () => {
    const report = checkCrossDomain(
      tree(
        [
          card('mcu', '主控', [UART], 'compute.mcu', {
            interfaces: 'UART',
          }),
          card('sensor', '传感器', [I2C], 'sense.temperature.i2c', {
            interfaces: 'I2C',
          }),
        ],
        [edge('e1', 'mcu', 'sensor', 'interface', 'uart', 'i2c')],
      ),
      {},
    )

    expect(report.passed).toBe(false)
    expect(report.errors.map((error) => error.code)).toEqual([
      'INTERFACE_PROTOCOL_MISMATCH',
    ])
  })

  it('rejects a bound part that does not support its specific port', () => {
    const report = checkCrossDomain(
      tree(
        [
          card('sensor', '传感器', [I2C], 'sense.temperature', {
            interfaces: 'UART',
          }),
          card('mcu', '主控', [I2C], 'compute.mcu', {
            interfaces: 'I2C',
          }),
        ],
        [edge('e1', 'sensor', 'mcu', 'interface', 'i2c', 'i2c')],
      ),
      {},
    )

    expect(report.passed).toBe(false)
    expect(report.errors[0]?.code).toBe('INTERFACE_PROTOCOL_MISMATCH')
    expect(report.errors[0]?.message).toContain('not supported')
  })

  it('reports direction and kind mismatches', () => {
    const direction = checkCrossDomain(
      tree(
        [
          card('a', 'A', [POWER_IN], 'power.input', { voltageMax: 20 }),
          card('b', 'B', [POWER_IN], 'compute.mcu', { voltageMin: 3, voltageMax: 3.6 }),
        ],
        [edge('e1', 'a', 'b', 'provides', 'power-in', 'power-in')],
      ),
      {},
    )
    expect(direction.errors.map((error) => error.code)).toContain(
      'INTERFACE_DIRECTION_MISMATCH',
    )

    const kind = checkCrossDomain(
      tree(
        [
          card('a', 'A', [POWER_OUT], 'power.distribution', { voltageOut: 3.3 }),
          card('b', 'B', [I2C], 'sense.temperature.i2c', { interfaces: 'I2C' }),
        ],
        [edge('e1', 'a', 'b', 'interface', 'power-out', 'i2c')],
      ),
      {},
    )
    expect(kind.errors.map((error) => error.code)).toContain('INTERFACE_KIND_MISMATCH')
  })

  it('skips voltage checks when the source has no bound output voltage', () => {
    const report = checkCrossDomain(
      tree(
        [
          card('power', '电源', [POWER_OUT], 'power.input', { voltageMax: 20 }),
          card('mcu', '主控', [POWER_IN], 'compute.mcu', {
            voltageMin: 3,
            voltageMax: 3.6,
          }),
        ],
        [edge('e1', 'power', 'mcu', 'provides', 'power-out', 'power-in')],
      ),
      {},
    )

    expect(report.passed).toBe(true)
    expect(report.checks.some((check) => check.kind === 'voltage')).toBe(false)
  })

  it('checks the contract peak current against bound power-source capacity', () => {
    const failed = checkCrossDomain(
      tree(
        [
          card('power', '电源', [POWER_OUT], 'power.distribution', {
            voltageOut: 3.3,
            currentMax: 1,
          }),
        ],
        [],
      ),
      { powerBudget: { peakCurrentA: 3 } },
    )
    expect(failed.errors.map((error) => error.code)).toEqual(['POWER_BUDGET_EXCEEDED'])

    const passed = checkCrossDomain(
      tree(
        [
          card('power', '电源', [POWER_OUT], 'power.distribution', {
            voltageOut: 3.3,
            currentMax: 3,
          }),
        ],
        [],
      ),
      { powerBudget: { peakCurrentA: 3 } },
    )
    expect(passed.passed).toBe(true)
  })

  it('passes with an explanatory evidence item when no tree is attached', () => {
    const report = checkCrossDomain(undefined, {})

    expect(report.passed).toBe(true)
    expect(report.checks).toEqual([])
    expect(report.evidence[0]?.detail).toContain('No design tree')
  })
})

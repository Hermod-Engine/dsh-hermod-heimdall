import { describe, expect, it } from 'vitest'
import {
  cardReadiness,
  connectCards,
  createDesignTree,
  designTreeErrors,
  disconnectEdge,
  isDesignTree,
  moveCard,
  proposalFromContract,
  setCardStatus,
} from '../src/design-tree.js'

const CONTRACT = {
  requirement: {
    name: '便携式环境监测器',
    form: '掌上设备，100 × 60 × 20 mm',
    power: 'USB-C 供电，电池可拆',
    interfaces: 'USB-C × 1，调试串口 × 1',
    environment: '室内 0–40 °C',
    cost: '样机 BOM ≤ ¥300',
  },
}

describe('design tree', () => {
  it('builds a valid suggestion tree from the proposal contract', () => {
    const tree = createDesignTree(proposalFromContract(CONTRACT))

    expect(designTreeErrors(tree)).toEqual([])
    expect(isDesignTree(tree)).toBe(true)
    expect(tree.cards).toHaveLength(17)
    expect(tree.edges).toHaveLength(10)
    expect(tree.cards.filter((card) => card.parentId === null)).toHaveLength(1)

    const root = tree.cards.find((card) => card.id === tree.rootId)
    expect(root?.title).toBe('功能：便携式环境监测器')
    expect(root?.contract.requirement).toMatchObject({ power: 'USB-C 供电，电池可拆' })
    expect(tree.source?.name).toBe('便携式环境监测器')

    const kinds = new Set(tree.cards.map((card) => card.kind))
    expect(kinds).toEqual(
      new Set(['function', 'electrical', 'interface', 'mechanical', 'code', 'test']),
    )
    expect(tree.cards.every((card) => card.status === 'Proposed')).toBe(true)
  })

  it('produces a stable structure for the same requirement', () => {
    const first = createDesignTree(proposalFromContract(CONTRACT), {
      newId: (() => {
        let counter = 0
        return () => String(++counter)
      })(),
    })
    const second = createDesignTree(proposalFromContract(CONTRACT), {
      newId: (() => {
        let counter = 0
        return () => String(++counter)
      })(),
    })

    expect(second).toEqual(first)
    expect(new Set(first.cards.map((card) => card.id)).size).toBe(first.cards.length)
    expect(new Set(first.edges.map((edge) => edge.id)).size).toBe(first.edges.length)
  })

  it('reports duplicate ids, missing parents and parent cycles', () => {
    const tree = createDesignTree({ name: '测试' })
    const duplicate = structuredClone(tree)
    duplicate.cards[1]!.id = duplicate.cards[0]!.id
    expect(designTreeErrors(duplicate).some((error) => error.includes('duplicate card id'))).toBe(
      true,
    )

    const missing = structuredClone(tree)
    missing.cards[2]!.parentId = 'dt_missing_parent'
    expect(
      designTreeErrors(missing).some((error) => error.includes('missing parent')),
    ).toBe(true)

    const cycle = structuredClone(tree)
    const [parent, child] = cycle.cards.filter((card) => card.parentId === cycle.rootId)
    parent!.parentId = child!.id
    child!.parentId = parent!.id
    expect(designTreeErrors(cycle).some((error) => error.includes('cycle'))).toBe(true)
  })

  it('rejects edges that reference missing cards or ports', () => {
    const tree = createDesignTree({ name: '测试' })
    const unknownCard = structuredClone(tree)
    unknownCard.edges[0]!.to = 'dt_missing_card'
    expect(
      designTreeErrors(unknownCard).some((error) => error.includes('missing card')),
    ).toBe(true)

    const unknownPort = structuredClone(tree)
    unknownPort.edges[0]!.fromPort = 'missing-port'
    expect(
      designTreeErrors(unknownPort).some((error) => error.includes('missing port')),
    ).toBe(true)
  })

  it('reads either a canvas contract or a flat proposal', () => {
    expect(proposalFromContract(CONTRACT)).toMatchObject({
      name: '便携式环境监测器',
      interfaces: 'USB-C × 1，调试串口 × 1',
    })
    expect(proposalFromContract({ name: '扁平提案', power: '5V' })).toEqual({
      name: '扁平提案',
      power: '5V',
    })
  })
})

describe('design tree editing', () => {
  const byTitle = (tree: ReturnType<typeof createDesignTree>, title: string) => {
    const card = tree.cards.find((entry) => entry.title === title)
    if (card === undefined) throw new Error(`missing card ${title}`)
    return card
  }

  it('re-parents and reorders cards without breaking the tree', () => {
    const tree = createDesignTree({ name: '编辑测试' })
    const control = byTitle(tree, '主控与感知')
    const mcu = byTitle(tree, '主控单元')
    const power = byTitle(tree, '供电与能源')

    const moved = moveCard(tree, mcu.id, power.id, 0)
    expect(designTreeErrors(moved)).toEqual([])
    expect(moved.cards.find((card) => card.id === mcu.id)?.parentId).toBe(power.id)
    expect(
      moved.cards
        .filter((card) => card.parentId === power.id)
        .sort((left, right) => left.order - right.order)
        .map((card) => card.title),
    ).toEqual(['主控单元', '电源输入', '电池与保护', '电源分配'])
    expect(
      moved.cards
        .filter((card) => card.parentId === control.id)
        .map((card) => card.title),
    ).toEqual(['传感器采集'])

    expect(() => moveCard(tree, tree.rootId, power.id)).toThrowError(/root/)
    expect(() => moveCard(tree, control.id, mcu.id)).toThrowError(/descendant/)
    expect(() => moveCard(tree, mcu.id, mcu.id)).toThrowError(/own parent/)
  })

  it('connects typed ports and rejects invalid directions or duplicates', () => {
    const tree = createDesignTree({ name: '连线测试' })
    const display = byTitle(tree, '显示与输入')
    const mcu = byTitle(tree, '主控单元')

    const connected = connectCards(tree, {
      from: display.id,
      to: mcu.id,
      kind: 'interface',
      fromPort: 'i2c',
      toPort: 'gpio',
      label: '扩展 GPIO',
    })
    expect(designTreeErrors(connected)).toEqual([])
    expect(connected.edges).toHaveLength(tree.edges.length + 1)
    const edge = connected.edges.at(-1)
    expect(edge).toMatchObject({ from: display.id, to: mcu.id, kind: 'interface', toPort: 'gpio' })

    expect(() =>
      connectCards(tree, {
        from: display.id,
        to: mcu.id,
        kind: 'provides',
        fromPort: 'power-in',
        toPort: 'power-in',
      }),
    ).toThrowError(/input/)
    expect(() =>
      connectCards(tree, {
        from: display.id,
        to: mcu.id,
        kind: 'interface',
        fromPort: 'i2c',
        toPort: 'i2c',
      }),
    ).toThrowError(/already exists/)
    expect(() =>
      connectCards(tree, {
        from: display.id,
        to: mcu.id,
        kind: 'interface',
        fromPort: 'missing',
      }),
    ).toThrowError(/no port/)

    const disconnected = disconnectEdge(connected, edge!.id)
    expect(disconnected.edges).toHaveLength(tree.edges.length)
    expect(disconnectEdge(tree, 'missing')).toEqual(tree)
  })

  it('moves cards through explicit status transitions and computes readiness', () => {
    const tree = createDesignTree({ name: '就绪测试' })
    const root = byTitle(tree, '功能：就绪测试')
    const control = byTitle(tree, '主控与感知')
    const mcu = byTitle(tree, '主控单元')
    const power = byTitle(tree, '供电与能源')
    const distribution = byTitle(tree, '电源分配')
    const sensors = byTitle(tree, '传感器采集')
    const display = byTitle(tree, '显示与输入')
    const comm = byTitle(tree, '通信接口')
    const testing = byTitle(tree, '调试与测试')

    expect(cardReadiness(tree, mcu.id).blockers).toEqual(
      expect.arrayContaining([
        expect.stringContaining('父卡片「主控与感知」'),
        expect.stringContaining('依赖「电源分配」'),
      ]),
    )

    let accepted = setCardStatus(tree, root.id, 'Accepted')
    accepted = setCardStatus(accepted, control.id, 'Accepted')
    accepted = setCardStatus(accepted, power.id, 'Accepted')
    accepted = setCardStatus(accepted, distribution.id, 'Accepted')
    accepted = setCardStatus(accepted, sensors.id, 'Accepted')
    accepted = setCardStatus(accepted, display.id, 'Accepted')
    accepted = setCardStatus(accepted, comm.id, 'Accepted')
    accepted = setCardStatus(accepted, testing.id, 'Accepted')
    expect(cardReadiness(accepted, mcu.id)).toEqual({ ready: true, blockers: [] })

    expect(() => setCardStatus(tree, mcu.id, 'Frozen')).toThrowError(/cannot move/)
    expect(
      setCardStatus(accepted, mcu.id, 'Rejected').cards.find((card) => card.id === mcu.id)?.status,
    ).toBe('Rejected')
  })
})

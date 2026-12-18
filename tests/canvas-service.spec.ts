import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CanvasError, CanvasStore } from '../src/canvas.js'
import {
  HermodCanvasService,
  dispatchCanvas,
} from '../src/canvas-service.js'
import { createReviseProposalTool } from '../src/tools.js'
import { SqliteCanvasPersistence } from '../src/persistence.js'
import type { Config } from '../src/config.js'

function makeStore(): CanvasStore {
  let counter = 0
  let tick = 0
  return new CanvasStore({
    now: () => `2026-12-03T00:00:${String(tick++).padStart(2, '0')}.000Z`,
    newId: () => `id${++counter}`,
  })
}

const GRAPH = {
  slots: [
    { id: 'cpu', label: '主控', accepts: 'mcu' },
    { id: 'rail', label: '供电', accepts: 'power' },
  ],
  modules: [],
}

describe('HermodCanvasService', () => {
  it('opens a canvas with contract and graph, then assigns a module', () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({
      stage: 'sourcing',
      contract: { power: 'USB-C' },
      graph: GRAPH,
    })

    expect(canvas.state).toBe('Draft')
    expect(canvas.contract).toEqual({ power: 'USB-C' })
    expect(canvas.graph.slots).toHaveLength(2)

    const assigned = service.assignModule(canvas.id, {
      slotId: 'cpu',
      module: { kind: 'mcu', label: 'ESP32-S3', detail: '240 MHz' },
    })
    expect(assigned.revision).toBe(canvas.revision + 1)
    expect(assigned.graph.modules).toMatchObject([
      { slotId: 'cpu', kind: 'mcu', label: 'ESP32-S3' },
    ])
  })

  it('rejects a stale revision before writing', () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({ stage: 'sourcing', graph: GRAPH })

    service.assignModule(canvas.id, {
      slotId: 'cpu',
      module: { kind: 'mcu', label: 'ESP32-S3' },
    })

    expect(() =>
      service.assignModule(canvas.id, {
        slotId: 'rail',
        module: { kind: 'power', label: 'USB-C PD' },
        expectedRevision: canvas.revision,
      }),
    ).toThrowError(CanvasError)
  })

  it('returns a contract diff and reopens an accepted canvas', () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({
      stage: 'proposal',
      contract: { power: 'DC 圆口', battery: '不可拆' },
    })
    store.propose(canvas.id)
    store.accept(canvas.id)

    const revised = service.revise(
      canvas.id,
      { power: 'USB-C PD', battery: '可拆 18650' },
      store.get(canvas.id).revision,
    )

    expect(revised.snapshot.state).toBe('Draft')
    expect(revised.changes).toEqual([
      { path: 'battery', before: '不可拆', after: '可拆 18650' },
      { path: 'power', before: 'DC 圆口', after: 'USB-C PD' },
    ])
  })

  it('dispatches RPC endpoints and maps canvas errors', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)

    const opened = await dispatchCanvas(service, 'open', {
      stage: 'sourcing',
      graph: GRAPH,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const canvas = opened.value as { id: string; revision: number }

    const assigned = await dispatchCanvas(service, 'assign', {
      canvasId: canvas.id,
      slotId: 'cpu',
      module: { kind: 'mcu', label: 'ESP32-S3' },
    })
    expect(assigned.ok).toBe(true)

    const missing = await dispatchCanvas(service, 'assign', {
      canvasId: canvas.id,
      slotId: 'missing',
      module: { kind: 'mcu', label: 'x' },
    })
    expect(missing).toMatchObject({ ok: false, error: { code: 'CANVAS_SLOT_NOT_FOUND' } })

    const unknown = await dispatchCanvas(service, 'nope', {})
    expect(unknown).toMatchObject({ ok: false, error: { code: 'CANVAS_UNKNOWN_ENDPOINT' } })
  })

  it('marks hotspots with the current revision and lists canvases', () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({ stage: 'sourcing', graph: GRAPH })

    const marked = service.markHotspot(canvas.id, {
      level: 'Warning',
      reason: 'USB-C 供电将触发干涉检查',
      target: { kind: 'contract-field', path: 'power' },
    })

    expect(marked.hotspot.level).toBe('Warning')
    expect(marked.snapshot.riskHotspots).toHaveLength(1)
    expect(service.list()).toMatchObject([{ id: canvas.id, stage: 'sourcing', title: canvas.id }])

    const named = service.open({
      stage: 'proposal',
      contract: { requirement: { name: '便携式环境监测器' } },
    })
    expect(service.list().find((entry) => entry.id === named.id)?.title).toBe(
      '便携式环境监测器',
    )
  })

  it('previews downstream executor checks for a module kind', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      moduleImpactRules: [
        {
          kind: 'mcu',
          previews: [
            { executor: 'thor', check: 'thor_lint_bom' },
            { executor: 'magni', check: 'magni_interference_check' },
          ],
        },
      ],
    })

    expect(service.impact('mcu')).toEqual({
      kind: 'mcu',
      known: true,
      previews: [
        { executor: 'thor', check: 'thor_lint_bom' },
        { executor: 'magni', check: 'magni_interference_check' },
      ],
    })
    expect(service.impact('unknown')).toEqual({ kind: 'unknown', known: false, previews: [] })

    const dispatched = await dispatchCanvas(service, 'impact', { kind: 'mcu' })
    expect(dispatched).toEqual({ ok: true, value: service.impact('mcu') })
  })

  it('runs a stage gate and persists one evidence report per stage', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'electrical' })
    const result = {
      passed: false,
      stage: 'electrical',
      clarificationRequired: false,
      canvas: { id: canvas.id, state: 'Draft' as const, revision: canvas.revision },
      blocking: { kind: 'executor_failed' as const, reason: 'ERC failed with 1 error.' },
      decisionNodes: [] as never[],
      evidence: [{ kind: 'executor:erc', detail: 'thor_run_erc failed [ERC_ERROR].' }],
      executorChecks: [
        {
          executor: 'thor' as const,
          check: 'erc' as const,
          tool: 'thor_run_erc',
          passed: false,
          library_version: 'hermod-thor@0.1.0',
          errors: [{ code: 'ERC_ERROR', message: 'Pin not driven' }],
          evidence: [{ kind: 'report', detail: 'erc.json' }],
          details: {},
        },
      ],
    }
    const seen: { canvasId: string; stage: string }[] = []
    const service = new HermodCanvasService(store, {
      runGate: async (input) => {
        seen.push({ canvasId: input.canvasId, stage: input.stage })
        return result
      },
    })

    const outcome = await service.gate(canvas.id, 'electrical')
    expect(seen).toEqual([{ canvasId: canvas.id, stage: 'electrical' }])
    expect(outcome.canvas.revision).toBe(canvas.revision + 1)
    expect(outcome.canvas.gateReports).toHaveLength(1)
    expect(outcome.canvas.gateReports[0]).toMatchObject({
      stage: 'electrical',
      passed: false,
      blockingKind: 'executor_failed',
    })
    expect(outcome.report.checks[0]).toMatchObject({ tool: 'thor_run_erc', passed: false })

    const dispatched = await dispatchCanvas(service, 'gate', {
      canvasId: canvas.id,
      stage: 'electrical',
    })
    expect(dispatched.ok).toBe(true)
    expect(store.get(canvas.id).gateReports).toHaveLength(1)
  })

  it('rejects gate calls when the runner is not wired', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'electrical' })
    const service = new HermodCanvasService(store)

    await expect(service.gate(canvas.id, 'electrical')).rejects.toMatchObject({
      code: 'CANVAS_GATE_UNAVAILABLE',
    })
  })

  it('tessellates the mechanical STEP model through the mesh runner', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'mechanical' })
    store.setContract(canvas.id, { stepPath: '/models/enclosure.step' })
    const seen: string[] = []
    const seenParts: { id: string; stepPath: string }[][] = []
    const service = new HermodCanvasService(store, {
      runMesh: async (input) => {
        if (input.stepPath !== undefined) seen.push(input.stepPath)
        if (input.parts !== undefined) seenParts.push(input.parts)
        return {
          passed: true,
          tool: 'magni_export_mesh',
          library_version: 'hermod-magni-step-mesh@0.1.0',
          evidence: [],
          errors: [],
          details: {
            tolerance: 0.2,
            vertexCount: 4,
            triangleCount: 2,
            truncatedTriangles: 0,
            bounds: { min: [0, 0, 0], max: [10, 10, 10] },
            parts: [
              {
                id: 'enclosure',
                vertexOffset: 0,
                indexOffset: 0,
                indexCount: 6,
                triangleCount: 2,
                vertexCount: 4,
                bounds: { min: [0, 0, 0], max: [10, 10, 10] },
              },
            ],
            vertices: [0, 0, 0, 10, 0, 0, 0, 10, 0, 10, 10, 0],
            indices: [0, 1, 2, 1, 3, 2],
          },
        }
      },
    })

    const mesh = await service.mesh(canvas.id)
    expect(seen).toEqual(['/models/enclosure.step'])
    expect(mesh).toMatchObject({
      stepPath: '/models/enclosure.step',
      triangleCount: 2,
      vertexCount: 4,
      bounds: { min: [0, 0, 0], max: [10, 10, 10] },
    })
    expect(mesh.indices).toHaveLength(6)
    expect(mesh.parts).toMatchObject([{ id: 'enclosure', indexCount: 6 }])

    store.setContract(canvas.id, {
      parts: [
        { id: 'A', stepPath: '/models/a.step' },
        { id: 'B', stepPath: '/models/b.step' },
      ],
    })
    await service.mesh(canvas.id)
    expect(seenParts).toEqual([
      [
        { id: 'A', stepPath: '/models/a.step' },
        { id: 'B', stepPath: '/models/b.step' },
      ],
    ])

    const dispatched = await dispatchCanvas(service, 'mesh', { canvasId: canvas.id })
    expect(dispatched.ok).toBe(true)
  })

  it('reports mesh unavailability without a stepPath or a runner', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'mechanical' })
    store.setContract(canvas.id, {})
    const service = new HermodCanvasService(store, {
      runMesh: async () => ({ passed: true, details: {} }),
    })

    await expect(service.mesh(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_MESH_UNAVAILABLE',
    })
  })

  it('exports the schematic SVG and parsed netlist through the schematic runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-schematic-'))
    const svgPath = join(dir, 'board.svg')
    writeFileSync(
      svgPath,
      '<svg><g class="stroked-text"><desc>R1</desc></g></svg>',
      'utf8',
    )
    const store = makeStore()
    const canvas = store.open({ stage: 'electrical' })
    store.setContract(canvas.id, { schematicPath: '/boards/board.kicad_sch' })
    const seen: string[] = []
    const service = new HermodCanvasService(store, {
      runSchematic: async (input) => {
        seen.push(input.schematicPath)
        return {
          passed: true,
          tool: 'thor_export_schematic',
          library_version: 'hermod-thor-export-schematic@0.1.0',
          evidence: [],
          errors: [],
          details: {
            svgPath,
            componentCount: 1,
            netCount: 1,
            truncated: false,
            wireCount: 1,
            geometryTruncated: false,
            wires: [
              { code: '1', name: 'GND', x1: 100, y1: 96.19, x2: 110, y2: 96.19 },
            ],
            pins: [
              {
                ref: 'R1',
                pin: '2',
                x: 100,
                y: 96.19,
                netCode: '1',
                netName: 'GND',
                uuid: 'pin-uuid-r1',
              },
            ],
            components: [{ ref: 'R1', value: '10k', footprint: 'R_0603' }],
            nets: [
              {
                code: '1',
                name: 'GND',
                class: 'Default',
                nodes: [{ ref: 'R1', pin: '2', pintype: 'passive' }],
              },
            ],
          },
        }
      },
    })

    const outcome = await service.schematic(canvas.id)
    expect(seen).toEqual(['/boards/board.kicad_sch'])
    expect(outcome.svg).toContain('<desc>R1</desc>')
    expect(outcome.components).toEqual([{ ref: 'R1', value: '10k', footprint: 'R_0603' }])
    expect(outcome.nets[0]?.nodes[0]?.ref).toBe('R1')
    expect(outcome.netCount).toBe(1)
    expect(outcome.svgBytes).toBeGreaterThan(0)
    expect(outcome.wireCount).toBe(1)
    expect(outcome.wires[0]?.name).toBe('GND')
    expect(outcome.pins[0]?.ref).toBe('R1')
    expect(outcome.pins[0]?.uuid).toBe('pin-uuid-r1')

    const dispatched = await dispatchCanvas(service, 'schematic', { canvasId: canvas.id })
    expect(dispatched.ok).toBe(true)
  })

  it('maps a failed schematic export to CANVAS_SCHEMATIC_UNAVAILABLE', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'electrical' })
    store.setContract(canvas.id, { schematicPath: '/boards/board.kicad_sch' })
    const service = new HermodCanvasService(store, {
      runSchematic: async () => ({
        passed: false,
        errors: [{ code: 'KICAD_MISSING', message: 'kicad-cli not found.' }],
        details: {},
      }),
    })

    await expect(service.schematic(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_SCHEMATIC_UNAVAILABLE',
      message: expect.stringContaining('KICAD_MISSING'),
    })
  })

  it('reports schematic unavailability without a schematicPath or runner', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'electrical' })
    store.setContract(canvas.id, {})
    const service = new HermodCanvasService(store, {
      runSchematic: async () => ({ passed: true, details: {} }),
    })

    await expect(service.schematic(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_SCHEMATIC_UNAVAILABLE',
    })
  })
})


describe('hermod_revise_proposal tool', () => {
  it('applies a contract patch and reports the changed paths', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'proposal' })
    store.setContract(canvas.id, { power: 'DC 圆口' })
    const tool = createReviseProposalTool({ store, config: {} as Config })

    const exec = {
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof tool.execute>[1]
    const result = (await tool.execute(
      {
        canvasId: canvas.id,
        patch: { power: 'USB-C PD' },
      },
      exec,
    )) as unknown as { passed: boolean; reason?: string }

    expect(result.passed).toBe(true)
    expect(result.reason).toContain('power')
    expect(store.get(canvas.id).contract.power).toBe('USB-C PD')
  })
})

describe('DesignTree proposal', () => {
  const REQUIREMENT = {
    name: '便携式环境监测器',
    form: '掌上设备',
    power: 'USB-C 供电',
    interfaces: 'USB-C × 1',
    environment: '室内',
    cost: '≤ ¥300',
  }

  it('generates a suggestion tree and reopens an accepted canvas', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'proposal' })
    store.setContract(canvas.id, { requirement: REQUIREMENT })
    store.propose(canvas.id)
    store.accept(canvas.id)
    const service = new HermodCanvasService(store)

    const next = service.proposeTree(canvas.id, undefined, store.get(canvas.id).revision)
    expect(next.state).toBe('Draft')
    expect(next.tree?.cards).toHaveLength(17)
    expect(next.tree?.edges).toHaveLength(10)
    expect(next.tree?.source?.name).toBe(REQUIREMENT.name)
    expect(next.history.at(-1)?.reason).toBe('tree-updated')

    const dispatched = await dispatchCanvas(service, 'tree.propose', {
      canvasId: canvas.id,
      proposal: { name: '覆盖后的提案' },
    })
    expect(dispatched.ok).toBe(true)
    if (!dispatched.ok) return
    const updated = dispatched.value as { tree?: { source?: { name?: string } } }
    expect(updated.tree?.source?.name).toBe('覆盖后的提案')
  })

  it('rejects a structurally invalid tree before writing', () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'proposal' })
    const tree = {
      rootId: 'a',
      cards: [
        {
          id: 'a',
          parentId: null,
          kind: 'function',
          title: 'root',
          contract: {},
          ports: [],
          status: 'Proposed',
          order: 0,
        },
        {
          id: 'a',
          parentId: 'a',
          kind: 'function',
          title: 'duplicate',
          contract: {},
          ports: [],
          status: 'Proposed',
          order: 1,
        },
      ],
      edges: [],
    }
    expect(() => store.attachTree(canvas.id, tree as never)).toThrowError(CanvasError)
    expect(store.get(canvas.id).tree).toBeUndefined()
  })
})

describe('DesignTree editing endpoints', () => {
  it('moves, connects and accepts cards through the canvas dispatcher', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'proposal' })
    store.setContract(canvas.id, {
      requirement: { name: '编辑端点测试', power: 'USB-C' },
    })
    const service = new HermodCanvasService(store)
    const withTree = service.proposeTree(canvas.id)
    const tree = withTree.tree!
    const root = tree.cards.find((card) => card.id === tree.rootId)!
    const power = tree.cards.find((card) => card.title === '供电与能源')!
    const mcu = tree.cards.find((card) => card.title === '主控单元')!

    const moved = await dispatchCanvas(service, 'tree.move', {
      canvasId: canvas.id,
      cardId: mcu.id,
      parentId: power.id,
      index: 0,
    })
    expect(moved.ok).toBe(true)
    if (!moved.ok) return
    const movedCanvas = moved.value as { tree?: { cards: { id: string; parentId: string | null }[] } }
    expect(movedCanvas.tree?.cards.find((card) => card.id === mcu.id)?.parentId).toBe(power.id)

    const connected = await dispatchCanvas(service, 'tree.connect', {
      canvasId: canvas.id,
      from: power.id,
      to: root.id,
      kind: 'depends',
      label: '供电依赖',
    })
    expect(connected.ok).toBe(true)
    if (!connected.ok) return
    const connectedCanvas = connected.value as { tree?: { edges: { from: string; to: string }[] } }
    expect(
      connectedCanvas.tree?.edges.some(
        (edge) => edge.from === power.id && edge.to === root.id,
      ),
    ).toBe(true)

    const accepted = await dispatchCanvas(service, 'tree.card.status', {
      canvasId: canvas.id,
      cardId: root.id,
      status: 'Accepted',
    })
    expect(accepted.ok).toBe(true)
    if (!accepted.ok) return
    const acceptedCanvas = accepted.value as {
      tree?: { cards: { id: string; status: string }[] }
    }
    expect(acceptedCanvas.tree?.cards.find((card) => card.id === root.id)?.status).toBe(
      'Accepted',
    )

    const invalid = await dispatchCanvas(service, 'tree.card.status', {
      canvasId: canvas.id,
      cardId: root.id,
      status: 'Frozen',
    })
    expect(invalid).toMatchObject({ ok: false, error: { code: 'CANVAS_TREE_INVALID' } })
  })
})

describe('selection candidates and binding', () => {
  const candidate = {
    id: 'lcsc_C2913203',
    mpn: 'ESP32-S3-WROOM-1-N8R8',
    manufacturer: 'Espressif',
    selectionTypes: ['compute.mcu'],
    attributes: { voltageMin: 3, voltageMax: 3.6, interfaces: 'I2C,UART,SPI,GPIO' },
    ports: [
      { id: 'power-in', kind: 'power' as const, direction: 'in' as const },
      { id: 'i2c', kind: 'data' as const, direction: 'bidir' as const },
      { id: 'uart', kind: 'data' as const, direction: 'bidir' as const },
    ],
    offers: [{ supplier: 'LCSC', stock: 1520, unitPrice: 18.5, currency: 'CNY' }],
    evidence: [{ kind: 'datasheet' as const, url: 'https://example.test/esp32.pdf' }],
    tier: 'A',
    confidence: 'medium',
    source: 'lcsc',
  }

  const alternateCandidate = {
    ...candidate,
    id: 'lcsc_C2040',
    mpn: 'RP2040',
    manufacturer: 'Raspberry Pi',
    attributes: { ...candidate.attributes, package: 'QFN-56' },
  }

  function makeService(seen: unknown[]): { service: HermodCanvasService; store: CanvasStore } {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runCandidates: async (input) => {
        seen.push(input)
        const candidates =
          input.mpn?.toLowerCase() === 'rp2040' ? [alternateCandidate] : [candidate]
        return {
          candidates,
          count: candidates.length,
          contractBomRows: input.bom.length,
          libraryVersion: 'mimir-candidates@0.1.0',
        }
      },
    })
    return { service, store }
  }

  it('searches with the card selection type and contract BOM, then binds', async () => {
    const seen: unknown[] = []
    const { service, store } = makeService(seen)
    const canvas = store.open({ stage: 'sourcing' })
    store.setContract(canvas.id, {
      bom: [{ mpn: 'LOCKED-1', manufacturer: 'Acme', quantity: 2 }],
    })
    const withTree = service.proposeTree(canvas.id)
    const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!

    const outcome = await service.candidates(canvas.id, { cardId: mcu.id })
    expect(seen[0]).toMatchObject({
      selectionType: 'compute.mcu',
      bom: [{ mpn: 'LOCKED-1', manufacturer: 'Acme', quantity: 2 }],
    })
    expect(outcome.candidates[0]?.mpn).toBe('ESP32-S3-WROOM-1-N8R8')
    expect(outcome.contractBomRows).toBe(1)
    expect(outcome.selectionType).toBe('compute.mcu')

    const bound = service.bindSelection(canvas.id, {
      cardId: mcu.id,
      candidate,
      quantity: 2,
      rationale: '主控余量充足',
    })
    const boundCard = bound.tree!.cards.find((card) => card.id === mcu.id)!
    expect(boundCard.selection).toMatchObject({
      mpn: 'ESP32-S3-WROOM-1-N8R8',
      selectionType: 'compute.mcu',
      quantity: 2,
      locked: true,
      source: 'lcsc',
    })
    expect(boundCard.alternates).toEqual([])

    const alternated = service.addAlternate(canvas.id, {
      cardId: mcu.id,
      candidate: {
        ...candidate,
        id: 'lcsc_C2040',
        mpn: 'RP2040',
        manufacturer: 'Raspberry Pi',
      },
      reason: '缺货替代',
    })
    expect(
      alternated.tree!.cards.find((card) => card.id === mcu.id)?.alternates,
    ).toMatchObject([{ mpn: 'RP2040', reason: '缺货替代', source: 'lcsc' }])

    expect(() =>
      service.addAlternate(canvas.id, { cardId: mcu.id, candidate }),
    ).toThrowError(CanvasError)
    expect(() =>
      service.bindSelection(canvas.id, {
        cardId: mcu.id,
        candidate: { ...candidate, selectionTypes: ['interface.usb'] },
      }),
    ).toThrowError(/locked/)

    const unlocked = service.setSelectionLock(canvas.id, mcu.id, false)
    expect(
      unlocked.tree!.cards.find((card) => card.id === mcu.id)?.selection?.locked,
    ).toBe(false)
    expect(() =>
      service.bindSelection(canvas.id, {
        cardId: mcu.id,
        candidate: { ...candidate, selectionTypes: ['interface.usb'] },
      }),
    ).toThrowError(/not compatible/)

    service.setSelectionConstraints(canvas.id, mcu.id, [
      { attribute: 'voltageMax', max: 3 },
    ])
    const constrainedSearch = await service.candidates(canvas.id, { cardId: mcu.id })
    expect(constrainedSearch.candidates[0]?.eligibility).toMatchObject({
      eligible: false,
      unmetConstraints: [{ attribute: 'voltageMax', reason: '高于最大值 3' }],
    })
    const completeness = service.bomCompleteness(canvas.id)
    expect(completeness.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'BOM_CONSTRAINT_VIOLATION' })]),
    )
    expect(() =>
      service.bindSelection(canvas.id, { cardId: mcu.id, candidate }),
    ).toThrowError(/selection constraints/)

    const compliant = {
      ...candidate,
      id: 'lcsc_LOWVOLT',
      mpn: 'LOW-VOLT-MCU',
      attributes: { ...candidate.attributes, voltageMax: 2.9 },
    }
    const rebound = service.bindSelection(canvas.id, { cardId: mcu.id, candidate: compliant })
    expect(
      rebound.tree!.cards.find((card) => card.id === mcu.id)?.selection?.mpn,
    ).toBe('LOW-VOLT-MCU')

    const removed = service.removeAlternate(canvas.id, mcu.id, 'rp2040')
    expect(
      removed.tree!.cards.find((card) => card.id === mcu.id)?.alternates,
    ).toEqual([])
  })

  async function openSelectionReview(): Promise<{
    service: HermodCanvasService
    store: CanvasStore
    canvasId: string
    cardId: string
    review: { id: string; options: { id: string }[] }
  }> {
    const seen: unknown[] = []
    const { service, store } = makeService(seen)
    const canvas = store.open({ stage: 'sourcing' })
    const withTree = service.proposeTree(canvas.id)
    const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!
    service.bindSelection(canvas.id, { cardId: mcu.id, candidate, quantity: 2 })
    service.addAlternate(canvas.id, {
      cardId: mcu.id,
      candidate: alternateCandidate,
      reason: '缺货替代',
    })
    service.setSelectionLock(canvas.id, mcu.id, false)

    const reported = service.reportDebug(withTree.id, {
      symptom: 'USB 供电不稳定',
      cardIds: [mcu.id],
    })
    const resolved = service.resolveDebugCase(
      withTree.id,
      reported.case.id,
      'passed',
      '示波器实测 5.02V，纹波 18mV',
    )
    const proposal = service
      .debugUpgrades(withTree.id, resolved.case.id)
      .find((entry) => entry.cardId === mcu.id)!
    const applied = service.applyDebugUpgrades(withTree.id, resolved.case.id, [proposal.id])
    const appliedNode = applied.decisionNodes[0]!
    const answered = await service.answer(withTree.id, appliedNode.id, { optionId: 'apply' })
    const review = answered.decisionNodes.find(
      (node) => node.field === `selection-review.${mcu.id}`,
    )!
    return {
      service,
      store,
      canvasId: withTree.id,
      cardId: mcu.id,
      review: review as unknown as { id: string; options: { id: string }[] },
    }
  }

  it('switches to an alternate through a selection review after an upgrade', async () => {
    const { service, canvasId, cardId, review } = await openSelectionReview()
    expect(review.options.map((option) => option.id)).toEqual([
      'keep',
      'switch:RP2040',
      'defer',
    ])

    const switched = await service.answer(canvasId, review.id, {
      optionId: 'switch:RP2040',
    })
    const card = switched.tree!.cards.find((entry) => entry.id === cardId)!
    expect(card.selection?.mpn).toBe('RP2040')
    expect(card.alternates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mpn: 'ESP32-S3-WROOM-1-N8R8', reason: '原主选型' }),
      ]),
    )
    expect(card.contract.selectionReviews).toEqual([
      expect.objectContaining({
        choice: 'switch',
        previousMpn: 'ESP32-S3-WROOM-1-N8R8',
        selectedMpn: 'RP2040',
      }),
    ])
  })

  it('keeps the primary selection and records the review outcome', async () => {
    const { service, canvasId, cardId, review } = await openSelectionReview()
    const kept = await service.answer(canvasId, review.id, { optionId: 'keep' })
    const card = kept.tree!.cards.find((entry) => entry.id === cardId)!
    expect(card.selection?.mpn).toBe('ESP32-S3-WROOM-1-N8R8')
    expect(card.contract.selectionReviews).toEqual([
      expect.objectContaining({ choice: 'keep', selectedMpn: 'ESP32-S3-WROOM-1-N8R8' }),
    ])
    expect(kept.riskHotspots).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: { kind: 'contract-field', path: `selection-review.${cardId}` } }),
      ]),
    )
  })

  it('defers a selection review with a warning hotspot and no selection change', async () => {
    const { service, canvasId, cardId, review } = await openSelectionReview()
    const deferred = await service.answer(canvasId, review.id, { optionId: 'defer' })
    const card = deferred.tree!.cards.find((entry) => entry.id === cardId)!
    expect(card.selection?.mpn).toBe('ESP32-S3-WROOM-1-N8R8')
    expect(card.contract.selectionReviews).toEqual([
      expect.objectContaining({ choice: 'defer' }),
    ])
    expect(deferred.riskHotspots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'Warning',
          target: { kind: 'contract-field', path: `selection-review.${cardId}` },
        }),
      ]),
    )
  })

  it('rejects an ineligible switch before resolving the decision', async () => {
    const { service, store, canvasId, cardId, review } = await openSelectionReview()
    service.setSelectionConstraints(canvasId, cardId, [
      { attribute: 'voltageMax', max: 3 },
    ])

    await expect(
      service.answer(canvasId, review.id, { optionId: 'switch:RP2040' }),
    ).rejects.toMatchObject({ code: 'CANVAS_SELECTION_INVALID' })

    const after = store.get(canvasId)
    expect(after.decisionNodes.find((node) => node.id === review.id)?.resolution).toBeUndefined()
    expect(
      after.tree!.cards.find((entry) => entry.id === cardId)?.selection?.mpn,
    ).toBe('ESP32-S3-WROOM-1-N8R8')
  })

  it('undoes a switch review and restores the previous primary', async () => {
    const { service, canvasId, cardId, review } = await openSelectionReview()
    await service.answer(canvasId, review.id, { optionId: 'switch:RP2040' })

    await expect(service.undoSelectionReview(canvasId, { cardId })).rejects.toMatchObject({
      code: 'CANVAS_SELECTION_INVALID',
    })
    service.setSelectionLock(canvasId, cardId, false)

    const undone = await service.undoSelectionReview(canvasId, { cardId })
    expect(undone.restoredMpn).toBe('ESP32-S3-WROOM-1-N8R8')
    const card = undone.snapshot.tree!.cards.find((entry) => entry.id === cardId)!
    expect(card.selection?.mpn).toBe('ESP32-S3-WROOM-1-N8R8')
    expect(card.alternates).toEqual(
      expect.arrayContaining([expect.objectContaining({ mpn: 'RP2040' })]),
    )
    expect(card.contract.selectionReviews).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          choice: 'undo',
          undoesDecisionId: review.id,
          selectedMpn: 'ESP32-S3-WROOM-1-N8R8',
        }),
      ]),
    )
    expect(
      service.selectionReviews(canvasId).cards.find((entry) => entry.cardId === cardId)
        ?.undoable,
    ).toBeUndefined()
  })

  it('batch-resolves pending reviews and exposes review history', async () => {
    const { service, store, canvasId, cardId, review } = await openSelectionReview()
    const tree = store.get(canvasId).tree!
    const firmware = tree.cards.find((card) => card.title === '固件架构')!
    service.setTreeCardSelectionType(canvasId, firmware.id, 'compute.mcu')
    service.bindSelection(canvasId, {
      cardId: firmware.id,
      candidate,
      quantity: 1,
    })
    service.setSelectionLock(canvasId, firmware.id, false)
    store.recordClarifications(canvasId, [
      {
        field: `selection-review.${firmware.id}`,
        title: `选型复核：${firmware.title}`,
        evidence: '批量测试',
        options: [
          {
            id: 'keep',
            label: '保留',
            description: '保留主选型。',
            cost: 'low',
            risk: 'low',
            downstream: [],
          },
          {
            id: 'defer',
            label: '暂缓',
            description: '暂缓。',
            cost: 'low',
            risk: 'medium',
            downstream: [],
          },
        ],
      },
    ])

    const before = service.selectionReviews(canvasId)
    expect(before.pendingCount).toBe(2)
    expect(before.cards.map((entry) => entry.cardId).sort()).toEqual(
      [cardId, firmware.id].sort(),
    )

    const batch = await service.batchSelectionReviews(canvasId, { action: 'defer' })
    expect(batch.resolved).toHaveLength(2)
    for (const entry of batch.resolved) {
      const card = batch.snapshot.tree!.cards.find((candidate) => candidate.id === entry.cardId)!
      expect(card.contract.selectionReviews).toEqual([
        expect.objectContaining({ choice: 'defer' }),
      ])
    }
    const after = service.selectionReviews(canvasId)
    expect(after.pendingCount).toBe(0)
    expect(after.cards.every((entry) => entry.reviews.length > 0)).toBe(true)
    expect(
      after.cards.find((entry) => entry.cardId === cardId)?.reviews[0]?.decisionId,
    ).toBe(review.id)

    const again = await service.batchSelectionReviews(canvasId, { action: 'keep' })
    expect(again.resolved).toEqual([])
    await expect(
      service.batchSelectionReviews(canvasId, {
        action: 'switch' as unknown as 'keep',
      }),
    ).rejects.toMatchObject({ code: 'CANVAS_INVALID_INPUT' })
  })

  it('batch-undoes the latest switches across multiple cards', async () => {
    const { service, store, canvasId, cardId, review } = await openSelectionReview()
    await service.answer(canvasId, review.id, { optionId: 'switch:RP2040' })

    const firmware = store
      .get(canvasId)
      .tree!.cards.find((card) => card.title === '固件架构')!
    service.setTreeCardSelectionType(canvasId, firmware.id, 'compute.mcu')
    service.bindSelection(canvasId, {
      cardId: firmware.id,
      candidate,
      quantity: 1,
    })
    service.addAlternate(canvasId, {
      cardId: firmware.id,
      candidate: alternateCandidate,
      reason: '缺货替代',
    })
    service.setSelectionLock(canvasId, firmware.id, false)
    store.recordClarifications(canvasId, [
      {
        field: `selection-review.${firmware.id}`,
        title: `选型复核：${firmware.title}`,
        evidence: '批量撤销测试',
        options: [
          {
            id: 'keep',
            label: '保留',
            description: '保留主选型。',
            cost: 'low',
            risk: 'low',
            downstream: [],
          },
          {
            id: 'switch:RP2040',
            label: '切换为 RP2040',
            description: '切换。',
            cost: 'medium',
            risk: 'medium',
            downstream: [],
          },
          {
            id: 'defer',
            label: '暂缓',
            description: '暂缓。',
            cost: 'low',
            risk: 'medium',
            downstream: [],
          },
        ],
      },
    ])
    const secondReview = store
      .get(canvasId)
      .decisionNodes.find(
        (node) =>
          node.field === `selection-review.${firmware.id}` &&
          node.resolution === undefined,
      )!
    await service.answer(canvasId, secondReview.id, { optionId: 'switch:RP2040' })

    const switched = store.get(canvasId)
    for (const id of [cardId, firmware.id]) {
      expect(
        switched.tree!.cards.find((card) => card.id === id)?.selection?.mpn,
      ).toBe('RP2040')
    }

    await expect(
      service.undoSelectionReviews(canvasId, { cardIds: [cardId, firmware.id] }),
    ).rejects.toMatchObject({ code: 'CANVAS_SELECTION_INVALID' })

    for (const id of [cardId, firmware.id]) {
      service.setSelectionLock(canvasId, id, false)
    }
    const batch = await service.undoSelectionReviews(canvasId, {})
    expect(batch.undone).toHaveLength(2)
    expect(batch.skipped).toEqual([])
    for (const id of [cardId, firmware.id]) {
      const card = batch.snapshot.tree!.cards.find((entry) => entry.id === id)!
      expect(card.selection?.mpn).toBe('ESP32-S3-WROOM-1-N8R8')
      expect(card.alternates).toEqual(
        expect.arrayContaining([expect.objectContaining({ mpn: 'RP2040' })]),
      )
    }
  })

  it('compares selection and review state across canvases', async () => {
    const { service, store } = makeService([])
    const openCanvas = (name: string, mpn: 'esp32' | 'rp2040') => {
      const canvas = store.open({ stage: 'sourcing' })
      store.setContract(canvas.id, { requirement: { name } })
      const withTree = service.proposeTree(canvas.id)
      const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!
      service.bindSelection(canvas.id, {
        cardId: mcu.id,
        candidate: mpn === 'esp32' ? candidate : alternateCandidate,
        quantity: 1,
      })
      return { canvasId: canvas.id, cardId: mcu.id }
    }
    const left = openCanvas('左画布', 'esp32')
    const right = openCanvas('右画布', 'rp2040')
    store.recordSelectionReview(left.canvasId, {
      cardId: left.cardId,
      decisionId: 'dn_left',
      choice: 'switch',
      previousMpn: 'ESP32-S3-WROOM-1-N8R8',
      selectedMpn: 'RP2040',
    })

    const compared = service.compareSelectionReviews([left.canvasId, right.canvasId])
    expect(compared.summary).toMatchObject({
      canvasCount: 2,
      cardCount: 1,
      differingCards: 1,
    })
    expect(compared.canvases.map((entry) => entry.title)).toEqual(['左画布', '右画布'])
    expect(compared.differences).toEqual([
      expect.objectContaining({
        title: '主控单元',
        kind: 'selection',
        values: [
          expect.objectContaining({ canvasId: left.canvasId, mpn: 'ESP32-S3-WROOM-1-N8R8' }),
          expect.objectContaining({ canvasId: right.canvasId, mpn: 'RP2040' }),
        ],
      }),
    ])
    expect(() => service.compareSelectionReviews([])).toThrowError(
      /at least one canvas/i,
    )
  })

  it('replays a source canvas selection onto a matching target card', () => {
    const { service, store } = makeService([])
    const openCanvas = () => {
      const canvas = store.open({ stage: 'sourcing' })
      const withTree = service.proposeTree(canvas.id)
      const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!
      return { canvasId: canvas.id, cardId: mcu.id }
    }
    const source = openCanvas()
    service.bindSelection(source.canvasId, {
      cardId: source.cardId,
      candidate,
      quantity: 2,
    })
    service.addAlternate(source.canvasId, {
      cardId: source.cardId,
      candidate: alternateCandidate,
      reason: '缺货替代',
    })
    service.setSelectionLock(source.canvasId, source.cardId, false)

    const target = openCanvas()
    service.bindSelection(target.canvasId, {
      cardId: target.cardId,
      candidate: alternateCandidate,
      quantity: 1,
    })
    service.setSelectionLock(target.canvasId, target.cardId, false)
    const targetRevision = store.get(target.canvasId).revision

    const plan = service.planSelectionReplay(target.canvasId, source.canvasId)
    expect(plan.summary).toEqual({ matched: 1, copyable: 1, skipped: 0 })
    expect(plan.actions).toEqual([
      expect.objectContaining({
        action: 'copy',
        cardId: target.cardId,
        sourceCardId: source.cardId,
        title: '主控单元',
        previousMpn: 'RP2040',
        sourceMpn: 'ESP32-S3-WROOM-1-N8R8',
        copySelection: true,
        copyAlternates: true,
      }),
    ])

    const outcome = service.applySelectionReplay(
      target.canvasId,
      { sourceCanvasId: source.canvasId },
      targetRevision,
    )
    expect(outcome.skipped).toEqual([])
    expect(outcome.applied).toEqual([
      {
        cardId: target.cardId,
        title: '主控单元',
        previousMpn: 'RP2040',
        selectedMpn: 'ESP32-S3-WROOM-1-N8R8',
      },
    ])
    expect(outcome.snapshot.revision).toBe(targetRevision + 1)
    const card = outcome.snapshot.tree!.cards.find((entry) => entry.id === target.cardId)!
    expect(card.selection).toMatchObject({
      mpn: 'ESP32-S3-WROOM-1-N8R8',
      quantity: 2,
      locked: false,
    })
    expect(card.alternates).toEqual([
      expect.objectContaining({ mpn: 'RP2040', reason: '缺货替代' }),
    ])
    expect(card.contract.selectionReviews).toEqual([
      expect.objectContaining({
        decisionId: `sync:${source.canvasId}:${source.cardId}`,
        cardId: target.cardId,
        choice: 'sync',
        previousMpn: 'RP2040',
        selectedMpn: 'ESP32-S3-WROOM-1-N8R8',
      }),
    ])

    const again = service.planSelectionReplay(target.canvasId, source.canvasId)
    expect(again.actions).toEqual([
      expect.objectContaining({ action: 'skip', reason: '已与源画布一致' }),
    ])
    const noop = service.applySelectionReplay(target.canvasId, {
      sourceCanvasId: source.canvasId,
    })
    expect(noop.applied).toEqual([])
    expect(noop.snapshot.revision).toBe(outcome.snapshot.revision)
  })

  it('skips locked or constraint-violating replay targets', () => {
    const { service, store } = makeService([])
    const openCanvas = () => {
      const canvas = store.open({ stage: 'sourcing' })
      const withTree = service.proposeTree(canvas.id)
      const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!
      return { canvasId: canvas.id, cardId: mcu.id }
    }
    const source = openCanvas()
    service.bindSelection(source.canvasId, {
      cardId: source.cardId,
      candidate,
      quantity: 1,
    })
    service.setSelectionLock(source.canvasId, source.cardId, false)

    const target = openCanvas()
    service.bindSelection(target.canvasId, {
      cardId: target.cardId,
      candidate: alternateCandidate,
      quantity: 1,
    })
    const lockedPlan = service.planSelectionReplay(target.canvasId, source.canvasId)
    expect(lockedPlan.actions).toEqual([
      expect.objectContaining({
        action: 'skip',
        reason: '目标主选型已锁定，需先解锁',
      }),
    ])

    service.setSelectionLock(target.canvasId, target.cardId, false)
    service.setSelectionConstraints(target.canvasId, target.cardId, [
      { attribute: 'package', equals: 'QFN-56' },
    ])
    const constrained = service.planSelectionReplay(target.canvasId, source.canvasId)
    expect(constrained.actions).toEqual([
      expect.objectContaining({
        action: 'skip',
        reason: '源选型不满足目标卡片约束：package 缺少属性值',
      }),
    ])

    const outcome = service.applySelectionReplay(target.canvasId, {
      sourceCanvasId: source.canvasId,
    })
    expect(outcome.applied).toEqual([])
    expect(outcome.skipped).toHaveLength(1)
    expect(outcome.snapshot.revision).toBe(store.get(target.canvasId).revision)

    expect(() =>
      service.planSelectionReplay(source.canvasId, source.canvasId),
    ).toThrowError(/different from the target/i)
    expect(() =>
      service.applySelectionReplay(
        target.canvasId,
        { sourceCanvasId: source.canvasId },
        store.get(target.canvasId).revision - 1,
      ),
    ).toThrowError(CanvasError)
  })

  it('dispatches replay plan and apply endpoints', async () => {
    const { service, store } = makeService([])
    const canvas = store.open({ stage: 'sourcing' })
    const withTree = service.proposeTree(canvas.id)
    const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!
    const other = store.open({ stage: 'sourcing' })
    service.proposeTree(other.id)
    const otherMcu = store.get(other.id).tree!.cards.find((card) => card.title === '主控单元')!
    service.bindSelection(other.id, {
      cardId: otherMcu.id,
      candidate,
      quantity: 1,
    })
    service.setSelectionLock(other.id, otherMcu.id, false)

    const planned = await dispatchCanvas(service, 'selection.reviews.replay.plan', {
      canvasId: canvas.id,
      sourceCanvasId: other.id,
    })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect((planned.value as { summary: unknown }).summary).toEqual({
      matched: 1,
      copyable: 1,
      skipped: 0,
    })

    const applied = await dispatchCanvas(service, 'selection.reviews.replay.apply', {
      canvasId: canvas.id,
      sourceCanvasId: other.id,
      expectedRevision: store.get(canvas.id).revision,
    })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const value = applied.value as {
      applied: { cardId: string }[]
      snapshot: { tree: { cards: { id: string; selection?: { mpn: string } }[] } }
    }
    expect(value.applied).toHaveLength(1)
    expect(value.applied[0]!.cardId).toBe(mcu.id)
    expect(
      value.snapshot.tree.cards.find((card) => card.id === mcu.id)?.selection?.mpn,
    ).toBe('ESP32-S3-WROOM-1-N8R8')
  })

  it('refreshes simulated quotes and recomputes BOM risks', async () => {
    const store = makeStore()
    const calls: Record<string, unknown>[] = []
    const service = new HermodCanvasService(store, {
      runQuotes: async (input) => {
        calls.push(input)
        const scenario = input.scenario ?? 'normal'
        return {
          supplier: 'SIMULATED',
          scenario,
          retrievedAt: '2026-12-08T00:00:00.000Z',
          quotes:
            scenario === 'no-offer'
              ? []
              : [
                  {
                    supplier: 'SIMULATED',
                    sku: 'SIM-TEST',
                    stock: scenario === 'shortage' ? 1 : 5000,
                    moq: 1,
                    leadTimeDays: scenario === 'shortage' ? 45 : 5,
                    unitPrice: 10,
                    currency: 'CNY',
                    retrievedAt: '2026-12-08T00:00:00.000Z',
                  },
                ],
          libraryVersion: 'mimir-simulated-quotes@0.1.0',
        }
      },
    })
    const canvas = store.open({ stage: 'sourcing' })
    const withTree = service.proposeTree(canvas.id)
    const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!
    service.bindSelection(canvas.id, { cardId: mcu.id, candidate, quantity: 2 })

    const refreshed = await service.refreshQuotes(canvas.id, { scenario: 'shortage' })
    expect(calls[0]).toMatchObject({
      mpn: candidate.mpn,
      manufacturer: candidate.manufacturer,
      quantity: 2,
      scenario: 'shortage',
    })
    expect(refreshed).toMatchObject({
      supplier: 'SIMULATED',
      scenario: 'shortage',
      retrievedAt: '2026-12-08T00:00:00.000Z',
    })
    expect(refreshed.quotes[0]).toMatchObject({
      cardId: mcu.id,
      mpn: candidate.mpn,
      quantity: 2,
    })
    const card = refreshed.snapshot.tree!.cards.find((entry) => entry.id === mcu.id)!
    expect(card.selection?.offers[0]).toMatchObject({
      supplier: 'SIMULATED',
      stock: 1,
      leadTimeDays: 45,
    })
    const bom = service.bom(canvas.id)
    expect(bom.rows.find((row) => row.mpn === candidate.mpn)?.risks).toEqual(
      expect.arrayContaining(['INSUFFICIENT_STOCK', 'LONG_LEAD_TIME']),
    )

    const dispatched = await dispatchCanvas(service, 'quotes.refresh', {
      canvasId: canvas.id,
      cardId: mcu.id,
      scenario: 'no-offer',
    })
    expect(dispatched.ok).toBe(true)
    const noOffer = service.bom(canvas.id)
    expect(noOffer.rows.find((row) => row.mpn === candidate.mpn)?.risks).toContain(
      'NO_OFFER',
    )
  })

  it('wraps quote provider failures without touching the canvas', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runQuotes: async () => {
        throw new Error('quote provider exploded')
      },
    })
    const canvas = store.open({ stage: 'sourcing' })
    const withTree = service.proposeTree(canvas.id)
    const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!
    const bound = service.bindSelection(canvas.id, { cardId: mcu.id, candidate, quantity: 2 })

    await expect(service.refreshQuotes(canvas.id, { scenario: 'normal' })).rejects.toMatchObject(
      { code: 'CANVAS_QUOTES_UNAVAILABLE', message: 'quote provider exploded' },
    )
    const after = store.get(canvas.id)
    expect(after.revision).toBe(bound.revision)
    const cardOf = (snapshot: typeof bound) =>
      snapshot.tree!.cards.find((entry) => entry.id === mcu.id)?.selection?.offers
    expect(cardOf(after)).toEqual(cardOf(bound))
  })

  it('generates a manufacturing package and re-checks readiness on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermod-mfg-'))
    const boardPath = join(dir, 'board.kicad_pcb')
    writeFileSync(boardPath, '(kicad_pcb)')
    const gerberDir = join(dir, 'gerber')
    const drillDir = join(dir, 'drill')
    mkdirSync(gerberDir)
    mkdirSync(drillDir)
    const gerber = join(gerberDir, 'board-F_Cu.gtl')
    const edge = join(gerberDir, 'board-Edge_Cuts.gm1')
    const drill = join(drillDir, 'board.drl')
    const position = join(dir, 'position.csv')
    writeFileSync(gerber, 'G04*')
    writeFileSync(edge, 'G04*')
    writeFileSync(drill, 'M48')
    writeFileSync(position, 'Ref,Side\nR1,top\n')

    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runManufacturing: async () => ({
        schema_version: 'thor.evidence.v1',
        passed: true,
        tool: 'thor_export_manufacturing',
        library_version: 'hermod-thor-export-manufacturing@0.1.0',
        errors: [],
        evidence: [{ kind: 'gerber', detail: '2 files' }],
        details: {
          gerber: {
            directory: gerberDir,
            files: [
              { name: 'board-F_Cu.gtl', path: gerber, bytes: 4 },
              { name: 'board-Edge_Cuts.gm1', path: edge, bytes: 4 },
            ],
            fileCount: 2,
            bytes: 8,
            edgeCuts: true,
          },
          drill: {
            directory: drillDir,
            files: [{ name: 'board.drl', path: drill, bytes: 3 }],
            fileCount: 1,
            bytes: 3,
          },
          position: {
            path: position,
            bytes: 17,
            rowCount: 1,
            sideCounts: { top: 1, bottom: 0 },
          },
        },
      }),
      runDfm: async () => ({
        schema_version: 'thor.evidence.v1',
        passed: true,
        tool: 'thor_check_dfm',
        library_version: 'hermod-thor-dfm@0.1.0',
        errors: [],
        evidence: [{ kind: 'board', detail: '20 x 20 mm' }],
        details: {
          board: {
            segments: 4,
            closedPrimitives: 1,
            closed: true,
            widthMm: 20,
            heightMm: 20,
            bboxAreaMm2: 400,
          },
          panel: {
            checked: true,
            widthMm: 100,
            heightMm: 100,
            columns: 4,
            rows: 4,
            count: 16,
            utilization: 0.64,
          },
          impedance: {
            checked: true,
            stackup: {
              dielectricHeightMm: 0.2,
              traceThicknessMm: 0.035,
              dielectricConstant: 4.3,
            },
            rules: [
              {
                traceWidthMm: 0.3,
                targetOhm: 50,
                toleranceOhm: 5,
                computedOhm: 53.5,
                passed: true,
              },
            ],
          },
          checks: [{ code: 'EDGE_CUTS', passed: true, detail: '4 segments' }],
          warnings: [],
        },
      }),
    })
    const canvas = store.open({ stage: 'mechanical' })
    const withBoard = store.revise(canvas.id, {
      boardPath,
      manufacturingPanel: { widthMm: 100, heightMm: 100 },
      manufacturingImpedance: {
        stackup: {
          dielectricHeightMm: 0.2,
          traceThicknessMm: 0.035,
          dielectricConstant: 4.3,
        },
        rules: [{ traceWidthMm: 0.3, targetOhm: 50 }],
      },
    })
    const generated = await service.generateManufacturing(canvas.id)
    expect(generated.check.passed).toBe(true)
    expect(generated.check.totals).toMatchObject({ gerber: 2, drill: 1, positionRows: 1 })
    expect(generated.record.boardPath).toBe(boardPath)
    expect(generated.record.dfm).toMatchObject({
      passed: true,
      panel: { checked: true, count: 16 },
    })
    expect(generated.check.warnings.map((entry) => entry.code)).not.toContain(
      'MANUFACTURING_DFM_UNAVAILABLE',
    )
    expect(generated.snapshot.revision).toBe(withBoard.snapshot.revision + 1)
    expect(generated.snapshot.state).toBe('Draft')
    expect(generated.snapshot.contract.manufacturing).toMatchObject({
      boardPath,
      totalBytes: 28,
    })

    const handoff = await service.manufacturingHandoff(
      canvas.id,
      generated.snapshot.revision,
    )
    expect(handoff.handoff).toMatchObject({
      transport: 'local',
      checksumAlgorithm: 'sha256',
      quantity: 5,
    })
    expect(handoff.handoff.files.map((file) => file.name)).toEqual([
      'board.kicad_pcb',
      'board-F_Cu.gtl',
      'board-Edge_Cuts.gm1',
      'board.drl',
      'position.csv',
    ])
    expect(handoff.handoff.files.every((file) => file.sha256.length === 64)).toBe(true)
    expect(handoff.snapshot.contract.manufacturingHandoff).toMatchObject({
      transport: 'local',
      totals: { files: 5 },
    })

    await expect(service.manufacturingOrder(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_MANUFACTURING_NOT_READY',
    })

    const quote = await service.manufacturingQuote(
      canvas.id,
      { quantity: 100, scenario: 'express' },
      handoff.snapshot.revision,
    )
    expect(quote.quote).toMatchObject({
      supplier: 'SIMULATED_BOARD_HOUSE',
      scenario: 'express',
      currency: 'CNY',
      quantity: 100,
      panelCount: 16,
      boardWidthMm: 20,
      boardHeightMm: 20,
    })
    expect(quote.quote.totalPrice).toBeGreaterThan(quote.quote.unitPrice)
    expect(quote.snapshot.revision).toBe(handoff.snapshot.revision + 1)
    expect(quote.snapshot.state).toBe('Draft')
    expect(quote.snapshot.contract.manufacturingQuote).toMatchObject({
      scenario: 'express',
      quantity: 100,
    })

    await expect(
      service.manufacturingQuote(canvas.id, { scenario: 'overnight' }),
    ).rejects.toMatchObject({ code: 'CANVAS_INVALID_INPUT' })
    expect(store.get(canvas.id).revision).toBe(quote.snapshot.revision)

    const ordered = await service.manufacturingOrder(canvas.id, quote.snapshot.revision)
    expect(ordered.order).toMatchObject({
      supplier: 'SIMULATED_BOARD_HOUSE',
      status: 'simulated',
      quantity: 100,
      currency: 'CNY',
    })
    expect(ordered.order.orderId).toMatch(/^SIM-[0-9A-F]{8}$/)
    expect(ordered.order.packageSha256).toHaveLength(64)
    expect(ordered.snapshot.revision).toBe(quote.snapshot.revision + 1)
    expect(ordered.snapshot.contract.manufacturingOrderReceipt).toMatchObject({
      orderId: ordered.order.orderId,
      status: 'simulated',
    })

    rmSync(gerber)
    const dispatched = await dispatchCanvas(service, 'manufacturing.check', {
      canvasId: canvas.id,
    })
    expect(dispatched.ok).toBe(true)
    if (dispatched.ok) {
      const value = dispatched.value as { check: { passed: boolean; errors: { code: string }[] } }
      expect(value.check.passed).toBe(false)
      expect(value.check.errors.map((entry) => entry.code)).toContain(
        'MANUFACTURING_FILE_MISSING',
      )
    }
    const afterCheck = store.get(canvas.id)
    expect(afterCheck.revision).toBe(ordered.snapshot.revision + 1)
    await expect(service.manufacturingHandoff(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_MANUFACTURING_NOT_READY',
    })
  })

  it('rejects manufacturing generation without a board or a passing exporter', async () => {
    const store = makeStore()
    const noSource = new HermodCanvasService(store)
    const canvas = store.open({ stage: 'mechanical' })
    await expect(noSource.generateManufacturing(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_MANUFACTURING_SOURCE_MISSING',
    })

    const failing = new HermodCanvasService(store, {
      runManufacturing: async () => ({
        passed: false,
        tool: 'thor_export_manufacturing',
        library_version: 'test',
        errors: [{ code: 'KICAD_MISSING', message: 'no kicad' }],
        evidence: [],
        details: {},
      }),
    })
    const withBoard = store.revise(canvas.id, { boardPath: '/tmp/board.kicad_pcb' })
    const failure = await failing
      .generateManufacturing(canvas.id)
      .catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'CANVAS_MANUFACTURING_FAILED' })
    expect((failure as Error).message).toContain('KICAD_MISSING')
    expect(store.get(canvas.id).revision).toBe(withBoard.snapshot.revision)
  })

  it('promotes an alternate only after re-checking candidate constraints', async () => {
    const seen: unknown[] = []
    const { service, store } = makeService(seen)
    const canvas = store.open({ stage: 'sourcing' })
    const withTree = service.proposeTree(canvas.id)
    const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!

    service.bindSelection(canvas.id, { cardId: mcu.id, candidate, quantity: 2 })
    service.addAlternate(canvas.id, {
      cardId: mcu.id,
      candidate: alternateCandidate,
      reason: '缺货替代',
    })
    await expect(service.promoteAlternate(canvas.id, mcu.id, 'RP2040')).rejects.toThrow(
      /locked/,
    )

    service.setSelectionLock(canvas.id, mcu.id, false)
    const promoted = await service.promoteAlternate(canvas.id, mcu.id, 'RP2040')
    const card = promoted.tree!.cards.find((entry) => entry.id === mcu.id)!
    expect(card.selection).toMatchObject({
      mpn: 'RP2040',
      manufacturer: 'Raspberry Pi',
      quantity: 2,
    })
    expect(card.alternates).toEqual([
      expect.objectContaining({ mpn: 'ESP32-S3-WROOM-1-N8R8', reason: '原主选型' }),
    ])
    expect(seen.some((entry) => (entry as { mpn?: string }).mpn === 'RP2040')).toBe(true)

    await expect(service.promoteAlternate(canvas.id, mcu.id, 'ESP32-S3-WROOM-1-N8R8')).rejects.toThrow(
      /locked/,
    )

    const exported = service.bomExport(canvas.id)
    expect(exported.rowCount).toBe(1)
    expect(exported.csv).toContain('RP2040')
    const dispatchedExport = await dispatchCanvas(service, 'bom.export', {
      canvasId: canvas.id,
    })
    expect(dispatchedExport.ok).toBe(true)
    if (dispatchedExport.ok) {
      expect((dispatchedExport.value as { filename: string }).filename).toMatch(
        /^hermod-bom-\d{4}-\d{2}-\d{2}\.csv$/,
      )
    }
  })

  it('rejects selection calls when Mimir is not mounted', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'sourcing' })
    const service = new HermodCanvasService(store)
    await expect(service.candidates(canvas.id, {})).rejects.toMatchObject({
      code: 'CANVAS_SELECTION_UNAVAILABLE',
    })
  })

  it('dispatches selection endpoints', async () => {
    const seen: unknown[] = []
    const { service, store } = makeService(seen)
    const canvas = store.open({ stage: 'sourcing' })
    const withTree = service.proposeTree(canvas.id)
    const mcu = withTree.tree!.cards.find((card) => card.title === '主控单元')!

    const types = await dispatchCanvas(service, 'selection.types', {})
    expect(types.ok).toBe(true)
    if (!types.ok) return
    expect((types.value as unknown[]).length).toBeGreaterThanOrEqual(18)

    const search = await dispatchCanvas(service, 'selection.candidates', {
      canvasId: canvas.id,
      cardId: mcu.id,
    })
    expect(search.ok).toBe(true)

    const bind = await dispatchCanvas(service, 'selection.bind', {
      canvasId: canvas.id,
      cardId: mcu.id,
      candidate,
      quantity: 1,
    })
    expect(bind.ok).toBe(true)
    if (!bind.ok) return
    const bound = bind.value as { tree?: { cards: { id: string; selection?: { mpn: string } }[] } }
    expect(bound.tree?.cards.find((card) => card.id === mcu.id)?.selection?.mpn).toBe(
      'ESP32-S3-WROOM-1-N8R8',
    )
  })
})

describe('debug sessions', () => {
  it('localizes a symptom, confirms suggestions and emits debug-confirmed once', () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'debug' })
    store.setContract(canvas.id, {
      requirement: { name: '调试测试', power: 'USB-C 供电，电池可拆' },
    })
    const events: string[] = []
    const service = new HermodCanvasService(store, {
      onEvent: (event) => events.push(event.action),
    })
    service.proposeTree(canvas.id)

    const reported = service.reportDebug(canvas.id, {
      symptom: 'USB 供电不稳，插上电池后掉压',
    })
    expect(reported.case.status).toBe('open')
    expect(reported.case.candidateCardIds.length).toBeGreaterThan(0)
    expect(reported.case.suggestions.length).toBeGreaterThan(0)
    expect(events).toContain('debug-reported')

    let current = reported.snapshot
    for (const suggestion of reported.case.suggestions) {
      const result = service.confirmDebugSuggestion(
        canvas.id,
        reported.case.id,
        suggestion.id,
        `实测证据 ${suggestion.id}`,
        true,
        current.revision,
      )
      current = result.snapshot
    }
    const confirmed = current.debugCases?.find((entry) => entry.id === reported.case.id)
    expect(confirmed?.status).toBe('confirmed')
    expect(confirmed?.resolution).toBe('passed')
    expect(events.filter((action) => action === 'debug-confirmed')).toHaveLength(1)

    expect(() =>
      service.confirmDebugSuggestion(
        canvas.id,
        reported.case.id,
        reported.case.suggestions[0]!.id,
        '',
        true,
      ),
    ).toThrowError(CanvasError)
  })

  it('dispatches debug report and explicit resolution', async () => {
    const store = makeStore()
    const canvas = store.open({ stage: 'debug' })
    store.setContract(canvas.id, { requirement: { name: '调试端点' } })
    const service = new HermodCanvasService(store)
    const withTree = service.proposeTree(canvas.id)

    const reported = await dispatchCanvas(service, 'debug.report', {
      canvasId: canvas.id,
      symptom: '显示不亮',
      expectedRevision: withTree.revision,
    })
    expect(reported.ok).toBe(true)
    if (!reported.ok) return
    const result = reported.value as { case: { id: string }; snapshot: { revision: number } }

    const resolved = await dispatchCanvas(service, 'debug.resolve', {
      canvasId: canvas.id,
      caseId: result.case.id,
      resolution: 'passed',
      evidence: '重新插接 FPC 后显示正常',
      expectedRevision: result.snapshot.revision,
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    const resolvedValue = resolved.value as {
      case: { status: string; resolution: string }
    }
    expect(resolvedValue.case).toMatchObject({ status: 'confirmed', resolution: 'passed' })

    const cases = await dispatchCanvas(service, 'debug.cases', { canvasId: canvas.id })
    expect(cases.ok).toBe(true)

    const upgrades = await dispatchCanvas(service, 'debug.upgrades', {
      canvasId: canvas.id,
      caseId: result.case.id,
    })
    expect(upgrades.ok).toBe(true)
    if (!upgrades.ok) return
    const listed = upgrades.value as { id: string; cardId: string }[]
    expect(listed.length).toBeGreaterThan(0)

    const applied = await dispatchCanvas(service, 'debug.apply-upgrades', {
      canvasId: canvas.id,
      caseId: result.case.id,
      upgradeIds: [listed[0]!.id],
    })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const appliedValue = applied.value as {
      snapshot: { state: string; decisionNodes: { field: string; title: string }[] }
      decisionNodes: { field: string }[]
    }
    expect(appliedValue.snapshot.state).toBe('Draft')
    expect(appliedValue.decisionNodes[0]?.field).toBe(`upgrade.${listed[0]!.cardId}`)
    expect(appliedValue.snapshot.decisionNodes.some((node) =>
      node.title.startsWith('升级提案：'),
    )).toBe(true)

    const conflict = await dispatchCanvas(service, 'debug.apply-upgrades', {
      canvasId: canvas.id,
      caseId: result.case.id,
      upgradeIds: [listed[0]!.id],
      expectedRevision: 1,
    })
    expect(conflict.ok).toBe(false)
    if (conflict.ok) return
    expect(conflict.error.code).toBe('CANVAS_REVISION_CONFLICT')
  })

  it('runs the firmware manifest check and persists its report', async () => {
    const root = mkdtempSync(join(tmpdir(), 'heimdall-firmware-service-'))
    writeFileSync(
      join(root, 'hermod.firmware.json'),
      JSON.stringify({ language: 'c', target: 'esp32-s3', entry: 'main.c' }),
      'utf8',
    )
    writeFileSync(join(root, 'main.c'), 'int main(void) { return 0; }', 'utf8')
    const store = makeStore()
    const canvas = store.open({ stage: 'debug' })
    store.setContract(canvas.id, { firmwarePath: root })
    const service = new HermodCanvasService(store)

    const outcome = await service.firmwareCheck(canvas.id)
    expect(outcome.report).toMatchObject({
      passed: true,
      library_version: 'hermod-firmware-check@0.2.0',
    })
    expect(outcome.snapshot.contract.firmwareCheck).toMatchObject({
      passed: true,
      manifest: { language: 'c', target: 'esp32-s3', entry: 'main.c' },
    })

    const missing = store.open({ stage: 'debug' })
    await expect(service.firmwareCheck(missing.id)).rejects.toThrowError(CanvasError)
  })

  it('builds firmware through the Brokkr runner and persists config + result', async () => {
    const root = mkdtempSync(join(tmpdir(), 'heimdall-firmware-build-'))
    writeFileSync(
      join(root, 'hermod.firmware.json'),
      JSON.stringify({ language: 'c', target: 'native', entry: 'main.c' }),
      'utf8',
    )
    writeFileSync(join(root, 'main.c'), 'int main(void) { return 0; }', 'utf8')
    const store = makeStore()
    const canvas = store.open({ stage: 'debug' })
    store.setContract(canvas.id, { firmwarePath: root })
    const calls: Record<string, unknown>[] = []
    const service = new HermodCanvasService(store, {
      runFirmware: async (request) => {
        calls.push(request)
        return {
          passed: true,
          tool: 'brokkr_firmware_build',
          library_version: 'hermod-brokkr-platformio@0.1.0',
          evidence: [{ kind: 'artifact', detail: 'program (16 bytes)' }],
          errors: [],
          details: {
            exitCode: 0,
            artifacts: [{ environment: 'fake', name: 'program', bytes: 16 }],
          },
        }
      },
    })

    const revision = service.get(canvas.id).revision
    const outcome = await service.firmwareBuild(
      canvas.id,
      { environment: 'fake', clean: true },
      revision,
    )
    expect(calls[0]).toMatchObject({
      projectDir: root,
      environment: 'fake',
      clean: true,
    })
    expect(outcome.build).toMatchObject({
      passed: true,
      tool: 'brokkr_firmware_build',
      library_version: 'hermod-brokkr-platformio@0.1.0',
    })
    expect(outcome.snapshot.revision).toBe(revision + 1)
    expect(outcome.snapshot.contract.firmwareBuild).toMatchObject({
      environment: 'fake',
      clean: true,
    })
    expect(outcome.snapshot.contract.firmwareBuildResult).toMatchObject({
      passed: true,
      details: { exitCode: 0 },
    })
  })

  it('refuses to build without Brokkr and leaves the revision untouched', async () => {
    const root = mkdtempSync(join(tmpdir(), 'heimdall-firmware-norunner-'))
    writeFileSync(
      join(root, 'hermod.firmware.json'),
      JSON.stringify({ language: 'c', target: 'native', entry: 'main.c' }),
      'utf8',
    )
    writeFileSync(join(root, 'main.c'), 'int main(void) { return 0; }', 'utf8')
    const store = makeStore()
    const canvas = store.open({ stage: 'debug' })
    store.setContract(canvas.id, { firmwarePath: root })
    const service = new HermodCanvasService(store)

    const revision = service.get(canvas.id).revision
    await expect(service.firmwareBuild(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_FIRMWARE_UNAVAILABLE',
    })
    expect(service.get(canvas.id).revision).toBe(revision)
  })

  it('skips the build when the manifest check already fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'heimdall-firmware-skip-'))
    const store = makeStore()
    const canvas = store.open({ stage: 'debug' })
    store.setContract(canvas.id, { firmwarePath: root })
    let called = false
    const service = new HermodCanvasService(store, {
      runFirmware: async () => {
        called = true
        throw new Error('must not build')
      },
    })

    const outcome = await service.firmwareBuild(canvas.id)
    expect(called).toBe(false)
    expect(outcome.report.passed).toBe(false)
    expect(outcome.build).toBeUndefined()
    expect(outcome.snapshot.contract.firmwareBuildResult).toBeNull()
  })

  it('dispatches firmware.build with an inline config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'heimdall-firmware-dispatch-'))
    writeFileSync(
      join(root, 'hermod.firmware.json'),
      JSON.stringify({ language: 'c', target: 'native', entry: 'main.c' }),
      'utf8',
    )
    writeFileSync(join(root, 'main.c'), 'int main(void) { return 0; }', 'utf8')
    const store = makeStore()
    const canvas = store.open({ stage: 'debug' })
    store.setContract(canvas.id, { firmwarePath: root })
    const service = new HermodCanvasService(store, {
      runFirmware: async () => ({
        passed: false,
        tool: 'brokkr_firmware_build',
        library_version: 'hermod-brokkr-platformio@0.1.0',
        evidence: [],
        errors: [{ code: 'FIRMWARE_BUILD_FAILED', message: 'error: board not found' }],
        details: { exitCode: 1 },
      }),
    })

    const outcome = await dispatchCanvas(service, 'firmware.build', {
      canvasId: canvas.id,
      build: { environment: 'native', timeoutSeconds: 120 },
    })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const value = outcome.value as {
      build?: { passed: boolean; errors: { code: string }[] }
      snapshot: { contract: { firmwareBuildResult?: { passed: boolean } } }
    }
    expect(value.build?.passed).toBe(false)
    expect(value.build?.errors[0]?.code).toBe('FIRMWARE_BUILD_FAILED')
    expect(value.snapshot.contract.firmwareBuildResult?.passed).toBe(false)
  })

  it('cross-checks firmware pins against the schematic netlist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'heimdall-firmware-pins-'))
    writeFileSync(
      join(root, 'hermod.firmware.json'),
      JSON.stringify({
        language: 'c',
        target: 'esp32-s3',
        entry: 'main.c',
        mcuRef: 'U1',
        pins: [{ pin: '1', net: 'SDA' }],
      }),
      'utf8',
    )
    writeFileSync(join(root, 'main.c'), 'int main(void) { return 0; }', 'utf8')
    const svgPath = join(root, 'schematic.svg')
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')

    const store = makeStore()
    const canvas = store.open({ stage: 'cross_domain' })
    store.setContract(canvas.id, {
      firmwarePath: root,
      schematicPath: '/tmp/hermod-connected.kicad_sch',
    })
    const service = new HermodCanvasService(store, {
      runSchematic: async () => ({
        passed: true,
        details: {
          svgPath,
          components: [{ ref: 'U1', value: 'MCU' }],
          nets: [{ code: '1', name: 'SDA', class: '', nodes: [] }],
          wires: [],
          pins: [
            { ref: 'U1', pin: '1', x: 0, y: 0, netCode: '1', netName: 'SDA' },
          ],
        },
      }),
    })

    const outcome = await service.firmwareCheck(canvas.id)
    expect(outcome.report).toMatchObject({
      passed: true,
      pinCheck: { mcuRef: 'U1', declared: 1, matched: 1, mismatched: 0, missing: 0 },
    })
    expect(outcome.snapshot.contract.firmwareCheck).toMatchObject({
      passed: true,
      pinCheck: { matched: 1 },
    })
  })

  it('applies upgrade decisions into the card contract and defers with a hotspot', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({ stage: 'proposal' })
    const tree = service.proposeTree(canvas.id, undefined, canvas.revision)
    const reported = service.reportDebug(tree.id, {
      symptom: 'USB 供电不稳定，插上电池后掉压',
    })
    const resolved = service.resolveDebugCase(
      tree.id,
      reported.case.id,
      'passed',
      '示波器测得 5.02V，纹波 18mV',
    )
    const proposals = service.debugUpgrades(tree.id, resolved.case.id)
    expect(proposals.length).toBeGreaterThan(1)
    const power = proposals.find((entry) => entry.kind === 'power-margin') ?? proposals[0]!
    const other = proposals.find((entry) => entry.id !== power.id)!

    const applied = service.applyDebugUpgrades(tree.id, resolved.case.id, [power.id])
    const appliedNode = applied.decisionNodes[0]!
    expect(appliedNode.upgrade).toMatchObject({
      proposalId: power.id,
      caseId: resolved.case.id,
      cardId: power.cardId,
      kind: power.kind,
    })

    const answered = await service.answer(tree.id, appliedNode.id, { optionId: 'apply' })
    const card = answered.tree?.cards.find((entry) => entry.id === power.cardId)
    expect(card?.contract.upgrades).toEqual([
      expect.objectContaining({ proposalId: power.id, kind: power.kind }),
    ])
    expect(card?.contract.acceptance).toContain(power.action)

    const again = await service.answer(tree.id, appliedNode.id, { optionId: 'apply' })
    const againCard = again.tree?.cards.find((entry) => entry.id === power.cardId)
    expect(againCard?.contract.upgrades).toHaveLength(1)

    const deferred = service.applyDebugUpgrades(tree.id, resolved.case.id, [other.id])
    const deferredNode = deferred.decisionNodes[0]!
    const deferredAnswer = await service.answer(tree.id, deferredNode.id, { optionId: 'defer' })
    const otherCard = deferredAnswer.tree?.cards.find((entry) => entry.id === other.cardId)
    expect(otherCard?.contract.deferredUpgrades).toEqual([
      expect.objectContaining({ proposalId: other.id }),
    ])
    expect(deferredAnswer.riskHotspots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'Warning',
          target: { kind: 'contract-field', path: `upgrade.${other.cardId}` },
        }),
      ]),
    )
  })

  it('long-polls canvas revisions for local and external writes', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'heimdall-watch-')), 'canvases.sqlite')
    const first = new HermodCanvasService(
      new CanvasStore({ persistence: new SqliteCanvasPersistence(path) }),
      { watchIntervalMs: 10 },
    )
    const second = new HermodCanvasService(
      new CanvasStore({ persistence: new SqliteCanvasPersistence(path) }),
      { watchIntervalMs: 10 },
    )
    const canvas = first.open({ stage: 'sourcing' })

    const immediate = await first.watch(canvas.id, canvas.revision - 1)
    expect(immediate).toMatchObject({ changed: true, revision: canvas.revision })

    const pending = first.watch(canvas.id, canvas.revision, { timeoutMs: 2000 })
    const revised = first.revise(canvas.id, { note: 'local' })
    await expect(pending).resolves.toMatchObject({
      changed: true,
      revision: revised.snapshot.revision,
    })

    const external = first.watch(canvas.id, revised.snapshot.revision, { timeoutMs: 2000 })
    second.sync()
    second.revise(canvas.id, { note: 'external' })
    await expect(external).resolves.toMatchObject({
      changed: true,
      revision: revised.snapshot.revision + 1,
    })

    const timedOut = await first.watch(canvas.id, revised.snapshot.revision + 1, {
      timeoutMs: 15,
    })
    expect(timedOut).toMatchObject({ changed: false })

    const dispatched = await dispatchCanvas(first, 'watch', {
      canvasId: canvas.id,
      since: 0,
      timeoutMs: 100,
    })
    expect(dispatched).toMatchObject({ ok: true, value: { changed: true } })
    first.dispose()
    second.dispose()
  })

  it('pushes revision changes to subscriptions for local and external writes', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'heimdall-subscribe-')), 'canvases.sqlite')
    const first = new HermodCanvasService(
      new CanvasStore({ persistence: new SqliteCanvasPersistence(path) }),
      { watchIntervalMs: 10 },
    )
    const second = new HermodCanvasService(
      new CanvasStore({ persistence: new SqliteCanvasPersistence(path) }),
      { watchIntervalMs: 10 },
    )
    const canvas = first.open({ stage: 'sourcing' })

    const immediate: number[] = []
    const immediateSub = first.subscribe(canvas.id, canvas.revision - 1, {
      onRevision: (result) => immediate.push(result.revision),
    })
    expect(immediate).toEqual([canvas.revision])
    immediateSub.close()

    const received: number[] = []
    const quiet = first.subscribe(canvas.id, canvas.revision, {
      onRevision: (result) => received.push(result.revision),
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(received).toEqual([])

    const revised = first.revise(canvas.id, { note: 'local' })
    expect(received).toEqual([revised.snapshot.revision])
    // The same revision is never reported twice.
    first.sync()
    expect(received).toEqual([revised.snapshot.revision])

    // External process writes are picked up by the server poll timer.
    second.sync()
    second.revise(canvas.id, { note: 'external' })
    await expect
      .poll(() => received.at(-1), { timeout: 2000 })
      .toBe(revised.snapshot.revision + 1)

    quiet.close()
    const afterClose = first.revise(canvas.id, { note: 'after-close' })
    expect(afterClose.snapshot.revision).toBe(revised.snapshot.revision + 2)
    const callsAfterClose = received.length

    // Signal abort and service disposal both close subscriptions.
    const abortController = new AbortController()
    let aborted = 0
    const abortSub = first.subscribe(
      canvas.id,
      afterClose.snapshot.revision,
      { onRevision: () => (aborted += 1) },
      { signal: abortController.signal },
    )
    abortController.abort()
    first.revise(canvas.id, { note: 'after-abort' })
    expect(aborted).toBe(0)
    abortSub.close()

    let closed = 0
    first.subscribe(canvas.id, afterClose.snapshot.revision + 1, {
      onRevision: () => undefined,
      onClose: () => (closed += 1),
    })
    first.dispose()
    expect(closed).toBe(1)
    expect(received).toHaveLength(callsAfterClose)
    second.dispose()
  })

  it('syncs external rows and rejects stale writes across processes', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'heimdall-multiproc-')), 'canvases.sqlite')
    const first = new HermodCanvasService(
      new CanvasStore({ persistence: new SqliteCanvasPersistence(path) }),
    )
    const second = new HermodCanvasService(
      new CanvasStore({ persistence: new SqliteCanvasPersistence(path) }),
    )

    const created = second.open({ stage: 'sourcing' })
    const loaded = await dispatchCanvas(first, 'get', { canvasId: created.id })
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    const loadedSnapshot = loaded.value as { revision: number }

    const revised = second.revise(created.id, { note: 'second' }, loadedSnapshot.revision)
    const synced = await dispatchCanvas(first, 'get', { canvasId: created.id })
    expect(synced.ok).toBe(true)
    if (!synced.ok) return
    expect((synced.value as { revision: number }).revision).toBe(
      revised.snapshot.revision,
    )

    const stale = await dispatchCanvas(first, 'revise', {
      canvasId: created.id,
      patch: { note: 'first' },
      expectedRevision: loadedSnapshot.revision,
    })
    expect(stale).toMatchObject({ ok: false, error: { code: 'CANVAS_REVISION_CONFLICT' } })
  })

  it('exposes knowledge metrics read-only through the dispatcher', async () => {
    const store = makeStore()
    let calls = 0
    const stats = {
      version: 'hermod-recommendation-stats@0.1.0',
      totals: { decisions: 2, adopted: 1, deviated: 1, adoptionRate: 0.5 },
    }
    const service = new HermodCanvasService(store, {
      knowledgeMetrics: () => {
        calls += 1
        return stats
      },
    })
    const canvas = service.open({ stage: 'sourcing' })

    const dispatched = await dispatchCanvas(service, 'knowledge.metrics', {})
    expect(dispatched).toEqual({ ok: true, value: stats })
    expect(calls).toBe(1)
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
  })

  it('reports CANVAS_KNOWLEDGE_UNAVAILABLE when Mimir is missing', async () => {
    const service = new HermodCanvasService(makeStore())
    expect(await dispatchCanvas(service, 'knowledge.metrics', {})).toMatchObject({
      ok: false,
      error: { code: 'CANVAS_KNOWLEDGE_UNAVAILABLE' },
    })
    const failing = new HermodCanvasService(makeStore(), {
      knowledgeMetrics: () => {
        throw new Error('mimir exploded')
      },
    })
    expect(await dispatchCanvas(failing, 'knowledge.metrics', {})).toMatchObject({
      ok: false,
      error: { code: 'CANVAS_KNOWLEDGE_UNAVAILABLE' },
    })
  })

  it('exposes the deterministic design spec read-only through the dispatcher', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Dispatcher Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
      },
    })

    const dispatched = await dispatchCanvas(service, 'design.spec', {
      canvasId: canvas.id,
    })
    expect(dispatched.ok).toBe(true)
    if (!dispatched.ok) return
    expect(dispatched.value).toMatchObject({
      version: 'hermod-design-spec@0.1.0',
      requirement: { name: 'Dispatcher Node' },
      power: { source: 'usb', inputVoltageV: 5 },
    })
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
  })

  it('generates a real schematic and writes schematicPath back as Draft', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const seen: { spec: Record<string, unknown>; outputPath: string; validate?: boolean }[] = []
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runGenerateSchematic: async (request) => {
        seen.push(request)
        return {
          passed: true,
          tool: 'thor_generate_schematic',
          library_version: 'hermod-thor-generate-schematic@0.1.0',
          evidence: [{ kind: 'erc', detail: '0 error(s)' }],
          errors: [],
          details: {
            schematicPath: request.outputPath,
            componentCount: 7,
            erc: { passed: true, errors: [] },
          },
        }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Environmental Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
          interfaces: 'I2C',
        },
      },
    })

    const outcome = await service.generateDesign(canvas.id)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.validate).toBe(true)
    expect(seen[0]?.spec.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'power-input' }),
        expect.objectContaining({ id: 'mcu' }),
      ]),
    )
    expect(seen[0]?.outputPath).toBe(join(root, canvas.id, 'schematic.kicad_sch'))
    expect(outcome.schematicPath).toBe(seen[0]?.outputPath)
    expect(outcome.generation.passed).toBe(true)
    expect(outcome.snapshot.state).toBe('Draft')
    expect(outcome.snapshot.revision).toBe(canvas.revision + 1)
    expect(outcome.snapshot.contract.schematicPath).toBe(outcome.schematicPath)
    expect(outcome.snapshot.contract.design).toMatchObject({
      version: 'hermod-design-spec@0.1.0',
      schematic: {
        path: outcome.schematicPath,
        tool: 'thor_generate_schematic',
        componentCount: 7,
      },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('rejects incomplete design specs before calling the executor', async () => {
    const store = makeStore()
    let called = 0
    const service = new HermodCanvasService(store, {
      runGenerateSchematic: async () => {
        called += 1
        return { passed: true }
      },
    })
    const canvas = service.open({ stage: 'proposal' })

    await expect(service.generateDesign(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_DESIGN_INCOMPLETE',
    })
    expect(called).toBe(0)
  })

  it('returns a structured failure when schematic generation fails', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runGenerateSchematic: async () => ({
        passed: false,
        tool: 'thor_generate_schematic',
        library_version: 'hermod-thor-generate-schematic@0.1.0',
        evidence: [],
        errors: [{ code: 'ERC_ERROR', message: 'pin_not_connected: R1' }],
        details: {},
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Failing Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
      },
    })

    await expect(service.generateDesign(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_DESIGN_GENERATION_FAILED',
      message: expect.stringContaining('ERC_ERROR'),
    })
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
    expect(service.get(canvas.id).contract.schematicPath).toBeUndefined()
  })

  it('generates a real PCB and writes boardPath back as Draft', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const seen: { spec: Record<string, unknown>; outputPath: string; validate?: boolean }[] = []
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runGenerateSchematic: async (request) => ({
        passed: true,
        tool: 'thor_generate_schematic',
        library_version: 'hermod-thor-generate-schematic@0.1.0',
        evidence: [],
        errors: [],
        details: { schematicPath: request.outputPath, componentCount: 6, erc: { passed: true } },
      }),
      runGenerateBoard: async (request) => {
        seen.push(request)
        return {
          passed: true,
          tool: 'thor_generate_board',
          library_version: 'hermod-thor-generate-board@0.1.0',
          evidence: [{ kind: 'drc', detail: '0 error(s), 0 unconnected' }],
          errors: [],
          details: {
            boardPath: request.outputPath,
            componentCount: 6,
            netCount: 5,
            trackCount: 23,
            viaCount: 18,
            placement: 'grid',
            columns: 3,
            rows: 2,
            fitsEnvelope: true,
            envelope: { widthMm: 120, depthMm: 80, heightMm: 30 },
            routingMetrics: {
              hpwlMm: 220.16,
              riserLengthMm: 424.9,
              busLengthMm: 172.16,
              totalTrackLengthMm: 597.06,
            },
            laneOrder: ['+3V3', 'GND', 'VIN', 'SCL', 'SDA'],
            connectorCount: 1,
            connectors: [
              {
                id: 'J1',
                reference: 'J1',
                kind: 'power-input',
                edge: 'front',
                positionMm: -16.65,
                widthMm: 10,
                depthMm: 10,
                heightMm: 6,
                centerMm: [-16.65, -21.08],
              },
            ],
            drc: { passed: true, errors: [], warnings: [] },
          },
        }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Environmental Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
          interfaces: 'I2C',
        },
      },
    })

    const schematic = await service.generateDesign(canvas.id)
    const outcome = await service.generateBoard(canvas.id)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.validate).toBe(true)
    expect(seen[0]?.outputPath).toBe(join(root, canvas.id, 'board.kicad_pcb'))
    expect(outcome.boardPath).toBe(seen[0]?.outputPath)
    expect(outcome.generation.passed).toBe(true)
    expect(outcome.snapshot.state).toBe('Draft')
    expect(outcome.snapshot.revision).toBe(schematic.snapshot.revision + 1)
    expect(outcome.snapshot.contract.boardPath).toBe(outcome.boardPath)
    expect(outcome.snapshot.contract.schematicPath).toBe(schematic.schematicPath)
    expect(outcome.snapshot.contract.design).toMatchObject({
      version: 'hermod-design-spec@0.1.0',
      schematic: { path: schematic.schematicPath },
      board: {
        path: outcome.boardPath,
        tool: 'thor_generate_board',
        componentCount: 6,
        netCount: 5,
        trackCount: 23,
        viaCount: 18,
        placement: 'grid',
        columns: 3,
        rows: 2,
        fitsEnvelope: true,
        envelope: { widthMm: 120, depthMm: 80, heightMm: 30 },
        routingMetrics: {
          hpwlMm: 220.16,
          riserLengthMm: 424.9,
          busLengthMm: 172.16,
          totalTrackLengthMm: 597.06,
        },
        laneOrder: ['+3V3', 'GND', 'VIN', 'SCL', 'SDA'],
        connectorCount: 1,
        connectors: [
          {
            id: 'J1',
            kind: 'power-input',
            edge: 'front',
            positionMm: -16.65,
            widthMm: 10,
            heightMm: 6,
          },
        ],
        drc: { passed: true },
      },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('returns a structured failure when board generation fails', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runGenerateBoard: async () => ({
        passed: false,
        tool: 'thor_generate_board',
        library_version: 'hermod-thor-generate-board@0.1.0',
        evidence: [],
        errors: [{ code: 'DRC_UNCONNECTED', message: 'unconnected pad U2.3' }],
        details: {},
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Failing Board',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
          interfaces: 'I2C',
        },
      },
    })

    await expect(service.generateBoard(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_BOARD_GENERATION_FAILED',
      message: expect.stringContaining('DRC_UNCONNECTED'),
    })
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
    expect(service.get(canvas.id).contract.boardPath).toBeUndefined()
  })

  it('reports a too-small mechanical envelope without moving the revision', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runGenerateBoard: async () => ({
        passed: false,
        tool: 'thor_generate_board',
        library_version: 'hermod-thor-generate-board@0.1.0',
        errors: [
          {
            code: 'BOARD_ENVELOPE_TOO_SMALL',
            message: 'design needs at least 43.52 x 90.16 mm inside a 30 x 20 mm envelope',
          },
        ],
        evidence: [],
        details: {},
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Tiny Enclosure',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '30x20x10 mm enclosure',
          power: 'USB 5 V',
          interfaces: 'I2C',
        },
      },
    })

    await expect(service.generateBoard(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_BOARD_ENVELOPE_TOO_SMALL',
      message: expect.stringContaining('30 x 20 mm'),
    })
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
    expect(service.get(canvas.id).contract.boardPath).toBeUndefined()
  })

  it('dispatches design.generate with artifact=board', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runGenerateBoard: async (request) => ({
        passed: true,
        tool: 'thor_generate_board',
        library_version: 'hermod-thor-generate-board@0.1.0',
        evidence: [],
        errors: [],
        details: { boardPath: request.outputPath, componentCount: 5, drc: { passed: true } },
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Dispatch Board',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
      },
    })

    const dispatched = await dispatchCanvas(service, 'design.generate', {
      canvasId: canvas.id,
      artifact: 'board',
    })
    expect(dispatched.ok).toBe(true)
    if (!dispatched.ok) return
    expect(dispatched.value).toMatchObject({
      boardPath: join(root, canvas.id, 'board.kicad_pcb'),
      spec: { version: 'hermod-design-spec@0.1.0' },
      generation: { passed: true },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('exports the generated board as STEP and writes stepPath back as Draft', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const seen: { projectPath: string; outputPath?: string }[] = []
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runExportStep: async (request) => {
        seen.push(request)
        return {
          passed: true,
          tool: 'thor_export_step',
          library_version: 'hermod-thor-export-step@0.1.0',
          errors: [],
          evidence: [{ kind: 'step', detail: '42672 bytes' }],
          details: {
            outputPath: request.outputPath,
            resolvedOutputPath: request.outputPath,
            exitCode: 0,
            bytes: 42672,
          },
        }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Environmental Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
          interfaces: 'I2C',
        },
        boardPath: '/designs/board.kicad_pcb',
      },
    })

    const outcome = await service.generateStep(canvas.id)
    expect(seen).toEqual([
      {
        projectPath: '/designs/board.kicad_pcb',
        outputPath: join(root, canvas.id, 'board.step'),
      },
    ])
    expect(outcome.stepPath).toBe(seen[0]?.outputPath)
    expect(outcome.generation.passed).toBe(true)
    expect(outcome.snapshot.revision).toBe(canvas.revision + 1)
    expect(outcome.snapshot.contract.stepPath).toBe(outcome.stepPath)
    expect(outcome.snapshot.contract.design).toMatchObject({
      version: 'hermod-design-spec@0.1.0',
      step: {
        path: outcome.stepPath,
        tool: 'thor_export_step',
        bytes: 42672,
      },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('rejects STEP export before a board exists', async () => {
    const store = makeStore()
    let called = 0
    const service = new HermodCanvasService(store, {
      runExportStep: async () => {
        called += 1
        return { passed: true }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'No Board',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
      },
    })

    await expect(service.generateStep(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_DESIGN_INCOMPLETE',
      message: expect.stringContaining('boardPath'),
    })
    expect(called).toBe(0)
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
  })

  it('returns a structured failure when STEP export fails', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runExportStep: async () => ({
        passed: false,
        tool: 'thor_export_step',
        library_version: 'hermod-thor-export-step@0.1.0',
        errors: [{ code: 'STEP_EXPORT_FAILED', message: 'kicad-cli failed' }],
        evidence: [],
        details: {},
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Failing STEP',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
        boardPath: '/designs/board.kicad_pcb',
      },
    })

    await expect(service.generateStep(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_STEP_GENERATION_FAILED',
      message: expect.stringContaining('STEP_EXPORT_FAILED'),
    })
    expect(service.get(canvas.id).contract.stepPath).toBeUndefined()
  })

  it('dispatches design.generate with artifact=step', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runExportStep: async (request) => ({
        passed: true,
        tool: 'thor_export_step',
        library_version: 'hermod-thor-export-step@0.1.0',
        errors: [],
        evidence: [],
        details: { resolvedOutputPath: request.outputPath, bytes: 10 },
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Dispatch STEP',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
        boardPath: '/designs/board.kicad_pcb',
      },
    })

    const dispatched = await dispatchCanvas(service, 'design.generate', {
      canvasId: canvas.id,
      artifact: 'step',
    })
    expect(dispatched.ok).toBe(true)
    if (!dispatched.ok) return
    expect(dispatched.value).toMatchObject({
      stepPath: join(root, canvas.id, 'board.step'),
      spec: { version: 'hermod-design-spec@0.1.0' },
      generation: { passed: true },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('generates an enclosure around the board STEP and writes the gate interior', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const seen: {
      envelope: { min: number[]; max: number[] }
      boardStepPath: string
      outputPath?: string
      connectors?: {
        id: string
        kind?: string
        edge: string
        positionMm: number
        widthMm: number
        heightMm: number
      }[]
      ventilation?: {
        edges?: string[]
        perEdge?: number
        slotWidthMm?: number
        slotHeightMm?: number
      }
      lid?: { thicknessMm?: number; vents?: boolean }
    }[] = []
    const LID = {
      path: '/tmp/hermod-design/cv/enclosure-lid.step',
      thicknessMm: 2,
      outer: { min: [-41.16, -35.08, 5.52], max: [41.16, 35.08, 7.52] },
      fitsEnvelope: true,
      bytes: 12345,
      volumeMm3: 7205.8,
      vents: true,
      ventCount: 12,
      ventSlots: [],
    }
    const VENT = {
      id: 'vent-left-1',
      edge: 'left',
      positionMm: -25,
      widthMm: 2,
      heightMm: 6.52,
      zMinMm: 0.76,
      zMaxMm: 7.28,
      min: [-41.16, -26, 0.76],
      max: [-39.16, -24, 7.28],
    }
    const OPENING = {
      id: 'J1',
      kind: 'power-input',
      edge: 'front',
      positionMm: -16.65,
      widthMm: 12,
      heightMm: 4,
      zMinMm: 1.52,
      zMaxMm: 5.52,
      min: [-22.65, -35.08, 1.52],
      max: [-10.65, -33.08, 5.52],
    }
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runGenerateEnclosure: async (request) => {
        seen.push(request)
        return {
          passed: true,
          tool: 'magni_generate_enclosure',
          library_version: 'hermod-magni-generate-enclosure@0.1.0',
          errors: [],
          evidence: [{ kind: 'enclosure', detail: 'open-top shell' }],
          details: {
            enclosurePath: request.outputPath,
            interior: { min: [-39.16, -33.08, -3], max: [39.16, 33.08, 5.52] },
            outer: { min: [-41.16, -35.08, -5], max: [41.16, 35.08, 5.52] },
            envelope: request.envelope,
            wallThicknessMm: 2,
            clearanceMm: 4,
            floorThicknessMm: 2,
            supportCount: 4,
            supports: [{ id: 'support-1', x: -31.16, y: -25.08 }],
            openingCount: 1,
            openings: [OPENING],
            ventCount: 1,
            vents: [VENT],
            lid: LID,
            fitsEnvelope: true,
            bytes: 45592,
          },
        }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Enclosed Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '120x80x30 mm enclosure with lid',
          power: 'USB 5 V',
          interfaces: 'I2C',
        },
        stepPath: '/designs/board.step',
        design: {
          board: {
            connectors: [
              {
                id: 'J1',
                kind: 'power-input',
                edge: 'front',
                positionMm: -16.65,
                widthMm: 10,
                heightMm: 6,
              },
              { id: '', edge: 'front', positionMm: 0, widthMm: 10, heightMm: 6 },
              { id: 'BAD', edge: 'top', positionMm: 0, widthMm: 10, heightMm: 6 },
              { id: 'J1', edge: 'back', positionMm: 0, widthMm: 10, heightMm: 6 },
            ],
          },
        },
      },
    })

    const outcome = await service.generateEnclosure(canvas.id)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.boardStepPath).toBe('/designs/board.step')
    expect(seen[0]?.envelope).toEqual({ min: [-60, -40, -15], max: [60, 40, 15] })
    expect(seen[0]?.connectors).toEqual([
      {
        id: 'J1',
        kind: 'power-input',
        edge: 'front',
        positionMm: -16.65,
        widthMm: 10,
        heightMm: 6,
      },
    ])
    expect(seen[0]?.outputPath).toBe(join(root, canvas.id, 'enclosure.step'))
    expect(seen[0]?.ventilation).toEqual({
      edges: ['left', 'right', 'back'],
      perEdge: 5,
      slotWidthMm: 2,
      slotHeightMm: 8,
    })
    expect(seen[0]?.lid).toEqual({ thicknessMm: 2, vents: true })
    expect(outcome.enclosurePath).toBe(seen[0]?.outputPath)
    expect(outcome.generation.passed).toBe(true)
    expect(outcome.snapshot.state).toBe('Draft')
    expect(outcome.snapshot.revision).toBe(canvas.revision + 1)
    expect(outcome.snapshot.contract.stepPath).toBe('/designs/board.step')
    expect(outcome.snapshot.contract.enclosure).toMatchObject({
      path: outcome.enclosurePath,
      interior: { min: [-39.16, -33.08, -3], max: [39.16, 33.08, 5.52] },
      wallThicknessMm: 2,
      supportCount: 4,
      openingCount: 1,
      openings: [OPENING],
      ventCount: 1,
      vents: [VENT],
      lid: LID,
      fitsEnvelope: true,
      bytes: 45592,
      tool: 'magni_generate_enclosure',
    })
    expect(outcome.snapshot.contract.design).toMatchObject({
      version: 'hermod-design-spec@0.1.0',
      enclosure: {
        path: outcome.enclosurePath,
        interior: { min: [-39.16, -33.08, -3], max: [39.16, 33.08, 5.52] },
        wallThicknessMm: 2,
        supportCount: 4,
        openingCount: 1,
        openings: [OPENING],
        ventCount: 1,
        vents: [VENT],
        lid: LID,
      },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('rejects enclosure generation before a board STEP exists', async () => {
    const store = makeStore()
    let called = 0
    const service = new HermodCanvasService(store, {
      runGenerateEnclosure: async () => {
        called += 1
        return { passed: true }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'No STEP',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '120x80x30 mm enclosure',
          power: 'USB 5 V',
        },
      },
    })

    await expect(service.generateEnclosure(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_DESIGN_INCOMPLETE',
      message: expect.stringContaining('stepPath'),
    })
    expect(called).toBe(0)
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
  })

  it('maps a too-small enclosure envelope without moving the revision', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runGenerateEnclosure: async () => ({
        passed: false,
        tool: 'magni_generate_enclosure',
        library_version: 'hermod-magni-generate-enclosure@0.1.0',
        errors: [
          {
            code: 'ENCLOSURE_ENVELOPE_TOO_SMALL',
            message: 'enclosure needs at least 82.32 x 70.16 x 10.52 mm around the board',
          },
        ],
        evidence: [],
        details: {},
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Tiny Enclosure',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '30x20x10 mm enclosure',
          power: 'USB 5 V',
        },
        stepPath: '/designs/board.step',
      },
    })

    await expect(service.generateEnclosure(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL',
      message: expect.stringContaining('82.32'),
    })
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
    expect(service.get(canvas.id).contract.enclosure).toBeUndefined()
  })

  it('dispatches design.generate with artifact=enclosure', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runGenerateEnclosure: async (request) => ({
        passed: true,
        tool: 'magni_generate_enclosure',
        library_version: 'hermod-magni-generate-enclosure@0.1.0',
        errors: [],
        evidence: [],
        details: {
          enclosurePath: request.outputPath,
          interior: { min: [-1, -1, -1], max: [1, 1, 1] },
          outer: { min: [-3, -3, -3], max: [3, 3, 3] },
          wallThicknessMm: 2,
          supportCount: 4,
          fitsEnvelope: true,
          bytes: 10,
        },
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Dispatch Enclosure',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '120x80x30 mm enclosure',
          power: 'USB 5 V',
        },
        stepPath: '/designs/board.step',
      },
    })

    const dispatched = await dispatchCanvas(service, 'design.generate', {
      canvasId: canvas.id,
      artifact: 'enclosure',
    })
    expect(dispatched.ok).toBe(true)
    if (!dispatched.ok) return
    expect(dispatched.value).toMatchObject({
      enclosurePath: join(root, canvas.id, 'enclosure.step'),
      interior: { min: [-1, -1, -1], max: [1, 1, 1] },
      spec: { version: 'hermod-design-spec@0.1.0' },
      generation: { passed: true },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('generates a firmware project, checks its manifest and enables the build gate', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const seen: {
      outputDir: string
      firmware: { language: string; target: string; entry: string }
      environment?: string
    }[] = []
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runGenerateFirmware: async (request) => {
        seen.push(request)
        mkdirSync(join(request.outputDir, 'src'), { recursive: true })
        writeFileSync(
          join(request.outputDir, 'platformio.ini'),
          '[env:esp32s3]\nplatform = espressif32\n',
          'utf8',
        )
        writeFileSync(join(request.outputDir, 'src/main.c'), 'void app_main(void) {}\n', 'utf8')
        writeFileSync(
          join(request.outputDir, 'hermod.firmware.json'),
          JSON.stringify({
            language: request.firmware.language,
            target: request.firmware.target,
            entry: request.firmware.entry,
            sources: [request.firmware.entry],
          }),
          'utf8',
        )
        return {
          passed: true,
          tool: 'brokkr_generate_firmware',
          library_version: 'hermod-brokkr-generate-firmware@0.1.0',
          errors: [],
          evidence: [{ kind: 'files', detail: '4 files' }],
          details: {
            outputDir: request.outputDir,
            environment: 'esp32s3',
            target: 'esp32s3',
            language: 'c',
            entry: 'src/main.c',
            files: [{ name: 'platformio.ini', bytes: 42 }],
            bytes: 42,
            pinCount: 0,
            languageAdjusted: false,
          },
        }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Firmware Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '120x80x30 mm enclosure',
          power: 'USB 5 V',
          interfaces: 'I2C',
          constraints: { firmware: 'ESP-IDF 5.x' },
        },
      },
    })

    const outcome = await service.generateFirmware(canvas.id)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.outputDir).toBe(join(root, canvas.id, 'firmware'))
    expect(seen[0]?.firmware).toMatchObject({
      target: 'esp32s3',
      language: 'c',
      entry: 'src/main.c',
    })
    expect((seen[0]?.firmware as { pins?: unknown[] }).pins).toBeUndefined()
    expect(
      (seen[0]?.firmware as { i2cDevices?: unknown[] }).i2cDevices,
    ).toEqual([{ blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 }])
    expect(outcome.firmwarePath).toBe(seen[0]?.outputDir)
    expect(outcome.report.passed).toBe(true)
    expect(outcome.snapshot.revision).toBe(canvas.revision + 1)
    expect(outcome.snapshot.state).toBe('Draft')
    expect(outcome.snapshot.contract.firmwarePath).toBe(outcome.firmwarePath)
    expect(outcome.snapshot.contract.firmwareCheck).toMatchObject({ passed: true })
    expect(outcome.snapshot.contract.firmwareBuild).toMatchObject({
      projectDir: outcome.firmwarePath,
      environment: 'esp32s3',
    })
    expect(outcome.snapshot.contract.design).toMatchObject({
      version: 'hermod-design-spec@0.1.0',
      firmware: {
        path: outcome.firmwarePath,
        tool: 'brokkr_generate_firmware',
        target: 'esp32s3',
        language: 'c',
        entry: 'src/main.c',
        environment: 'esp32s3',
        pinCount: 0,
        i2cDevices: [{ blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 }],
      },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('declares scaffold firmware pins and cross-checks the schematic when present', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-fw-pins-'))
    const svgPath = join(root, 'schematic.svg')
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
    const seen: {
      firmware: {
        language: string
        target: string
        entry: string
        mcuRef?: string
        pins?: { pin: string; net: string; function?: string }[]
      }
    }[] = []
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runSchematic: async () => ({
        passed: true,
        details: {
          svgPath,
          components: [{ ref: 'U2', value: 'MCU' }],
          nets: [],
          wires: [],
          pins: [
            { ref: 'U2', pin: '1', x: 0, y: 0, netCode: '1', netName: '+3V3' },
            { ref: 'U2', pin: '2', x: 0, y: 1, netCode: '2', netName: 'GND' },
            { ref: 'U2', pin: '3', x: 0, y: 2, netCode: '3', netName: 'SDA' },
            { ref: 'U2', pin: '4', x: 0, y: 3, netCode: '4', netName: 'SCL' },
          ],
        },
      }),
      runGenerateFirmware: async (request) => {
        seen.push(request)
        mkdirSync(join(request.outputDir, 'src'), { recursive: true })
        writeFileSync(
          join(request.outputDir, 'platformio.ini'),
          '[env:esp32s3]\nplatform = espressif32\n',
          'utf8',
        )
        writeFileSync(join(request.outputDir, 'src/main.c'), 'int app_main(void) { return 0; }\n', 'utf8')
        writeFileSync(
          join(request.outputDir, 'hermod.firmware.json'),
          JSON.stringify({
            language: request.firmware.language,
            target: request.firmware.target,
            entry: request.firmware.entry,
            sources: [request.firmware.entry],
            ...(request.firmware.mcuRef === undefined ? {} : { mcuRef: request.firmware.mcuRef }),
            ...(request.firmware.pins === undefined ? {} : { pins: request.firmware.pins }),
          }),
          'utf8',
        )
        return {
          passed: true,
          tool: 'brokkr_generate_firmware',
          library_version: 'hermod-brokkr-generate-firmware@0.1.0',
          errors: [],
          evidence: [{ kind: 'files', detail: '5 files' }],
          details: {
            outputDir: request.outputDir,
            environment: 'esp32s3',
            target: 'esp32s3',
            language: 'c',
            entry: 'src/main.c',
            template: 'espidf-main',
            header: 'include/hermod_board.h',
            mcuRef: request.firmware.mcuRef ?? null,
            files: [{ name: 'platformio.ini', bytes: 42 }],
            bytes: 42,
            pinCount: request.firmware.pins?.length ?? 0,
            languageAdjusted: false,
          },
        }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Firmware Pin Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '120x80x30 mm enclosure',
          power: 'USB 5 V',
          interfaces: 'I2C',
          constraints: { firmware: 'ESP-IDF 5.x' },
        },
      },
    })
    store.setContract(canvas.id, { schematicPath: '/tmp/hermod-schematic.kicad_sch' })
    const beforeRevision = service.get(canvas.id).revision

    const outcome = await service.generateFirmware(canvas.id)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.firmware).toMatchObject({
      target: 'esp32s3',
      language: 'c',
      entry: 'src/main.c',
      mcuRef: 'U2',
      pins: [
        { pin: '1', net: '+3V3', function: 'power.vdd' },
        { pin: '2', net: 'GND', function: 'power.gnd' },
        { pin: '3', net: 'SDA', function: 'i2c.sda' },
        { pin: '4', net: 'SCL', function: 'i2c.scl' },
      ],
    })
    expect(outcome.report).toMatchObject({
      passed: true,
      manifest: { mcuRef: 'U2', pins: expect.arrayContaining([expect.objectContaining({ pin: '1', net: '+3V3' })]) },
      pinCheck: { mcuRef: 'U2', declared: 4, matched: 4, mismatched: 0, missing: 0 },
    })
    expect(outcome.snapshot.revision).toBe(beforeRevision + 1)
    expect(outcome.snapshot.contract.design).toMatchObject({
      firmware: {
        mcuRef: 'U2',
        template: 'espidf-main',
        header: 'include/hermod_board.h',
        pinCount: 4,
      },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('maps firmware generation failures without moving the revision', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runGenerateFirmware: async () => ({
        passed: false,
        tool: 'brokkr_generate_firmware',
        library_version: 'hermod-brokkr-generate-firmware@0.1.0',
        errors: [
          {
            code: 'FIRMWARE_TARGET_UNSUPPORTED',
            message: 'target "quantum" is not supported',
          },
        ],
        evidence: [],
        details: {},
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Unsupported Firmware',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '120x80x30 mm enclosure',
          power: 'USB 5 V',
        },
      },
    })

    await expect(service.generateFirmware(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_FIRMWARE_GENERATION_FAILED',
      message: expect.stringContaining('FIRMWARE_TARGET_UNSUPPORTED'),
    })
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
    expect(service.get(canvas.id).contract.firmwarePath).toBeUndefined()
  })

  it('reports firmware generation as unavailable without Brokkr', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'No Brokkr',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '120x80x30 mm enclosure',
          power: 'USB 5 V',
        },
      },
    })

    await expect(service.generateFirmware(canvas.id)).rejects.toMatchObject({
      code: 'CANVAS_FIRMWARE_UNAVAILABLE',
    })
    expect(service.get(canvas.id).revision).toBe(canvas.revision)
  })

  it('dispatches design.generate with artifact=firmware', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runGenerateFirmware: async (request) => {
        mkdirSync(join(request.outputDir, 'src'), { recursive: true })
        writeFileSync(join(request.outputDir, 'src/main.c'), 'int main(void) { return 0; }\n', 'utf8')
        writeFileSync(
          join(request.outputDir, 'hermod.firmware.json'),
          JSON.stringify({
            language: 'c',
            target: request.firmware.target,
            entry: request.firmware.entry,
            sources: [request.firmware.entry],
          }),
          'utf8',
        )
        return {
          passed: true,
          tool: 'brokkr_generate_firmware',
          library_version: 'hermod-brokkr-generate-firmware@0.1.0',
          errors: [],
          evidence: [],
          details: {
            outputDir: request.outputDir,
            environment: request.firmware.target,
            target: request.firmware.target,
            language: 'c',
            entry: request.firmware.entry,
            bytes: 10,
            pinCount: 0,
          },
        }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Dispatch Firmware',
          useCase: 'Temperature monitoring over USB 5 V.',
          form: '120x80x30 mm enclosure',
          power: 'USB 5 V',
        },
      },
    })

    const dispatched = await dispatchCanvas(service, 'design.generate', {
      canvasId: canvas.id,
      artifact: 'firmware',
    })
    expect(dispatched.ok).toBe(true)
    if (!dispatched.ok) return
    expect(dispatched.value).toMatchObject({
      firmwarePath: join(root, canvas.id, 'firmware'),
      report: { passed: true },
      spec: { version: 'hermod-design-spec@0.1.0' },
      generation: { passed: true },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('rejects an unknown design artifact before calling an executor', async () => {
    const store = makeStore()
    let called = 0
    const service = new HermodCanvasService(store, {
      runGenerateSchematic: async () => {
        called += 1
        return { passed: true }
      },
      runGenerateBoard: async () => {
        called += 1
        return { passed: true }
      },
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Dispatch Board',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
      },
    })

    const dispatched = await dispatchCanvas(service, 'design.generate', {
      canvasId: canvas.id,
      artifact: 'quantum',
    })
    expect(dispatched.ok).toBe(false)
    if (dispatched.ok) return
    expect(dispatched.error.code).toBe('CANVAS_INVALID_INPUT')
    expect(called).toBe(0)
  })

  it('dispatches design.generate with the generated schematic path', async () => {
    const store = makeStore()
    const root = mkdtempSync(join(tmpdir(), 'hermod-design-'))
    const service = new HermodCanvasService(store, {
      designRoot: root,
      runGenerateSchematic: async (request) => ({
        passed: true,
        tool: 'thor_generate_schematic',
        library_version: 'hermod-thor-generate-schematic@0.1.0',
        evidence: [],
        errors: [],
        details: { schematicPath: request.outputPath, componentCount: 5, erc: { passed: true } },
      }),
    })
    const canvas = service.open({
      stage: 'proposal',
      contract: {
        requirement: {
          name: 'Dispatch Node',
          useCase: 'Temperature monitoring over USB 5 V.',
          power: 'USB 5 V',
        },
      },
    })

    const dispatched = await dispatchCanvas(service, 'design.generate', {
      canvasId: canvas.id,
    })
    expect(dispatched.ok).toBe(true)
    if (!dispatched.ok) return
    expect(dispatched.value).toMatchObject({
      schematicPath: join(root, canvas.id, 'schematic.kicad_sch'),
      spec: { version: 'hermod-design-spec@0.1.0' },
      generation: { passed: true },
    })
    rmSync(root, { recursive: true, force: true })
  })
})

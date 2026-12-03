import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CanvasError, CanvasStore } from '../src/canvas.js'
import {
  HermodCanvasService,
  dispatchCanvas,
} from '../src/canvas-service.js'
import { createReviseProposalTool } from '../src/tools.js'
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
    expect(service.list()).toMatchObject([{ id: canvas.id, stage: 'sourcing' }])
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

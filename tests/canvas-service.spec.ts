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

  it('dispatches RPC endpoints and maps canvas errors', () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)

    const opened = dispatchCanvas(service, 'open', {
      stage: 'sourcing',
      graph: GRAPH,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const canvas = opened.value as { id: string; revision: number }

    const assigned = dispatchCanvas(service, 'assign', {
      canvasId: canvas.id,
      slotId: 'cpu',
      module: { kind: 'mcu', label: 'ESP32-S3' },
    })
    expect(assigned.ok).toBe(true)

    const missing = dispatchCanvas(service, 'assign', {
      canvasId: canvas.id,
      slotId: 'missing',
      module: { kind: 'mcu', label: 'x' },
    })
    expect(missing).toMatchObject({ ok: false, error: { code: 'CANVAS_SLOT_NOT_FOUND' } })

    const unknown = dispatchCanvas(service, 'nope', {})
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

  it('previews downstream executor checks for a module kind', () => {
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

    const dispatched = dispatchCanvas(service, 'impact', { kind: 'mcu' })
    expect(dispatched).toEqual({ ok: true, value: service.impact('mcu') })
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

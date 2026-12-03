import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CanvasError, CanvasStore } from '../src/canvas.js'
import { HermodCanvasService, dispatchCanvas } from '../src/canvas-service.js'
import type { HermodCanvasEvent } from '../src/events.js'
import {
  drawingContractPatch,
  drawingRecord,
  normalizeDrawingResult,
  resolveDrawingSource,
  type DrawingRecord,
} from '../src/drawings.js'

function makeStore(): CanvasStore {
  let counter = 0
  let tick = 0
  return new CanvasStore({
    now: () => `2026-12-03T00:00:${String(tick++).padStart(2, '0')}.000Z`,
    newId: () => `id${++counter}`,
  })
}

function passedResult(tool: string, details: Record<string, unknown>): Record<string, unknown> {
  return {
    passed: true,
    tool,
    library_version: `${tool}@0.1.0`,
    errors: [],
    evidence: [{ kind: 'drawing', detail: 'generated' }],
    details,
  }
}

describe('drawing source resolution', () => {
  it('maps each artifact to its contract field', () => {
    const contract = {
      schematicPath: '/tmp/project.kicad_sch',
      boardPath: '/tmp/project.kicad_pcb',
      stepPath: '/tmp/project.step',
    }
    const schematic = resolveDrawingSource(contract, 'schematic')
    expect(schematic.ok).toBe(true)
    if (schematic.ok) {
      expect(schematic.source.projectPath).toBe('/tmp/project.kicad_sch')
      expect(schematic.source.executor).toBe('thor')
    }

    const pcb = resolveDrawingSource(contract, 'pcb')
    expect(pcb.ok && pcb.source.projectPath).toBe('/tmp/project.kicad_pcb')

    const bom = resolveDrawingSource(contract, 'bom')
    expect(bom.ok && bom.source.projectPath).toBe('/tmp/project.kicad_sch')

    const step = resolveDrawingSource(contract, 'step')
    expect(step.ok && step.source.projectPath).toBe('/tmp/project.kicad_pcb')

    const mechanical = resolveDrawingSource(contract, 'mechanical-drawing')
    expect(mechanical.ok && mechanical.source.stepPath).toBe('/tmp/project.step')
    expect(mechanical.ok && mechanical.source.executor).toBe('magni')
  })

  it('falls back to contract parts for mechanical drawings', () => {
    const resolution = resolveDrawingSource(
      {
        parts: [
          { id: 'A', stepPath: '/tmp/a.step' },
          { id: 'B', stepPath: '/tmp/b.step' },
        ],
      },
      'mechanical-drawing',
    )
    expect(resolution.ok).toBe(true)
    if (resolution.ok) {
      expect(resolution.source.parts).toHaveLength(2)
      expect(resolution.source.field).toBe('parts')
    }
  })

  it('reports the missing contract field deterministically', () => {
    const resolution = resolveDrawingSource({}, 'pcb')
    expect(resolution.ok).toBe(false)
    if (!resolution.ok) {
      expect(resolution.field).toBe('boardPath')
      expect(resolution.message).toContain('boardPath')
    }

    const mechanical = resolveDrawingSource({ parts: 'nope' }, 'mechanical-drawing')
    expect(mechanical.ok).toBe(false)
    if (!mechanical.ok) expect(mechanical.field).toBe('stepPath')
  })
})

describe('drawing evidence normalization', () => {
  it('extracts the output path per artifact and builds the contract patch', () => {
    const pcb = normalizeDrawingResult(
      passedResult('thor_export_pcb', { svgPath: '/tmp/pcb.svg', bytes: 120 }),
    )
    const pcbRecord = drawingRecord('pcb', pcb, '2026-12-03T00:00:00.000Z')
    expect(pcbRecord.path).toBe('/tmp/pcb.svg')
    expect(pcbRecord.bytes).toBe(120)
    const pcbPatch = drawingContractPatch('pcb', pcbRecord)
    expect(pcbPatch.drawings).toEqual({
      pcb: {
        path: '/tmp/pcb.svg',
        at: '2026-12-03T00:00:00.000Z',
        tool: 'thor_export_pcb',
        passed: true,
        bytes: 120,
      },
    })
    expect(pcbPatch.stepPath).toBeUndefined()

    const step = normalizeDrawingResult(
      passedResult('thor_export_step', { resolvedOutputPath: '/out/board.step' }),
    )
    const stepRecord = drawingRecord('step', step, '2026-12-03T00:00:00.000Z')
    const stepPatch = drawingContractPatch('step', stepRecord)
    expect(stepPatch.stepPath).toBe('/out/board.step')
    expect(stepPatch.drawings).toEqual({
      step: {
        path: '/out/board.step',
        at: '2026-12-03T00:00:00.000Z',
        tool: 'thor_export_step',
        passed: true,
      },
    })
  })

  it('rejects malformed executor envelopes and missing output paths', () => {
    expect(() => normalizeDrawingResult({ passed: true })).toThrow(/invalid evidence envelope/)
    const noPath = normalizeDrawingResult(passedResult('thor_export_pcb', {}))
    expect(() => drawingRecord('pcb', noPath, '2026-12-03T00:00:00.000Z')).toThrow(
      /output path/,
    )
  })
})

describe('canvas drawing generation', () => {
  it('generates a PCB drawing, writes the index, and reopens Draft', async () => {
    const store = makeStore()
    const events: HermodCanvasEvent[] = []
    const calls: unknown[] = []
    const service = new HermodCanvasService(store, {
      onEvent: (event) => events.push(event),
      runDrawing: async (input) => {
        calls.push(input)
        return passedResult('thor_export_pcb', {
          svgPath: '/tmp/board-pcb.svg',
          bytes: 2048,
          format: 'svg',
        })
      },
    })
    let canvas = service.open({ stage: 'electrical', contract: { boardPath: '/tmp/board.kicad_pcb' } })
    canvas = store.recordGateReport(canvas.id, {
      stage: 'electrical',
      at: '2026-12-03T00:00:00.000Z',
      passed: true,
      blockingKind: 'none',
      checks: [],
      evidence: [],
    })

    const outcome = await service.generateDrawing(canvas.id, 'pcb', store.get(canvas.id).revision)

    expect(calls).toEqual([
      {
        artifact: 'pcb',
        source: {
          artifact: 'pcb',
          executor: 'thor',
          field: 'boardPath',
          projectPath: '/tmp/board.kicad_pcb',
        },
      },
    ])
    expect(outcome.tool).toBe('thor_export_pcb')
    expect(outcome.path).toBe('/tmp/board-pcb.svg')
    expect(outcome.bytes).toBe(2048)
    expect(outcome.canvas.revision).toBe(canvas.revision + 1)
    expect(outcome.canvas.state).toBe('Draft')
    expect(outcome.canvas.contract.drawings).toEqual({
      pcb: {
        path: '/tmp/board-pcb.svg',
        at: outcome.at,
        tool: 'thor_export_pcb',
        passed: true,
        bytes: 2048,
        format: 'svg',
      },
    })
    expect(events.at(-1)).toMatchObject({ action: 'revised' })
  })

  it('does not call the executor when the source field is missing', async () => {
    const store = makeStore()
    let called = false
    const service = new HermodCanvasService(store, {
      runDrawing: async () => {
        called = true
        return passedResult('thor_export_pcb', { svgPath: '/tmp/x.svg' })
      },
    })
    const canvas = service.open({ stage: 'electrical' })

    await expect(service.generateDrawing(canvas.id, 'pcb')).rejects.toMatchObject({
      code: 'DRAWING_SOURCE_MISSING',
    })
    expect(called).toBe(false)
    expect(store.get(canvas.id).revision).toBe(canvas.revision)
  })

  it('returns DRAWING_EXECUTOR_UNAVAILABLE when no runner is wired', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({
      stage: 'electrical',
      contract: { boardPath: '/tmp/board.kicad_pcb' },
    })

    await expect(service.generateDrawing(canvas.id, 'pcb')).rejects.toMatchObject({
      code: 'DRAWING_EXECUTOR_UNAVAILABLE',
    })
  })

  it('keeps the revision unchanged when the executor fails', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runDrawing: async () => ({
        passed: false,
        tool: 'thor_export_pcb',
        library_version: 'thor@0.1.0',
        errors: [{ code: 'PCB_EXPORT_FAILED', message: 'kicad-cli exited 1' }],
        evidence: [],
        details: {},
      }),
    })
    const canvas = service.open({
      stage: 'electrical',
      contract: { boardPath: '/tmp/board.kicad_pcb' },
    })

    await expect(service.generateDrawing(canvas.id, 'pcb')).rejects.toMatchObject({
      code: 'DRAWING_GENERATION_FAILED',
      message: expect.stringContaining('PCB_EXPORT_FAILED'),
    })
    const after = store.get(canvas.id)
    expect(after.revision).toBe(canvas.revision)
    expect(after.contract.drawings).toBeUndefined()
  })

  it('rejects a stale expectedRevision without writing', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runDrawing: async () => passedResult('thor_export_pcb', { svgPath: '/tmp/x.svg' }),
    })
    const canvas = service.open({
      stage: 'electrical',
      contract: { boardPath: '/tmp/board.kicad_pcb' },
    })

    await expect(service.generateDrawing(canvas.id, 'pcb', canvas.revision - 1)).rejects.toBeInstanceOf(
      CanvasError,
    )
    expect(store.get(canvas.id).contract.drawings).toBeUndefined()
  })

  it('writes stepPath back when exporting a STEP assembly', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runDrawing: async () => passedResult('thor_export_step', { resolvedOutputPath: '/out/a.step' }),
    })
    const canvas = service.open({
      stage: 'mechanical',
      contract: { boardPath: '/tmp/board.kicad_pcb' },
    })

    const outcome = await service.generateDrawing(canvas.id, 'step')
    expect(outcome.canvas.contract.stepPath).toBe('/out/a.step')
    expect(outcome.canvas.contract.drawings).toMatchObject({
      step: { path: '/out/a.step', tool: 'thor_export_step' },
    })
  })
})

describe('canvas drawing preview', () => {
  const record: DrawingRecord = {
    path: '',
    at: '2026-12-03T00:00:00.000Z',
    tool: 'thor_export_pcb',
    passed: true,
  }

  it('reads a generated PCB SVG without mutating the canvas', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermod-drawing-'))
    const svgPath = join(dir, 'board.svg')
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>', 'utf8')
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({
      stage: 'electrical',
      contract: { drawings: { pcb: { ...record, path: svgPath } } },
    })

    const preview = await service.previewDrawing(canvas.id, 'pcb')
    expect(preview.path).toBe(svgPath)
    expect(preview.svg).toContain('<svg')
    expect(preview.bytes).toBeGreaterThan(0)
    expect(store.get(canvas.id).revision).toBe(canvas.revision)
  })

  it('refuses previews for artifacts without inline SVG', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store)
    const canvas = service.open({ stage: 'sourcing' })

    await expect(service.previewDrawing(canvas.id, 'bom')).rejects.toMatchObject({
      code: 'DRAWING_PREVIEW_UNAVAILABLE',
    })
    await expect(service.previewDrawing(canvas.id, 'pcb')).rejects.toMatchObject({
      code: 'DRAWING_PREVIEW_UNAVAILABLE',
    })
  })
})

describe('canvas drawing RPC', () => {
  it('dispatches drawings.generate and rejects unknown artifacts', async () => {
    const store = makeStore()
    const service = new HermodCanvasService(store, {
      runDrawing: async () => passedResult('thor_export_pcb', { svgPath: '/tmp/rpc.svg' }),
    })
    const opened = await dispatchCanvas(service, 'open', {
      stage: 'electrical',
      contract: { boardPath: '/tmp/board.kicad_pcb' },
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const canvasId = (opened.value as { id: string }).id

    const generated = await dispatchCanvas(service, 'drawings.generate', {
      canvasId,
      artifact: 'pcb',
    })
    expect(generated.ok).toBe(true)
    if (generated.ok) {
      expect((generated.value as { path: string }).path).toBe('/tmp/rpc.svg')
    }

    const unknown = await dispatchCanvas(service, 'drawings.generate', {
      canvasId,
      artifact: 'nope',
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.error.code).toBe('CANVAS_INVALID_INPUT')
  })
})

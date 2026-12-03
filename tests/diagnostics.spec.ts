import { describe, expect, it } from 'vitest'
import { CanvasStore } from '../src/canvas.js'
import {
  HermodCanvasService,
  dispatchCanvas,
} from '../src/canvas-service.js'
import { DIAGNOSTICS_FORMAT, buildDiagnostics } from '../src/diagnostics.js'

function makeService() {
  const store = new CanvasStore({
    now: () => '2026-12-04T00:00:00.000Z',
    newId: () => 'diag',
  })
  const service = new HermodCanvasService(store, {
    diagnostics: () => ({
      metrics: [{ at: '2026-12-04T00:00:00.000Z', kind: 'gate.run', passed: false }],
      kvasirTraces: [{ id: 'trace-1', tier: 'B' }],
    }),
  })
  service.open({ canvasId: 'cv_diag', stage: 'proposal' })
  return { service, store }
}

describe('diagnostic bundle', () => {
  it('builds one deterministic local bundle without mutating the canvas', () => {
    const { service } = makeService()
    const before = service.get('cv_diag')

    const outcome = service.diagnostics('cv_diag')
    expect(outcome.filename).toMatch(/^hermod-diagnostics-cv_diag-.+\.json$/)
    expect(outcome.bundle.format).toBe(DIAGNOSTICS_FORMAT)
    expect(outcome.bundle.canvas.id).toBe('cv_diag')
    expect(outcome.bundle.canvases.map((entry) => entry.id)).toEqual(['cv_diag'])
    expect(outcome.bundle.workspace.revision).toBe(before.revision)
    expect(outcome.bundle.extras.metrics).toHaveLength(1)
    expect(outcome.bundle.extras.kvasirTraces).toHaveLength(1)
    expect(outcome.bundle.privacy).toContain('本地生成')

    const after = service.get('cv_diag')
    expect(after.revision).toBe(before.revision)
    expect(after.updatedAt).toBe(before.updatedAt)
  })

  it('dispatches diagnostics over the canvas RPC surface', async () => {
    const { service } = makeService()
    const result = await dispatchCanvas(service, 'diagnostics', { canvasId: 'cv_diag' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const value = result.value as { filename: string; bundle: { format: string } }
    expect(value.filename).toContain('cv_diag')
    expect(value.bundle.format).toBe(DIAGNOSTICS_FORMAT)
  })

  it('rejects diagnostics for an unknown canvas', () => {
    const { service } = makeService()
    expect(() => service.diagnostics('missing')).toThrow(/does not exist/i)
  })
})

describe('buildDiagnostics', () => {
  it('sanitizes the file name and keeps runtime facts', () => {
    const { service } = makeService()
    const canvas = service.get('cv_diag')
    const outcome = buildDiagnostics(
      {
        canvas,
        workspace: service.workspace('cv_diag'),
        canvases: [],
        extras: { note: 'hello' },
      },
      '2026-12-04T12:00:00.000Z',
    )
    expect(outcome.filename).toContain('2026-12-04T12-00-00-000Z')
    expect(outcome.bundle.extras).toEqual({ note: 'hello' })
    expect(outcome.bundle.generatedAt).toBe('2026-12-04T12:00:00.000Z')
    expect(outcome.bundle.runtime).toHaveProperty('node', process.version)
  })
})

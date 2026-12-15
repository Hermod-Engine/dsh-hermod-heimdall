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
    expect(outcome.bundle.summary.stage).toBe(before.stage)
    expect(outcome.bundle.summary.revision).toBe(before.revision)
    expect(outcome.bundle.summary.decisions).toEqual({ total: 0, open: 0, resolved: 0 })
    expect(outcome.bundle.summary.gates).toEqual({ total: 0, passed: 0, failed: 0 })
    expect(outcome.bundle.runtime.envFlags).toHaveProperty('HERMOD_PYTHON')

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

  it('summarizes failed checks, open decisions, hotspots and failed artifacts', () => {
    const { service } = makeService()
    const canvas = structuredClone(service.get('cv_diag'))
    canvas.decisionNodes.push({
      id: 'dec_1',
      field: 'components',
      title: 'Choose components',
      evidence: 'missing',
      options: [{ id: 'manual_supply', label: 'Manual', description: 'manual', cost: 'low', risk: 'low', downstream: [] }],
      allowFreeText: true,
      createdAt: '2026-12-04T00:00:00.000Z',
    })
    canvas.riskHotspots.push({
      id: 'hot_1',
      level: 'Critical',
      reason: 'ERC failed',
      target: { kind: 'contract-field', path: 'schematicPath' },
      createdAt: '2026-12-04T00:00:00.000Z',
    })
    canvas.riskHotspots.push({
      id: 'hot_2',
      level: 'Warning',
      reason: 'BOM warning',
      target: { kind: 'contract-field', path: 'bom' },
      createdAt: '2026-12-04T00:00:00.000Z',
    })
    canvas.gateReports.push({
      stage: 'electrical',
      at: '2026-12-04T00:00:00.000Z',
      passed: false,
      blockingKind: 'executor_failed',
      checks: [
        {
          executor: 'thor',
          check: 'erc',
          tool: 'thor_run_erc',
          passed: false,
          library_version: 'hermod-thor-erc@0.1.0',
          errors: [
            { code: 'ERC_ERROR', message: 'pin unconnected' },
            { code: 'ERC_ERROR', message: 'duplicate' },
          ],
          evidence: [],
          details: {},
        },
        {
          executor: 'thor',
          check: 'drc',
          tool: 'thor_run_drc',
          passed: true,
          library_version: 'hermod-thor-drc@0.1.0',
          errors: [],
          evidence: [],
          details: {},
        },
      ],
      evidence: [],
    })
    canvas.debugCases = [
      {
        id: 'case_1',
        symptom: 'USB unstable',
        reportedAt: '2026-12-04T00:00:00.000Z',
        status: 'open',
        candidateCardIds: [],
        suggestions: [],
        evidence: [],
      },
    ]
    const workspace = service.workspace('cv_diag')
    workspace.nodes.push({
      id: 'node:artifact:firmware',
      kind: 'artifact',
      layer: 3,
      title: 'Firmware',
      status: 'failed',
      artifactKind: 'firmware',
      ports: [],
      badges: { decisions: 0, risks: { critical: 0, warning: 0, info: 0 }, evidence: { passed: 0, failed: 0 }, debugCases: 0, upgrades: 0, bomRisks: 0 },
      refs: { decisionIds: [], hotspotIds: [], gateChecks: [], debugCaseIds: [] },
    })
    const outcome = buildDiagnostics({
      canvas,
      workspace,
      canvases: [],
    })
    expect(outcome.bundle.summary.decisions).toEqual({ total: 1, open: 1, resolved: 0 })
    expect(outcome.bundle.summary.hotspots).toEqual({ critical: 1, warning: 1, info: 0 })
    expect(outcome.bundle.summary.gates).toEqual({ total: 1, passed: 0, failed: 1 })
    expect(outcome.bundle.summary.failedChecks).toEqual([
      { stage: 'electrical', check: 'erc', tool: 'thor_run_erc', errorCodes: ['ERC_ERROR'] },
    ])
    expect(outcome.bundle.summary.failedArtifacts).toEqual([
      { id: 'node:artifact:firmware', title: 'Firmware', artifactKind: 'firmware' },
    ])
    expect(outcome.bundle.summary.debugCases).toEqual({ total: 1, open: 1, confirmed: 0, failed: 0 })
  })
})

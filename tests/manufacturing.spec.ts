import { describe, expect, it } from 'vitest'
import {
  checkManufacturing,
  manufacturingContractPatch,
  manufacturingDfmReport,
  manufacturingHandoffPatch,
  manufacturingRecord,
  normalizeManufacturingResult,
  readManufacturing,
  readManufacturingHandoff,
} from '../src/manufacturing.js'

function execution(overrides: Record<string, unknown> = {}) {
  return {
    passed: true,
    tool: 'thor_export_manufacturing',
    library_version: 'hermod-thor-export-manufacturing@0.1.0',
    errors: [],
    evidence: [{ kind: 'gerber', detail: '4 files' }],
    details: {
      gerber: {
        directory: '/tmp/pkg/gerber',
        files: [
          { name: 'board-F_Cu.gtl', path: '/tmp/pkg/gerber/board-F_Cu.gtl', bytes: 100 },
          { name: 'board-Edge_Cuts.gm1', path: '/tmp/pkg/gerber/board-Edge_Cuts.gm1', bytes: 80 },
        ],
        fileCount: 2,
        bytes: 180,
        edgeCuts: true,
      },
      drill: {
        directory: '/tmp/pkg/drill',
        files: [{ name: 'board.drl', path: '/tmp/pkg/drill/board.drl', bytes: 60 }],
        fileCount: 1,
        bytes: 60,
      },
      position: {
        path: '/tmp/pkg/position.csv',
        bytes: 40,
        rowCount: 2,
        sideCounts: { top: 1, bottom: 1 },
      },
    },
    ...overrides,
  }
}

const sizes: Record<string, number> = {
  '/tmp/board.kicad_pcb': 2048,
  '/tmp/pkg/gerber/board-F_Cu.gtl': 100,
  '/tmp/pkg/gerber/board-Edge_Cuts.gm1': 80,
  '/tmp/pkg/drill/board.drl': 60,
  '/tmp/pkg/position.csv': 40,
}
const probe = {
  stat: (path: string) => sizes[path],
}

function dfmPayload(overrides: Record<string, unknown> = {}) {
  return {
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
        origin: [90, 90],
      },
      panel: {
        checked: true,
        widthMm: 100,
        heightMm: 100,
        gapMm: 2,
        edgeRailMm: 5,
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
            name: 'USB',
            traceWidthMm: 0.3,
            targetOhm: 50,
            toleranceOhm: 5,
            computedOhm: 53.5191,
            passed: true,
          },
        ],
      },
      checks: [{ code: 'EDGE_CUTS', passed: true, detail: '4 segments' }],
      warnings: [],
    },
    ...overrides,
  }
}

function record() {
  return manufacturingRecord(
    normalizeManufacturingResult(execution()),
    '/tmp/board.kicad_pcb',
    '2026-12-08T00:00:00.000Z',
  )
}

describe('manufacturing contract', () => {
  it('normalizes the Thor envelope and computes deterministic totals', () => {
    const value = record()
    expect(value).toMatchObject({
      boardPath: '/tmp/board.kicad_pcb',
      tool: 'thor_export_manufacturing',
      libraryVersion: 'hermod-thor-export-manufacturing@0.1.0',
      totalBytes: 280,
    })
    expect(value.files.gerber.fileCount).toBe(2)
    expect(value.files.position.rowCount).toBe(2)
  })

  it('passes readiness when the package and board are present', () => {
    const report = checkManufacturing(record(), {
      probe,
      checkedAt: '2026-12-08T00:00:00.000Z',
    })
    expect(report.passed).toBe(true)
    expect(report.errors).toEqual([])
    expect(report.totals).toEqual({
      gerber: 2,
      drill: 1,
      positionRows: 2,
      bytes: 280,
    })
  })

  it('fails readiness for missing files, missing edge cuts, and empty positions', () => {
    const value = record()
    const noFiles = { stat: (path: string) => (path.endsWith('.gtl') ? undefined : sizes[path]) }
    const missing = checkManufacturing(value, { probe: noFiles, checkedAt: 'now' })
    expect(missing.passed).toBe(false)
    expect(missing.errors.map((entry) => entry.code)).toContain('MANUFACTURING_FILE_MISSING')

    const noEdge = checkManufacturing(
      { ...value, files: { ...value.files, gerber: { ...value.files.gerber, edgeCuts: false } } },
      { probe, checkedAt: 'now' },
    )
    expect(noEdge.errors.map((entry) => entry.code)).toContain('MANUFACTURING_EDGE_CUTS_MISSING')

    const noPositions = checkManufacturing(
      {
        ...value,
        files: {
          ...value.files,
          position: { ...value.files.position, rowCount: 0 },
        },
      },
      { probe, checkedAt: 'now' },
    )
    expect(noPositions.errors.map((entry) => entry.code)).toContain(
      'MANUFACTURING_POSITION_EMPTY',
    )
  })

  it('records BOM and DRC problems as warnings, not blockers', () => {
    const report = checkManufacturing(record(), {
      probe,
      checkedAt: 'now',
      bomErrors: 2,
      drcPassed: false,
    })
    expect(report.passed).toBe(true)
    expect(report.warnings.map((entry) => entry.code)).toEqual([
      'MANUFACTURING_BOM_INCOMPLETE',
      'MANUFACTURING_DRC_FAILED',
    ])
  })

  it('normalizes DFM checks and blocks readiness on DFM errors', () => {
    const report = manufacturingDfmReport(dfmPayload(), 'now')
    expect(report).toMatchObject({
      passed: true,
      tool: 'thor_check_dfm',
      board: { widthMm: 20, closed: true },
      panel: { checked: true, count: 16 },
    })
    expect(report.impedance?.rules?.[0]?.computedOhm).toBeCloseTo(53.5191, 3)

    const pass = checkManufacturing(record(), { probe, checkedAt: 'now', dfm: report })
    expect(pass.passed).toBe(true)

    const failedDfm = manufacturingDfmReport(
      dfmPayload({
        passed: false,
        errors: [{ code: 'EDGE_CUTS_OPEN', message: 'open loop' }],
        details: {
          ...dfmPayload().details,
          warnings: [{ code: 'PANEL_LOW_UTILIZATION', message: 'low' }],
        },
      }),
      'now',
    )
    const failed = checkManufacturing(record(), {
      probe,
      checkedAt: 'now',
      dfm: failedDfm,
    })
    expect(failed.passed).toBe(false)
    expect(failed.errors.map((entry) => entry.code)).toContain('EDGE_CUTS_OPEN')
    expect(failed.warnings.map((entry) => entry.code)).toContain('PANEL_LOW_UTILIZATION')
  })

  it('round-trips the handoff manifest', () => {
    const handoff = {
      generatedAt: '2026-12-08T00:02:00.000Z',
      packageGeneratedAt: '2026-12-08T00:00:00.000Z',
      boardPath: '/tmp/board.kicad_pcb',
      quantity: 5,
      transport: 'local' as const,
      checksumAlgorithm: 'sha256' as const,
      files: [
        {
          name: 'board.kicad_pcb',
          path: '/tmp/board.kicad_pcb',
          bytes: 2048,
          sha256: 'a'.repeat(64),
        },
      ],
      totals: { files: 1, bytes: 2048 },
      note: 'local only',
    }
    const patched = manufacturingHandoffPatch(handoff)
    expect(readManufacturingHandoff(patched)).toEqual(handoff)
    expect(readManufacturingHandoff({ manufacturingHandoff: { transport: 'cloud' } })).toBeUndefined()
  })

  it('round-trips the contract record and rejects malformed payloads', () => {
    const value = record()
    const check = checkManufacturing(value, { probe, checkedAt: 'now' })
    const patched = manufacturingContractPatch({ ...value, check })
    expect(readManufacturing(patched)).toMatchObject({
      boardPath: '/tmp/board.kicad_pcb',
      check: { passed: true, checkedAt: 'now' },
    })
    expect(readManufacturing({ manufacturing: { boardPath: 42 } })).toBeUndefined()
    expect(() => normalizeManufacturingResult({ passed: true })).toThrow(/invalid evidence/)
    expect(() =>
      manufacturingRecord(
        normalizeManufacturingResult(execution({ details: { gerber: {} } })),
        '/tmp/board.kicad_pcb',
        'now',
      ),
    ).toThrow(/gerber, drill and position/)
  })
})

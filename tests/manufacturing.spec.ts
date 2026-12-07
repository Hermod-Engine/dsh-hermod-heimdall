import { describe, expect, it } from 'vitest'
import {
  checkManufacturing,
  manufacturingContractPatch,
  manufacturingRecord,
  normalizeManufacturingResult,
  readManufacturing,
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

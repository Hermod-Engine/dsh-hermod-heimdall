import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CanvasError, CanvasStore } from '../src/canvas.js'

function makeStore(path: string, warnings: string[] = []): CanvasStore {
  return new CanvasStore({
    path,
    now: () => '2026-12-03T00:00:00.000Z',
    newId: () => 'test',
    warn: (message) => warnings.push(message),
  })
}

const POWER_DRAFT = {
  field: 'powerBudget',
  title: 'Power budget missing',
  evidence: 'The gate needs a peak current.',
  options: [
    {
      id: 'manual_supply',
      label: '手工补充',
      description: 'Enter the budget now.',
      cost: 'low' as const,
      risk: 'low' as const,
      downstream: [{ executor: 'thor' as const, check: 'thor_check_environment' }],
    },
    {
      id: 'defer_with_risk',
      label: '标记风险后延期',
      description: 'Record a risk hotspot and continue.',
      cost: 'medium' as const,
      risk: 'high' as const,
      downstream: [],
    },
  ],
}

describe('CanvasStore persistence', () => {
  it('round-trips canvases, contracts, decisions, and state through JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-persist-'))
    const path = join(dir, 'canvases.json')
    const store = makeStore(path)

    store.open({ canvasId: 'cv_test', stage: 'sourcing' })
    store.setContract('cv_test', { components: [{ refDes: 'J1' }] })
    const clarification = store.recordClarifications('cv_test', [POWER_DRAFT])
    const nodeId = clarification.decisionNodes[0]?.id as string
    store.resolveDecision('cv_test', nodeId, {
      optionId: 'manual_supply',
      fieldValue: { peakCurrentA: 3 },
    })
    store.propose('cv_test')
    store.accept('cv_test')

    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      version: string
      canvases: unknown[]
    }
    expect(raw.version).toBe('hermod-canvases@1')
    expect(raw.canvases).toHaveLength(1)

    const reloaded = makeStore(path)
    const snapshot = reloaded.get('cv_test')
    expect(snapshot.stage).toBe('sourcing')
    expect(snapshot.state).toBe('Accepted')
    expect(snapshot.contract).toEqual({
      components: [{ refDes: 'J1' }],
      powerBudget: { peakCurrentA: 3 },
    })
    expect(snapshot.decisionNodes[0]?.resolution?.optionId).toBe('manual_supply')
    expect(snapshot.history.map((entry) => entry.reason)).toContain('accepted')
    expect(snapshot.revision).toBeGreaterThan(0)
  })

  it('keeps one previous generation in a .bak file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-persist-'))
    const path = join(dir, 'canvases.json')
    const store = makeStore(path)
    store.open({ canvasId: 'cv_test', stage: 'sourcing' })
    store.setContract('cv_test', { powerBudget: { peakCurrentA: 2 } })

    const backup = JSON.parse(readFileSync(`${path}.bak`, 'utf8')) as {
      canvases: { contract: Record<string, unknown>; revision: number }[]
    }
    expect(backup.canvases[0]?.contract).toEqual({})
    expect(backup.canvases[0]?.revision).toBe(store.get('cv_test').revision - 1)
    expect(JSON.parse(readFileSync(path, 'utf8')).canvases[0].contract).toEqual({
      powerBudget: { peakCurrentA: 2 },
    })
  })

  it('keeps the store usable after reopening and persisting new mutations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-persist-'))
    const path = join(dir, 'canvases.json')
    const first = makeStore(path)
    first.open({ canvasId: 'cv_test', stage: 'sourcing' })
    first.propose('cv_test')

    const second = makeStore(path)
    second.reject('cv_test')
    expect(second.get('cv_test').state).toBe('Rejected')

    const third = makeStore(path)
    expect(third.get('cv_test').state).toBe('Rejected')
  })

  it('reloads a snapshot whose debug gate report carries a brokkr check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-persist-'))
    const path = join(dir, 'canvases.json')
    const store = makeStore(path)
    store.open({ canvasId: 'cv_firmware', stage: 'debug' })
    store.recordGateReport('cv_firmware', {
      stage: 'debug',
      at: '2026-12-10T00:00:00.000Z',
      passed: true,
      blockingKind: 'none',
      checks: [
        {
          executor: 'brokkr',
          check: 'firmware',
          tool: 'brokkr_firmware_check',
          passed: true,
          library_version: 'hermod-brokkr-firmware@0.1.0',
          errors: [],
          evidence: [{ kind: 'firmware', detail: 'manifest and pins pass' }],
          details: { manifest: { language: 'c' } },
        },
      ],
      evidence: [],
    })

    const reloaded = makeStore(path)
    expect(reloaded.has('cv_firmware')).toBe(true)
    expect(reloaded.get('cv_firmware').gateReports[0]?.checks[0]?.executor).toBe('brokkr')
  })

  it('still rejects gate reports from an unknown executor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-persist-'))
    const path = join(dir, 'canvases.json')
    const seed = makeStore(join(dir, 'seed.json'))
    seed.open({ canvasId: 'cv_valid', stage: 'debug' })
    const snapshot = seed.get('cv_valid')
    const raw = JSON.parse(readFileSync(join(dir, 'seed.json'), 'utf8')) as {
      version: string
      canvases: Record<string, unknown>[]
    }
    raw.canvases = [
      {
        ...snapshot,
        gateReports: [
          {
            stage: 'debug',
            at: '2026-12-10T00:00:00.000Z',
            passed: true,
            blockingKind: 'none',
            checks: [
              {
                executor: 'unknown',
                check: 'firmware',
                tool: 'unknown',
                passed: true,
                library_version: 'x',
                errors: [],
                evidence: [],
                details: {},
              },
            ],
            evidence: [],
          },
        ],
      },
    ]
    writeFileSync(path, JSON.stringify(raw), 'utf8')

    const warnings: string[] = []
    const reloaded = makeStore(path, warnings)
    expect(reloaded.ids()).toHaveLength(0)
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('fails loudly on an unreadable store file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-persist-'))
    const path = join(dir, 'canvases.json')
    writeFileSync(path, '{not json', 'utf8')

    expect(() => makeStore(path)).toThrowError(CanvasError)
    try {
      makeStore(path)
    } catch (error) {
      expect((error as CanvasError).code).toBe('CANVAS_STORE_INVALID')
    }
  })

  it('skips invalid canvas entries with a warning instead of dropping valid ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-persist-'))
    const path = join(dir, 'canvases.json')
    const valid = makeStore(join(dir, 'seed.json'))
    valid.open({ canvasId: 'cv_valid', stage: 'sourcing' })
    const snapshot = valid.get('cv_valid')

    writeFileSync(
      path,
      JSON.stringify({ version: 'hermod-canvases@1', canvases: [snapshot, { id: 'broken' }] }),
      'utf8',
    )

    const warnings: string[] = []
    const reloaded = makeStore(path, warnings)
    expect(reloaded.has('cv_valid')).toBe(true)
    expect(reloaded.has('broken')).toBe(false)
    expect(warnings).toHaveLength(1)
  })
})

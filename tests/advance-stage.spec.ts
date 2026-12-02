import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CanvasStore } from '../src/canvas.js'
import type { Config } from '../src/config.js'
import { runAdvanceStage } from '../src/advance-stage.js'
import { DEFAULT_IMPACT_RULES } from '../src/impacts.js'
import { DEFAULT_STAGE_REQUIREMENTS } from '../src/stages.js'

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    stageRequirements: structuredClone(DEFAULT_STAGE_REQUIREMENTS),
    autoPropose: true,
    impactRules: structuredClone(DEFAULT_IMPACT_RULES),
    recommendations: true,
    canvasPath: join(mkdtempSync(join(tmpdir(), 'heimdall-advance-')), 'canvases.json'),
    ...overrides,
  }
}

function makeDeps(config: Config = makeConfig()) {
  const store = new CanvasStore({
    now: () => '2026-12-03T00:00:00.000Z',
    newId: () => 'test',
  })
  return { store, config }
}

describe('runAdvanceStage', () => {
  it('returns clarification_required with decision nodes for missing fields', () => {
    const deps = makeDeps()
    const result = runAdvanceStage({ stage: 'sourcing', contract: {} }, deps)

    expect(result.passed).toBe(false)
    expect(result.clarificationRequired).toBe(true)
    expect(result.blocking.kind).toBe('clarification_required')
    expect(result.blocking.missingFields).toEqual(['components', 'powerBudget'])
    expect(result.canvas?.state).toBe('Draft')
    expect(result.decisionNodes).toHaveLength(2)
    expect(result.decisionNodes[0]?.field).toBe('components')
    expect(result.decisionNodes[0]?.options.map((option) => option.id)).toEqual([
      'manual_supply',
      'defer_with_risk',
    ])
    expect(result.decisionNodes[0]?.allowFreeText).toBe(true)
    expect(result.evidence.some((item) => item.kind === 'clarification')).toBe(true)
  })

  it('treats empty strings, arrays, objects, null, and undefined as missing', () => {
    const deps = makeDeps()
    const result = runAdvanceStage(
      {
        stage: 'proposal',
        contract: { title: '  ', useCase: [], constraints: {} },
      },
      deps,
    )

    expect(result.blocking.missingFields).toEqual(['title', 'useCase', 'constraints'])
  })

  it('passes a complete contract and proposes the canvas', () => {
    const deps = makeDeps()
    const result = runAdvanceStage(
      {
        stage: 'sourcing',
        contract: {
          components: [{ mpn: 'BQ25798' }],
          powerBudget: { peakCurrentA: 3 },
        },
      },
      deps,
    )

    expect(result.passed).toBe(true)
    expect(result.clarificationRequired).toBe(false)
    expect(result.blocking.kind).toBe('none')
    expect(result.canvas?.state).toBe('Proposed')
    expect(result.canvas?.revision).toBe(2)
    expect(result.decisionNodes).toHaveLength(0)
  })

  it('continues an existing canvas and keeps its decision nodes', () => {
    const deps = makeDeps()
    const first = runAdvanceStage({ stage: 'sourcing', contract: {} }, deps)
    const canvasId = first.canvas?.id
    expect(canvasId).toBeDefined()

    const second = runAdvanceStage(
      {
        stage: 'sourcing',
        contract: { components: [{ mpn: 'X' }], powerBudget: 1 },
        canvasId,
      },
      deps,
    )

    expect(second.passed).toBe(true)
    expect(second.canvas?.id).toBe(canvasId)
    expect(second.canvas?.state).toBe('Proposed')
    expect(deps.store.get(canvasId!).decisionNodes).toHaveLength(2)
  })

  it('honors configured stage requirements', () => {
    const deps = makeDeps(makeConfig({ stageRequirements: { sourcing: [] } }))
    const result = runAdvanceStage({ stage: 'sourcing', contract: {} }, deps)

    expect(result.passed).toBe(true)
  })

  it('leaves the canvas in Draft when autoPropose is disabled', () => {
    const deps = makeDeps(makeConfig({ autoPropose: false }))
    const result = runAdvanceStage(
      {
        stage: 'sourcing',
        contract: { components: [1], powerBudget: 1 },
      },
      deps,
    )

    expect(result.passed).toBe(true)
    expect(result.canvas?.state).toBe('Draft')
  })

  it('reports an unknown stage without creating a canvas', () => {
    const deps = makeDeps()
    const result = runAdvanceStage({ stage: 'thermal', contract: {} }, deps)

    expect(result.passed).toBe(false)
    expect(result.blocking.kind).toBe('stage_unknown')
    expect(result.canvas).toBeUndefined()
  })

  it('reports an unknown canvas instead of silently creating one', () => {
    const deps = makeDeps()
    const result = runAdvanceStage(
      { stage: 'sourcing', contract: {}, canvasId: 'missing' },
      deps,
    )

    expect(result.passed).toBe(false)
    expect(result.blocking.kind).toBe('canvas_not_found')
    expect(deps.store.has('missing')).toBe(false)
  })
})

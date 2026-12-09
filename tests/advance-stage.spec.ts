import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CanvasStore } from '../src/canvas.js'
import type { Config } from '../src/config.js'
import { runAdvanceStage } from '../src/advance-stage.js'
import type {
  ExecutorCheckResult,
  StageEvidenceRule,
  RunEvidence,
} from '../src/executors.js'
import { DEFAULT_IMPACT_RULES, DEFAULT_MODULE_IMPACT_RULES } from '../src/impacts.js'
import { DEFAULT_STAGE_REQUIREMENTS } from '../src/stages.js'
import type { DesignCard, DesignTree } from '../src/design-tree.js'
import { selectionFromCandidate } from '../src/selection.js'

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    stageRequirements: structuredClone(DEFAULT_STAGE_REQUIREMENTS),
    autoPropose: true,
    impactRules: structuredClone(DEFAULT_IMPACT_RULES),
    moduleImpactRules: structuredClone(DEFAULT_MODULE_IMPACT_RULES),
    recommendations: true,
    canvasPath: join(mkdtempSync(join(tmpdir(), 'heimdall-advance-')), 'canvases.json'),
    canvasBackend: 'file',
    canvasDatabasePath: '',
    metricsPath: '',
    stageEvidence: {},
    ...overrides,
  }
}

function makeDeps(config: Config = makeConfig(), runEvidence?: RunEvidence) {
  const store = new CanvasStore({
    now: () => '2026-12-03T00:00:00.000Z',
    newId: () => 'test',
  })
  return { store, config, ...(runEvidence === undefined ? {} : { runEvidence }) }
}

function checkResult(
  overrides: Partial<ExecutorCheckResult> = {},
): ExecutorCheckResult {
  return {
    executor: 'thor',
    check: 'erc',
    tool: 'thor_run_erc',
    passed: true,
    library_version: 'test@1',
    errors: [],
    evidence: [],
    details: {},
    ...overrides,
  }
}

const ELECTRICAL_CONTRACT = {
  netlist: [{ refDes: 'J1' }],
  bom: [{ refDes: 'J1', mpn: 'USB-C-16P', quantity: 1 }],
  schematicPath: '/tmp/a.kicad_sch',
}

const ERC_RULE: StageEvidenceRule = {
  executor: 'thor',
  check: 'erc',
  pathField: 'schematicPath',
  required: true,
  level: 'Critical',
}

describe('runAdvanceStage', () => {
  it('returns clarification_required with decision nodes for missing fields', async () => {
    const deps = makeDeps()
    const result = await runAdvanceStage({ stage: 'sourcing', contract: {} }, deps)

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
    expect(result.executorChecks).toEqual([])
  })

  it('treats empty strings, arrays, objects, null, and undefined as missing', async () => {
    const deps = makeDeps()
    const result = await runAdvanceStage(
      {
        stage: 'proposal',
        contract: { title: '  ', useCase: [], constraints: {} },
      },
      deps,
    )

    expect(result.blocking.missingFields).toEqual(['title', 'useCase', 'constraints'])
  })

  it('passes a complete contract and proposes the canvas', async () => {
    const deps = makeDeps()
    const result = await runAdvanceStage(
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

  it('continues an existing canvas and keeps its decision nodes', async () => {
    const deps = makeDeps()
    const first = await runAdvanceStage({ stage: 'sourcing', contract: {} }, deps)
    const canvasId = first.canvas?.id
    expect(canvasId).toBeDefined()

    const second = await runAdvanceStage(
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

  it('honors configured stage requirements', async () => {
    const deps = makeDeps(makeConfig({ stageRequirements: { sourcing: [] } }))
    const result = await runAdvanceStage({ stage: 'sourcing', contract: {} }, deps)

    expect(result.passed).toBe(true)
  })

  it('leaves the canvas in Draft when autoPropose is disabled', async () => {
    const deps = makeDeps(makeConfig({ autoPropose: false }))
    const result = await runAdvanceStage(
      {
        stage: 'sourcing',
        contract: { components: [1], powerBudget: 1 },
      },
      deps,
    )

    expect(result.passed).toBe(true)
    expect(result.canvas?.state).toBe('Draft')
  })

  it('reports an unknown stage without creating a canvas', async () => {
    const deps = makeDeps()
    const result = await runAdvanceStage({ stage: 'thermal', contract: {} }, deps)

    expect(result.passed).toBe(false)
    expect(result.blocking.kind).toBe('stage_unknown')
    expect(result.canvas).toBeUndefined()
  })

  it('reports an unknown canvas instead of silently creating one', async () => {
    const deps = makeDeps()
    const result = await runAdvanceStage(
      { stage: 'sourcing', contract: {}, canvasId: 'missing' },
      deps,
    )

    expect(result.passed).toBe(false)
    expect(result.blocking.kind).toBe('canvas_not_found')
    expect(deps.store.has('missing')).toBe(false)
  })
})

describe('runAdvanceStage executor evidence', () => {
  it('requires the evidence path field before running the executor', async () => {
    const deps = makeDeps(makeConfig({ stageEvidence: { electrical: [ERC_RULE] } }))
    const result = await runAdvanceStage(
      {
        stage: 'electrical',
        contract: {
          netlist: [{ refDes: 'J1' }],
          bom: [{ refDes: 'J1', mpn: 'X', quantity: 1 }],
        },
      },
      deps,
    )

    expect(result.passed).toBe(false)
    expect(result.blocking.kind).toBe('clarification_required')
    expect(result.blocking.missingFields).toEqual(['schematicPath'])
  })

  it('runs the executor and proposes when the evidence passes', async () => {
    const calls: string[] = []
    const runEvidence: RunEvidence = async (_rule, request) => {
      calls.push(request.path)
      return checkResult()
    }
    const deps = makeDeps(
      makeConfig({ stageEvidence: { electrical: [ERC_RULE] } }),
      runEvidence,
    )
    const result = await runAdvanceStage(
      { stage: 'electrical', contract: ELECTRICAL_CONTRACT },
      deps,
    )

    expect(result.passed).toBe(true)
    expect(result.blocking.kind).toBe('none')
    expect(result.canvas?.state).toBe('Proposed')
    expect(calls).toEqual(['/tmp/a.kicad_sch'])
    expect(result.executorChecks).toHaveLength(1)
    expect(result.evidence.some((item) => item.kind === 'executor:erc')).toBe(true)
  })

  it('blocks on a required failure and marks a Critical hotspot', async () => {
    const runEvidence: RunEvidence = async () =>
      checkResult({
        passed: false,
        errors: [{ code: 'ERC_ERROR', message: 'unconnected pin' }],
      })
    const deps = makeDeps(
      makeConfig({ stageEvidence: { electrical: [ERC_RULE] } }),
      runEvidence,
    )
    const result = await runAdvanceStage(
      { stage: 'electrical', contract: ELECTRICAL_CONTRACT },
      deps,
    )

    expect(result.passed).toBe(false)
    expect(result.blocking.kind).toBe('executor_failed')
    expect(result.blocking.reason).toContain('ERC_ERROR')
    expect(result.canvas?.state).toBe('Draft')
    const canvas = deps.store.get(result.canvas!.id)
    expect(canvas.riskHotspots).toHaveLength(1)
    expect(canvas.riskHotspots[0]?.level).toBe('Critical')
    expect(canvas.riskHotspots[0]?.target).toEqual({
      kind: 'contract-field',
      path: 'schematicPath',
    })
  })

  it('does not duplicate hotspots when the failed gate is retried', async () => {
    const runEvidence: RunEvidence = async () =>
      checkResult({ passed: false, errors: [{ code: 'ERC_ERROR', message: 'x' }] })
    const deps = makeDeps(
      makeConfig({ stageEvidence: { electrical: [ERC_RULE] } }),
      runEvidence,
    )
    const first = await runAdvanceStage(
      { stage: 'electrical', contract: ELECTRICAL_CONTRACT },
      deps,
    )
    const second = await runAdvanceStage(
      {
        stage: 'electrical',
        canvasId: first.canvas?.id,
        contract: ELECTRICAL_CONTRACT,
      },
      deps,
    )

    expect(second.blocking.kind).toBe('executor_failed')
    expect(deps.store.get(first.canvas!.id).riskHotspots).toHaveLength(1)
  })

  it('blocks when a requiredWhenPresent check fails with its input supplied', async () => {
    const rule: StageEvidenceRule = {
      executor: 'magni',
      check: 'tolerance',
      inputField: 'mechanicalTolerance',
      required: false,
      requiredWhenPresent: true,
      level: 'Critical',
    }
    const calls: unknown[] = []
    const runEvidence: RunEvidence = async (_rule, request) => {
      calls.push(request.input)
      return checkResult({
        executor: 'magni',
        check: 'tolerance',
        tool: 'magni_tolerance_check',
        passed: false,
        errors: [
          {
            code: 'TOLERANCE_STACK_EXCEEDS_REQUIREMENT',
            message: 'stack exceeds requirement',
          },
        ],
      })
    }
    const deps = makeDeps(
      makeConfig({
        stageRequirements: { mechanical: [] },
        stageEvidence: { mechanical: [rule] },
      }),
      runEvidence,
    )
    const failed = await runAdvanceStage(
      {
        stage: 'mechanical',
        contract: {
          mechanicalTolerance: {
            dimensions: [{ id: 'pcb', nominal: 1.6, tolPlus: 0.3, tolMinus: 0.3 }],
            requirement: { min: 1.4, max: 1.8 },
          },
        },
      },
      deps,
    )
    expect(calls[0]).toMatchObject({ dimensions: [expect.objectContaining({ id: 'pcb' })] })
    expect(failed.passed).toBe(false)
    expect(failed.blocking.kind).toBe('executor_failed')
    const canvas = deps.store.get(failed.canvas!.id)
    expect(canvas.riskHotspots[0]).toMatchObject({
      level: 'Critical',
      target: { kind: 'contract-field', path: 'mechanicalTolerance' },
    })

    const fresh = makeDeps(
      makeConfig({
        stageRequirements: { mechanical: [] },
        stageEvidence: { mechanical: [rule] },
      }),
      runEvidence,
    )
    const skipped = await runAdvanceStage({ stage: 'mechanical', contract: {} }, fresh)
    expect(skipped.passed).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('treats an optional failure as a Warning hotspot without blocking', async () => {
    const optional: StageEvidenceRule = { ...ERC_RULE, required: false, level: 'Warning' }
    const runEvidence: RunEvidence = async () =>
      checkResult({ passed: false, errors: [{ code: 'ERC_ERROR', message: 'x' }] })
    const deps = makeDeps(
      makeConfig({ stageEvidence: { electrical: [optional] } }),
      runEvidence,
    )
    const result = await runAdvanceStage(
      { stage: 'electrical', contract: ELECTRICAL_CONTRACT },
      deps,
    )

    expect(result.passed).toBe(true)
    expect(result.canvas?.state).toBe('Proposed')
    const canvas = deps.store.get(result.canvas!.id)
    expect(canvas.riskHotspots[0]?.level).toBe('Warning')
  })

  it('runs optional structured checks and only marks a Warning hotspot', async () => {
    const rule: StageEvidenceRule = {
      executor: 'magni',
      check: 'fea',
      inputField: 'fea',
      required: false,
      level: 'Warning',
    }
    const inputs: unknown[] = []
    const runEvidence: RunEvidence = async (_rule, request) => {
      inputs.push(request.input)
      return checkResult({
        executor: 'magni',
        check: 'fea',
        tool: 'magni_fea_check',
        passed: false,
        errors: [{ code: 'STRESS_LIMIT_EXCEEDED', message: 'too much stress' }],
      })
    }
    const deps = makeDeps(
      makeConfig({
        stageRequirements: { cross_domain: [] },
        stageEvidence: { cross_domain: [rule] },
      }),
      runEvidence,
    )
    const result = await runAdvanceStage(
      {
        stage: 'cross_domain',
        contract: { fea: { lengthMm: 80, load: { kind: 'point', newtons: 100 } } },
      },
      deps,
    )

    expect(result.passed).toBe(true)
    expect(result.canvas?.state).toBe('Proposed')
    expect(inputs[0]).toEqual({ lengthMm: 80, load: { kind: 'point', newtons: 100 } })
    const canvas = deps.store.get(result.canvas!.id)
    expect(canvas.riskHotspots[0]?.level).toBe('Warning')
    expect(canvas.riskHotspots[0]?.target).toEqual({
      kind: 'contract-field',
      path: 'fea',
    })
  })

  it('passes contract parts to the geometry evidence check', async () => {
    const rule: StageEvidenceRule = {
      executor: 'magni',
      check: 'geometry',
      pathField: 'stepPath',
      required: true,
      level: 'Critical',
    }
    let seen: { path: string; parts?: { id: string; stepPath: string }[] } | undefined
    const runEvidence: RunEvidence = async (_rule, request) => {
      seen = { path: request.path, ...(request.parts === undefined ? {} : { parts: request.parts }) }
      return checkResult({
        executor: 'magni',
        check: 'geometry',
        tool: 'magni_geometry_check',
      })
    }
    const deps = makeDeps(
      makeConfig({
        stageRequirements: { mechanical: [] },
        stageEvidence: { mechanical: [rule] },
      }),
      runEvidence,
    )
    const parts = [
      { id: 'A', stepPath: '/models/a.step' },
      { id: 'B', stepPath: '/models/b.step' },
    ]
    const result = await runAdvanceStage(
      { stage: 'mechanical', contract: { parts } },
      deps,
    )

    expect(result.passed).toBe(true)
    expect(seen?.parts).toEqual(parts)
    expect(seen?.path).toBe('')
  })

  it('skips optional checks when their structured input is absent', async () => {
    const rule: StageEvidenceRule = {
      executor: 'magni',
      check: 'thermal',
      inputField: 'thermal',
      required: false,
      level: 'Warning',
    }
    let calls = 0
    const runEvidence: RunEvidence = async () => {
      calls += 1
      return checkResult()
    }
    const deps = makeDeps(
      makeConfig({
        stageRequirements: { cross_domain: [] },
        stageEvidence: { cross_domain: [rule] },
      }),
      runEvidence,
    )
    const result = await runAdvanceStage({ stage: 'cross_domain', contract: {} }, deps)

    expect(result.passed).toBe(true)
    expect(calls).toBe(0)
    expect(result.executorChecks).toEqual([])
  })

  it('blocks with evidence_unavailable when no executor service is mounted', async () => {
    const deps = makeDeps(makeConfig({ stageEvidence: { electrical: [ERC_RULE] } }))
    const result = await runAdvanceStage(
      { stage: 'electrical', contract: ELECTRICAL_CONTRACT },
      deps,
    )

    expect(result.passed).toBe(false)
    expect(result.blocking.kind).toBe('evidence_unavailable')
    expect(result.canvas?.state).toBe('Draft')
  })
})

function consistencyTree(sourceVoltage: number): DesignTree {
  const root: DesignCard = {
    id: 'root',
    parentId: null,
    kind: 'function',
    title: '产品',
    order: 0,
    contract: {},
    ports: [],
    status: 'Proposed',
  }
  const power: DesignCard = {
    id: 'power',
    parentId: 'root',
    kind: 'electrical',
    title: '电源',
    order: 0,
    contract: {},
    ports: [{ id: 'power-out', kind: 'power', direction: 'out' }],
    status: 'Proposed',
    selectionType: 'power.distribution',
    selection: selectionFromCandidate(
      {
        id: 'c_power',
        mpn: 'LDO',
        manufacturer: 'Test',
        attributes: { voltageOut: sourceVoltage, currentMax: 1 },
      },
      'power.distribution',
      1,
      '2026-12-08T00:00:00.000Z',
    ),
  }
  const mcu: DesignCard = {
    id: 'mcu',
    parentId: 'root',
    kind: 'function',
    title: '主控',
    order: 1,
    contract: {},
    ports: [{ id: 'power-in', kind: 'power', direction: 'in' }],
    status: 'Proposed',
    selectionType: 'compute.mcu',
    selection: selectionFromCandidate(
      {
        id: 'c_mcu',
        mpn: 'MCU',
        manufacturer: 'Test',
        attributes: { voltageMin: 3, voltageMax: 3.6 },
      },
      'compute.mcu',
      1,
      '2026-12-08T00:00:00.000Z',
    ),
  }
  return {
    rootId: 'root',
    cards: [root, power, mcu],
    edges: [
      {
        id: 'e1',
        from: 'power',
        to: 'mcu',
        kind: 'provides',
        fromPort: 'power-out',
        toPort: 'power-in',
      },
    ],
  }
}

describe('runAdvanceStage cross-domain consistency', () => {
  it('turns a voltage mismatch into a CCS decision node and Critical hotspot', async () => {
    const deps = makeDeps()
    const canvas = deps.store.open({ stage: 'cross_domain' })
    deps.store.attachTree(canvas.id, consistencyTree(5))

    const result = await runAdvanceStage(
      {
        stage: 'cross_domain',
        canvasId: canvas.id,
        contract: { interfaces: 'I2C' },
      },
      deps,
    )

    expect(result.passed).toBe(false)
    expect(result.clarificationRequired).toBe(true)
    expect(result.blocking.kind).toBe('clarification_required')
    expect(result.blocking.reason).toContain('INTERFACE_VOLTAGE_MISMATCH')
    expect(result.decisionNodes).toHaveLength(1)
    expect(result.decisionNodes[0]?.field).toBe('interfaces.e1')
    expect(result.decisionNodes[0]?.options.map((option) => option.id)).toEqual([
      'adjust_upstream',
      'adjust_downstream',
      'add_adapter',
      'defer_with_risk',
    ])
    expect(result.canvas?.state).toBe('Draft')
    expect(
      deps.store
        .get(canvas.id)
        .riskHotspots.some(
          (hotspot) =>
            hotspot.level === 'Critical' &&
            hotspot.reason.includes('INTERFACE_VOLTAGE_MISMATCH'),
        ),
    ).toBe(true)
  })

  it('passes and proposes when the tree is consistent', async () => {
    const deps = makeDeps()
    const canvas = deps.store.open({ stage: 'cross_domain' })
    deps.store.attachTree(canvas.id, consistencyTree(3.3))

    const result = await runAdvanceStage(
      {
        stage: 'cross_domain',
        canvasId: canvas.id,
        contract: { interfaces: 'I2C' },
      },
      deps,
    )

    expect(result.passed).toBe(true)
    expect(result.clarificationRequired).toBe(false)
    expect(result.decisionNodes).toEqual([])
    expect(result.canvas?.state).toBe('Proposed')
  })
})

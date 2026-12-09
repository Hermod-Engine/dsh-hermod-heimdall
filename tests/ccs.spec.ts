import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { CanvasSnapshot } from '../src/canvas.js'
import type { Config } from '../src/config.js'
import { apply } from '../src/index.js'
import type { HermodCanvasEvent } from '../src/events.js'
import { DEFAULT_IMPACT_RULES, DEFAULT_MODULE_IMPACT_RULES } from '../src/impacts.js'
import type {
  RecommendationRequest,
  RecommendationResult,
} from '../src/recommendation.js'
import { DEFAULT_STAGE_REQUIREMENTS } from '../src/stages.js'

interface AdvanceResult {
  passed: boolean
  canvas?: { id: string; state: string; revision: number }
  blocking: { kind: string; missingFields?: string[] }
  decisionNodes: {
    id: string
    field: string
    recommendedOptionId?: string
    recommendationTier?: string
    recommendationBasis?: string[]
    recommendation?: {
      optionId: string
      tier: string
      confidence: string
      basis: string[]
      downstream: { executor: string; check: string }[]
    }
    options: { id: string; downstream: { executor: string; check: string }[] }[]
  }[]
}

interface CanvasResult {
  passed: boolean
  action: string
  reason?: string
  canvas?: CanvasSnapshot
  decisionNodes?: { id: string; field: string; resolution?: { fieldValue?: unknown } }[]
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    stageRequirements: structuredClone(DEFAULT_STAGE_REQUIREMENTS),
    autoPropose: true,
    impactRules: structuredClone(DEFAULT_IMPACT_RULES),
    moduleImpactRules: structuredClone(DEFAULT_MODULE_IMPACT_RULES),
    recommendations: true,
    canvasPath: join(mkdtempSync(join(tmpdir(), 'heimdall-ccs-')), 'canvases.json'),
    canvasBackend: 'file',
    canvasDatabasePath: '',
    metricsPath: '',
    stageEvidence: {},
    ...overrides,
  }
}

function setup(
  overrides: Partial<Config> = {},
  knowledge?: {
    recommend(
      request: RecommendationRequest,
    ): Promise<RecommendationResult | undefined>
  },
) {
  const tools = new Map<string, ToolDefinition>()
  const events: HermodCanvasEvent[] = []
  const ctx = {
    get(name: string) {
      return name === 'hermodKnowledge' ? knowledge : undefined
    },
    tools: {
      register(definition: ToolDefinition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    logger: () => ({
      error() {},
      warn() {},
      info() {},
      debug() {},
    }),
    provide() {
      return () => {}
    },
    effect(setupEffect: () => () => void) {
      return setupEffect()
    },
    inject() {
      return () => {}
    },
    emit(eventName: string, event: HermodCanvasEvent) {
      if (eventName === 'hermod/canvas-event') events.push(event)
    },
  } as unknown as Context

  apply(ctx, makeConfig(overrides))
  return { tools, events }
}

function exec(): ToolRunContext {
  return { signal: new AbortController().signal } as unknown as ToolRunContext
}

async function call<T>(
  tools: Map<string, ToolDefinition>,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const tool = tools.get(name)
  expect(tool).toBeDefined()
  return (await tool!.execute(args, exec())) as T
}

describe('CCS canvas integration', () => {
  it('attaches downstream executor previews to clarification options', async () => {
    const { tools } = setup()
    const result = await call<AdvanceResult>(tools, 'hermod_advance_stage', {
      stage: 'sourcing',
      contract: { components: [{ mpn: 'X' }] },
    })

    expect(result.blocking.kind).toBe('clarification_required')
    const node = result.decisionNodes.find((entry) => entry.field === 'powerBudget')
    expect(node?.options[0]?.downstream).toEqual([
      { executor: 'thor', check: 'thor_check_environment' },
    ])
  })

  it('answers a decision, writes the value back, and passes the next gate', async () => {
    const { tools, events } = setup()
    const blocked = await call<AdvanceResult>(tools, 'hermod_advance_stage', {
      stage: 'sourcing',
      contract: { components: [{ mpn: 'X' }] },
    })
    const canvasId = blocked.canvas?.id
    const node = blocked.decisionNodes[0]
    expect(canvasId).toBeDefined()
    expect(node).toBeDefined()

    const answered = await call<CanvasResult>(tools, 'hermod_resolve_decision', {
      canvasId,
      nodeId: node!.id,
      optionId: 'manual_supply',
      fieldValue: { peakCurrentA: 3 },
    })
    expect(answered.passed).toBe(true)
    expect(answered.canvas?.contract.powerBudget).toEqual({ peakCurrentA: 3 })
    expect(answered.canvas?.state).toBe('Draft')

    const passed = await call<AdvanceResult>(tools, 'hermod_advance_stage', {
      stage: 'sourcing',
      canvasId,
    })
    expect(passed.passed).toBe(true)
    expect(passed.canvas?.state).toBe('Proposed')

    expect(events.map((event) => event.action)).toContain('decision-resolved')
    expect(events.at(-1)?.action).toBe('advance')
  })

  it('reopens an Accepted canvas when a decision is edited', async () => {
    const { tools } = setup()
    const blocked = await call<AdvanceResult>(tools, 'hermod_advance_stage', {
      stage: 'sourcing',
      contract: { components: [{ mpn: 'X' }] },
    })
    const canvasId = blocked.canvas!.id
    const nodeId = blocked.decisionNodes[0]!.id

    await call<CanvasResult>(tools, 'hermod_resolve_decision', {
      canvasId,
      nodeId,
      optionId: 'manual_supply',
      fieldValue: { peakCurrentA: 3 },
    })
    await call<AdvanceResult>(tools, 'hermod_advance_stage', { stage: 'sourcing', canvasId })
    const accepted = await call<CanvasResult>(tools, 'hermod_resolve_canvas', {
      canvasId,
      decision: 'accept',
    })
    expect(accepted.canvas?.state).toBe('Accepted')

    const edited = await call<CanvasResult>(tools, 'hermod_resolve_decision', {
      canvasId,
      nodeId,
      freeText: 'Lower the budget to 2 A after review.',
      fieldValue: { peakCurrentA: 2 },
    })
    expect(edited.passed).toBe(true)
    expect(edited.canvas?.state).toBe('Draft')
    expect(edited.canvas?.history.some((entry) => entry.reason === 'reopened')).toBe(true)
    expect(edited.canvas?.contract.powerBudget).toEqual({ peakCurrentA: 2 })
  })

  it('deduplicates clarification nodes across repeated gates', async () => {
    const { tools } = setup()
    const first = await call<AdvanceResult>(tools, 'hermod_advance_stage', {
      stage: 'sourcing',
      contract: {},
    })
    const canvasId = first.canvas!.id
    const second = await call<AdvanceResult>(tools, 'hermod_advance_stage', {
      stage: 'sourcing',
      contract: {},
      canvasId,
    })

    expect(first.decisionNodes).toHaveLength(2)
    expect(second.decisionNodes).toHaveLength(2)
    const canvas = await call<CanvasResult>(tools, 'hermod_get_canvas', { canvasId })
    expect(canvas.canvas?.decisionNodes).toHaveLength(2)
    expect(canvas.canvas?.revision).toBe(1)
  })

  it('fills recommendedOptionId from the Mimir knowledge service', async () => {
    const { tools } = setup(
      {},
      {
        async recommend(request) {
          if (request.field !== 'powerBudget') return undefined
          return {
            recommendedOptionId: 'manual_supply',
            confidence: 'high',
            tier: 'A',
            basis: ['Power budget must be explicit before Thor checks.'],
            libraryVersion: 'mimir-seed@0.1.0',
          }
        },
      },
    )

    const result = await call<AdvanceResult>(tools, 'hermod_advance_stage', {
      stage: 'sourcing',
      contract: {},
    })
    const node = result.decisionNodes.find((entry) => entry.field === 'powerBudget')

    expect(node?.recommendedOptionId).toBe('manual_supply')
    expect(node?.recommendationTier).toBe('A')
    expect(node?.recommendationBasis).toEqual([
      'Power budget must be explicit before Thor checks.',
    ])
    expect(node?.recommendation).toMatchObject({
      optionId: 'manual_supply',
      tier: 'A',
      confidence: 'high',
      basis: ['Power budget must be explicit before Thor checks.'],
    })
    expect(node?.recommendation?.downstream).toEqual(
      node?.options.find((option) => option.id === 'manual_supply')?.downstream,
    )
  })

  it('rejects an invalid option and unknown canvases as structured results', async () => {
    const { tools } = setup()
    const blocked = await call<AdvanceResult>(tools, 'hermod_advance_stage', {
      stage: 'sourcing',
      contract: {},
    })
    const canvasId = blocked.canvas!.id
    const nodeId = blocked.decisionNodes[0]!.id

    const invalid = await call<CanvasResult>(tools, 'hermod_resolve_decision', {
      canvasId,
      nodeId,
      optionId: 'not-an-option',
    })
    expect(invalid.passed).toBe(false)
    expect(invalid.action).toBe('decision-rejected')

    const missing = await call<CanvasResult>(tools, 'hermod_get_canvas', {
      canvasId: 'missing',
    })
    expect(missing.passed).toBe(false)
    expect(missing.action).toBe('canvas-not-found')
  })
})

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, inject, name } from '../src/index.js'
import { DEFAULT_IMPACT_RULES, DEFAULT_MODULE_IMPACT_RULES } from '../src/impacts.js'
import { DEFAULT_STAGE_REQUIREMENTS } from '../src/stages.js'
import type { Config } from '../src/config.js'

const CONFIG: Config = {
  stageRequirements: structuredClone(DEFAULT_STAGE_REQUIREMENTS),
  autoPropose: true,
  impactRules: structuredClone(DEFAULT_IMPACT_RULES),
  moduleImpactRules: structuredClone(DEFAULT_MODULE_IMPACT_RULES),
  recommendations: true,
  canvasPath: join(mkdtempSync(join(tmpdir(), 'heimdall-register-')), 'canvases.json'),
  canvasBackend: 'file',
  canvasDatabasePath: '',
  metricsPath: '',
  stageEvidence: {},
}

function registerWithFakeContext(): ToolDefinition[] {
  const registered: ToolDefinition[] = []
  const fakeContext = {
    tools: {
      register(definition: ToolDefinition) {
        registered.push(definition)
        return () => {
          registered.splice(registered.indexOf(definition), 1)
        }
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
    get() {
      return undefined
    },
    emit() {},
  } as unknown as Context

  apply(fakeContext, CONFIG)
  return registered
}

describe('heimdall plugin registration', () => {
  it('declares the tools dependency and registers hermod_advance_stage', () => {
    expect(name).toBe('hermod-heimdall')
    expect(inject).toEqual(['tools'])

    const registered = registerWithFakeContext()
    expect(registered.map((tool) => tool.name).sort()).toEqual([
      'hermod_advance_stage',
      'hermod_check_cross_domain',
      'hermod_generate_board',
      'hermod_generate_design',
      'hermod_generate_design_spec',
      'hermod_generate_enclosure',
      'hermod_generate_firmware',
      'hermod_generate_step',
      'hermod_get_canvas',
      'hermod_resolve_canvas',
      'hermod_resolve_decision',
      'hermod_revise_proposal',
    ])
    expect(registered[0]?.description).toContain('clarification_required')
  })

  it('executes through defineTool and returns canonical JSON evidence', async () => {
    const registered = registerWithFakeContext()
    const tool = registered[0]
    expect(tool).toBeDefined()

    const exec = {
      signal: new AbortController().signal,
    } as unknown as ToolRunContext

    const result = (await tool!.execute(
      { stage: 'sourcing', contract: {} },
      exec,
    )) as {
      passed: boolean
      blocking: { kind: string }
      decisionNodes: unknown[]
    }

    expect(result.passed).toBe(false)
    expect(result.blocking.kind).toBe('clarification_required')
    expect(result.decisionNodes).toHaveLength(2)
  })

  it('rejects malformed arguments before execution', async () => {
    const registered = registerWithFakeContext()
    const tool = registered[0]
    const exec = {
      signal: new AbortController().signal,
    } as unknown as ToolRunContext

    await expect(
      tool!.execute({ stage: 'sourcing', contract: 'not-an-object' } as never, exec),
    ).rejects.toThrow()
  })
})

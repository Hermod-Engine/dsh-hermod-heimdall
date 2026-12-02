import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, inject, name } from '../src/index.js'
import { DEFAULT_STAGE_REQUIREMENTS } from '../src/stages.js'
import type { Config } from '../src/config.js'

const CONFIG: Config = {
  stageRequirements: structuredClone(DEFAULT_STAGE_REQUIREMENTS),
  autoPropose: true,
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
  } as unknown as Context

  apply(fakeContext, CONFIG)
  return registered
}

describe('heimdall plugin registration', () => {
  it('declares the tools dependency and registers hermod_advance_stage', () => {
    expect(name).toBe('hermod-heimdall')
    expect(inject).toEqual(['tools'])

    const registered = registerWithFakeContext()
    expect(registered).toHaveLength(1)
    expect(registered[0]?.name).toBe('hermod_advance_stage')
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
      tool!.execute({ stage: 'sourcing' } as never, exec),
    ).rejects.toThrow()
  })
})

import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { CanvasStore } from './canvas.js'
import type { Config } from './config.js'
import { BLOCKING_KINDS, runAdvanceStage } from './advance-stage.js'
import { CANVAS_STATES, EXECUTORS, IMPACT_LEVELS } from './canvas.js'
import { DESIGN_STAGES } from './stages.js'

export interface AdvanceStageToolDeps {
  store: CanvasStore
  config: Config
}

/**
 * `hermod_advance_stage` is the deterministic stage gate. It never asks the
 * model to interpret prose: missing contract information comes back as a
 * typed `clarification_required` result carrying CCS decision nodes.
 */
export function createAdvanceStageTool(deps: AdvanceStageToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_advance_stage',
    description:
      'Advance a Hermod design stage (proposal, sourcing, electrical, mechanical, cross_domain, debug) against its contract. Returns structured gate evidence. When required contract fields are missing, it returns clarification_required with CCS decision nodes instead of a hard error; open a canvas by omitting canvasId.',
    parameters: {
      stage: {
        type: 'string',
        required: true,
        enum: DESIGN_STAGES,
        description: 'Design stage to gate.',
      },
      contract: {
        type: 'object',
        required: true,
        additionalProperties: true,
        description: 'Structured stage contract. Missing required fields generate decision nodes.',
      },
      canvasId: {
        type: 'string',
        description: 'Existing canvas to continue. Omit to open a new Draft canvas.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean', required: true },
          stage: { type: 'string', required: true },
          clarificationRequired: { type: 'boolean', required: true },
          canvas: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              state: { type: 'string', required: true, enum: CANVAS_STATES },
              revision: { type: 'number', required: true },
            },
          },
          blocking: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, enum: BLOCKING_KINDS },
              reason: { type: 'string', required: true },
              missingFields: { type: 'array', items: { type: 'string' } },
            },
          },
          decisionNodes: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                field: { type: 'string', required: true },
                title: { type: 'string', required: true },
                evidence: { type: 'string', required: true },
                allowFreeText: { type: 'boolean', required: true },
                recommendedOptionId: { type: 'string' },
                options: {
                  type: 'array',
                  required: true,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      id: { type: 'string', required: true },
                      label: { type: 'string', required: true },
                      description: { type: 'string', required: true },
                      cost: { type: 'string', required: true, enum: IMPACT_LEVELS },
                      risk: { type: 'string', required: true, enum: IMPACT_LEVELS },
                      downstream: {
                        type: 'array',
                        required: true,
                        items: {
                          type: 'object',
                          additionalProperties: false,
                          properties: {
                            executor: { type: 'string', required: true, enum: EXECUTORS },
                            check: { type: 'string', required: true },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          evidence: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true },
                detail: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render(_args, value) {
        const location = value.canvas
          ? `canvas ${value.canvas.id} (${value.canvas.state}, rev ${value.canvas.revision})`
          : 'no canvas'
        if (value.passed) {
          return [
            {
              type: 'text',
              text: `PASS ${value.stage}: contract accepted; ${location}.`,
            },
          ]
        }
        const missing = value.blocking.missingFields?.length
          ? ` Missing: ${value.blocking.missingFields.join(', ')}.`
          : ''
        return [
          {
            type: 'text',
            text: `BLOCKED ${value.stage}: ${value.blocking.reason}${missing} ${location}. Decision nodes: ${value.decisionNodes.length}.`,
          },
        ]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      return runAdvanceStage(
        {
          stage: args.stage,
          contract: args.contract,
          ...(args.canvasId === undefined ? {} : { canvasId: args.canvasId }),
        },
        deps,
      )
    },
  })
}

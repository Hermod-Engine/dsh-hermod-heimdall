import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { CanvasError, isJsonObject, sortHotspots } from './canvas.js'
import type {
  AppliedRecommendation,
  CanvasSnapshot,
  DecisionNode,
  JsonValue,
  RiskHotspot,
} from './canvas.js'
import type { CanvasEventAction, HermodCanvasEvent } from './events.js'
import type { Config } from './config.js'
import {
  BLOCKING_KINDS,
  runAdvanceStage,
  toCanvasView,
  toDecisionNodeView,
} from './advance-stage.js'
import type { AdvanceStageInput, AdvanceStageResult } from './advance-stage.js'
import type { RecommendationRequest, RecommendationResult } from './recommendation.js'
import type { RunEvidence } from './executors.js'
import {
  CROSS_DOMAIN_CHECK_KINDS,
  CROSS_DOMAIN_LIBRARY_VERSION,
  checkCrossDomain,
  type CrossDomainReport,
} from './cross-domain.js'
import { CANVAS_STATES, EXECUTORS, IMPACT_LEVELS } from './canvas.js'
import { CANVAS_MUTATION_OUTPUT_SCHEMA } from './schemas.js'
import { DESIGN_STAGES } from './stages.js'
import {
  DESIGN_SPEC_VERSION,
  buildDesignSpec,
  type DesignSpec,
  type DesignSpecGap,
} from './design-spec.js'
import type { CanvasStore } from './canvas.js'
import type {
  CanvasBoardOutcome,
  CanvasDesignOutcome,
  CanvasEnclosureOutcome,
  CanvasFirmwareGenerateOutcome,
  CanvasStepOutcome,
} from './canvas-service.js'

export interface HeimdallToolDeps {
  store: CanvasStore
  config: Config
  /** Kvasir listens on `hermod/canvas-event`; absent in unit tests. */
  onCanvasEvent?: (event: HermodCanvasEvent) => void
  /** Mimir's hermodKnowledge service; absent when Mimir is not mounted. */
  recommend?: (request: RecommendationRequest) => Promise<RecommendationResult | undefined>
  /** Thor/Magni evidence resolver; absent in pure unit tests. */
  runEvidence?: RunEvidence
  /**
   * Canvas-service decision path. When present it also applies selection-review
   * outcomes (switch requires Mimir candidate data). Tests without a service
   * fall back to the store's synchronous resolution.
   */
  answerDecision?: (
    canvasId: string,
    nodeId: string,
    input: { optionId?: string; freeText?: string; fieldValue?: JsonValue },
    expectedRevision?: number,
  ) => Promise<CanvasSnapshot>
  /** Canvas-service design materialization; absent in pure unit tests. */
  generateDesign?: (
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number },
  ) => Promise<CanvasDesignOutcome>
  /** Canvas-service PCB materialization; absent in pure unit tests. */
  generateBoard?: (
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number },
  ) => Promise<CanvasBoardOutcome>
  /** Canvas-service STEP export; absent in pure unit tests. */
  generateStep?: (
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number },
  ) => Promise<CanvasStepOutcome>
  /** Canvas-service enclosure generation; absent in pure unit tests. */
  generateEnclosure?: (
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number },
  ) => Promise<CanvasEnclosureOutcome>
  /** Canvas-service firmware project generation; absent in pure unit tests. */
  generateFirmware?: (
    canvasId: string,
    input: { outputPath?: string; expectedRevision?: number },
  ) => Promise<CanvasFirmwareGenerateOutcome>
}

/** @deprecated Use HeimdallToolDeps. */
export type AdvanceStageToolDeps = HeimdallToolDeps

interface CanvasMutationResult {
  passed: boolean
  action: string
  reason?: string
  canvas?: CanvasSnapshot
  decisionNodes?: DecisionNode[]
  riskHotspots?: RiskHotspot[]
}

function emitCanvasEvent(
  deps: HeimdallToolDeps,
  action: CanvasEventAction,
  summary: string,
  canvas: CanvasSnapshot,
): void {
  deps.onCanvasEvent?.({
    at: new Date().toISOString(),
    action,
    summary,
    canvas: deps.store.get(canvas.id),
  })
}

function renderCanvasResult(
  _args: unknown,
  value: CanvasMutationResult,
): { type: 'text'; text: string }[] {
  if (!value.canvas) {
    return [{ type: 'text', text: `FAIL ${value.action}: ${value.reason ?? 'canvas unavailable'}.` }]
  }
  const nodes = value.canvas.decisionNodes.filter((node) => node.resolution === undefined).length
  return [
    {
      type: 'text',
      text: `${value.passed ? 'PASS' : 'FAIL'} ${value.action}: canvas ${value.canvas.id} is ${value.canvas.state} (rev ${value.canvas.revision}); ${nodes} unresolved node(s), ${value.canvas.riskHotspots.length} hotspot(s).${value.reason ? ` ${value.reason}` : ''}`,
    },
  ]
}

/**
 * Run one stage gate and enrich new decision nodes with Mimir recommendations.
 * Shared by the model-facing tool and the canvas "run gate" button so both
 * surfaces observe exactly the same deterministic result.
 */
export async function runStageGate(
  input: AdvanceStageInput,
  deps: HeimdallToolDeps,
): Promise<AdvanceStageResult> {
  let result = await runAdvanceStage(input, deps)

  const recommend = deps.recommend
  if (
    deps.config.recommendations &&
    recommend !== undefined &&
    result.clarificationRequired &&
    result.canvas !== undefined
  ) {
    const canvasId = result.canvas.id
    const recommendations = (
      await Promise.all(
        result.decisionNodes.map(async (node) => {
          try {
            const recommendation = await recommend({
              stage: result.stage,
              field: node.field,
              evidence: node.evidence,
              options: node.options.map((option) => ({
                id: option.id,
                label: option.label,
              })),
            })
            if (!recommendation?.recommendedOptionId) return undefined
            return {
              nodeId: node.id,
              optionId: recommendation.recommendedOptionId,
              confidence: recommendation.confidence,
              basis: recommendation.basis,
              tier: recommendation.tier,
            }
          } catch {
            // Mimir is advisory; a failure never blocks the gate.
            return undefined
          }
        }),
      )
    ).filter((entry): entry is AppliedRecommendation => entry !== undefined)

    if (recommendations.length > 0) {
      const applied = deps.store.applyRecommendations(canvasId, recommendations)
      if (applied.appliedCount > 0) {
        result = {
          ...result,
          canvas: toCanvasView(applied.snapshot),
          decisionNodes: result.decisionNodes.map((view) => {
            const updated = applied.decisionNodes.find((node) => node.id === view.id)
            return updated ? toDecisionNodeView(updated) : view
          }),
          evidence: [
            ...result.evidence,
            {
              kind: 'recommendation',
              detail: `Applied ${applied.appliedCount} Mimir recommendation(s).`,
            },
          ],
        }
      }
    }
  }

  return result
}

/**
 * `hermod_advance_stage` is the deterministic stage gate. It never asks the
 * model to interpret prose: missing contract information comes back as a
 * typed `clarification_required` result carrying CCS decision nodes.
 */
export function createAdvanceStageTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_advance_stage',
    description:
      'Advance a Hermod design stage (proposal, sourcing, electrical, mechanical, cross_domain, debug) against its contract. Returns structured gate evidence. When required contract fields are missing, it returns clarification_required with CCS decision nodes instead of a hard error. Electrical and mechanical stages also run real Thor/Magni evidence checks; required failures return executor_failed and mark Critical hotspots. Open a canvas by omitting canvasId, and omit contract to gate the contract already stored on the canvas.',
    parameters: {
      stage: {
        type: 'string',
        required: true,
        enum: DESIGN_STAGES,
        description: 'Design stage to gate.',
      },
      contract: {
        type: 'object',
        additionalProperties: true,
        description:
          'Optional structured contract patch merged into the canvas before gating. Omit to gate the stored contract.',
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
                recommendationBasis: { type: 'array', items: { type: 'string' } },
                recommendationTier: { type: 'string', enum: ['S', 'A'] },
                resolution: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    optionId: { type: 'string' },
                    freeText: { type: 'string' },
                    fieldValue: { type: 'json' },
                    resolvedAt: { type: 'string', required: true },
                  },
                },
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
          executorChecks: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                executor: { type: 'string', required: true, enum: EXECUTORS },
                check: { type: 'string', required: true },
                tool: { type: 'string', required: true },
                passed: { type: 'boolean', required: true },
                library_version: { type: 'string', required: true },
                errors: {
                  type: 'array',
                  required: true,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      code: { type: 'string', required: true },
                      message: { type: 'string', required: true },
                      refDes: { type: 'string' },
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
                details: {
                  type: 'object',
                  required: true,
                  additionalProperties: true,
                },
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
        const checks = value.executorChecks?.length
          ? ` Checks: ${value.executorChecks
              .map((check) => `${check.check}=${check.passed ? 'pass' : 'fail'}`)
              .join(', ')}.`
          : ''
        return [
          {
            type: 'text',
            text: `BLOCKED ${value.stage}: ${value.blocking.reason}${missing} ${location}. Decision nodes: ${value.decisionNodes.length}.${checks}`,
          },
        ]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const result = await runStageGate(
        {
          stage: args.stage,
          ...(args.contract === undefined ? {} : { contract: args.contract }),
          ...(args.canvasId === undefined ? {} : { canvasId: args.canvasId }),
          signal: exec.signal,
        },
        deps,
      )

      if (result.canvas) {
        emitCanvasEvent(
          deps,
          'advance',
          result.passed
            ? `Stage ${result.stage} passed; canvas ${result.canvas.id} is ${result.canvas.state}.`
            : `Stage ${result.stage} blocked: ${result.blocking.reason}`,
          deps.store.get(result.canvas.id),
        )
      }

      return result
    },
  })
}

/**
 * Read-only cross-domain consistency check. The stage gate uses the same
 * function and turns failures into CCS decision nodes; this tool exposes the
 * raw structured report without mutating the canvas.
 */
export function createCrossDomainTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_check_cross_domain',
    description:
      'Run the deterministic cross-domain consistency check over a canvas design tree. Compares typed ports and selection attribute snapshots on provides/interface/depends edges (direction, kind, voltage, protocol) and checks the contract power budget against bound power-source capacity. Read-only: it never writes the canvas. Use hermod_advance_stage with stage cross_domain to record conflicts as CCS decision nodes.',
    parameters: {
      canvasId: {
        type: 'string',
        required: true,
        description: 'Canvas whose design tree and contract should be checked.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean', required: true },
          library_version: { type: 'string', required: true },
          errors: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
                edgeId: { type: 'string' },
                fromCardId: { type: 'string' },
                toCardId: { type: 'string' },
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
          checks: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, enum: CROSS_DOMAIN_CHECK_KINDS },
                passed: { type: 'boolean', required: true },
                detail: { type: 'string', required: true },
                edgeId: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value: CrossDomainReport) => [
        {
          type: 'text',
          text: `${value.passed ? 'PASS' : 'FAIL'} cross-domain: ${value.checks.length} check(s), ${value.errors.length} error(s).${
            value.errors.length > 0
              ? ` ${value.errors.map((error) => error.code).join(', ')}.`
              : ''
          }`,
        },
      ],
    },
    async execute(args) {
      if (!deps.store.has(args.canvasId)) {
        return {
          passed: false,
          library_version: CROSS_DOMAIN_LIBRARY_VERSION,
          errors: [
            {
              code: 'CANVAS_NOT_FOUND',
              message: `Canvas ${args.canvasId} does not exist.`,
            },
          ],
          evidence: [],
          checks: [],
        }
      }
      const canvas = deps.store.get(args.canvasId)
      return checkCrossDomain(canvas.tree, canvas.contract)
    },
  })
}

export function createGenerateDesignSpecTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_generate_design_spec',
    description:
      'Compile a structured requirement into a deterministic design specification: functional blocks, selection types, power rails, interfaces, mechanical envelope, firmware target, artifact plan and explicit gaps. This is a read-only plan; it does not fabricate KiCad, STEP or firmware files. Pass canvasId to use the canvas contract, requirement to compile a standalone requirement, or both to override fields.',
    parameters: {
      canvasId: {
        type: 'string',
        description: 'Canvas whose stored contract supplies the requirement.',
      },
      requirement: {
        type: 'object',
        additionalProperties: true,
        description:
          'Standalone requirement fields (name/title/useCase/form/power/interfaces/environment/cost/constraints); overrides the canvas requirement when both are supplied.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean', required: true },
          complete: { type: 'boolean', required: true },
          version: { type: 'string', required: true },
          spec: { type: 'object', required: true, additionalProperties: true },
          gaps: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                field: { type: 'string', required: true },
                question: { type: 'string', required: true },
                reason: { type: 'string', required: true },
                required: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const result = value as {
          passed: boolean
          complete: boolean
          version: string
          gaps: DesignSpecGap[]
        }
        const required = result.gaps.filter((gap) => gap.required).length
        return [
          {
            type: 'text',
            text: `${result.passed ? 'PASS' : 'INCOMPLETE'} design spec ${result.version}: ${result.complete ? 'ready for artifact generation' : `${required} required gap(s)`}.`,
          },
        ]
      },
    },
    async execute(args) {
      const canvas =
        args.canvasId === undefined ? undefined : deps.store.get(args.canvasId)
      if (canvas === undefined && !isJsonObject(args.requirement)) {
        throw new CanvasError(
          'DESIGN_REQUIREMENT_MISSING',
          'Provide canvasId or a requirement object to generate a design spec.',
        )
      }
      const contract: Record<string, JsonValue> = {
        ...(canvas?.contract ?? {}),
      }
      if (isJsonObject(args.requirement)) {
        const stored = isJsonObject(contract.requirement) ? contract.requirement : {}
        contract.requirement = { ...stored, ...args.requirement }
      }
      const spec: DesignSpec = buildDesignSpec(contract)
      return {
        passed: spec.complete,
        complete: spec.complete,
        version: DESIGN_SPEC_VERSION,
        spec: spec as unknown as Record<string, JsonValue>,
        gaps: spec.gaps as unknown as DesignSpecGap[],
      }
    },
  })
}

export function createGenerateDesignTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_generate_design',
    description:
      'Materialize the design specification into a real KiCad schematic through Thor, run kicad-cli ERC, and write schematicPath back to the canvas as Draft. Rejects incomplete specifications with required gaps and never fabricates ERC results; if KiCad or Thor is missing the tool fails with structured evidence.',
    parameters: {
      canvasId: {
        type: 'string',
        required: true,
        description: 'Canvas whose contract supplies the requirement.',
      },
      outputPath: {
        type: 'string',
        description:
          'Optional .kicad_sch path; defaults to $DSH_HOME/hermod-designs/<canvas>/schematic.kicad_sch.',
      },
      expectedRevision: {
        type: 'integer',
        description: 'Optional revision CAS for the contract write.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean', required: true },
          canvasId: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          state: { type: 'string', required: true },
          schematicPath: { type: 'string', required: true },
          specVersion: { type: 'string', required: true },
          generation: { type: 'object', required: true, additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const result = value as {
          passed: boolean
          schematicPath: string
          revision: number
        }
        return [
          {
            type: 'text',
            text: `${result.passed ? 'PASS' : 'FAIL'} design generation: ${result.schematicPath} (canvas rev ${result.revision}).`,
          },
        ]
      },
    },
    async execute(args) {
      if (deps.generateDesign === undefined) {
        throw new CanvasError(
          'CANVAS_DESIGN_UNAVAILABLE',
          'Design generation is not wired; mount Thor and Heimdall\'s canvas service.',
        )
      }
      const outcome = await deps.generateDesign(args.canvasId, {
        ...(args.outputPath === undefined ? {} : { outputPath: args.outputPath }),
        ...(args.expectedRevision === undefined
          ? {}
          : { expectedRevision: args.expectedRevision }),
      })
      return {
        passed: outcome.generation.passed,
        canvasId: outcome.snapshot.id,
        revision: outcome.snapshot.revision,
        state: outcome.snapshot.state,
        schematicPath: outcome.schematicPath,
        specVersion: outcome.spec.version,
        generation: outcome.generation as unknown as Record<string, JsonValue>,
      }
    },
  })
}

export function createGenerateBoardTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_generate_board',
    description:
      'Materialize the design specification into a deterministic two-layer KiCad PCB through Thor, run kicad-cli DRC, and write boardPath back to the canvas as Draft. Placement and routing are a scaffold for the beta circuit vocabulary; error-level DRC violations or unconnected items fail the tool, and missing KiCad or Thor returns structured evidence instead of a fabricated board.',
    parameters: {
      canvasId: {
        type: 'string',
        required: true,
        description: 'Canvas whose contract supplies the requirement.',
      },
      outputPath: {
        type: 'string',
        description:
          'Optional .kicad_pcb path; defaults to $DSH_HOME/hermod-designs/<canvas>/board.kicad_pcb.',
      },
      expectedRevision: {
        type: 'integer',
        description: 'Optional revision CAS for the contract write.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean', required: true },
          canvasId: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          state: { type: 'string', required: true },
          boardPath: { type: 'string', required: true },
          specVersion: { type: 'string', required: true },
          generation: { type: 'object', required: true, additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const result = value as {
          passed: boolean
          boardPath: string
          revision: number
        }
        return [
          {
            type: 'text',
            text: `${result.passed ? 'PASS' : 'FAIL'} board generation: ${result.boardPath} (canvas rev ${result.revision}).`,
          },
        ]
      },
    },
    async execute(args) {
      if (deps.generateBoard === undefined) {
        throw new CanvasError(
          'CANVAS_DESIGN_UNAVAILABLE',
          'Board generation is not wired; mount Thor and Heimdall\'s canvas service.',
        )
      }
      const outcome = await deps.generateBoard(args.canvasId, {
        ...(args.outputPath === undefined ? {} : { outputPath: args.outputPath }),
        ...(args.expectedRevision === undefined
          ? {}
          : { expectedRevision: args.expectedRevision }),
      })
      return {
        passed: outcome.generation.passed,
        canvasId: outcome.snapshot.id,
        revision: outcome.snapshot.revision,
        state: outcome.snapshot.state,
        boardPath: outcome.boardPath,
        specVersion: outcome.spec.version,
        generation: outcome.generation as unknown as Record<string, JsonValue>,
      }
    },
  })
}

export function createGenerateStepTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_generate_step',
    description:
      'Export the generated KiCad PCB as a real STEP model through Thor, write stepPath back to the canvas as Draft, and leave the file ready for the existing mechanical gate (magni_geometry_check). Requires contract.boardPath; a missing board returns CANVAS_DESIGN_INCOMPLETE and a missing Thor returns CANVAS_DESIGN_UNAVAILABLE instead of a fabricated model.',
    parameters: {
      canvasId: {
        type: 'string',
        required: true,
        description: 'Canvas whose contract already carries boardPath.',
      },
      outputPath: {
        type: 'string',
        description:
          'Optional .step path; defaults to $DSH_HOME/hermod-designs/<canvas>/board.step.',
      },
      expectedRevision: {
        type: 'integer',
        description: 'Optional revision CAS for the contract write.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean', required: true },
          canvasId: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          state: { type: 'string', required: true },
          stepPath: { type: 'string', required: true },
          specVersion: { type: 'string', required: true },
          generation: { type: 'object', required: true, additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const result = value as {
          passed: boolean
          stepPath: string
          revision: number
        }
        return [
          {
            type: 'text',
            text: `${result.passed ? 'PASS' : 'FAIL'} STEP generation: ${result.stepPath} (canvas rev ${result.revision}).`,
          },
        ]
      },
    },
    async execute(args) {
      if (deps.generateStep === undefined) {
        throw new CanvasError(
          'CANVAS_DESIGN_UNAVAILABLE',
          'STEP generation is not wired; mount Thor and Heimdall\'s canvas service.',
        )
      }
      const outcome = await deps.generateStep(args.canvasId, {
        ...(args.outputPath === undefined ? {} : { outputPath: args.outputPath }),
        ...(args.expectedRevision === undefined
          ? {}
          : { expectedRevision: args.expectedRevision }),
      })
      return {
        passed: outcome.generation.passed,
        canvasId: outcome.snapshot.id,
        revision: outcome.snapshot.revision,
        state: outcome.snapshot.state,
        stepPath: outcome.stepPath,
        specVersion: outcome.spec.version,
        generation: outcome.generation as unknown as Record<string, JsonValue>,
      }
    },
  })
}

export function createGenerateEnclosureTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_generate_enclosure',
    description:
      'Generate a real CadQuery enclosure shell around the board STEP, inside the requirement mechanical envelope. Writes contract.enclosure (interior/outer/wall thickness/supports) and contract.design.enclosure, reopens Draft, and leaves the interior box ready for the existing mechanical gate. Requires contract.stepPath and a mechanical envelope; a missing step returns CANVAS_DESIGN_INCOMPLETE, a too-small envelope returns CANVAS_ENCLOSURE_ENVELOPE_TOO_SMALL, and missing Magni returns CANVAS_DESIGN_UNAVAILABLE instead of a fabricated shell.',
    parameters: {
      canvasId: {
        type: 'string',
        required: true,
        description: 'Canvas whose contract already carries stepPath and an envelope.',
      },
      outputPath: {
        type: 'string',
        description:
          'Optional .step path; defaults to $DSH_HOME/hermod-designs/<canvas>/enclosure.step.',
      },
      expectedRevision: {
        type: 'integer',
        description: 'Optional revision CAS for the contract write.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean', required: true },
          canvasId: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          state: { type: 'string', required: true },
          enclosurePath: { type: 'string', required: true },
          interior: { type: 'object', required: true, additionalProperties: true },
          specVersion: { type: 'string', required: true },
          generation: { type: 'object', required: true, additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const result = value as {
          passed: boolean
          enclosurePath: string
          revision: number
        }
        return [
          {
            type: 'text',
            text: `${result.passed ? 'PASS' : 'FAIL'} enclosure generation: ${result.enclosurePath} (canvas rev ${result.revision}).`,
          },
        ]
      },
    },
    async execute(args) {
      if (deps.generateEnclosure === undefined) {
        throw new CanvasError(
          'CANVAS_DESIGN_UNAVAILABLE',
          'Enclosure generation is not wired; mount Magni and Heimdall\'s canvas service.',
        )
      }
      const outcome = await deps.generateEnclosure(args.canvasId, {
        ...(args.outputPath === undefined ? {} : { outputPath: args.outputPath }),
        ...(args.expectedRevision === undefined
          ? {}
          : { expectedRevision: args.expectedRevision }),
      })
      return {
        passed: outcome.generation.passed,
        canvasId: outcome.snapshot.id,
        revision: outcome.snapshot.revision,
        state: outcome.snapshot.state,
        enclosurePath: outcome.enclosurePath,
        interior: outcome.interior,
        specVersion: outcome.spec.version,
        generation: outcome.generation as unknown as Record<string, JsonValue>,
      }
    },
  })
}

export function createGenerateFirmwareTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_generate_firmware',
    description:
      'Generate a real PlatformIO firmware project from the design spec (platformio.ini, entry source, hermod.firmware.json), write firmwarePath/firmwareCheck/firmwareBuild back to the canvas as Draft, and leave it ready for the existing Brokkr build gate. Requires a complete design spec; missing Brokkr returns CANVAS_FIRMWARE_UNAVAILABLE and unsupported targets/languages return CANVAS_FIRMWARE_GENERATION_FAILED instead of fabricated files.',
    parameters: {
      canvasId: {
        type: 'string',
        required: true,
        description: 'Canvas whose requirement compiles to a complete design spec.',
      },
      outputPath: {
        type: 'string',
        description:
          'Optional project directory; defaults to $DSH_HOME/hermod-designs/<canvas>/firmware.',
      },
      expectedRevision: {
        type: 'integer',
        description: 'Optional revision CAS for the contract write.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean', required: true },
          canvasId: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          state: { type: 'string', required: true },
          firmwarePath: { type: 'string', required: true },
          environment: { type: 'string' },
          target: { type: 'string' },
          entry: { type: 'string' },
          specVersion: { type: 'string', required: true },
          report: { type: 'object', required: true, additionalProperties: true },
          generation: { type: 'object', required: true, additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const result = value as {
          passed: boolean
          firmwarePath: string
          revision: number
        }
        return [
          {
            type: 'text',
            text: `${result.passed ? 'PASS' : 'FAIL'} firmware generation: ${result.firmwarePath} (canvas rev ${result.revision}).`,
          },
        ]
      },
    },
    async execute(args) {
      if (deps.generateFirmware === undefined) {
        throw new CanvasError(
          'CANVAS_FIRMWARE_UNAVAILABLE',
          'Firmware generation is not wired; mount Brokkr and Heimdall\'s canvas service.',
        )
      }
      const outcome = await deps.generateFirmware(args.canvasId, {
        ...(args.outputPath === undefined ? {} : { outputPath: args.outputPath }),
        ...(args.expectedRevision === undefined
          ? {}
          : { expectedRevision: args.expectedRevision }),
      })
      return {
        passed: outcome.generation.passed && outcome.report.passed,
        canvasId: outcome.snapshot.id,
        revision: outcome.snapshot.revision,
        state: outcome.snapshot.state,
        firmwarePath: outcome.firmwarePath,
        ...(typeof outcome.report.manifest?.target === 'string'
          ? { target: outcome.report.manifest.target }
          : {}),
        ...(typeof outcome.report.manifest?.entry === 'string'
          ? { entry: outcome.report.manifest.entry }
          : {}),
        specVersion: outcome.spec.version,
        report: outcome.report as unknown as Record<string, JsonValue>,
        generation: outcome.generation as unknown as Record<string, JsonValue>,
      }
    },
  })
}

export function createGetCanvasTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_get_canvas',
    description:
      'Read a Hermod CCS canvas: state, stored contract, decision nodes with resolutions, and severity-sorted risk hotspots.',
    parameters: {
      canvasId: { type: 'string', required: true, description: 'Canvas to read.' },
    },
    output: {
      schema: CANVAS_MUTATION_OUTPUT_SCHEMA,
      render: renderCanvasResult,
    },
    async execute(args) {
      try {
        const canvas = deps.store.get(args.canvasId)
        return {
          passed: true,
          action: 'canvas',
          canvas,
          decisionNodes: canvas.decisionNodes,
          riskHotspots: sortHotspots(canvas.riskHotspots),
        }
      } catch (error) {
        if (error instanceof CanvasError) {
          return {
            passed: false,
            action: 'canvas-not-found',
            reason: error.message,
            decisionNodes: [],
            riskHotspots: [],
          }
        }
        throw error
      }
    },
  })
}

export function createResolveDecisionTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_resolve_decision',
    description:
      'Record an answer to a CCS decision node. Supply optionId, freeText (the escape hatch), and/or fieldValue; a fieldValue is written back into the canvas contract. Editing an Accepted/Rejected canvas returns it to Draft.',
    parameters: {
      canvasId: { type: 'string', required: true },
      nodeId: { type: 'string', required: true },
      optionId: { type: 'string', description: 'One of the node options.' },
      freeText: { type: 'string', description: 'Free-text answer that overrides preset options.' },
      fieldValue: { type: 'json', description: 'Value to write into the node contract field.' },
    },
    output: {
      schema: CANVAS_MUTATION_OUTPUT_SCHEMA,
      render: renderCanvasResult,
    },
    async execute(args) {
      try {
        let snapshot: CanvasSnapshot
        let node: DecisionNode
        if (deps.answerDecision !== undefined) {
          snapshot = await deps.answerDecision(
            args.canvasId,
            args.nodeId,
            {
              ...(args.optionId === undefined ? {} : { optionId: args.optionId }),
              ...(args.freeText === undefined ? {} : { freeText: args.freeText }),
              ...(args.fieldValue === undefined
                ? {}
                : { fieldValue: args.fieldValue as JsonValue }),
            },
          )
          const resolved = snapshot.decisionNodes.find((entry) => entry.id === args.nodeId)
          if (resolved === undefined) {
            throw new CanvasError(
              'CANVAS_DECISION_NOT_FOUND',
              `Decision node ${args.nodeId} does not exist on canvas ${args.canvasId}.`,
            )
          }
          node = resolved
        } else {
          const result = deps.store.resolveDecision(args.canvasId, args.nodeId, {
            ...(args.optionId === undefined ? {} : { optionId: args.optionId }),
            ...(args.freeText === undefined ? {} : { freeText: args.freeText }),
            ...(args.fieldValue === undefined ? {} : { fieldValue: args.fieldValue as JsonValue }),
          })
          snapshot = result.snapshot
          node = result.node
          emitCanvasEvent(
            deps,
            'decision-resolved',
            `Decision ${args.nodeId} resolved on canvas ${snapshot.id}.`,
            snapshot,
          )
        }
        return {
          passed: true,
          action: 'decision-resolved',
          canvas: snapshot,
          decisionNodes: [node],
          riskHotspots: sortHotspots(snapshot.riskHotspots),
        }
      } catch (error) {
        if (error instanceof CanvasError) {
          return {
            passed: false,
            action: 'decision-rejected',
            reason: error.message,
            decisionNodes: [],
            riskHotspots: [],
          }
        }
        throw error
      }
    },
  })
}

export function createReviseProposalTool(deps: HeimdallToolDeps): ToolDefinition {
  return defineTool({
    name: 'hermod_revise_proposal',
    description:
      'Apply a structured proposal revision to a canvas contract. Editing an Accepted/Rejected canvas returns it to Draft, and the returned reason lists the changed field paths for review.',
    parameters: {
      canvasId: {
        type: 'string',
        required: true,
        description: 'Canvas to revise.',
      },
      patch: {
        type: 'object',
        required: true,
        additionalProperties: true,
        description:
          'Contract patch to merge; nested objects merge recursively, arrays and scalars replace.',
      },
      expectedRevision: {
        type: 'number',
        description: 'Optional CAS guard; the revision the caller last read.',
      },
    },
    output: {
      schema: CANVAS_MUTATION_OUTPUT_SCHEMA,
      render: renderCanvasResult,
    },
    async execute(args) {
      try {
        const result = deps.store.revise(
          args.canvasId,
          args.patch as Record<string, JsonValue>,
          args.expectedRevision,
        )
        emitCanvasEvent(
          deps,
          'revised',
          `Revised ${result.changes.length} contract field(s) on ${args.canvasId}.`,
          result.snapshot,
        )
        return {
          passed: true,
          action: 'revised',
          reason:
            result.changes.length === 0
              ? 'No contract field changed.'
              : `Changed: ${result.changes.map((change) => change.path).join(', ')}.`,
          canvas: result.snapshot,
          decisionNodes: [],
          riskHotspots: sortHotspots(result.snapshot.riskHotspots),
        }
      } catch (error) {
        if (error instanceof CanvasError) {
          return {
            passed: false,
            action: 'revision-rejected',
            reason: error.message,
            decisionNodes: [],
            riskHotspots: [],
          }
        }
        throw error
      }
    },
  })
}

export function createResolveCanvasTool(deps: HeimdallToolDeps): ToolDefinition {  return defineTool({
    name: 'hermod_resolve_canvas',
    description:
      'Accept or reject a Proposed CCS canvas. Only a Proposed canvas can be resolved; the resulting state change is recorded in canvas history for Kvasir.',
    parameters: {
      canvasId: { type: 'string', required: true },
      decision: {
        type: 'string',
        required: true,
        enum: ['accept', 'reject'],
        description: 'Final review outcome.',
      },
    },
    output: {
      schema: CANVAS_MUTATION_OUTPUT_SCHEMA,
      render: renderCanvasResult,
    },
    async execute(args) {
      try {
        const snapshot =
          args.decision === 'accept'
            ? deps.store.accept(args.canvasId)
            : deps.store.reject(args.canvasId)
        const action = args.decision === 'accept' ? 'accepted' : 'rejected'
        emitCanvasEvent(
          deps,
          action,
          `Canvas ${snapshot.id} ${action} at rev ${snapshot.revision}.`,
          snapshot,
        )
        return {
          passed: true,
          action,
          canvas: snapshot,
          decisionNodes: [],
          riskHotspots: sortHotspots(snapshot.riskHotspots),
        }
      } catch (error) {
        if (error instanceof CanvasError) {
          return {
            passed: false,
            action: 'canvas-resolution-rejected',
            reason: error.message,
            decisionNodes: [],
            riskHotspots: [],
          }
        }
        throw error
      }
    },
  })
}

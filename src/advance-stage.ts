/**
 * The deterministic gate behind `hermod_advance_stage`.
 *
 * This module is transport-free so it can be unit-tested without a Cordis
 * context. The tool wrapper in `tools.ts` only adapts it to the DSH registry.
 */

import type {
  CanvasSnapshot,
  CanvasState,
  DecisionNode,
  DecisionOption,
  DownstreamImpactPreview,
  JsonValue,
} from './canvas.js'
import type { CanvasStore } from './canvas.js'
import type { Config } from './config.js'
import { impactPreviews } from './impacts.js'
import {
  DESIGN_STAGES,
  isDesignStage,
  missingContractFields,
  requirementsForStage,
  STAGE_LABELS,
} from './stages.js'

export const BLOCKING_KINDS = [
  'none',
  'clarification_required',
  'stage_unknown',
  'canvas_not_found',
] as const

export type BlockingKind = (typeof BLOCKING_KINDS)[number]

export interface EvidenceItem {
  kind: string
  detail: string
}

export interface AdvanceStageInput {
  stage: string
  /** Contract patch. Omit to gate the contract already stored on the canvas. */
  contract?: Record<string, JsonValue>
  canvasId?: string
}

export interface CanvasView {
  id: string
  state: CanvasState
  revision: number
}

export type DecisionNodeView = Omit<DecisionNode, 'createdAt'>

export interface BlockingInfo {
  kind: BlockingKind
  reason: string
  missingFields?: string[]
}

export interface AdvanceStageResult {
  passed: boolean
  stage: string
  clarificationRequired: boolean
  canvas?: CanvasView
  blocking: BlockingInfo
  decisionNodes: DecisionNodeView[]
  evidence: EvidenceItem[]
}

export interface AdvanceStageDeps {
  store: CanvasStore
  config: Config
}

/** CCS options for a missing contract field. Mimir will rank these later. */
export function clarificationOptions(
  field: string,
  previews: readonly DownstreamImpactPreview[] = [],
): DecisionOption[] {
  const previewText =
    previews.length === 0
      ? '不会触发额外执行器校验。'
      : `将触发：${previews.map((preview) => `${preview.executor}/${preview.check}`).join('、')}。`
  return [
    {
      id: 'manual_supply',
      label: '手工补充',
      description: `直接填写契约字段 ${field} 的取值，然后重新提交本阶段门禁。成本低，风险低，${previewText}`,
      cost: 'low',
      risk: 'low',
      downstream: previews.map((preview) => ({ ...preview })),
    },
    {
      id: 'defer_with_risk',
      label: '标记风险后延期',
      description: `保留草稿并记录 ${field} 的风险热点，待信息齐备后再推进。成本低，风险高，下游电子/机械校验会保持阻断。`,
      cost: 'low',
      risk: 'high',
      downstream: [],
    },
  ]
}

export function toCanvasView(snapshot: CanvasSnapshot): CanvasView {
  return {
    id: snapshot.id,
    state: snapshot.state,
    revision: snapshot.revision,
  }
}

export function toDecisionNodeView(node: DecisionNode): DecisionNodeView {
  const { createdAt: _createdAt, ...view } = node
  return view
}

export function runAdvanceStage(
  input: AdvanceStageInput,
  deps: AdvanceStageDeps,
): AdvanceStageResult {
  const { store, config } = deps

  if (!isDesignStage(input.stage)) {
    return {
      passed: false,
      stage: input.stage,
      clarificationRequired: false,
      blocking: {
        kind: 'stage_unknown',
        reason: `Unknown design stage "${input.stage}". Known stages: ${DESIGN_STAGES.join(', ')}.`,
      },
      decisionNodes: [],
      evidence: [{ kind: 'validation', detail: 'Stage name rejected before touching any canvas.' }],
    }
  }

  if (input.canvasId !== undefined && !store.has(input.canvasId)) {
    return {
      passed: false,
      stage: input.stage,
      clarificationRequired: false,
      blocking: {
        kind: 'canvas_not_found',
        reason: `Canvas ${input.canvasId} does not exist. Omit canvasId to open a new Draft canvas.`,
      },
      decisionNodes: [],
      evidence: [{ kind: 'validation', detail: 'Requested canvas was not found; no canvas was created.' }],
    }
  }

  const stage = input.stage
  let canvas = store.open({ canvasId: input.canvasId, stage })
  if (input.contract !== undefined) {
    canvas = store.setContract(canvas.id, input.contract)
  }

  const required = requirementsForStage(stage, config.stageRequirements)
  const missing = missingContractFields(canvas.contract, required)
  const present = required.filter((field) => !missing.includes(field))

  const evidence: EvidenceItem[] = []
  if (input.contract !== undefined) {
    evidence.push({
      kind: 'contract',
      detail: `Contract patch merged into canvas ${canvas.id} (rev ${canvas.revision}).`,
    })
  }
  evidence.push(
    ...present.map((field) => ({
      kind: 'contract_field',
      detail: `Required field "${field}" is present.`,
    })),
  )

  if (missing.length > 0) {
    const result = store.recordClarifications(
      canvas.id,
      missing.map((field) => ({
        field,
        title: `补充${STAGE_LABELS[stage]}阶段字段：${field}`,
        evidence: `字段 ${field} 缺失或为空，无法通过 Hermod ${input.stage} 门禁。`,
        options: clarificationOptions(field, impactPreviews(stage, field, config.impactRules)),
        hotspot: {
          level: 'Warning' as const,
          reason: `契约字段 ${field} 缺失，阻断 ${input.stage} 阶段推进。`,
        },
      })),
    )

    evidence.push(
      {
        kind: 'clarification',
        detail: `Generated ${result.createdDecisionNodes.length} new decision node(s) and ${result.riskHotspots.length} risk hotspot(s); ${result.decisionNodes.length} node(s) cover the missing fields.`,
      },
      {
        kind: 'canvas_state',
        detail: `Canvas ${result.snapshot.id} remains ${result.snapshot.state} (rev ${result.snapshot.revision}).`,
      },
    )

    return {
      passed: false,
      stage: input.stage,
      clarificationRequired: true,
      canvas: toCanvasView(result.snapshot),
      blocking: {
        kind: 'clarification_required',
        reason: `Missing required contract field(s) for ${input.stage}: ${missing.join(', ')}.`,
        missingFields: missing,
      },
      decisionNodes: result.decisionNodes.map(toDecisionNodeView),
      evidence,
    }
  }

  let snapshot = canvas
  if (config.autoPropose) {
    snapshot = store.propose(canvas.id)
    evidence.push({
      kind: 'canvas_state',
      detail: `Canvas ${snapshot.id} moved to ${snapshot.state} (rev ${snapshot.revision}).`,
    })
  } else {
    evidence.push({
      kind: 'canvas_state',
      detail: `Canvas ${snapshot.id} remains Draft because autoPropose is disabled.`,
    })
  }

  return {
    passed: true,
    stage: input.stage,
    clarificationRequired: false,
    canvas: toCanvasView(snapshot),
    blocking: {
      kind: 'none',
      reason: `Contract satisfies the ${input.stage} stage requirements.`,
    },
    decisionNodes: [],
    evidence,
  }
}

/**
 * The deterministic gate behind `hermod_advance_stage`.
 *
 * This module is transport-free so it can be unit-tested without a Cordis
 * context. The tool wrapper in `tools.ts` only adapts it to the DSH registry.
 */

import type {
  CanvasSnapshot,
  CanvasState,
  ClarificationDraft,
  DecisionNode,
  DecisionOption,
  DownstreamImpactPreview,
  JsonValue,
} from './canvas.js'
import type { CanvasStore } from './canvas.js'
import type { Config } from './config.js'
import {
  checkCrossDomain,
  crossDomainClarificationOptions,
} from './cross-domain.js'
import type { ExecutorCheckResult, RunEvidence, StageEvidenceRule } from './executors.js'
import { impactPreviews } from './impacts.js'
import {
  DESIGN_STAGES,
  isDesignStage,
  missingContractFields,
  readContractPath,
  requirementsForStage,
  STAGE_LABELS,
} from './stages.js'

export const BLOCKING_KINDS = [
  'none',
  'clarification_required',
  'stage_unknown',
  'canvas_not_found',
  'executor_failed',
  'evidence_unavailable',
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
  /** DSH tool cancellation signal, forwarded to executor subprocesses. */
  signal?: AbortSignal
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
  /** Raw executor results; empty when the stage has no evidence rules. */
  executorChecks: ExecutorCheckResult[]
}

export interface AdvanceStageDeps {
  store: CanvasStore
  config: Config
  /** Resolves Thor/Magni services. Absent in pure unit tests. */
  runEvidence?: RunEvidence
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

export async function runAdvanceStage(
  input: AdvanceStageInput,
  deps: AdvanceStageDeps,
): Promise<AdvanceStageResult> {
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
      executorChecks: [],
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
      executorChecks: [],
    }
  }

  const stage = input.stage
  let canvas = store.open({ canvasId: input.canvasId, stage })
  if (input.contract !== undefined) {
    canvas = store.setContract(canvas.id, input.contract)
  }

  const evidenceRules: StageEvidenceRule[] = config.stageEvidence[stage] ?? []
  const required = [
    ...new Set([
      ...requirementsForStage(stage, config.stageRequirements),
      ...evidenceRules
        .filter((rule) => rule.required)
        .flatMap((rule) => [rule.pathField, rule.inputField])
        .filter((field): field is string => field !== undefined),
    ]),
  ]
  const rawContractParts = readContractPath(canvas.contract, 'parts')
  const contractParts = Array.isArray(rawContractParts)
    ? rawContractParts.flatMap((item) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
        const record = item as Record<string, unknown>
        return typeof record.id === 'string' && typeof record.stepPath === 'string'
          ? [{ id: record.id, stepPath: record.stepPath }]
          : []
      })
    : []
  // A contract `parts` assembly satisfies the STEP path requirement.
  const missing = missingContractFields(canvas.contract, required).filter(
    (field) => !(field === 'stepPath' && contractParts.length > 0),
  )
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
      executorChecks: [],
    }
  }

  if (stage === 'cross_domain') {
    const crossDomain = checkCrossDomain(canvas.tree, canvas.contract)
    evidence.push(...crossDomain.evidence)
    if (!crossDomain.passed) {
      const drafts = new Map<string, ClarificationDraft>()
      for (const error of crossDomain.errors) {
        const field =
          error.edgeId === undefined
            ? `interfaces.${error.code.toLowerCase()}`
            : `interfaces.${error.edgeId}`
        const existing = drafts.get(field)
        if (existing !== undefined) {
          existing.evidence = `${existing.evidence}\n${error.code}: ${error.message}`
          continue
        }
        drafts.set(field, {
          field,
          title: `跨域一致性冲突：${error.code}`,
          evidence: `${error.code}: ${error.message}`,
          options: crossDomainClarificationOptions(error),
          hotspot: {
            level: 'Critical',
            reason: `跨域检查 ${error.code}：${error.message}`,
          },
        })
      }
      const result = store.recordClarifications(canvas.id, [...drafts.values()])
      evidence.push({
        kind: 'cross_domain',
        detail: `Cross-domain consistency failed with ${crossDomain.errors.length} error(s); generated ${result.createdDecisionNodes.length} new decision node(s) and ${result.riskHotspots.length} risk hotspot(s).`,
      })
      return {
        passed: false,
        stage: input.stage,
        clarificationRequired: true,
        canvas: toCanvasView(result.snapshot),
        blocking: {
          kind: 'clarification_required',
          reason: `Cross-domain consistency failed: ${crossDomain.errors
            .map((error) => error.code)
            .join(', ')}.`,
        },
        decisionNodes: result.decisionNodes.map(toDecisionNodeView),
        evidence,
        executorChecks: [],
      }
    }
  }

  const checks: ExecutorCheckResult[] = []
  if (evidenceRules.length > 0) {
    if (deps.runEvidence === undefined) {
      return {
        passed: false,
        stage: input.stage,
        clarificationRequired: false,
        canvas: toCanvasView(canvas),
        blocking: {
          kind: 'evidence_unavailable',
          reason: `Stage ${input.stage} requires executor evidence, but no executor service is available. Mount Thor/Magni and retry.`,
        },
        decisionNodes: [],
        evidence,
        executorChecks: [],
      }
    }

    const enclosure = readContractPath(canvas.contract, 'enclosure')
    const enclosureRequest =
      typeof enclosure === 'object' && enclosure !== null && !Array.isArray(enclosure)
        ? { enclosure }
        : {}
    const pairs: { rule: StageEvidenceRule; check: ExecutorCheckResult; present: boolean }[] = []

    for (const rule of evidenceRules) {
      const rawPath =
        rule.pathField === undefined
          ? undefined
          : readContractPath(canvas.contract, rule.pathField)
      const rawInput =
        rule.inputField === undefined
          ? undefined
          : readContractPath(canvas.contract, rule.inputField)
      const hasPath = typeof rawPath === 'string' && rawPath.trim().length > 0
      const hasInput =
        typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)
      const hasParts =
        contractParts.length > 0 && rule.executor === 'magni' && rule.check === 'geometry'

      // Optional checks only run when their input is present.
      if (!rule.required && !hasPath && !hasInput && !hasParts) continue

      const request = {
        path: hasPath ? (rawPath as string) : '',
        ...(hasInput ? { input: rawInput as Record<string, JsonValue> } : {}),
        ...(hasParts ? { parts: contractParts } : {}),
        ...enclosureRequest,
        contract: canvas.contract,
      }

      let check: ExecutorCheckResult
      try {
        check = await deps.runEvidence(rule, request, input.signal)
      } catch (error) {
        if (input.signal?.aborted) input.signal.throwIfAborted()
        check = {
          executor: rule.executor,
          check: rule.check,
          tool: `${rule.executor}_${rule.check}`,
          passed: false,
          library_version: 'unknown',
          errors: [
            {
              code: 'EXECUTOR_UNAVAILABLE',
              message: error instanceof Error ? error.message : String(error),
            },
          ],
          evidence: [],
          details: {},
        }
      }
      checks.push(check)
      pairs.push({ rule, check, present: hasPath || hasInput || hasParts })
      evidence.push({
        kind: `executor:${rule.check}`,
        detail: `${check.tool} ${check.passed ? 'passed' : 'failed'}${
          check.errors.length > 0
            ? ` [${check.errors.map((item) => item.code).join(', ')}]`
            : ''
        }; library_version=${check.library_version}.`,
      })
    }

    const hotspotPath = (rule: StageEvidenceRule): string =>
      rule.pathField ?? rule.inputField ?? `${input.stage}.${rule.check}`

    const blocking = pairs.filter(
      (pair) =>
        (pair.rule.required ||
          (pair.rule.requiredWhenPresent === true && pair.present)) &&
        !pair.check.passed,
    )
    if (blocking.length > 0) {
      for (const { rule, check } of blocking) {
        deps.store.markHotspot(canvas.id, {
          level: rule.level,
          reason: `${rule.check.toUpperCase()} 未通过（${
            check.errors.map((item) => item.code).join(', ') || 'UNKNOWN'
          }），阻断 ${input.stage} 阶段。`,
          target: { kind: 'contract-field', path: hotspotPath(rule) },
        })
      }
      const failedSnapshot = deps.store.get(canvas.id)
      return {
        passed: false,
        stage: input.stage,
        clarificationRequired: false,
        canvas: toCanvasView(failedSnapshot),
        blocking: {
          kind: 'executor_failed',
          reason: `Executor evidence failed for ${input.stage}: ${blocking
            .map(({ rule, check }) => {
              const codes = check.errors.map((item) => item.code).join(', ')
              return `${rule.check}${codes ? ` (${codes})` : ''}`
            })
            .join('; ')}.`,
        },
        decisionNodes: [],
        evidence,
        executorChecks: checks,
      }
    }

    for (const { rule, check } of pairs) {
      if (rule.required || check.passed) continue
      deps.store.markHotspot(canvas.id, {
        level: rule.level,
        reason: `${rule.check.toUpperCase()} 软约束未通过（${
          check.errors.map((item) => item.code).join(', ') || 'UNKNOWN'
        }），请复核 ${input.stage} 阶段。`,
        target: { kind: 'contract-field', path: hotspotPath(rule) },
      })
    }
    canvas = deps.store.get(canvas.id)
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
    executorChecks: checks,
  }
}

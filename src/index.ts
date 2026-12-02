/**
 * Hermod Heimdall: the gatekeeper plugin.
 *
 * It owns the design-stage gate, the CCS canvas state machine, and the
 * clarification decision nodes. It contains no electrical or mechanical
 * design logic; downstream work belongs to Thor and Magni.
 */

import type { Context } from '@deepseek-ai/cordis'
import { CanvasStore } from './canvas.js'
import { Config } from './config.js'
import { createAdvanceStageTool } from './tools.js'

export const name = 'hermod-heimdall'
export const inject = ['tools']

export { Config }

export { CanvasError, CanvasStore, sortHotspots } from './canvas.js'
export type {
  CanvasHistoryEntry,
  CanvasHistoryReason,
  CanvasSnapshot,
  CanvasState,
  ClarificationDraft,
  ClarificationResult,
  DecisionNode,
  DecisionOption,
  DownstreamImpactPreview,
  ExecutorId,
  ImpactLevel,
  RiskHotspot,
  RiskHotspotTarget,
  RiskLevel,
} from './canvas.js'

export {
  DEFAULT_STAGE_REQUIREMENTS,
  DESIGN_STAGES,
  STAGE_LABELS,
  isDesignStage,
  isPresent,
  missingContractFields,
  readContractPath,
  requirementsForStage,
} from './stages.js'
export type { DesignStage } from './stages.js'

export { BLOCKING_KINDS, clarificationOptions, runAdvanceStage } from './advance-stage.js'
export type {
  AdvanceStageDeps,
  AdvanceStageInput,
  AdvanceStageResult,
  BlockingInfo,
  BlockingKind,
  CanvasView,
  DecisionNodeView,
  EvidenceItem,
} from './advance-stage.js'

export { createAdvanceStageTool } from './tools.js'
export type { AdvanceStageToolDeps } from './tools.js'

export function apply(ctx: Context, config: Config): void {
  const store = new CanvasStore()
  ctx.tools.register(createAdvanceStageTool({ store, config }))
  ctx.logger(name).info(
    'registered hermod_advance_stage (autoPropose=%s, stages=%s)',
    config.autoPropose,
    Object.keys(config.stageRequirements).join(','),
  )
}

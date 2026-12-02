/**
 * Hermod Heimdall: the gatekeeper plugin.
 *
 * It owns the design-stage gate, the CCS canvas state machine, and the
 * clarification decision nodes. It contains no electrical or mechanical
 * design logic; downstream work belongs to Thor and Magni.
 */

import type { Context } from '@deepseek-ai/cordis'
import './events.js'
import { CanvasStore } from './canvas.js'
import { Config } from './config.js'
import {
  createAdvanceStageTool,
  createGetCanvasTool,
  createResolveCanvasTool,
  createResolveDecisionTool,
  type HeimdallToolDeps,
} from './tools.js'
import {
  KNOWLEDGE_SERVICE,
  type KnowledgeService,
} from './recommendation.js'

export const name = 'hermod-heimdall'
export const inject = ['tools']

export { Config }

export {
  CanvasError,
  CanvasStore,
  isJsonObject,
  mergeContracts,
  setContractPath,
  sortHotspots,
} from './canvas.js'
export type {
  CanvasHistoryEntry,
  CanvasHistoryReason,
  CanvasSnapshot,
  CanvasState,
  ClarificationDraft,
  ClarificationResult,
  DecisionNode,
  DecisionOption,
  DecisionResolution,
  DownstreamImpactPreview,
  ExecutorId,
  ImpactLevel,
  JsonValue,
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

export { DEFAULT_IMPACT_RULES, impactPreviews } from './impacts.js'
export type { ImpactRule } from './impacts.js'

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

export { CANVAS_MUTATION_OUTPUT_SCHEMA, CANVAS_SNAPSHOT_SCHEMA } from './schemas.js'

export type { CanvasEventAction, HermodCanvasEvent } from './events.js'

export { KNOWLEDGE_SERVICE } from './recommendation.js'
export type {
  KnowledgeService,
  RecommendationConfidence,
  RecommendationOptionRef,
  RecommendationRequest,
  RecommendationResult,
} from './recommendation.js'

export {
  createAdvanceStageTool,
  createGetCanvasTool,
  createResolveCanvasTool,
  createResolveDecisionTool,
} from './tools.js'
export type { AdvanceStageToolDeps, HeimdallToolDeps } from './tools.js'

export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger(name)
  const warn = (message: string): void => {
    logger.warn(message)
  }
  let store: CanvasStore
  try {
    store = new CanvasStore({ path: config.canvasPath, warn })
  } catch (error) {
    logger.error(
      'canvas persistence disabled for this session; %s',
      error instanceof Error ? error.message : String(error),
    )
    store = new CanvasStore({ warn })
  }
  logger.info('canvas store path=%s', store.path ?? 'memory-only')
  const deps: HeimdallToolDeps = {
    store,
    config,
    onCanvasEvent: (event) => ctx.emit('hermod/canvas-event', event),
    recommend: async (request) => {
      const knowledge = ctx.get(KNOWLEDGE_SERVICE) as Partial<KnowledgeService> | undefined
      if (typeof knowledge?.recommend !== 'function') return undefined
      return await knowledge.recommend(request)
    },
  }

  ctx.tools.register(createAdvanceStageTool(deps))
  ctx.tools.register(createGetCanvasTool(deps))
  ctx.tools.register(createResolveDecisionTool(deps))
  ctx.tools.register(createResolveCanvasTool(deps))

  ctx.logger(name).info(
    'registered 4 Hermod gate tools (autoPropose=%s, recommendations=%s, stages=%s)',
    config.autoPropose,
    config.recommendations,
    Object.keys(config.stageRequirements).join(','),
  )
}

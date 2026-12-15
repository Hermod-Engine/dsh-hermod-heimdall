/**
 * Hermod Heimdall: the gatekeeper plugin.
 *
 * It owns the design-stage gate, the CCS canvas state machine, and the
 * clarification decision nodes. It contains no electrical or mechanical
 * design logic; downstream work belongs to Thor and Magni.
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import './events.js'
import { CanvasStore } from './canvas.js'
import { SqliteCanvasPersistence } from './persistence.js'
import { MetricsRecorder, readJsonlTail } from './metrics.js'
import {
  CANVAS_SERVICE,
  HermodCanvasService,
  type CandidateServiceLike,
} from './canvas-service.js'
import { CANVAS_RPC_CHANNEL, registerCanvasRpc } from './canvas-rpc.js'
import { Config } from './config.js'
import {
  ELECTRICAL_SERVICE,
  FIRMWARE_SERVICE,
  MECHANICAL_SERVICE,
  normalizeExecutorResult,
  type ElectricalServiceLike,
  type ExecutorCheckResult,
  type EvidenceRequest,
  type FirmwareServiceLike,
  type MechanicalServiceLike,
  type StageEvidenceRule,
} from './executors.js'
import {
  FIRMWARE_LIBRARY_VERSION,
  applyFirmwarePinCheck,
  checkFirmwareProject,
  type FirmwarePinSource,
} from './firmware.js'
import {
  createAdvanceStageTool,
  createCrossDomainTool,
  createGenerateDesignSpecTool,
  createGenerateBoardTool,
  createGenerateDesignTool,
  createGenerateEnclosureTool,
  createGenerateFirmwareTool,
  createGenerateStepTool,
  createGetCanvasTool,
  createResolveCanvasTool,
  createResolveDecisionTool,
  createReviseProposalTool,
  runStageGate,
  type HeimdallToolDeps,
} from './tools.js'
import {
  KNOWLEDGE_SERVICE,
  type KnowledgeService,
  type RecommendationStatsService,
} from './recommendation.js'
import type { JsonValue } from './canvas.js'

export const name = 'hermod-heimdall'
export const inject = ['tools']

export { Config }

export {
  CanvasError,
  CanvasStore,
  diffContracts,
  isJsonObject,
  mergeContracts,
  setContractPath,
  sortHotspots,
} from './canvas.js'
export type {
  CanvasChange,
  CanvasGraph,
  CanvasHistoryEntry,
  CanvasHistoryReason,
  CanvasModule,
  CanvasSlot,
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
  DESIGN_CARD_KINDS,
  DESIGN_CARD_STATUSES,
  DESIGN_EDGE_KINDS,
  DESIGN_PORT_DIRECTIONS,
  DESIGN_PORT_KINDS,
  cardReadiness,
  connectCards,
  createDesignTree,
  designTreeErrors,
  disconnectEdge,
  isDesignTree,
  moveCard,
  proposalFromContract,
  setCardStatus,
} from './design-tree.js'
export type {
  DesignCard,
  DesignCardKind,
  DesignCardPort,
  DesignCardStatus,
  DesignConnectionInput,
  CardReadiness,
  DesignEdgeKind,
  DesignPortDirection,
  DesignPortKind,
  DesignProposal,
  DesignTree,
  DesignTreeEdge,
} from './design-tree.js'
export { CANVAS_SERVICE, HermodCanvasService, canvasFailure, dispatchCanvas } from './canvas-service.js'
export { SqliteCanvasPersistence } from './persistence.js'
export {
  STORE_BACKUP_VERSION,
  STORE_MIGRATION_VERSION,
  StoreToolError,
  backupSqliteStore,
  migrateJsonStoreToSqlite,
} from './store-tools.js'
export type { BackupResult, MigrationResult } from './store-tools.js'
export type { CanvasPersistence } from './canvas.js'
export type {
  CandidateServiceLike,
  CanvasCandidate,
  CanvasCandidateOutcome,
  BoardConnectorDescriptor,
  CanvasBoardOutcome,
  CanvasDesignOutcome,
  CanvasEnclosureOutcome,
  CanvasFirmwareGenerateOutcome,
  CanvasStepOutcome,
  CanvasDiagnosticsOutcome,
  CanvasFirmwareBuildOutcome,
  CanvasFirmwareOutcome,
  CanvasFirmwareRunner,
  CanvasExportStepRunner,
  CanvasGenerateBoardRunner,
  CanvasGenerateEnclosureRunner,
  CanvasGenerateFirmwareRunner,
  CanvasGenerateSchematicRunner,
  CanvasQuoteItem,
  CanvasQuoteOutcome,
  CanvasQuoteRunner,
  CanvasDrawingOutcome,
  CanvasDrawingPreview,
  CanvasDrawingRunner,
  CanvasDfmRunner,
  CanvasBoardHouseOrderOutcome,
  CanvasBoardHouseQuoteOutcome,
  CanvasManufacturingCheckOutcome,
  CanvasManufacturingHandoffOutcome,
  CanvasManufacturingOutcome,
  CanvasManufacturingRunner,
  CanvasGateOutcome,
  CanvasListItem,
  KnowledgeMetricsRunner,
  CanvasMeshOutcome,
  CanvasMeshRunner,
  CanvasOpenInput,
  CanvasSchematicComponent,
  CanvasSchematicNet,
  CanvasSchematicNode,
  CanvasSchematicOutcome,
  CanvasSchematicPin,
  CanvasSchematicWire,
  CanvasSchematicRunner,
  CanvasService,
  CanvasServiceFailure,
  CanvasServiceOptions,
  CanvasServiceResult,
  CanvasSubscription,
  CanvasSubscriptionHandlers,
  CanvasWatchResult,
  FirmwareBuildConfig,
  SelectionCandidateInput,
  SelectionReviewBatchOutcome,
  SelectionReviewCardView,
  SelectionReviewCompareCanvas,
  SelectionReviewCompareCard,
  SelectionReviewCompareDifference,
  SelectionReviewCompareOutcome,
  SelectionReplayAction,
  SelectionReplayOutcome,
  SelectionReplayPlan,
  SelectionReviewPending,
  SelectionReviewsOutcome,
  SelectionReviewUndoBatchOutcome,
  SelectionReviewUndoOutcome,
} from './canvas-service.js'
export { CANVAS_RPC_CHANNEL, registerCanvasRpc } from './canvas-rpc.js'
export {
  SELECTION_SOURCES,
  SELECTION_TYPES,
  isDesignAlternate,
  isDesignSelection,
  isKnownSelectionType,
  selectionFromCandidate,
  selectionTypeCompatible,
  selectionTypeLineage,
  selectionTypeSpec,
} from './selection.js'
export type {
  DesignAlternate,
  DesignSelection,
  SelectionEvidence,
  SelectionOffer,
  SelectionSource,
  SelectionTypeSpec,
} from './selection.js'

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

export {
  CANVAS_MUTATION_OUTPUT_SCHEMA,
  CANVAS_SNAPSHOT_SCHEMA,
  DESIGN_TREE_SCHEMA,
} from './schemas.js'

export type { CanvasEventAction, HermodCanvasEvent } from './events.js'
export {
  EVIDENCE_CHECKS,
  EVIDENCE_EXECUTORS,
  EVIDENCE_LEVELS,
  ELECTRICAL_SERVICE,
  FIRMWARE_SERVICE,
  MECHANICAL_SERVICE,
  normalizeExecutorResult,
} from './executors.js'
export type {
  ElectricalServiceLike,
  EvidenceCheckKind,
  EvidenceExecutor,
  EvidenceLevel,
  EvidenceRequest,
  ExecutorCheckResult,
  ExecutorError,
  ExecutorEvidenceItem,
  FirmwareServiceLike,
  MechanicalServiceLike,
  RunEvidence,
  StageEvidenceRule,
} from './executors.js'
export {
  FIRMWARE_BUILD_LIBRARY_VERSION,
  FIRMWARE_LIBRARY_VERSION,
  applyFirmwarePinCheck,
  checkFirmwarePins,
  checkFirmwareProject,
  readFirmwareBuildResult,
  readFirmwareCheck,
} from './firmware.js'
export type {
  FirmwareBuildResult,
  FirmwareCheckError,
  FirmwareCheckEvidence,
  FirmwareCheckReport,
  FirmwareManifest,
  FirmwarePin,
  FirmwarePinCheck,
  FirmwarePinSource,
} from './firmware.js'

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
  createCrossDomainTool,
  createGenerateDesignSpecTool,
  createGenerateBoardTool,
  createGenerateDesignTool,
  createGenerateEnclosureTool,
  createGenerateFirmwareTool,
  createGenerateStepTool,
  createGetCanvasTool,
  createResolveCanvasTool,
  createResolveDecisionTool,
  createReviseProposalTool,
} from './tools.js'
export {
  DESIGN_SPEC_VERSION,
  buildDesignSpec,
  readDesignRequirement,
} from './design-spec.js'
export type {
  DesignInterfaceKind,
  DesignRequirement,
  DesignSpec,
  DesignSpecArtifactKind,
  DesignSpecArtifactPlan,
  DesignSpecBlock,
  DesignSpecEnvelope,
  DesignSpecFirmware,
  DesignSpecFirmwareLanguage,
  DesignSpecGap,
  DesignSpecInterface,
  DesignSpecMechanical,
  DesignSpecRail,
} from './design-spec.js'
export type { AdvanceStageToolDeps, HeimdallToolDeps } from './tools.js'
export {
  MANUFACTURING_LIBRARY_VERSION,
  checkManufacturing,
  manufacturingContractPatch,
  manufacturingDfmReport,
  manufacturingHandoffPatch,
  manufacturingRecord,
  normalizeManufacturingResult,
  readManufacturing,
  readManufacturingHandoff,
} from './manufacturing.js'
export {
  BOARD_HOUSE_LIBRARY_VERSION,
  BOARD_HOUSE_SCENARIOS,
  BoardHouseError,
  SIMULATED_BOARD_HOUSE,
  SimulatedBoardHouse,
  boardHouseOrderPatch,
  boardHouseQuotePatch,
  isBoardHouseScenario,
  readBoardHouseQuote,
} from './board-house.js'
export type {
  BoardHouseAdapter,
  BoardHouseOrder,
  BoardHouseOrderRequest,
  BoardHouseQuote,
  BoardHouseQuoteRequest,
  BoardHouseScenario,
  SimulatedBoardHouseOptions,
} from './board-house.js'
export type {
  ManufacturingCheckOptions,
  ManufacturingCheckReport,
  ManufacturingDfmBoard,
  ManufacturingDfmCheck,
  ManufacturingDfmImpedance,
  ManufacturingDfmImpedanceRule,
  ManufacturingDfmPanel,
  ManufacturingDfmReport,
  ManufacturingExecution,
  ManufacturingFile,
  ManufacturingFiles,
  ManufacturingHandoff,
  ManufacturingHandoffFile,
  ManufacturingIssue,
  ManufacturingPosition,
  ManufacturingProbe,
  ManufacturingRecord,
} from './manufacturing.js'

export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger(name)
  const warn = (message: string): void => {
    logger.warn(message)
  }
  let store: CanvasStore
  try {
    store =
      config.canvasBackend === 'sqlite'
        ? new CanvasStore({
            persistence: new SqliteCanvasPersistence(config.canvasDatabasePath, { warn }),
            warn,
          })
        : new CanvasStore({ path: config.canvasPath, warn })
  } catch (error) {
    logger.error(
      'canvas persistence disabled for this session; %s',
      error instanceof Error ? error.message : String(error),
    )
    store = new CanvasStore({ warn })
  }
  logger.info(
    'canvas store backend=%s path=%s',
    config.canvasBackend,
    store.path ?? 'memory-only',
  )
  const metrics =
    config.metricsPath.trim() === ''
      ? undefined
      : new MetricsRecorder(config.metricsPath, { warn })
  logger.info('local metrics path=%s', metrics?.path ?? 'disabled')
  const noSignal = new AbortController().signal

  const firmwarePinsFromRaw = (raw: unknown): FirmwarePinSource[] => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
    const details = (raw as Record<string, unknown>).details
    if (typeof details !== 'object' || details === null || Array.isArray(details)) return []
    const pins = (details as Record<string, unknown>).pins
    if (!Array.isArray(pins)) return []
    return pins.flatMap((item) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
      const record = item as Record<string, unknown>
      return typeof record.ref === 'string' &&
        typeof record.pin === 'string' &&
        typeof record.netName === 'string'
        ? [{ ref: record.ref, pin: record.pin, netName: record.netName }]
        : []
    })
  }

  const withFirmwareError = (
    report: ReturnType<typeof checkFirmwareProject>,
    code: string,
    message: string,
  ): ReturnType<typeof checkFirmwareProject> => ({
    ...report,
    passed: false,
    errors: [...report.errors, { code, message }],
  })

  /**
   * Firmware evidence: deterministic manifest + optional schematic pin check,
   * then a Brokkr PlatformIO build when `firmwareBuild` is supplied. The build
   * is skipped when the manifest already fails, so errors stay actionable.
   */
  const runFirmwareEvidence = async (
    request: EvidenceRequest,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const input = request.input
    const root =
      request.path.trim() !== ''
        ? request.path
        : typeof input?.projectDir === 'string'
          ? input.projectDir
          : ''
    if (root.trim() === '') {
      throw new Error('firmwarePath or firmwareBuild.projectDir is required.')
    }

    let report = checkFirmwareProject(root, new Date().toISOString())
    const declaredPins = report.manifest?.pins ?? []
    if (declaredPins.length > 0) {
      const schematicPath =
        typeof request.contract?.schematicPath === 'string'
          ? request.contract.schematicPath.trim()
          : ''
      if (schematicPath === '') {
        report = withFirmwareError(
          report,
          'FIRMWARE_SCHEMATIC_MISSING',
          'manifest 声明了 pins[]，但契约缺少 schematicPath，无法交叉校验引脚。',
        )
      } else {
        const thor = ctx.get(ELECTRICAL_SERVICE) as Partial<ElectricalServiceLike> | undefined
        if (typeof thor?.exportSchematic !== 'function') {
          report = withFirmwareError(
            report,
            'FIRMWARE_SCHEMATIC_UNAVAILABLE',
            'hermodElectrical service is not mounted or lacks exportSchematic (Thor missing).',
          )
        } else {
          try {
            const raw = await thor.exportSchematic(
              { projectPath: schematicPath },
              signal,
            )
            report = applyFirmwarePinCheck(report, firmwarePinsFromRaw(raw))
          } catch (error) {
            if (signal.aborted) signal.throwIfAborted()
            report = withFirmwareError(
              report,
              'FIRMWARE_SCHEMATIC_UNAVAILABLE',
              error instanceof Error ? error.message : String(error),
            )
          }
        }
      }
    }

    let build: ExecutorCheckResult | undefined
    if (input !== undefined && report.passed) {
      const service = ctx.get(FIRMWARE_SERVICE) as Partial<FirmwareServiceLike> | undefined
      if (typeof service?.buildFirmware !== 'function') {
        throw new Error('hermodFirmware service is not mounted (Brokkr missing).')
      }
      build = normalizeExecutorResult(
        { executor: 'brokkr', check: 'firmware', required: true, level: 'Critical' },
        await service.buildFirmware(
          {
            projectDir:
              typeof input.projectDir === 'string' && input.projectDir.trim() !== ''
                ? input.projectDir.trim()
                : root,
            ...(typeof input.environment === 'string'
              ? { environment: input.environment }
              : {}),
            ...(typeof input.clean === 'boolean' ? { clean: input.clean } : {}),
            ...(typeof input.timeoutSeconds === 'number'
              ? { timeoutSeconds: input.timeoutSeconds }
              : {}),
            ...(typeof input.pioPath === 'string' ? { pioPath: input.pioPath } : {}),
          },
          signal,
        ),
      )
    }

    return {
      passed: report.passed && (build?.passed ?? true),
      tool: build?.tool ?? 'hermod_firmware_check',
      library_version:
        build === undefined
          ? FIRMWARE_LIBRARY_VERSION
          : `${FIRMWARE_LIBRARY_VERSION}+${build.library_version}`,
      errors: [
        ...report.errors.map((error) => ({
          code: error.code,
          message: error.message,
        })),
        ...(build?.errors ?? []),
      ],
      evidence: [
        ...report.evidence.map((entry) => ({
          kind: entry.kind,
          detail: entry.detail,
        })),
        ...(build?.evidence ?? []),
      ],
      details: {
        check: report as unknown as JsonValue,
        ...(build === undefined
          ? { buildSkipped: report.passed ? 'no_build_config' : 'firmware_check_failed' }
          : { build: build.details }),
      },
    }
  }

  const runEvidence = async (
    rule: StageEvidenceRule,
    request: EvidenceRequest,
    signal?: AbortSignal,
  ): Promise<ExecutorCheckResult> => {
    const effectiveSignal = signal ?? noSignal
    try {
      let raw: unknown
      if (rule.executor === 'thor') {
        const service = ctx.get(ELECTRICAL_SERVICE) as Partial<ElectricalServiceLike> | undefined
        if (
          service === undefined ||
          typeof service.runErc !== 'function' ||
          typeof service.runDrc !== 'function'
        ) {
          throw new Error('hermodElectrical service is not mounted (Thor missing).')
        }
        if (rule.check === 'erc') {
          raw = await service.runErc({ projectPath: request.path }, effectiveSignal)
        } else if (rule.check === 'drc') {
          raw = await service.runDrc({ projectPath: request.path }, effectiveSignal)
        } else {
          if (typeof service.dcAnalysis !== 'function') {
            throw new Error('hermodElectrical service does not expose dcAnalysis.')
          }
          raw = await service.dcAnalysis(request.input ?? {}, effectiveSignal)
        }
      } else if (rule.executor === 'magni') {
        const service = ctx.get(MECHANICAL_SERVICE) as Partial<MechanicalServiceLike> | undefined
        if (
          service === undefined ||
          typeof service.geometryCheck !== 'function' ||
          typeof service.feaCheck !== 'function' ||
          typeof service.thermalCheck !== 'function'
        ) {
          throw new Error('hermodMechanical service is not mounted (Magni missing).')
        }
        if (rule.check === 'geometry') {
          raw = await service.geometryCheck(
            {
              parts:
                request.parts !== undefined && request.parts.length > 0
                  ? request.parts
                  : [{ id: 'assembly', stepPath: request.path }],
              ...(request.enclosure === undefined ? {} : { enclosure: request.enclosure }),
            },
            effectiveSignal,
          )
        } else if (rule.check === 'tolerance') {
          if (typeof service.toleranceCheck !== 'function') {
            throw new Error('hermodMechanical service does not expose toleranceCheck.')
          }
          raw = await service.toleranceCheck(request.input ?? {}, effectiveSignal)
        } else if (rule.check === 'fea') {
          raw = await service.feaCheck(request.input ?? {}, effectiveSignal)
        } else {
          raw = await service.thermalCheck(request.input ?? {}, effectiveSignal)
        }
      } else {
        raw = await runFirmwareEvidence(request, effectiveSignal)
      }
      return normalizeExecutorResult(rule, raw)
    } catch (error) {
      if (effectiveSignal.aborted) effectiveSignal.throwIfAborted()
      return {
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
  }

  const deps: HeimdallToolDeps = {
    store,
    config,
    runEvidence,
    onCanvasEvent: (event) => {
      metrics?.record('canvas.event', {
        action: event.action,
        canvasId: event.canvas.id,
        revision: event.canvas.revision,
        state: event.canvas.state,
        stage: event.canvas.stage,
      })
      ctx.emit('hermod/canvas-event', event)
    },
    recommend: async (request) => {
      const knowledge = ctx.get(KNOWLEDGE_SERVICE) as Partial<KnowledgeService> | undefined
      if (typeof knowledge?.recommend !== 'function') return undefined
      return await knowledge.recommend(request)
    },
  }

  const canvasService = new HermodCanvasService(store, {
    onEvent: (event) => deps.onCanvasEvent?.(event),
    moduleImpactRules: config.moduleImpactRules,
    stageRequirements: config.stageRequirements,
    stageEvidence: config.stageEvidence,
    diagnostics: () => {
      const knowledge = ctx.get(KNOWLEDGE_SERVICE) as
        | (Partial<KnowledgeService> & Partial<RecommendationStatsService>)
        | undefined
      let recommendationStats: JsonValue = null
      if (typeof knowledge?.recommendationStats === 'function') {
        try {
          recommendationStats = JSON.parse(
            JSON.stringify(knowledge.recommendationStats()),
          ) as JsonValue
        } catch {
          recommendationStats = { error: 'recommendation_stats_failed' }
        }
      }
      return {
        metrics: metrics?.readTail(200) ?? [],
        kvasirTraces: readJsonlTail(
          join(process.env.DSH_HOME ?? '.hermod', 'kvasir-traces.jsonl'),
          200,
        ),
        recommendationStats,
      }
    },
    runGenerateFirmware: async (input, signal) => {
      const service = ctx.get(FIRMWARE_SERVICE) as Partial<FirmwareServiceLike> | undefined
      if (typeof service?.generateFirmware !== 'function') {
        throw new Error('hermodFirmware.generateFirmware is not available (Brokkr missing).')
      }
      return await service.generateFirmware(input, signal)
    },
    runFirmware: async (request, signal) => {
      const service = ctx.get(FIRMWARE_SERVICE) as Partial<FirmwareServiceLike> | undefined
      if (typeof service?.buildFirmware !== 'function') {
        throw new Error('hermodFirmware service is not mounted (Brokkr missing).')
      }
      return await service.buildFirmware(request, signal)
    },
    knowledgeMetrics: () => {
      const knowledge = ctx.get(KNOWLEDGE_SERVICE) as
        | Partial<RecommendationStatsService>
        | undefined
      if (typeof knowledge?.recommendationStats !== 'function') {
        throw new Error('hermodKnowledge.recommendationStats is not available (Mimir missing).')
      }
      return knowledge.recommendationStats()
    },
    runGate: async (input) => {
      const result = await runStageGate(
        {
          stage: input.stage,
          canvasId: input.canvasId,
          ...(input.contract === undefined ? {} : { contract: input.contract }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        },
        deps,
      )
      metrics?.record('gate.run', {
        stage: input.stage,
        canvasId: input.canvasId ?? null,
        passed: result.passed,
        blocking: result.blocking?.kind ?? null,
        decisionNodes: result.decisionNodes.length,
        executorChecks: result.executorChecks.length,
      })
      return result
    },
    runMesh: async (input) => {
      const service = ctx.get(MECHANICAL_SERVICE) as Partial<MechanicalServiceLike> | undefined
      if (service === undefined || typeof service.exportMesh !== 'function') {
        throw new Error('hermodMechanical.exportMesh is not available (Magni missing).')
      }
      return await service.exportMesh(
        {
          ...(input.stepPath === undefined ? {} : { stepPath: input.stepPath }),
          ...(input.parts === undefined ? {} : { parts: input.parts }),
          ...(input.tolerance === undefined ? {} : { tolerance: input.tolerance }),
          ...(input.maxTriangles === undefined ? {} : { maxTriangles: input.maxTriangles }),
        },
        input.signal ?? noSignal,
      )
    },
    runGenerateSchematic: async (input, signal) => {
      const service = ctx.get(ELECTRICAL_SERVICE) as
        | Partial<ElectricalServiceLike>
        | undefined
      if (service === undefined || typeof service.generateSchematic !== 'function') {
        throw new Error('hermodElectrical.generateSchematic is not available (Thor missing).')
      }
      return await service.generateSchematic(input, signal)
    },
    runGenerateBoard: async (input, signal) => {
      const service = ctx.get(ELECTRICAL_SERVICE) as
        | Partial<ElectricalServiceLike>
        | undefined
      if (service === undefined || typeof service.generateBoard !== 'function') {
        throw new Error('hermodElectrical.generateBoard is not available (Thor missing).')
      }
      return await service.generateBoard(input, signal)
    },
    runExportStep: async (input, signal) => {
      const service = ctx.get(ELECTRICAL_SERVICE) as
        | Partial<ElectricalServiceLike>
        | undefined
      if (service === undefined || typeof service.exportStep !== 'function') {
        throw new Error('hermodElectrical.exportStep is not available (Thor missing).')
      }
      return await service.exportStep(input, signal)
    },
    runGenerateEnclosure: async (input, signal) => {
      const service = ctx.get(MECHANICAL_SERVICE) as
        | Partial<MechanicalServiceLike>
        | undefined
      if (service === undefined || typeof service.generateEnclosure !== 'function') {
        throw new Error(
          'hermodMechanical.generateEnclosure is not available (Magni missing or too old).',
        )
      }
      return await service.generateEnclosure(input, signal)
    },
    runSchematic: async (input) => {
      const service = ctx.get(ELECTRICAL_SERVICE) as Partial<ElectricalServiceLike> | undefined
      if (service === undefined || typeof service.exportSchematic !== 'function') {
        throw new Error('hermodElectrical.exportSchematic is not available (Thor missing).')
      }
      return await service.exportSchematic(
        { projectPath: input.schematicPath },
        input.signal ?? noSignal,
      )
    },
    runDrawing: async (input) => {
      const signal = input.signal ?? noSignal
      const { artifact, source } = input
      if (artifact === 'mechanical-drawing') {
        const service = ctx.get(MECHANICAL_SERVICE) as
          | Partial<MechanicalServiceLike>
          | undefined
        if (service === undefined || typeof service.exportDrawing !== 'function') {
          throw new Error('hermodMechanical.exportDrawing is not available (Magni missing).')
        }
        return await service.exportDrawing(
          {
            ...(source.stepPath === undefined ? {} : { stepPath: source.stepPath }),
            ...(source.parts === undefined ? {} : { parts: source.parts }),
          },
          signal,
        )
      }

      const service = ctx.get(ELECTRICAL_SERVICE) as
        | Partial<ElectricalServiceLike>
        | undefined
      if (service === undefined) {
        throw new Error('hermodElectrical service is not mounted (Thor missing).')
      }
      const projectPath = source.projectPath
      if (projectPath === undefined) {
        throw new Error(`Drawing source for ${artifact} is missing a project path.`)
      }
      if (artifact === 'schematic') {
        if (typeof service.exportSchematic !== 'function') {
          throw new Error('hermodElectrical.exportSchematic is not available (Thor missing).')
        }
        return await service.exportSchematic({ projectPath }, signal)
      }
      if (artifact === 'pcb') {
        if (typeof service.exportPcb !== 'function') {
          throw new Error('hermodElectrical.exportPcb is not available (Thor too old).')
        }
        return await service.exportPcb({ projectPath }, signal)
      }
      if (artifact === 'bom') {
        if (typeof service.exportBom !== 'function') {
          throw new Error('hermodElectrical.exportBom is not available (Thor too old).')
        }
        return await service.exportBom({ projectPath }, signal)
      }
      if (typeof service.exportStep !== 'function') {
        throw new Error('hermodElectrical.exportStep is not available (Thor too old).')
      }
      return await service.exportStep({ projectPath }, signal)
    },
    runCandidates: async (input) => {
      const service = ctx.get(KNOWLEDGE_SERVICE) as Partial<CandidateServiceLike> | undefined
      if (service === undefined || typeof service.searchCandidates !== 'function') {
        throw new Error('hermodKnowledge.searchCandidates is not available (Mimir missing).')
      }
      return await service.searchCandidates(
        {
          ...(input.selectionType === undefined ? {} : { selectionType: input.selectionType }),
          ...(input.text === undefined ? {} : { text: input.text }),
          ...(input.mpn === undefined ? {} : { mpn: input.mpn }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        },
        input.bom,
      )
    },
    runQuotes: async (input) => {
      const service = ctx.get(KNOWLEDGE_SERVICE) as Partial<CandidateServiceLike> | undefined
      if (service === undefined || typeof service.quoteComponent !== 'function') {
        throw new Error('hermodKnowledge.quoteComponent is not available (Mimir missing).')
      }
      return await service.quoteComponent(input)
    },
    runManufacturing: async (input) => {
      const service = ctx.get(ELECTRICAL_SERVICE) as
        | Partial<ElectricalServiceLike>
        | undefined
      if (service === undefined || typeof service.exportManufacturing !== 'function') {
        throw new Error(
          'hermodElectrical.exportManufacturing is not available (Thor too old or missing).',
        )
      }
      return await service.exportManufacturing(
        { projectPath: input.projectPath },
        input.signal ?? noSignal,
      )
    },
    runDfm: async (input) => {
      const service = ctx.get(ELECTRICAL_SERVICE) as
        | Partial<ElectricalServiceLike>
        | undefined
      if (service === undefined || typeof service.checkDfm !== 'function') {
        throw new Error('hermodElectrical.checkDfm is not available (Thor too old or missing).')
      }
      return await service.checkDfm(
        {
          projectPath: input.projectPath,
          ...(input.panel === undefined ? {} : { panel: input.panel }),
          ...(input.impedance === undefined ? {} : { impedance: input.impedance }),
        },
        input.signal ?? noSignal,
      )
    },
  })
  deps.answerDecision = (canvasId, nodeId, input, expectedRevision) =>
    canvasService.answer(canvasId, nodeId, input, expectedRevision)
  deps.generateDesign = (canvasId, input) =>
    canvasService.generateDesign(canvasId, input)
  deps.generateBoard = (canvasId, input) =>
    canvasService.generateBoard(canvasId, input)
  deps.generateStep = (canvasId, input) =>
    canvasService.generateStep(canvasId, input)
  deps.generateEnclosure = (canvasId, input) =>
    canvasService.generateEnclosure(canvasId, input)
  deps.generateFirmware = (canvasId, input) =>
    canvasService.generateFirmware(canvasId, input)
  ctx.effect(() => () => canvasService.dispose())
  ctx.provide(CANVAS_SERVICE, canvasService)
  ctx.inject(['connection', 'webServer'], (scope) => {
    const dispose = registerCanvasRpc(scope, canvasService)
    logger.info('canvas RPC route %s/* registered', CANVAS_RPC_CHANNEL)
    scope.effect(() => dispose)
  })

  ctx.tools.register(createAdvanceStageTool(deps))
  ctx.tools.register(createCrossDomainTool(deps))
  ctx.tools.register(createGenerateDesignSpecTool(deps))
  ctx.tools.register(createGenerateDesignTool(deps))
  ctx.tools.register(createGenerateBoardTool(deps))
  ctx.tools.register(createGenerateStepTool(deps))
  ctx.tools.register(createGenerateEnclosureTool(deps))
  ctx.tools.register(createGenerateFirmwareTool(deps))
  ctx.tools.register(createGetCanvasTool(deps))
  ctx.tools.register(createResolveDecisionTool(deps))
  ctx.tools.register(createResolveCanvasTool(deps))
  ctx.tools.register(createReviseProposalTool(deps))

  ctx.logger(name).info(
    'registered 12 Hermod gate tools (autoPropose=%s, recommendations=%s, stages=%s)',
    config.autoPropose,
    config.recommendations,
    Object.keys(config.stageRequirements).join(','),
  )
}

export {
  CROSS_DOMAIN_CHECK_KINDS,
  CROSS_DOMAIN_CODES,
  CROSS_DOMAIN_LIBRARY_VERSION,
  checkCrossDomain,
  crossDomainClarificationOptions,
} from './cross-domain.js'
export type {
  CrossDomainCheck,
  CrossDomainCheckKind,
  CrossDomainCode,
  CrossDomainError,
  CrossDomainReport,
} from './cross-domain.js'

export { aggregateBom, bomCompleteness, bomCsv } from './bom.js'
export type {
  BomAggregate,
  BomAlternate,
  BomCompleteness,
  BomCostTotal,
  BomExport,
  BomIssue,
  BomMissingSelection,
  BomRow,
} from './bom.js'

export {
  SELECTION_REVIEW_DEFER,
  SELECTION_REVIEW_FIELD_PREFIX,
  SELECTION_REVIEW_KEEP,
  SELECTION_REVIEW_KINDS,
  SELECTION_REVIEW_SWITCH_PREFIX,
  buildSelectionReviewDraft,
  isSelectionReviewDecision,
  isSelectionReviewKind,
  isSelectionSwitchUndone,
  latestUndoableSwitch,
  parseSelectionReviewOption,
  readSelectionReviews,
  selectionReviewCardId,
  selectionReviewField,
} from './selection-review.js'
export type {
  ParsedSelectionReviewOption,
  SelectionReviewChoice,
  SelectionReviewRecord,
  SelectionReviewSource,
} from './selection-review.js'

export { buildDiagnostics, DIAGNOSTICS_FORMAT, summarizeDiagnostics } from './diagnostics.js'
export type {
  DiagnosticsArtifactFailure,
  DiagnosticsBundle,
  DiagnosticsCanvasSummary,
  DiagnosticsFailedCheck,
  DiagnosticsInput,
  DiagnosticsOutcome,
  DiagnosticsSummary,
} from './diagnostics.js'

export { MetricsRecorder, readJsonlTail } from './metrics.js'
export type { MetricRecord, MetricsRecorderOptions } from './metrics.js'

export {
  buildWorkspaceProjection,
  WORKSPACE_ARTIFACTS,
  WORKSPACE_ARTIFACT_LABELS,
} from './workspace.js'
export type {
  WorkspaceAction,
  WorkspaceActionCommand,
  WorkspaceArtifactKind,
  WorkspaceBadges,
  WorkspaceBuildOptions,
  WorkspaceEdge,
  WorkspaceGateCheckRef,
  WorkspaceLayer,
  WorkspaceNode,
  WorkspaceNodeKind,
  WorkspaceProjection,
} from './workspace.js'

export {
  DRAWING_ARTIFACTS,
  DRAWING_ARTIFACT_EXECUTORS,
  DRAWING_ARTIFACT_LABELS,
  DRAWING_SVG_ARTIFACTS,
  MAX_DRAWING_SVG_BYTES,
  drawingContractPatch,
  drawingFromContract,
  drawingRecord,
  drawingResultPath,
  isDrawingArtifact,
  normalizeDrawingResult,
  resolveDrawingSource,
} from './drawings.js'
export type {
  DrawingArtifact,
  DrawingExecution,
  DrawingRecord,
  DrawingSource,
  DrawingSourceResolution,
} from './drawings.js'

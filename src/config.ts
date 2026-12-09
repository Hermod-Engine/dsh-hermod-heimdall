import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import {
  EVIDENCE_CHECKS,
  EVIDENCE_EXECUTORS,
  EVIDENCE_LEVELS,
  type StageEvidenceRule,
} from './executors.js'
import {
  DEFAULT_IMPACT_RULES,
  DEFAULT_MODULE_IMPACT_RULES,
  type ImpactRule,
  type ModuleImpactRule,
} from './impacts.js'
import { DEFAULT_STAGE_REQUIREMENTS, DESIGN_STAGES } from './stages.js'

export const DEFAULT_STAGE_EVIDENCE: Record<string, StageEvidenceRule[]> = {
  electrical: [
    {
      executor: 'thor',
      check: 'erc',
      pathField: 'schematicPath',
      required: true,
      level: 'Critical',
    },
    {
      executor: 'thor',
      check: 'drc',
      pathField: 'boardPath',
      required: true,
      level: 'Critical',
    },
  ],
  mechanical: [
    {
      executor: 'magni',
      check: 'geometry',
      pathField: 'stepPath',
      required: true,
      level: 'Critical',
    },
    {
      // Contract-driven stack-up: blocks mechanical sign-off when supplied.
      executor: 'magni',
      check: 'tolerance',
      inputField: 'mechanicalTolerance',
      required: false,
      requiredWhenPresent: true,
      level: 'Critical',
    },
  ],
  cross_domain: [
    {
      // Contract-driven DC budget: blocks cross-domain sign-off when supplied.
      executor: 'thor',
      check: 'dc',
      inputField: 'powerDc',
      required: false,
      requiredWhenPresent: true,
      level: 'Critical',
    },
    {
      executor: 'magni',
      check: 'fea',
      inputField: 'fea',
      required: false,
      level: 'Warning',
    },
    {
      executor: 'magni',
      check: 'thermal',
      inputField: 'thermal',
      required: false,
      level: 'Warning',
    },
  ],
  debug: [
    {
      // Firmware manifest/pins always run when firmwarePath is supplied;
      // a PlatformIO build is additionally required when firmwareBuild is set.
      executor: 'brokkr',
      check: 'firmware',
      pathField: 'firmwarePath',
      inputField: 'firmwareBuild',
      required: false,
      requiredWhenPresent: true,
      level: 'Critical',
    },
  ],
}

const DEFAULT_CANVAS_PATH = join(
  process.env.DSH_HOME ?? '.hermod',
  'hermod-canvases.json',
)

const DEFAULT_CANVAS_DATABASE_PATH = join(
  process.env.DSH_HOME ?? '.hermod',
  'hermod-canvases.sqlite',
)

const DEFAULT_METRICS_PATH = join(
  process.env.DSH_HOME ?? '.hermod',
  'hermod-metrics.jsonl',
)

export interface Config {
  /** Required contract fields per design stage. Keys are stage names. */
  stageRequirements: Record<string, string[]>
  /** Move a validated contract to Proposed automatically. */
  autoPropose: boolean
  /** Static CCS downstream preview rules; Mimir can replace these later. */
  impactRules: ImpactRule[]
  /** Drag-and-drop preview rules keyed by module kind. */
  moduleImpactRules: ModuleImpactRule[]
  /** Ask the Mimir knowledge service for recommendedOptionId when present. */
  recommendations: boolean
  /** JSON file backing the canvas store across DSH restarts. */
  canvasPath: string
  /** Storage backend: local JSON file (default) or a shared SQLite database. */
  canvasBackend: 'file' | 'sqlite'
  /** SQLite database used when `canvasBackend` is `sqlite`. */
  canvasDatabasePath: string
  /** Local-only JSONL metrics file; an empty string disables recording. */
  metricsPath: string
  /** Executor checks Heimdall runs before a stage may advance. */
  stageEvidence: Record<string, StageEvidenceRule[]>
}

const ImpactPreviewSchema = Schema.object({
  executor: Schema.union(EVIDENCE_EXECUTORS).required(),
  check: Schema.string().required(),
})

const StageEvidenceRuleSchema = Schema.object({
  executor: Schema.union(EVIDENCE_EXECUTORS).required(),
  check: Schema.union(EVIDENCE_CHECKS).required(),
  pathField: Schema.string(),
  inputField: Schema.string(),
  required: Schema.boolean().default(true),
  requiredWhenPresent: Schema.boolean().default(false),
  level: Schema.union(EVIDENCE_LEVELS).default('Critical'),
})

const ImpactRuleSchema = Schema.object({
  stage: Schema.union(DESIGN_STAGES).required(),
  field: Schema.string().required(),
  previews: Schema.array(ImpactPreviewSchema).default([]),
})

const ModuleImpactRuleSchema = Schema.object({
  kind: Schema.string().required(),
  previews: Schema.array(ImpactPreviewSchema).default([]),
})

export const Config: Schema<Config> = Schema.object({
  stageRequirements: Schema.dict(Schema.array(Schema.string())).default(
    structuredClone(DEFAULT_STAGE_REQUIREMENTS),
  ),
  autoPropose: Schema.boolean().default(true),
  impactRules: Schema.array(ImpactRuleSchema).default(structuredClone(DEFAULT_IMPACT_RULES)),
  moduleImpactRules: Schema.array(ModuleImpactRuleSchema).default(
    structuredClone(DEFAULT_MODULE_IMPACT_RULES),
  ),
  recommendations: Schema.boolean().default(true),
  canvasPath: Schema.string().default(DEFAULT_CANVAS_PATH),
  canvasBackend: Schema.union(['file', 'sqlite'] as const).default('file'),
  canvasDatabasePath: Schema.string().default(DEFAULT_CANVAS_DATABASE_PATH),
  metricsPath: Schema.string().default(DEFAULT_METRICS_PATH),
  stageEvidence: Schema.dict(Schema.array(StageEvidenceRuleSchema)).default(
    structuredClone(DEFAULT_STAGE_EVIDENCE),
  ),
})

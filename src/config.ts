import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_IMPACT_RULES, type ImpactRule } from './impacts.js'
import { DEFAULT_STAGE_REQUIREMENTS, DESIGN_STAGES } from './stages.js'

const DEFAULT_CANVAS_PATH = join(
  process.env.DSH_HOME ?? '.hermod',
  'hermod-canvases.json',
)

export interface Config {
  /** Required contract fields per design stage. Keys are stage names. */
  stageRequirements: Record<string, string[]>
  /** Move a validated contract to Proposed automatically. */
  autoPropose: boolean
  /** Static CCS downstream preview rules; Mimir can replace these later. */
  impactRules: ImpactRule[]
  /** Ask the Mimir knowledge service for recommendedOptionId when present. */
  recommendations: boolean
  /** JSON file backing the canvas store across DSH restarts. */
  canvasPath: string
}

const ImpactPreviewSchema = Schema.object({
  executor: Schema.union(['thor', 'magni']).required(),
  check: Schema.string().required(),
})

const ImpactRuleSchema = Schema.object({
  stage: Schema.union(DESIGN_STAGES).required(),
  field: Schema.string().required(),
  previews: Schema.array(ImpactPreviewSchema).default([]),
})

export const Config: Schema<Config> = Schema.object({
  stageRequirements: Schema.dict(Schema.array(Schema.string())).default(
    structuredClone(DEFAULT_STAGE_REQUIREMENTS),
  ),
  autoPropose: Schema.boolean().default(true),
  impactRules: Schema.array(ImpactRuleSchema).default(structuredClone(DEFAULT_IMPACT_RULES)),
  recommendations: Schema.boolean().default(true),
  canvasPath: Schema.string().default(DEFAULT_CANVAS_PATH),
})

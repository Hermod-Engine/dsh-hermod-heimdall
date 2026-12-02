import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_STAGE_REQUIREMENTS } from './stages.js'

export interface Config {
  /** Required contract fields per design stage. Keys are stage names. */
  stageRequirements: Record<string, string[]>
  /** Move a validated contract to Proposed automatically. */
  autoPropose: boolean
}

export const Config: Schema<Config> = Schema.object({
  stageRequirements: Schema.dict(Schema.array(Schema.string())).default(
    structuredClone(DEFAULT_STAGE_REQUIREMENTS),
  ),
  autoPropose: Schema.boolean().default(true),
})

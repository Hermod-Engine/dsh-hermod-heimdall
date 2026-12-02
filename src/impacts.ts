import type { DownstreamImpactPreview } from './canvas.js'
import type { DesignStage } from './stages.js'

/**
 * Static preview rules: choosing an answer for a field will trigger these
 * executor checks. Mimir can replace/augment these with learned rules later;
 * the config field is the deployment seam.
 */
export interface ImpactRule {
  stage: DesignStage
  field: string
  previews: DownstreamImpactPreview[]
}

export const DEFAULT_IMPACT_RULES: ImpactRule[] = [
  {
    stage: 'sourcing',
    field: 'components',
    previews: [
      { executor: 'thor', check: 'thor_lint_bom' },
      { executor: 'magni', check: 'magni_interference_check' },
    ],
  },
  {
    stage: 'sourcing',
    field: 'powerBudget',
    previews: [{ executor: 'thor', check: 'thor_check_environment' }],
  },
  {
    stage: 'electrical',
    field: 'netlist',
    previews: [{ executor: 'thor', check: 'thor_export_step' }],
  },
  {
    stage: 'electrical',
    field: 'bom',
    previews: [{ executor: 'thor', check: 'thor_lint_bom' }],
  },
  {
    stage: 'mechanical',
    field: 'enclosure',
    previews: [{ executor: 'magni', check: 'magni_interference_check' }],
  },
  {
    stage: 'mechanical',
    field: 'mounting',
    previews: [{ executor: 'magni', check: 'magni_interference_check' }],
  },
  {
    stage: 'cross_domain',
    field: 'interfaces',
    previews: [
      { executor: 'thor', check: 'thor_export_step' },
      { executor: 'magni', check: 'magni_interference_check' },
    ],
  },
]

export function impactPreviews(
  stage: DesignStage,
  field: string,
  rules: readonly ImpactRule[],
): DownstreamImpactPreview[] {
  return rules
    .filter((rule) => rule.stage === stage && rule.field === field)
    .flatMap((rule) => rule.previews.map((preview) => ({ ...preview })))
}

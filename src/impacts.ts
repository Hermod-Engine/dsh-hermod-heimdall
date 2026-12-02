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

/**
 * Drag-and-drop preview rules: placing a module kind on a slot is a design
 * decision, so the canvas must show which executor checks it will trigger.
 */
export interface ModuleImpactRule {
  kind: string
  previews: DownstreamImpactPreview[]
}

export const DEFAULT_MODULE_IMPACT_RULES: ModuleImpactRule[] = [
  {
    kind: 'mcu',
    previews: [
      { executor: 'thor', check: 'thor_lint_bom' },
      { executor: 'thor', check: 'thor_export_step' },
      { executor: 'magni', check: 'magni_interference_check' },
    ],
  },
  {
    kind: 'power',
    previews: [
      { executor: 'thor', check: 'thor_check_environment' },
      { executor: 'thor', check: 'thor_export_step' },
      { executor: 'magni', check: 'magni_interference_check' },
    ],
  },
  {
    kind: 'usb',
    previews: [
      { executor: 'thor', check: 'thor_export_step' },
      { executor: 'magni', check: 'magni_interference_check' },
    ],
  },
  {
    kind: 'sensor',
    previews: [
      { executor: 'thor', check: 'thor_lint_bom' },
      { executor: 'magni', check: 'magni_interference_check' },
    ],
  },
  {
    kind: 'storage',
    previews: [
      { executor: 'thor', check: 'thor_export_step' },
      { executor: 'magni', check: 'magni_interference_check' },
    ],
  },
]

/** What Heimdall will check after a module is dropped. */
export interface ModuleImpactPreview {
  kind: string
  /** False when the kind has no configured rule (yet). */
  known: boolean
  previews: DownstreamImpactPreview[]
}

export function moduleImpactPreview(
  kind: string,
  rules: readonly ModuleImpactRule[],
): ModuleImpactPreview {
  const matched = rules.filter((rule) => rule.kind === kind)
  return {
    kind,
    known: matched.length > 0,
    previews: matched.flatMap((rule) => rule.previews.map((preview) => ({ ...preview }))),
  }
}

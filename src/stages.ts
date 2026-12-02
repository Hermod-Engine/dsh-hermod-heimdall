/**
 * Design-stage vocabulary and the contract fields each gate requires.
 *
 * Heimdall owns no electrical or mechanical logic. It only checks that the
 * contract carries the fields the downstream executors need before a stage may
 * advance.
 */

export const DESIGN_STAGES = [
  'proposal',
  'sourcing',
  'electrical',
  'mechanical',
  'cross_domain',
  'debug',
] as const

export type DesignStage = (typeof DESIGN_STAGES)[number]

export const STAGE_LABELS: Record<DesignStage, string> = {
  proposal: '提案',
  sourcing: '选型',
  electrical: '电子设计',
  mechanical: '机械设计',
  cross_domain: '跨域校验',
  debug: '调试回流',
}

/**
 * Skeleton requirements for Milestone 1. Later milestones move these into
 * versioned contract schemas and let Mimir supply field-level guidance.
 */
export const DEFAULT_STAGE_REQUIREMENTS: Record<string, string[]> = {
  proposal: ['title', 'useCase', 'constraints'],
  sourcing: ['components', 'powerBudget'],
  electrical: ['netlist', 'bom'],
  mechanical: ['enclosure', 'mounting'],
  cross_domain: ['interfaces'],
  debug: ['findings'],
}

export function isDesignStage(value: string): value is DesignStage {
  return (DESIGN_STAGES as readonly string[]).includes(value)
}

/**
 * Read a dot-separated path from an unknown contract value. Arrays are treated
 * as leaves so an empty array can be detected as a missing value.
 */
export function readContractPath(contract: unknown, path: string): unknown {
  let current: unknown = contract
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/** A value counts as present only when it carries usable content. */
export function isPresent(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value as object).length > 0
  // Numbers (including 0) and booleans (including false) are explicit values.
  return true
}

export function missingContractFields(
  contract: unknown,
  required: readonly string[],
): string[] {
  return required.filter((field) => !isPresent(readContractPath(contract, field)))
}

/** Resolve the requirement list for a stage, honoring plugin configuration. */
export function requirementsForStage(
  stage: string,
  overrides: Record<string, string[]> | undefined,
): string[] {
  return overrides?.[stage] ?? DEFAULT_STAGE_REQUIREMENTS[stage] ?? []
}

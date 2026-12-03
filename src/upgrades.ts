import type { DesignCard } from './design-tree.js'

/** Deterministic upgrade categories derived from a card's role. */
export const UPGRADE_KINDS = [
  'power-margin',
  'sensing-precision',
  'interface-protection',
  'mechanical-clearance',
  'self-test',
  'acceptance',
] as const

export type UpgradeKind = (typeof UPGRADE_KINDS)[number]

export const UPGRADE_KIND_LABELS: Record<UpgradeKind, string> = {
  'power-margin': '供电余量',
  'sensing-precision': '采样精度',
  'interface-protection': '接口保护',
  'mechanical-clearance': '装配间隙',
  'self-test': '自检与日志',
  acceptance: '验收项',
}

/**
 * Structured reference persisted on `upgrade.<cardId>` decision nodes so the
 * resolution can fold the accepted proposal into the card contract without
 * parsing Chinese titles or evidence prose.
 */
export interface UpgradeDecisionRef {
  /** Deterministic proposal id (`up_<caseId>_<cardId>`). */
  proposalId: string
  caseId: string
  cardId: string
  kind: UpgradeKind
}

/** Classify a card into exactly one upgrade kind. */
export function upgradeKindForCard(card: DesignCard): UpgradeKind {
  const type = card.selectionType ?? ''
  if (type.startsWith('power.') || card.ports.some((port) => port.kind === 'power')) {
    return 'power-margin'
  }
  if (type.startsWith('sense.')) return 'sensing-precision'
  if (type.startsWith('interface.')) return 'interface-protection'
  if (card.kind === 'mechanical') return 'mechanical-clearance'
  if (card.kind === 'code' || card.kind === 'test') return 'self-test'
  return 'acceptance'
}

export function isUpgradeKind(value: unknown): value is UpgradeKind {
  return typeof value === 'string' && (UPGRADE_KINDS as readonly string[]).includes(value)
}

/** Validate the optional upgrade payload stored on decision nodes. */
export function isUpgradeDecisionRef(value: unknown): value is UpgradeDecisionRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.proposalId === 'string' &&
    typeof record.caseId === 'string' &&
    typeof record.cardId === 'string' &&
    isUpgradeKind(record.kind)
  )
}

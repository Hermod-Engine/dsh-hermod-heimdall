/**
 * Deterministic selection-review decisions.
 *
 * An applied upgrade often changes the assumptions behind a bound component.
 * When the card already has alternate parts, Heimdall asks the engineer to
 * keep the current primary, switch to one of the alternates, or defer the
 * review with a recorded warning. The decision is expressed with ordinary CCS
 * nodes (`field = selection-review.<cardId>`) so it stays inside the existing
 * persisted canvas schema.
 */

import type { ClarificationDraft, DecisionNode, DecisionOption } from './canvas.js'
import type { DesignCard } from './design-tree.js'
import { UPGRADE_KIND_LABELS, type UpgradeKind } from './upgrades.js'

export const SELECTION_REVIEW_FIELD_PREFIX = 'selection-review.'
export const SELECTION_REVIEW_KEEP = 'keep'
export const SELECTION_REVIEW_DEFER = 'defer'
export const SELECTION_REVIEW_SWITCH_PREFIX = 'switch:'

/**
 * Upgrade kinds that change selection assumptions. Self-test and acceptance
 * upgrades add verification work but do not by themselves reopen a part
 * choice, so they never create a selection-review decision.
 */
export const SELECTION_REVIEW_KINDS: readonly UpgradeKind[] = [
  'power-margin',
  'sensing-precision',
  'interface-protection',
  'mechanical-clearance',
]

export function selectionReviewField(cardId: string): string {
  return `${SELECTION_REVIEW_FIELD_PREFIX}${cardId}`
}

/** Extract the owning card id from a selection-review decision node. */
export function selectionReviewCardId(
  node: Pick<DecisionNode, 'field'>,
): string | undefined {
  if (!node.field.startsWith(SELECTION_REVIEW_FIELD_PREFIX)) return undefined
  const cardId = node.field.slice(SELECTION_REVIEW_FIELD_PREFIX.length)
  return cardId === '' ? undefined : cardId
}

export function isSelectionReviewDecision(node: Pick<DecisionNode, 'field'>): boolean {
  return selectionReviewCardId(node) !== undefined
}

export function isSelectionReviewKind(kind: UpgradeKind): boolean {
  return SELECTION_REVIEW_KINDS.includes(kind)
}

export type ParsedSelectionReviewOption =
  | { kind: 'keep' }
  | { kind: 'defer' }
  | { kind: 'switch'; mpn: string }
  | { kind: 'custom' }

/** Parse one option id offered by a selection-review node. */
export function parseSelectionReviewOption(
  optionId: string | undefined,
): ParsedSelectionReviewOption | undefined {
  if (optionId === undefined) return undefined
  if (optionId === SELECTION_REVIEW_KEEP) return { kind: 'keep' }
  if (optionId === SELECTION_REVIEW_DEFER) return { kind: 'defer' }
  if (optionId.startsWith(SELECTION_REVIEW_SWITCH_PREFIX)) {
    const mpn = optionId.slice(SELECTION_REVIEW_SWITCH_PREFIX.length).trim()
    return mpn === '' ? undefined : { kind: 'switch', mpn }
  }
  return { kind: 'custom' }
}

export interface SelectionReviewSource {
  /** Upgrade proposal that triggered the review. */
  proposalId: string
  /** Human-readable upgrade title, reused only for evidence prose. */
  proposalTitle: string
  kind: UpgradeKind
}

export type SelectionReviewChoice =
  | 'keep'
  | 'switch'
  | 'defer'
  | 'custom'
  | 'undo'
  | 'sync'

/** One persisted selection-review audit entry on a card contract. */
export interface SelectionReviewRecord {
  decisionId: string
  cardId: string
  choice: SelectionReviewChoice
  previousMpn?: string
  selectedMpn?: string
  note?: string
  /** Present on `undo` records; points at the switch being reverted. */
  undoesDecisionId?: string
  reviewedAt: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse the free-form `selectionReviews` contract field defensively. */
export function readSelectionReviews(value: unknown): SelectionReviewRecord[] {
  if (!Array.isArray(value)) return []
  const records: SelectionReviewRecord[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    if (
      typeof entry.decisionId !== 'string' ||
      typeof entry.cardId !== 'string' ||
      typeof entry.choice !== 'string' ||
      typeof entry.reviewedAt !== 'string' ||
      !['keep', 'switch', 'defer', 'custom', 'undo', 'sync'].includes(entry.choice)
    ) {
      continue
    }
    records.push({
      decisionId: entry.decisionId,
      cardId: entry.cardId,
      choice: entry.choice as SelectionReviewChoice,
      ...(typeof entry.previousMpn === 'string' ? { previousMpn: entry.previousMpn } : {}),
      ...(typeof entry.selectedMpn === 'string' ? { selectedMpn: entry.selectedMpn } : {}),
      ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
      ...(typeof entry.undoesDecisionId === 'string'
        ? { undoesDecisionId: entry.undoesDecisionId }
        : {}),
      reviewedAt: entry.reviewedAt,
    })
  }
  return records
}

/** True when a switch has already been reverted by a later undo record. */
export function isSelectionSwitchUndone(
  records: readonly SelectionReviewRecord[],
  decisionId: string,
): boolean {
  return records.some(
    (record) => record.choice === 'undo' && record.undoesDecisionId === decisionId,
  )
}

/**
 * The most recent switch that still determines the current primary selection.
 * Undo is only offered for that switch; older switches cannot be jumped over.
 */
export function latestUndoableSwitch(
  records: readonly SelectionReviewRecord[],
): SelectionReviewRecord | undefined {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!
    if (record.choice !== 'switch') continue
    if (isSelectionSwitchUndone(records, record.decisionId)) continue
    return record
  }
  return undefined
}

/**
 * Build the CCS draft for a card with a primary selection and at least one
 * alternate. Returns undefined when there is nothing to review, or when no
 * alternate can be offered because the primary is locked.
 */
export function buildSelectionReviewDraft(
  card: DesignCard,
  source: SelectionReviewSource,
): ClarificationDraft | undefined {
  const selection = card.selection
  if (selection === undefined) return undefined
  const alternates = card.alternates ?? []
  if (alternates.length === 0) return undefined

  const switchOptions: DecisionOption[] = selection.locked
    ? []
    : alternates.map((alternate) => ({
        id: `${SELECTION_REVIEW_SWITCH_PREFIX}${alternate.mpn}`,
        label: `切换为 ${alternate.mpn}`,
        description: `${alternate.manufacturer} · ${alternate.source}；切换时按卡片硬约束重新校验，原主选型自动回退为替代料。${alternate.reason === undefined ? '' : `（${alternate.reason}）`}`,
        cost: 'medium',
        risk: 'medium',
        downstream: [],
      }))

  const options: DecisionOption[] = [
    {
      id: SELECTION_REVIEW_KEEP,
      label: `保留 ${selection.mpn}`,
      description: '维持当前主选型，替代料继续保留，升级要求写入卡片验收项。',
      cost: 'low',
      risk: 'low',
      downstream: [],
    },
    ...switchOptions,
    {
      id: SELECTION_REVIEW_DEFER,
      label: '暂缓选型复核',
      description: '保留现选型与替代料，并在画布记录 Warning 热点，待下一轮评审处理。',
      cost: 'low',
      risk: 'medium',
      downstream: [],
    },
  ]

  const lockedNote = selection.locked
    ? `主选型已锁定，需先解锁才能切换替代料（${alternates.map((entry) => entry.mpn).join('、')}）。`
    : `可切换替代料：${alternates.map((entry) => entry.mpn).join('、')}。`

  return {
    field: selectionReviewField(card.id),
    title: `选型复核：${card.title}`,
    evidence: `升级「${source.proposalTitle}」（${UPGRADE_KIND_LABELS[source.kind]}，提案 ${source.proposalId}）已纳入；当前主选型 ${selection.mpn}。${lockedNote}`,
    options,
  }
}

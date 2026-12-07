import { describe, expect, it } from 'vitest'
import type { DesignCard } from '../src/design-tree.js'
import {
  buildSelectionReviewDraft,
  isSelectionReviewKind,
  isSelectionSwitchUndone,
  latestUndoableSwitch,
  parseSelectionReviewOption,
  readSelectionReviews,
  selectionReviewCardId,
  selectionReviewField,
} from '../src/selection-review.js'

function card(overrides: Partial<DesignCard> = {}): DesignCard {
  return {
    id: 'dc_power',
    parentId: 'power',
    kind: 'electrical',
    title: '供电与能源',
    contract: {},
    ports: [],
    status: 'Proposed',
    order: 0,
    selectionType: 'power.regulator',
    selection: {
      candidateId: 'c_tps22918',
      mpn: 'TPS22918',
      manufacturer: 'Texas Instruments',
      selectionType: 'power.regulator',
      source: 'lcsc',
      quantity: 1,
      locked: false,
      offers: [],
      evidence: [],
      boundAt: '2026-12-08T00:00:00.000Z',
    },
    alternates: [
      {
        candidateId: 'c_tps2595',
        mpn: 'TPS2595',
        manufacturer: 'Texas Instruments',
        selectionType: 'power.regulator',
        source: 'lcsc',
        reason: '缺货替代',
        addedAt: '2026-12-08T00:00:00.000Z',
      },
    ],
    ...overrides,
  }
}

const source = {
  proposalId: 'up_case_dc_power',
  proposalTitle: '升级提案：提升「供电与能源」供电余量',
  kind: 'power-margin' as const,
}

describe('selection review drafts', () => {
  it('offers keep, alternate switch and defer', () => {
    const draft = buildSelectionReviewDraft(card(), source)!
    expect(draft.field).toBe('selection-review.dc_power')
    expect(draft.options.map((option) => option.id)).toEqual([
      'keep',
      'switch:TPS2595',
      'defer',
    ])
    expect(draft.evidence).toContain('TPS22918')
    expect(draft.evidence).toContain('可切换替代料：TPS2595')
  })

  it('does not offer a switch while the primary is locked', () => {
    const locked = card({
      selection: {
        ...card().selection!,
        locked: true,
      },
    })
    const draft = buildSelectionReviewDraft(locked, source)!
    expect(draft.options.map((option) => option.id)).toEqual(['keep', 'defer'])
    expect(draft.evidence).toContain('主选型已锁定')
  })

  it('parses field ownership and option payloads deterministically', () => {
    expect(selectionReviewField('dc_power')).toBe('selection-review.dc_power')
    expect(selectionReviewCardId({ field: 'selection-review.dc_power' })).toBe('dc_power')
    expect(selectionReviewCardId({ field: 'upgrade.dc_power' })).toBeUndefined()
    expect(parseSelectionReviewOption('keep')).toEqual({ kind: 'keep' })
    expect(parseSelectionReviewOption('defer')).toEqual({ kind: 'defer' })
    expect(parseSelectionReviewOption('switch:TPS2595')).toEqual({
      kind: 'switch',
      mpn: 'TPS2595',
    })
    expect(parseSelectionReviewOption('free-form')).toEqual({ kind: 'custom' })
    expect(parseSelectionReviewOption(undefined)).toBeUndefined()
  })

  it('only selection-affecting upgrades open a review', () => {
    expect(isSelectionReviewKind('power-margin')).toBe(true)
    expect(isSelectionReviewKind('interface-protection')).toBe(true)
    expect(isSelectionReviewKind('self-test')).toBe(false)
    expect(isSelectionReviewKind('acceptance')).toBe(false)
  })

  it('reads review history defensively and computes the undoable switch', () => {
    const records = readSelectionReviews([
      {
        decisionId: 'dn_a',
        cardId: 'dc_power',
        choice: 'switch',
        previousMpn: 'TPS22918',
        selectedMpn: 'TPS2595',
        reviewedAt: '2026-12-08T00:00:00.000Z',
      },
      {
        decisionId: 'dn_a',
        cardId: 'dc_power',
        choice: 'undo',
        previousMpn: 'TPS2595',
        selectedMpn: 'TPS22918',
        undoesDecisionId: 'dn_a',
        reviewedAt: '2026-12-08T00:01:00.000Z',
      },
      { decisionId: 'bad', cardId: 'dc_power', choice: 'unknown' },
    ])
    expect(records).toHaveLength(2)
    expect(isSelectionSwitchUndone(records, 'dn_a')).toBe(true)
    expect(latestUndoableSwitch(records)).toBeUndefined()

    const again = readSelectionReviews([
      ...records,
      {
        decisionId: 'dn_b',
        cardId: 'dc_power',
        choice: 'switch',
        previousMpn: 'TPS22918',
        selectedMpn: 'TPS2595',
        reviewedAt: '2026-12-08T00:02:00.000Z',
      },
    ])
    expect(latestUndoableSwitch(again)).toMatchObject({
      decisionId: 'dn_b',
      selectedMpn: 'TPS2595',
    })
  })
})

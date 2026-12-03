import { describe, expect, it } from 'vitest'
import { createDesignTree } from '../src/design-tree.js'
import {
  confirmSuggestion,
  createDebugCase,
  createUpgradeProposals,
  localizeSymptom,
  resolveCase,
} from '../src/debug.js'

function ids(seed: { counter: number }): () => string {
  return () => `id_${++seed.counter}`
}

describe('debug localization', () => {
  const tree = createDesignTree({ name: '调试测试', power: 'USB-C 供电，电池可拆' })

  it('ranks power cards for a power symptom', () => {
    const candidates = localizeSymptom(tree, 'USB 供电不稳定，插上电池后掉压')
    expect(candidates.length).toBeGreaterThan(0)
    const titles = candidates.map(
      (id) => tree.cards.find((card) => card.id === id)?.title ?? '',
    )
    expect(titles).toEqual(
      expect.arrayContaining(['电源输入', '电池与保护']),
    )
    expect(titles[0]).not.toBe('功能：调试测试')
  })

  it('creates suggestions per candidate and requires evidence to pass', () => {
    const seed = { counter: 0 }
    const debugCase = createDebugCase(tree, 'USB 供电不稳', {
      newId: ids(seed),
      now: () => '2026-12-03T00:00:00.000Z',
    })
    expect(debugCase.status).toBe('open')
    expect(debugCase.candidateCardIds.length).toBeGreaterThan(0)
    expect(debugCase.suggestions.length).toBeGreaterThan(0)
    expect(debugCase.suggestions.every((entry) => entry.status === 'pending')).toBe(true)
    const powerSuggestion = debugCase.suggestions.find((entry) =>
      entry.title.includes('供电电压'),
    )
    expect(powerSuggestion).toBeDefined()

    expect(() =>
      confirmSuggestion(debugCase, debugCase.suggestions[0]!.id, '', true),
    ).toThrowError(/evidence/)

    let updated = confirmSuggestion(
      debugCase,
      debugCase.suggestions[0]!.id,
      '示波器测得 5.02V',
      true,
    )
    expect(updated.status).toBe('diagnosing')
    expect(updated.evidence).toEqual(['示波器测得 5.02V'])

    for (const suggestion of updated.suggestions.slice(1)) {
      updated = confirmSuggestion(updated, suggestion.id, `已确认 ${suggestion.title}`, true)
    }
    expect(updated.status).toBe('confirmed')
    expect(updated.resolution).toBe('passed')
    expect(updated.evidence).toHaveLength(debugCase.suggestions.length)
  })

  it('proposes deterministic upgrades only after the case passes', () => {
    const debugCase = createDebugCase(tree, 'USB 供电不稳')
    expect(createUpgradeProposals(tree, debugCase)).toEqual([])

    const confirmed = resolveCase(debugCase, 'passed', '示波器测得 5.02V，纹波 18mV')
    const proposals = createUpgradeProposals(tree, confirmed)
    expect(proposals).toHaveLength(confirmed.candidateCardIds.length)
    expect(proposals.map((entry) => entry.id)).toEqual(
      proposals.map((entry) => `up_${confirmed.id}_${entry.cardId}`),
    )
    const recommended = proposals.find((entry) => entry.priority === 'recommended')
    expect(recommended).toBeDefined()
    expect(recommended?.downstream).toEqual(
      expect.arrayContaining([{ executor: 'thor', check: 'drc' }]),
    )
    const powerKinds = proposals
      .filter((entry) => tree.cards.find((card) => card.id === entry.cardId)?.ports.some(
        (port) => port.kind === 'power',
      ))
      .map((entry) => entry.kind)
    expect(powerKinds.length).toBeGreaterThan(0)
    expect(powerKinds.every((kind) => kind === 'power-margin')).toBe(true)
    expect(proposals.every((entry) => typeof entry.kind === 'string')).toBe(true)

    const again = createUpgradeProposals(tree, confirmed)
    expect(again).toEqual(proposals)
  })

  it('records failures without closing the case and supports explicit resolution', () => {
    const debugCase = createDebugCase(tree, '外壳干涉')
    const failed = confirmSuggestion(
      debugCase,
      debugCase.suggestions[0]!.id,
      '间隙只有 0.1mm',
      false,
    )
    expect(failed.status).toBe('diagnosing')
    expect(failed.resolution).toBe('failed')
    expect(failed.resolvedAt).toBeUndefined()

    expect(() => resolveCase(failed, 'passed', '')).toThrowError(/evidence/)
    const resolved = resolveCase(failed, 'passed', '打磨后间隙 0.5mm')
    expect(resolved.status).toBe('confirmed')
    expect(resolved.resolution).toBe('passed')
    expect(resolved.evidence.at(-1)).toBe('打磨后间隙 0.5mm')
  })
})

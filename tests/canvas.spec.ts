import { describe, expect, it } from 'vitest'
import { CanvasError, CanvasStore, sortHotspots, type CanvasStoreOptions } from '../src/canvas.js'
import { clarificationOptions } from '../src/advance-stage.js'

function makeStore(options: CanvasStoreOptions = {}): CanvasStore {
  let counter = 0
  return new CanvasStore({
    now: () => '2026-12-03T00:00:00.000Z',
    newId: () => `id${++counter}`,
    ...options,
  })
}

function recordMissingField(store: CanvasStore, canvasId: string) {
  return store.recordClarifications(canvasId, [
    {
      field: 'powerBudget',
      title: '补充选型阶段字段：powerBudget',
      evidence: '字段 powerBudget 缺失或为空。',
      options: clarificationOptions('powerBudget'),
      hotspot: { level: 'Warning', reason: '契约字段缺失。' },
    },
  ])
}

describe('CanvasStore state machine', () => {
  it('walks Draft -> Proposed -> Accepted', () => {
    const store = makeStore()
    const opened = store.open({ stage: 'sourcing' })
    expect(opened.state).toBe('Draft')
    expect(opened.revision).toBe(0)

    const proposed = store.propose(opened.id)
    expect(proposed.state).toBe('Proposed')
    expect(proposed.revision).toBe(1)

    const accepted = store.accept(opened.id)
    expect(accepted.state).toBe('Accepted')
    expect(accepted.history.map((entry) => entry.reason)).toEqual([
      'created',
      'proposed',
      'accepted',
    ])
  })

  it('reopens an Accepted canvas when a decision node is edited', () => {
    const store = makeStore()
    const opened = store.open({ stage: 'sourcing' })
    store.propose(opened.id)
    store.accept(opened.id)

    const result = recordMissingField(store, opened.id)

    expect(result.snapshot.state).toBe('Draft')
    expect(result.snapshot.history.map((entry) => entry.reason)).toEqual([
      'created',
      'proposed',
      'accepted',
      'reopened',
      'decision-updated',
    ])
    expect(result.decisionNodes).toHaveLength(1)
    expect(result.decisionNodes[0]?.allowFreeText).toBe(true)
    expect(result.decisionNodes[0]?.options).toHaveLength(2)
    expect(result.riskHotspots[0]?.target).toEqual({
      kind: 'decision-node',
      nodeId: result.decisionNodes[0]?.id,
    })
  })

  it('rejects invalid transitions with a stable code', () => {
    const store = makeStore()
    const opened = store.open({ stage: 'proposal' })

    expect(() => store.accept(opened.id)).toThrowError(CanvasError)
    try {
      store.accept(opened.id)
    } catch (error) {
      expect(error).toBeInstanceOf(CanvasError)
      expect((error as CanvasError).code).toBe('CANVAS_INVALID_TRANSITION')
    }
  })

  it('sorts hotspots by severity', () => {
    const store = makeStore()
    const opened = store.open({ stage: 'proposal' })
    const result = store.recordClarifications(opened.id, [
      {
        field: 'a',
        title: 'A',
        evidence: 'A',
        options: clarificationOptions('a'),
        hotspot: { level: 'Info', reason: 'info' },
      },
      {
        field: 'b',
        title: 'B',
        evidence: 'B',
        options: clarificationOptions('b'),
        hotspot: { level: 'Critical', reason: 'critical' },
      },
      {
        field: 'c',
        title: 'C',
        evidence: 'C',
        options: clarificationOptions('c'),
        hotspot: { level: 'Warning', reason: 'warning' },
      },
    ])

    expect(sortHotspots(result.riskHotspots).map((hotspot) => hotspot.level)).toEqual([
      'Critical',
      'Warning',
      'Info',
    ])
  })

  it('keeps snapshots isolated from external mutation', () => {
    const store = makeStore()
    const opened = store.open({ stage: 'proposal' })
    opened.decisionNodes.push({
      id: 'injected',
      field: 'x',
      title: 'x',
      evidence: 'x',
      options: [],
      allowFreeText: true,
      createdAt: 'now',
    })

    expect(store.get(opened.id).decisionNodes).toHaveLength(0)
  })
})

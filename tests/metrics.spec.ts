import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MetricsRecorder, readJsonlTail } from '../src/metrics.js'

describe('local metrics', () => {
  it('appends JSONL records and reads a bounded tail', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-metrics-'))
    const path = join(dir, 'metrics.jsonl')
    let tick = 0
    const metrics = new MetricsRecorder(path, {
      now: () => `2026-12-04T00:00:0${tick++}.000Z`,
    })
    metrics.record('gate.run', { stage: 'electrical', passed: false })
    metrics.record('canvas.event', { action: 'revised', revision: 3 })

    const lines = readFileSync(path, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      kind: 'gate.run',
      stage: 'electrical',
      passed: false,
    })
    expect(metrics.readTail(1)).toEqual([
      expect.objectContaining({ kind: 'canvas.event', revision: 3 }),
    ])
    expect(metrics.readTail(10)).toHaveLength(2)
  })

  it('rotates to a single .1 file instead of growing without bound', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-metrics-'))
    const path = join(dir, 'metrics.jsonl')
    const metrics = new MetricsRecorder(path, { maxBytes: 1 })
    metrics.record('one', {})
    metrics.record('two', {})
    metrics.record('three', {})

    expect(existsSync(`${path}.1`)).toBe(true)
    const rotated = readFileSync(`${path}.1`, 'utf8')
    expect(rotated).toContain('"two"')
    expect(rotated).not.toContain('"one"')
    expect(readFileSync(path, 'utf8')).toContain('"three"')
  })

  it('skips invalid JSONL lines when reading traces for diagnostics', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heimdall-metrics-'))
    const path = join(dir, 'traces.jsonl')
    writeFileSync(path, '{"a":1}\nnot json\n{"b":2}\n', 'utf8')
    expect(readJsonlTail(path, 10)).toEqual([{ a: 1 }, { b: 2 }])
  })
})

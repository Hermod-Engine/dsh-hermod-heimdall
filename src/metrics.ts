/**
 * Local-only metrics for cold-start testers.
 *
 * Records are appended as JSONL under DSH_HOME. Nothing is uploaded; the file
 * exists so a tester (or a diagnostic bundle) can answer "which gate failed
 * and how often" without reading the whole canvas store. Rotation keeps at
 * most one previous file (`.1`), so metrics never grow without bound.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { dirname } from 'node:path'
import type { JsonValue } from './canvas.js'

export interface MetricRecord {
  at: string
  kind: string
  [key: string]: JsonValue
}

export interface MetricsRecorderOptions {
  now?: () => string
  /** Rotate to `<path>.1` once the live file exceeds this size. */
  maxBytes?: number
  warn?: (message: string) => void
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseMetricLine(line: string): MetricRecord | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(raw)) return undefined
  if (typeof raw.at !== 'string' || typeof raw.kind !== 'string') return undefined
  return raw as MetricRecord
}

export class MetricsRecorder {
  readonly #path: string
  readonly #now: () => string
  readonly #maxBytes: number
  readonly #warn: ((message: string) => void) | undefined

  constructor(path: string, options: MetricsRecorderOptions = {}) {
    this.#path = path
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.#warn = options.warn
  }

  get path(): string {
    return this.#path
  }

  record(kind: string, fields: Record<string, JsonValue> = {}): MetricRecord | undefined {
    const entry: MetricRecord = { at: this.#now(), kind, ...fields }
    try {
      mkdirSync(dirname(this.#path), { recursive: true })
      this.#rotate()
      appendFileSync(this.#path, `${JSON.stringify(entry)}\n`, 'utf8')
      return entry
    } catch (error) {
      this.#warn?.(
        `Failed to append metric ${kind} to ${this.#path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      return undefined
    }
  }

  /** Most recent records, oldest first. Invalid lines are skipped. */
  readTail(limit = 200): MetricRecord[] {
    if (!existsSync(this.#path)) return []
    const records: MetricRecord[] = []
    try {
      for (const line of readFileSync(this.#path, 'utf8').split('\n')) {
        if (line.trim() === '') continue
        const record = parseMetricLine(line)
        if (record !== undefined) records.push(record)
      }
    } catch (error) {
      this.#warn?.(
        `Failed to read metrics from ${this.#path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      return []
    }
    return records.slice(-Math.max(1, Math.floor(limit)))
  }

  #rotate(): void {
    if (!existsSync(this.#path)) return
    if (statSync(this.#path).size <= this.#maxBytes) return
    const rotated = `${this.#path}.1`
    if (existsSync(rotated)) unlinkSync(rotated)
    renameSync(this.#path, rotated)
  }
}

/** Read the last JSONL records from a file (Kvasir traces in diagnostics). */
export function readJsonlTail(path: string, limit = 200): JsonValue[] {
  if (!existsSync(path)) return []
  const records: JsonValue[] = []
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      try {
        records.push(JSON.parse(line) as JsonValue)
      } catch {
        // A torn final line is expected after a crash; skip it.
      }
    }
  } catch {
    return []
  }
  return records.slice(-Math.max(1, Math.floor(limit)))
}

/**
 * SQLite-backed canvas persistence for shared/team deployments.
 *
 * Uses Node's built-in `node:sqlite` (no native dependency). The whole canvas
 * set is rewritten inside one `BEGIN IMMEDIATE` transaction after each
 * mutation; WAL mode and a busy timeout keep readers consistent while a write
 * is in flight. `CanvasStore` still owns CAS and state transitions in memory;
 * this module only makes the snapshots durable.
 *
 * The module is loaded lazily so file-backed deployments never touch SQLite.
 */

import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CanvasError, parseSnapshot, type CanvasPersistence, type CanvasSnapshot } from './canvas.js'

const require = createRequire(import.meta.url)

type SqliteModule = typeof import('node:sqlite')

let DatabaseSyncConstructor: typeof DatabaseSync | undefined
function databaseSync(): typeof DatabaseSync {
  if (DatabaseSyncConstructor === undefined) {
    DatabaseSyncConstructor = (require('node:sqlite') as SqliteModule).DatabaseSync
  }
  return DatabaseSyncConstructor
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS canvases (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  state TEXT NOT NULL,
  stage TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  snapshot TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS canvases_updated_at ON canvases(updated_at);
`

export interface SqliteCanvasPersistenceOptions {
  /** Non-fatal diagnostics (skipped rows, corrupted snapshot JSON). */
  warn?: (message: string) => void
}

interface CanvasRow {
  id: string
  snapshot: string
}

interface IdRow {
  id: string
}

/**
 * Persist canvases in a single SQLite database file. Safe to open from one
 * DSH server process; multi-process write coordination is a later milestone.
 */
export class SqliteCanvasPersistence implements CanvasPersistence {
  readonly kind = 'sqlite' as const
  readonly path: string
  readonly #db: DatabaseSync
  readonly #warn: ((message: string) => void) | undefined

  constructor(path: string, options: SqliteCanvasPersistenceOptions = {}) {
    const trimmed = path.trim()
    if (trimmed === '') {
      throw new CanvasError(
        'CANVAS_STORE_INVALID',
        'SQLite canvas persistence requires a non-empty database path.',
      )
    }
    this.path = trimmed === ':memory:' ? trimmed : resolve(trimmed)
    this.#warn = options.warn
    if (this.path !== ':memory:') {
      mkdirSync(dirname(this.path), { recursive: true })
    }
    try {
      this.#db = new (databaseSync())(this.path)
      this.#db.exec('PRAGMA journal_mode = WAL')
      this.#db.exec('PRAGMA synchronous = NORMAL')
      this.#db.exec('PRAGMA busy_timeout = 5000')
      this.#db.exec(SCHEMA)
    } catch (error) {
      throw new CanvasError(
        'CANVAS_STORE_INVALID',
        `SQLite canvas store ${this.path} is not readable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  load(): CanvasSnapshot[] {
    let rows: CanvasRow[]
    try {
      rows = this.#db
        .prepare('SELECT id, snapshot FROM canvases ORDER BY rowid')
        .all() as unknown as CanvasRow[]
    } catch (error) {
      throw new CanvasError(
        'CANVAS_STORE_INVALID',
        `SQLite canvas store ${this.path} could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    const snapshots: CanvasSnapshot[] = []
    for (const row of rows) {
      let raw: unknown
      try {
        raw = JSON.parse(row.snapshot)
      } catch {
        this.#warn?.(`Ignoring canvas ${row.id}: snapshot column is not valid JSON.`)
        continue
      }
      const snapshot = parseSnapshot(raw)
      if (snapshot === undefined || snapshot.id !== row.id) {
        this.#warn?.(`Ignoring an invalid canvas row ${row.id} in ${this.path}.`)
        continue
      }
      snapshots.push(snapshot)
    }
    return snapshots
  }

  save(canvases: CanvasSnapshot[]): void {
    const keep = new Set(canvases.map((canvas) => canvas.id))
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.#db.prepare('SELECT id FROM canvases').all() as unknown as IdRow[]
      const remove = this.#db.prepare('DELETE FROM canvases WHERE id = ?')
      for (const row of existing) {
        if (!keep.has(row.id)) remove.run(row.id)
      }
      const upsert = this.#db.prepare(`
        INSERT INTO canvases (id, revision, state, stage, updated_at, snapshot)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          revision = excluded.revision,
          state = excluded.state,
          stage = excluded.stage,
          updated_at = excluded.updated_at,
          snapshot = excluded.snapshot
      `)
      for (const canvas of canvases) {
        upsert.run(
          canvas.id,
          canvas.revision,
          canvas.state,
          canvas.stage,
          canvas.updatedAt,
          JSON.stringify(canvas),
        )
      }
      this.#db.exec('COMMIT')
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK')
      } catch {
        // The transaction may already be closed; the original error wins.
      }
      throw error
    }
  }

  /** Close the database handle; useful for tests and graceful shutdown. */
  close(): void {
    this.#db.close()
  }
}

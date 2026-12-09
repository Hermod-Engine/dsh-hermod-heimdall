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
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  CanvasCasConflictError,
  CanvasError,
  parseSnapshot,
  type CanvasPersistence,
  type CanvasSnapshot,
} from './canvas.js'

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
  /** Open without creating the file, schema, or WAL pragmas (verification). */
  readOnly?: boolean
}

interface CanvasRow {
  id: string
  snapshot: string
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
    const readOnly = options.readOnly === true
    if (!readOnly && this.path !== ':memory:') {
      mkdirSync(dirname(this.path), { recursive: true })
    }
    try {
      const Constructor = databaseSync()
      this.#db = readOnly
        ? new Constructor(this.path, { readOnly: true })
        : new Constructor(this.path)
      if (!readOnly) {
        this.#db.exec('PRAGMA journal_mode = WAL')
        this.#db.exec('PRAGMA synchronous = NORMAL')
        this.#db.exec('PRAGMA busy_timeout = 5000')
        this.#db.exec(SCHEMA)
      }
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

  save(
    canvases: CanvasSnapshot[],
    expectations?: ReadonlyMap<string, number | null>,
  ): void {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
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
      const insert = this.#db.prepare(`
        INSERT INTO canvases (id, revision, state, stage, updated_at, snapshot)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      const update = this.#db.prepare(`
        UPDATE canvases
        SET revision = ?, state = ?, stage = ?, updated_at = ?, snapshot = ?
        WHERE id = ? AND revision = ?
      `)
      const readRevision = this.#db.prepare('SELECT revision FROM canvases WHERE id = ?')
      const currentRevision = (id: string): number | null => {
        const row = readRevision.get(id) as { revision?: number } | undefined
        return typeof row?.revision === 'number' ? row.revision : null
      }
      const values = (canvas: CanvasSnapshot): [string, number, string, string, string, string] => [
        canvas.id,
        canvas.revision,
        canvas.state,
        canvas.stage,
        canvas.updatedAt,
        JSON.stringify(canvas),
      ]
      for (const canvas of canvases) {
        const expected = expectations?.get(canvas.id)
        if (expectations === undefined) {
          upsert.run(...values(canvas))
          continue
        }
        if (expected === null || expected === undefined) {
          try {
            insert.run(...values(canvas))
          } catch (error) {
            const actual = currentRevision(canvas.id)
            if (actual === null) throw error
            throw new CanvasCasConflictError(canvas.id, null, actual)
          }
          continue
        }
        const result = update.run(
          canvas.revision,
          canvas.state,
          canvas.stage,
          canvas.updatedAt,
          JSON.stringify(canvas),
          canvas.id,
          expected,
        )
        if (Number(result.changes) === 0) {
          throw new CanvasCasConflictError(canvas.id, expected, currentRevision(canvas.id))
        }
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

  /**
   * Replace the whole canvas set in one transaction. Only the migration tool
   * uses this; normal saves upsert and never delete unseen rows.
   */
  replaceAll(canvases: CanvasSnapshot[]): void {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.exec('DELETE FROM canvases')
      const insert = this.#db.prepare(`
        INSERT INTO canvases (id, revision, state, stage, updated_at, snapshot)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      for (const canvas of canvases) {
        insert.run(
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
        // Keep the original error.
      }
      throw error
    }
  }

  /** Number of persisted canvases. */
  count(): number {
    const row = this.#db.prepare('SELECT COUNT(*) AS n FROM canvases').get() as
      | { n: number }
      | undefined
    return row?.n ?? 0
  }

  /** Snapshot the database with `VACUUM INTO`; never opens a second writer. */
  backupTo(target: string, options: { force?: boolean } = {}): void {
    if (existsSync(target)) {
      if (options.force !== true) {
        throw new CanvasError(
          'CANVAS_STORE_INVALID',
          `Backup target ${target} already exists; pass --force to replace it.`,
        )
      }
      unlinkSync(target)
    }
    const literal = resolve(target).replaceAll("'", "''")
    this.#db.exec(`VACUUM INTO '${literal}'`)
  }

  /** Close the database handle; useful for tests and graceful shutdown. */
  close(): void {
    this.#db.close()
  }
}

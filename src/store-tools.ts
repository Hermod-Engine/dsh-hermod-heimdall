/**
 * Offline maintenance for the canvas store: JSON → SQLite migration and
 * `VACUUM INTO` backups. Both operations are deterministic, verify their own
 * output, and never delete or move the source data.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  STORE_VERSION,
  parseSnapshot,
  type CanvasSnapshot,
} from './canvas.js'
import { SqliteCanvasPersistence } from './persistence.js'

export const STORE_MIGRATION_VERSION = 'hermod-store-migration@0.1.0'
export const STORE_BACKUP_VERSION = 'hermod-store-backup@0.1.0'

/** Structured failure for the CLI tools. */
export class StoreToolError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'StoreToolError'
    this.code = code
  }
}

export interface SkippedCanvas {
  id?: string
  reason: string
}

export interface MigrationResult {
  version: string
  generatedAt: string
  source: string
  database: string
  dryRun: boolean
  /** Canvases accepted from the JSON source. */
  migrated: number
  /** Entries that failed snapshot validation and were not written. */
  skipped: SkippedCanvas[]
  /** True only when the written rows were re-read and matched. */
  verified: boolean
}

export interface MigrationOptions {
  jsonPath: string
  databasePath: string
  dryRun?: boolean
  /** Replace an existing non-empty database. */
  force?: boolean
  now?: string
}

function readJsonSource(path: string): unknown {
  if (!existsSync(path)) {
    throw new StoreToolError('STORE_SOURCE_MISSING', `Canvas JSON store ${path} is missing.`)
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new StoreToolError(
      'STORE_SOURCE_INVALID',
      `Canvas JSON store ${path} is not readable JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

function sameSnapshots(left: CanvasSnapshot[], right: CanvasSnapshot[]): boolean {
  if (left.length !== right.length) return false
  const byId = new Map(right.map((canvas) => [canvas.id, canvas]))
  for (const canvas of left) {
    const other = byId.get(canvas.id)
    if (other === undefined || JSON.stringify(other) !== JSON.stringify(canvas)) return false
  }
  return true
}

/**
 * Import a `hermod-canvases@1` JSON file into SQLite. Invalid entries are
 * skipped (reported) rather than failing the whole import; the source file is
 * left untouched.
 */
export function migrateJsonStoreToSqlite(options: MigrationOptions): MigrationResult {
  const sourcePath = resolve(options.jsonPath)
  const databasePath = resolve(options.databasePath)
  const raw = readJsonSource(sourcePath)
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !Array.isArray((raw as { canvases?: unknown }).canvases) ||
    (raw as { version?: unknown }).version !== STORE_VERSION
  ) {
    throw new StoreToolError(
      'STORE_SOURCE_INVALID',
      `Canvas JSON store ${sourcePath} must contain {version: "${STORE_VERSION}", canvases[]}.`,
    )
  }

  const snapshots: CanvasSnapshot[] = []
  const skipped: SkippedCanvas[] = []
  for (const entry of (raw as { canvases: unknown[] }).canvases) {
    const snapshot = parseSnapshot(entry)
    if (snapshot === undefined) {
      const id =
        typeof entry === 'object' && entry !== null && typeof (entry as { id?: unknown }).id === 'string'
          ? (entry as { id: string }).id
          : undefined
      skipped.push({
        ...(id === undefined ? {} : { id }),
        reason: 'invalid-snapshot',
      })
      continue
    }
    snapshots.push(snapshot)
  }

  const targetExists = existsSync(databasePath)
  if (options.dryRun === true) {
    let targetCanvases = 0
    if (targetExists && statSync(databasePath).size > 0) {
      const existing = new SqliteCanvasPersistence(databasePath, { readOnly: true })
      try {
        targetCanvases = existing.count()
      } finally {
        existing.close()
      }
      if (targetCanvases > 0 && options.force !== true) {
        throw new StoreToolError(
          'STORE_TARGET_NOT_EMPTY',
          `${databasePath} already contains ${targetCanvases} canvases; pass --force to replace them.`,
        )
      }
    }
    return {
      version: STORE_MIGRATION_VERSION,
      generatedAt: options.now ?? new Date().toISOString(),
      source: sourcePath,
      database: databasePath,
      dryRun: true,
      migrated: snapshots.length,
      skipped,
      verified: false,
    }
  }

  const target = new SqliteCanvasPersistence(databasePath)
  try {
    const existing = target.count()
    if (existing > 0 && options.force !== true) {
      throw new StoreToolError(
        'STORE_TARGET_NOT_EMPTY',
        `${databasePath} already contains ${existing} canvases; pass --force to replace them.`,
      )
    }
    target.replaceAll(snapshots)
    const expectedOrder = snapshots.map((canvas) => canvas.id)
    const written = target.load()
    const verified =
      sameSnapshots(snapshots, written) &&
      written.map((canvas) => canvas.id).join('\u0000') === expectedOrder.join('\u0000')
    return {
      version: STORE_MIGRATION_VERSION,
      generatedAt: options.now ?? new Date().toISOString(),
      source: sourcePath,
      database: databasePath,
      dryRun: false,
      migrated: snapshots.length,
      skipped,
      verified,
    }
  } finally {
    target.close()
  }
}

export interface BackupResult {
  version: string
  generatedAt: string
  database: string
  backup: string
  bytes: number
  canvases: number
  verified: boolean
}

export interface BackupOptions {
  databasePath: string
  backupPath: string
  force?: boolean
  now?: string
}

/** Snapshot a SQLite canvas store with `VACUUM INTO` and verify the copy. */
export function backupSqliteStore(options: BackupOptions): BackupResult {
  const databasePath = resolve(options.databasePath)
  const backupPath = resolve(options.backupPath)
  if (databasePath === backupPath) {
    throw new StoreToolError('STORE_BACKUP_SAME_PATH', 'Backup path must differ from the database.')
  }
  if (!existsSync(databasePath)) {
    throw new StoreToolError('STORE_DATABASE_MISSING', `SQLite canvas store ${databasePath} is missing.`)
  }
  if (statSync(databasePath).size === 0) {
    throw new StoreToolError(
      'STORE_DATABASE_INVALID',
      `SQLite canvas store ${databasePath} is empty.`,
    )
  }

  const source = new SqliteCanvasPersistence(databasePath)
  let expected: CanvasSnapshot[]
  try {
    expected = source.load()
    source.backupTo(backupPath, options.force === true ? { force: true } : {})
  } finally {
    source.close()
  }

  const copy = new SqliteCanvasPersistence(backupPath, { readOnly: true })
  let actual: CanvasSnapshot[]
  try {
    actual = copy.load()
  } finally {
    copy.close()
  }
  return {
    version: STORE_BACKUP_VERSION,
    generatedAt: options.now ?? new Date().toISOString(),
    database: databasePath,
    backup: backupPath,
    bytes: statSync(backupPath).size,
    canvases: actual.length,
    verified: sameSnapshots(expected, actual),
  }
}

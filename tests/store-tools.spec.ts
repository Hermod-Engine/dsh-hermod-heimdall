import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CanvasStore } from '../src/canvas.js'
import { SqliteCanvasPersistence } from '../src/persistence.js'
import {
  StoreToolError,
  backupSqliteStore,
  migrateJsonStoreToSqlite,
} from '../src/store-tools.js'

const NOW = '2026-12-09T00:00:00.000Z'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'heimdall-store-tools-'))
}

function seedJson(dir: string): { jsonPath: string; dbPath: string; ids: string[] } {
  const jsonPath = join(dir, 'canvases.json')
  const store = new CanvasStore({ path: jsonPath })
  const one = store.open({ stage: 'sourcing' })
  store.setContract(one.id, { requirement: { name: '迁移画布 A' } })
  const two = store.open({ stage: 'proposal' })
  return { jsonPath, dbPath: join(dir, 'canvases.sqlite'), ids: [one.id, two.id] }
}

describe('migrateJsonStoreToSqlite', () => {
  it('migrates and verifies without touching the source', () => {
    const dir = tempDir()
    const { jsonPath, dbPath, ids } = seedJson(dir)
    const before = readFileSync(jsonPath, 'utf8')

    const result = migrateJsonStoreToSqlite({ jsonPath, databasePath: dbPath, now: NOW })
    expect(result).toMatchObject({
      version: 'hermod-store-migration@0.1.0',
      generatedAt: NOW,
      dryRun: false,
      migrated: 2,
      skipped: [],
      verified: true,
    })
    expect(readFileSync(jsonPath, 'utf8')).toBe(before)

    const restored = new CanvasStore({
      persistence: new SqliteCanvasPersistence(dbPath, { readOnly: true }),
    })
    expect(restored.ids()).toEqual(ids)
    expect(restored.get(ids[0] as string).contract).toEqual({
      requirement: { name: '迁移画布 A' },
    })
    expect(restored.get(ids[0] as string).revision).toBe(1)
  })

  it('skips invalid entries and reports them', () => {
    const dir = tempDir()
    const { jsonPath, dbPath, ids } = seedJson(dir)
    const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
      version: string
      canvases: unknown[]
    }
    raw.canvases.push({ id: 'broken', stage: 'nope' })
    writeFileSync(jsonPath, JSON.stringify(raw))

    const result = migrateJsonStoreToSqlite({ jsonPath, databasePath: dbPath, now: NOW })
    expect(result.verified).toBe(true)
    expect(result.migrated).toBe(2)
    expect(result.skipped).toEqual([{ id: 'broken', reason: 'invalid-snapshot' }])
    expect(ids).toHaveLength(2)
  })

  it('dry-run reports counts without creating a database', () => {
    const dir = tempDir()
    const { jsonPath, dbPath } = seedJson(dir)
    const result = migrateJsonStoreToSqlite({
      jsonPath,
      databasePath: dbPath,
      dryRun: true,
      now: NOW,
    })
    expect(result).toMatchObject({ dryRun: true, migrated: 2, verified: false })
    expect(existsSync(dbPath)).toBe(false)
  })

  it('refuses a non-empty target unless forced', () => {
    const dir = tempDir()
    const { jsonPath, dbPath } = seedJson(dir)
    migrateJsonStoreToSqlite({ jsonPath, databasePath: dbPath })
    expect(() => migrateJsonStoreToSqlite({ jsonPath, databasePath: dbPath })).toThrow(
      StoreToolError,
    )
    const forced = migrateJsonStoreToSqlite({
      jsonPath,
      databasePath: dbPath,
      force: true,
      now: NOW,
    })
    expect(forced).toMatchObject({ migrated: 2, verified: true })
  })

  it('rejects missing or malformed sources', () => {
    const dir = tempDir()
    expect(() =>
      migrateJsonStoreToSqlite({
        jsonPath: join(dir, 'missing.json'),
        databasePath: join(dir, 'db.sqlite'),
      }),
    ).toThrow(/is missing/)

    const bad = join(dir, 'bad.json')
    writeFileSync(bad, JSON.stringify({ version: 'other', canvases: [] }))
    expect(() =>
      migrateJsonStoreToSqlite({ jsonPath: bad, databasePath: join(dir, 'db.sqlite') }),
    ).toThrow(/must contain/)
  })
})

describe('backupSqliteStore', () => {
  function seedSqlite(dir: string): string {
    const dbPath = join(dir, 'canvases.sqlite')
    const store = new CanvasStore({
      persistence: new SqliteCanvasPersistence(dbPath),
    })
    store.open({ stage: 'sourcing' })
    store.open({ stage: 'debug' })
    return dbPath
  }

  it('backs up with VACUUM INTO and verifies the copy', () => {
    const dir = tempDir()
    const dbPath = seedSqlite(dir)
    const backupPath = join(dir, 'backup.sqlite')
    const result = backupSqliteStore({ databasePath: dbPath, backupPath, now: NOW })
    expect(result).toMatchObject({
      version: 'hermod-store-backup@0.1.0',
      generatedAt: NOW,
      canvases: 2,
      verified: true,
    })
    expect(result.bytes).toBeGreaterThan(0)

    const copy = new SqliteCanvasPersistence(backupPath, { readOnly: true })
    expect(copy.count()).toBe(2)
    copy.close()
  })

  it('refuses to overwrite a backup unless forced and rejects the same path', () => {
    const dir = tempDir()
    const dbPath = seedSqlite(dir)
    const backupPath = join(dir, 'backup.sqlite')
    backupSqliteStore({ databasePath: dbPath, backupPath })
    expect(() => backupSqliteStore({ databasePath: dbPath, backupPath })).toThrow(/already exists/)
    expect(() =>
      backupSqliteStore({ databasePath: dbPath, backupPath, force: true }),
    ).not.toThrow()
    expect(() => backupSqliteStore({ databasePath: dbPath, backupPath: dbPath })).toThrow(
      /must differ/,
    )
  })

  it('rejects missing or empty databases', () => {
    const dir = tempDir()
    expect(() =>
      backupSqliteStore({
        databasePath: join(dir, 'missing.sqlite'),
        backupPath: join(dir, 'out.sqlite'),
      }),
    ).toThrow(/is missing/)

    const empty = join(dir, 'empty.sqlite')
    writeFileSync(empty, '')
    expect(() =>
      backupSqliteStore({ databasePath: empty, backupPath: join(dir, 'out.sqlite') }),
    ).toThrow(/is empty/)
  })
})

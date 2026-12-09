import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { CanvasError, CanvasStore } from '../src/canvas.js'
import { SqliteCanvasPersistence } from '../src/persistence.js'

function tempDb(): string {
  return join(mkdtempSync(join(tmpdir(), 'heimdall-sqlite-')), 'canvases.sqlite')
}

describe('SqliteCanvasPersistence', () => {
  it('round-trips canvases across store instances', () => {
    const path = tempDb()
    const first = new CanvasStore({
      persistence: new SqliteCanvasPersistence(path),
    })
    const canvas = first.open({ stage: 'sourcing' })
    const updated = first.setContract(canvas.id, { power: 'USB-C', budget: 5 })

    const second = new CanvasStore({
      persistence: new SqliteCanvasPersistence(path),
    })
    expect(second.path).toBe(path)
    expect(second.ids()).toEqual([canvas.id])
    const restored = second.get(canvas.id)
    expect(restored.revision).toBe(updated.revision)
    expect(restored.contract).toEqual({ power: 'USB-C', budget: 5 })
  })

  it('upserts snapshots without deleting rows written by another writer', () => {
    const path = tempDb()
    const persistence = new SqliteCanvasPersistence(path)
    const store = new CanvasStore({ persistence })
    const one = store.open({ stage: 'proposal' })
    const two = store.open({ stage: 'proposal' })

    const again = new CanvasStore({ persistence: new SqliteCanvasPersistence(path) })
    expect(again.ids()).toEqual([one.id, two.id])

    persistence.save([again.get(two.id)])
    expect(persistence.load().map((canvas) => canvas.id)).toEqual([one.id, two.id])

    persistence.replaceAll([again.get(two.id)])
    expect(persistence.load().map((canvas) => canvas.id)).toEqual([two.id])
  })

  it('skips rows whose snapshot JSON is corrupt', () => {
    const path = tempDb()
    const persistence = new SqliteCanvasPersistence(path)
    const store = new CanvasStore({ persistence })
    const canvas = store.open({ stage: 'proposal' })

    const db = new DatabaseSync(path)
    db.prepare(
      `INSERT INTO canvases (id, revision, state, stage, updated_at, snapshot)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('broken', 1, 'Draft', 'proposal', '2026-12-09T00:00:00.000Z', '{not-json')
    db.close()

    const warnings: string[] = []
    const reloaded = new SqliteCanvasPersistence(path, {
      warn: (message) => warnings.push(message),
    })
    expect(reloaded.load().map((entry) => entry.id)).toEqual([canvas.id])
    expect(warnings.some((message) => message.includes('broken'))).toBe(true)
  })

  it('fails loudly when the database file is not SQLite', () => {
    const path = tempDb()
    writeFileSync(path, 'definitely not a database')
    expect(() => new SqliteCanvasPersistence(path)).toThrow(CanvasError)
  })

  it('rejects an empty database path', () => {
    expect(() => new SqliteCanvasPersistence('   ')).toThrow(/non-empty database path/)
  })

  it('warns instead of throwing when a save fails', () => {
    const warnings: string[] = []
    const store = new CanvasStore({
      warn: (message) => warnings.push(message),
      persistence: {
        kind: 'sqlite',
        path: ':failing:',
        load: () => [],
        save: () => {
          throw new Error('disk full')
        },
      },
    })
    expect(store.path).toBe(':failing:')
    expect(() => store.open({ stage: 'proposal' })).not.toThrow()
    expect(warnings.some((message) => message.includes('disk full'))).toBe(true)
    expect(store.ids()).toHaveLength(1)
  })
})

describe('multi-process coordination', () => {
  function openStores(path: string): { first: CanvasStore; second: CanvasStore } {
    return {
      first: new CanvasStore({ persistence: new SqliteCanvasPersistence(path) }),
      second: new CanvasStore({ persistence: new SqliteCanvasPersistence(path) }),
    }
  }

  it('rejects a stale write with CANVAS_REVISION_CONFLICT and adopts the winner', () => {
    const path = tempDb()
    const first = new CanvasStore({ persistence: new SqliteCanvasPersistence(path) })
    const canvas = first.open({ stage: 'sourcing' })
    const second = new CanvasStore({ persistence: new SqliteCanvasPersistence(path) })

    const winner = second.setContract(canvas.id, { owner: 'second' })
    expect(winner.revision).toBe(1)

    expect(() => first.setContract(canvas.id, { owner: 'first' })).toThrow(
      /changed in another session/,
    )
    const adopted = first.get(canvas.id)
    expect(adopted.revision).toBe(1)
    expect(adopted.contract).toEqual({ owner: 'second' })

    const retried = first.setContract(canvas.id, { owner: 'first' })
    expect(retried.revision).toBe(2)
    expect(retried.contract).toEqual({ owner: 'first' })
  })

  it('syncs external inserts and deletions on demand', () => {
    const path = tempDb()
    const { first, second } = openStores(path)
    const created = second.open({ stage: 'proposal' })

    first.syncFromPersistence()
    expect(first.ids()).toEqual([created.id])

    const row = new SqliteCanvasPersistence(path)
    row.replaceAll([])
    first.syncFromPersistence()
    expect(first.ids()).toEqual([])
  })

  it('treats a new-row insert as a conflict when the row already exists', () => {
    const path = tempDb()
    const persistence = new SqliteCanvasPersistence(path)
    const store = new CanvasStore({ persistence })
    const canvas = store.open({ stage: 'proposal' })
    expect(() => persistence.save([canvas], new Map([[canvas.id, null]]))).toThrow(
      /changed in another session/,
    )
  })
})

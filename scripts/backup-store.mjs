#!/usr/bin/env node
/**
 * Back up a Hermod SQLite canvas store with `VACUUM INTO`.
 *
 *   node scripts/backup-store.mjs --db <hermod-canvases.sqlite>
 *       --out <backup.sqlite> [--force] [--json]
 *
 * The backup is opened read-only and compared with the source before the
 * script reports success. Nothing is uploaded.
 */

import { writeFileSync } from 'node:fs'
import { StoreToolError, backupSqliteStore } from '../lib/store-tools.js'

function parseArgs(argv) {
  const options = { force: false, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--db') options.db = argv[++index]
    else if (arg === '--out' || arg === '--backup') options.out = argv[++index]
    else if (arg === '--force') options.force = true
    else if (arg === '--json') options.json = true
    else if (arg === '--report') options.report = argv[++index]
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
if (options.db === undefined || options.out === undefined) {
  console.error(
    'Usage: node scripts/backup-store.mjs --db <sqlite> --out <backup.sqlite> [--force] [--json] [--report file]',
  )
  process.exit(2)
}

const emit = (value, stream = console.log) => {
  if (options.json) stream(JSON.stringify(value, null, 2))
  else if (value.error !== undefined) stream(`FAIL ${value.error.code}: ${value.error.message}`)
  else {
    stream(
      `${value.verified ? 'VERIFIED' : 'UNVERIFIED'} ${value.canvases} canvases (${value.bytes} bytes) → ${value.backup}`,
    )
  }
}

try {
  const result = backupSqliteStore({
    databasePath: options.db,
    backupPath: options.out,
    force: options.force,
  })
  if (options.report !== undefined) {
    writeFileSync(options.report, `${JSON.stringify(result, null, 2)}\n`)
  }
  emit(result)
  if (result.verified !== true) {
    console.error('Backup rows did not verify against the source.')
    process.exit(1)
  }
} catch (error) {
  const value =
    error instanceof StoreToolError
      ? { error: { code: error.code, message: error.message } }
      : {
          error: {
            code: 'STORE_BACKUP_FAILED',
            message: error instanceof Error ? error.message : String(error),
          },
        }
  emit(value, console.error)
  process.exit(1)
}

#!/usr/bin/env node
/**
 * Migrate a Hermod JSON canvas store into SQLite.
 *
 *   node scripts/migrate-store.mjs --source <hermod-canvases.json>
 *       --db <hermod-canvases.sqlite> [--dry-run] [--force] [--json] [--out file]
 *
 * The source JSON is never modified. Invalid canvas entries are skipped and
 * reported. Without --force, a non-empty target database is refused.
 */

import { writeFileSync } from 'node:fs'
import { StoreToolError, migrateJsonStoreToSqlite } from '../lib/store-tools.js'

function parseArgs(argv) {
  const options = { dryRun: false, force: false, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--source' || arg === '--json-store') options.source = argv[++index]
    else if (arg === '--db') options.db = argv[++index]
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--force') options.force = true
    else if (arg === '--json') options.json = true
    else if (arg === '--out') options.out = argv[++index]
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
if (options.source === undefined || options.db === undefined) {
  console.error(
    'Usage: node scripts/migrate-store.mjs --source <json> --db <sqlite> [--dry-run] [--force] [--json] [--out file]',
  )
  process.exit(2)
}

const emit = (value, stream = console.log) => {
  if (options.json) stream(JSON.stringify(value, null, 2))
  else if (value.error !== undefined) stream(`FAIL ${value.error.code}: ${value.error.message}`)
  else {
    for (const entry of value.skipped ?? []) {
      stream(`SKIP ${entry.id ?? '(no id)'}: ${entry.reason}`)
    }
    stream(
      `${value.dryRun ? 'DRY-RUN' : value.verified ? 'VERIFIED' : 'UNVERIFIED'} ${value.migrated} canvases → ${value.database}`,
    )
  }
}

try {
  const result = migrateJsonStoreToSqlite({
    jsonPath: options.source,
    databasePath: options.db,
    dryRun: options.dryRun,
    force: options.force,
  })
  if (options.out !== undefined) {
    writeFileSync(options.out, `${JSON.stringify(result, null, 2)}\n`)
  }
  emit(result)
  if (result.dryRun !== true && result.verified !== true) {
    console.error('Migrated rows did not verify against the source.')
    process.exit(1)
  }
} catch (error) {
  const value =
    error instanceof StoreToolError
      ? { error: { code: error.code, message: error.message } }
      : {
          error: {
            code: 'STORE_MIGRATION_FAILED',
            message: error instanceof Error ? error.message : String(error),
          },
        }
  emit(value, console.error)
  process.exit(1)
}

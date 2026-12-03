import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkFirmwareProject } from '../src/firmware.js'

const NOW = '2026-12-04T00:00:00.000Z'

function project(manifest: unknown, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'heimdall-firmware-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'hermod.firmware.json'), JSON.stringify(manifest), 'utf8')
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(root, path), content, 'utf8')
  }
  return root
}

describe('firmware manifest check', () => {
  it('passes a project with a manifest, entry and sources', () => {
    const root = project(
      {
        language: 'c',
        target: 'esp32-s3',
        entry: 'src/main.c',
        sources: ['src/main.c', 'src/board.c'],
      },
      { 'src/main.c': 'int main(void) { return 0; }', 'src/board.c': '' },
    )
    const report = checkFirmwareProject(root, NOW)
    expect(report).toMatchObject({
      passed: true,
      library_version: 'hermod-firmware-check@0.1.0',
      manifest: { language: 'c', target: 'esp32-s3', entry: 'src/main.c' },
      checkedAt: NOW,
    })
    expect(report.errors).toEqual([])
    expect(report.evidence.map((entry) => entry.kind)).toEqual([
      'config',
      'manifest',
      'entry',
      'source',
      'source',
    ])
  })

  it('reports missing paths, manifests and entries deterministically', () => {
    expect(checkFirmwareProject('/definitely/missing', NOW)).toMatchObject({
      passed: false,
      errors: [{ code: 'FIRMWARE_PATH_MISSING' }],
    })

    const noManifest = mkdtempSync(join(tmpdir(), 'heimdall-firmware-'))
    expect(checkFirmwareProject(noManifest, NOW)).toMatchObject({
      passed: false,
      errors: [{ code: 'FIRMWARE_MANIFEST_MISSING' }],
    })

    const badEntry = project({
      language: 'c',
      target: 'esp32',
      entry: 'src/missing.c',
    })
    expect(checkFirmwareProject(badEntry, NOW).errors).toEqual([
      expect.objectContaining({ code: 'FIRMWARE_ENTRY_MISSING' }),
      expect.objectContaining({ code: 'FIRMWARE_SOURCE_MISSING' }),
    ])
  })

  it('rejects absolute paths and directory escapes without executing builds', () => {
    const escaping = project({
      language: 'c',
      target: 'esp32',
      entry: '../outside.c',
      sources: ['/etc/passwd'],
    })
    const report = checkFirmwareProject(escaping, NOW)
    expect(report.passed).toBe(false)
    expect(report.errors.map((entry) => entry.code)).toEqual([
      'FIRMWARE_UNSAFE_PATH',
      'FIRMWARE_UNSAFE_PATH',
    ])
    expect(report.evidence.some((entry) => entry.kind === 'entry')).toBe(false)
  })

  it('rejects manifests without required fields', () => {
    const root = project({ language: 'c', entry: 'src/main.c' })
    expect(checkFirmwareProject(root, NOW)).toMatchObject({
      passed: false,
      errors: [{ code: 'FIRMWARE_MANIFEST_INVALID' }],
    })
  })
})

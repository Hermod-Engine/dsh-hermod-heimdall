import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  applyFirmwarePinCheck,
  checkFirmwarePins,
  checkFirmwareProject,
  readFirmwareCheck,
  type FirmwareManifest,
  type FirmwarePinSource,
} from '../src/firmware.js'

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
      library_version: 'hermod-firmware-check@0.2.0',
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

  it('parses optional mcuRef and pins and rejects duplicate pins', () => {
    const root = project(
      {
        language: 'c',
        target: 'esp32-s3',
        entry: 'src/main.c',
        mcuRef: 'U1',
        pins: [
          { pin: '1', net: 'SDA', function: 'i2c.sda' },
          { pin: '1', net: 'SCL' },
        ],
      },
      { 'src/main.c': 'int main(void) { return 0; }' },
    )
    const report = checkFirmwareProject(root, NOW)

    expect(report.passed).toBe(false)
    expect(report.errors.map((error) => error.code)).toEqual([
      'FIRMWARE_PIN_DUPLICATE',
    ])
    expect(report.manifest).toMatchObject({
      mcuRef: 'U1',
      pins: [{ pin: '1', net: 'SDA', function: 'i2c.sda' }],
    })
  })

  it('validates optional I2C device tables for address range and duplicates', () => {
    const good = project(
      {
        language: 'c',
        target: 'native',
        entry: 'src/main.c',
        i2cDevices: [
          { blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 },
          { blockId: 'display', kind: 'display', address: 0x3c },
        ],
      },
      { 'src/main.c': 'int main(void) { return 0; }' },
    )
    const report = checkFirmwareProject(good, NOW)
    expect(report.passed).toBe(true)
    expect(report.manifest?.i2cDevices).toHaveLength(2)
    const bad = project(
      {
        language: 'c',
        target: 'native',
        entry: 'src/main.c',
        i2cDevices: [
          { blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 },
          { blockId: 'sensor-humidity', kind: 'humidity', address: 0x48 },
          { blockId: 'sensor-imu', kind: 'imu', address: 0x80 },
        ],
      },
      { 'src/main.c': 'int main(void) { return 0; }' },
    )
    const failed = checkFirmwareProject(bad, NOW)
    expect(failed.passed).toBe(false)
    expect(failed.errors.filter((error) => error.code === 'FIRMWARE_MANIFEST_INVALID')).toHaveLength(2)
    expect(failed.manifest?.i2cDevices).toEqual([
      { blockId: 'sensor-temperature', kind: 'temperature', address: 0x48 },
    ])
  })

  it('parses an optional USB descriptor and rejects an invalid class', () => {
    const good = project(
      {
        language: 'c',
        target: 'native',
        entry: 'src/main.c',
        usb: { class: 'cdc', productName: 'USB Temperature Sensor' },
      },
      { 'src/main.c': 'int main(void) { return 0; }' },
    )
    const report = checkFirmwareProject(good, NOW)
    expect(report.passed).toBe(true)
    expect(report.manifest?.usb).toEqual({
      class: 'cdc',
      productName: 'USB Temperature Sensor',
    })
    const bad = project(
      {
        language: 'c',
        target: 'native',
        entry: 'src/main.c',
        usb: { class: 'audio' },
      },
      { 'src/main.c': 'int main(void) { return 0; }' },
    )
    const failed = checkFirmwareProject(bad, NOW)
    expect(failed.passed).toBe(false)
    expect(failed.errors.map((error) => error.code)).toContain('FIRMWARE_MANIFEST_INVALID')
    expect(failed.manifest?.usb).toBeUndefined()
  })
})

const MANIFEST: FirmwareManifest = {
  language: 'c',
  target: 'esp32-s3',
  entry: 'src/main.c',
  sources: ['src/main.c'],
  mcuRef: 'U1',
  pins: [
    { pin: '1', net: 'SDA' },
    { pin: '2', net: 'SCL' },
  ],
}

const SCHEMATIC_PINS: FirmwarePinSource[] = [
  { ref: 'U1', pin: '1', netName: 'SDA' },
  { ref: 'U1', pin: '2', netName: 'SCL' },
  { ref: 'U1', pin: '3', netName: 'GPIO3' },
  { ref: 'R1', pin: '1', netName: 'SDA' },
]

describe('firmware pin consistency', () => {
  it('matches declared pins and reports unused schematic pins', () => {
    const result = checkFirmwarePins(MANIFEST, SCHEMATIC_PINS)

    expect(result.errors).toEqual([])
    expect(result.pinCheck).toEqual({
      mcuRef: 'U1',
      declared: 2,
      matched: 2,
      mismatched: 0,
      missing: 0,
      unused: 1,
    })
    expect(result.evidence[0]?.kind).toBe('pin')
  })

  it('reports missing pins and net mismatches', () => {
    const result = checkFirmwarePins(
      {
        ...MANIFEST,
        pins: [
          { pin: '1', net: 'SDA' },
          { pin: '2', net: 'WRONG' },
          { pin: '9', net: 'GPIO9' },
        ],
      },
      SCHEMATIC_PINS,
    )

    expect(result.errors.map((error) => error.code)).toEqual([
      'FIRMWARE_PIN_NET_MISMATCH',
      'FIRMWARE_PIN_MISSING',
    ])
    expect(result.pinCheck).toMatchObject({ matched: 1, mismatched: 1, missing: 1 })
  })

  it('requires mcuRef and a matching schematic component', () => {
    expect(
      checkFirmwarePins({ ...MANIFEST, mcuRef: undefined }, SCHEMATIC_PINS).errors,
    ).toEqual([expect.objectContaining({ code: 'FIRMWARE_MCU_MISSING' })])

    expect(
      checkFirmwarePins({ ...MANIFEST, mcuRef: 'U9' }, SCHEMATIC_PINS).errors,
    ).toEqual([expect.objectContaining({ code: 'FIRMWARE_MCU_MISSING' })])
  })

  it('merges pin errors into a project report and survives persistence', () => {
    const root = project(
      {
        language: 'c',
        target: 'esp32-s3',
        entry: 'src/main.c',
        mcuRef: 'U1',
        pins: [{ pin: '1', net: 'WRONG' }],
      },
      { 'src/main.c': 'int main(void) { return 0; }' },
    )
    const projectReport = checkFirmwareProject(root, NOW)
    const merged = applyFirmwarePinCheck(projectReport, SCHEMATIC_PINS)

    expect(merged.passed).toBe(false)
    expect(merged.errors.map((error) => error.code)).toEqual([
      'FIRMWARE_PIN_NET_MISMATCH',
    ])
    expect(merged.pinCheck).toMatchObject({ mcuRef: 'U1', mismatched: 1 })
    expect(readFirmwareCheck(merged)).toMatchObject({
      passed: false,
      manifest: { mcuRef: 'U1', pins: [{ pin: '1', net: 'WRONG' }] },
      pinCheck: { mcuRef: 'U1', mismatched: 1 },
    })
  })
})

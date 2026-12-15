/**
 * Deterministic firmware manifest check.
 *
 * Firmware has no external toolchain in this workspace, so the gate verifies
 * the project layout the same way drawings verify their source: a manifest,
 * a safe relative entry, and existing source files. No arbitrary build command
 * is executed.
 */

import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { JsonValue } from './canvas.js'

export const FIRMWARE_LIBRARY_VERSION = 'hermod-firmware-check@0.2.0'
export const FIRMWARE_BUILD_LIBRARY_VERSION = 'hermod-firmware-build@0.1.0'

export interface FirmwareCheckError {
  code: string
  message: string
  path?: string
}

export type FirmwareCheckEvidenceKind =
  | 'manifest'
  | 'entry'
  | 'source'
  | 'config'
  | 'pin'

export interface FirmwareCheckEvidence {
  kind: FirmwareCheckEvidenceKind
  detail: string
}

/** One firmware-declared MCU pin and the schematic net it expects. */
export interface FirmwarePin {
  /** Pin number/name as drawn in the schematic, e.g. "4" or "GPIO4". */
  pin: string
  /** Net name the firmware expects on that pin. */
  net: string
  /** Optional firmware function label, e.g. "i2c.sda". */
  function?: string
}

export interface FirmwareUsb {
  class: 'cdc' | 'hid'
  productName?: string
}

export interface FirmwareI2cDevice {
  blockId: string
  kind: string
  address: number
}

export interface FirmwareManifest {
  language: string
  target: string
  entry: string
  sources: string[]
  /** Reference designator of the MCU component, e.g. "U1". */
  mcuRef?: string
  /** Optional pin contract checked against the schematic netlist. */
  pins?: FirmwarePin[]
  /** Optional USB device descriptor skeleton metadata. */
  usb?: FirmwareUsb
  /** Optional I2C device table checked for address range and uniqueness. */
  i2cDevices?: FirmwareI2cDevice[]
}

/** One schematic pin as returned by Thor's schematic export. */
export interface FirmwarePinSource {
  ref: string
  pin: string
  netName: string
}

export interface FirmwarePinCheck {
  mcuRef: string
  declared: number
  matched: number
  mismatched: number
  missing: number
  /** Schematic MCU pins the firmware manifest does not declare. */
  unused: number
}

export interface FirmwareCheckReport {
  passed: boolean
  library_version: string
  errors: FirmwareCheckError[]
  evidence: FirmwareCheckEvidence[]
  manifest?: FirmwareManifest
  pinCheck?: FirmwarePinCheck
  checkedAt: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Resolve a manifest-relative path, rejecting absolute paths and escapes. */
function safeRelative(root: string, value: string): string | undefined {
  if (value.trim() === '' || isAbsolute(value)) return undefined
  const full = resolve(root, value)
  const base = resolve(root)
  if (full !== base && !full.startsWith(`${base}${sep}`)) return undefined
  return full
}

function readPins(
  value: unknown,
  path: string,
  errors: FirmwareCheckError[],
): FirmwarePin[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    errors.push({
      code: 'FIRMWARE_MANIFEST_INVALID',
      message: 'manifest 的 pins 必须是数组。',
      path,
    })
    return undefined
  }
  const pins: FirmwarePin[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.pin !== 'string' ||
      item.pin.trim() === '' ||
      typeof item.net !== 'string' ||
      item.net.trim() === '' ||
      (item.function !== undefined && typeof item.function !== 'string')
    ) {
      errors.push({
        code: 'FIRMWARE_MANIFEST_INVALID',
        message: 'pins[] 条目需要非空 pin/net 与可选 function。',
        path,
      })
      continue
    }
    const pin = item.pin.trim()
    if (seen.has(pin)) {
      errors.push({
        code: 'FIRMWARE_PIN_DUPLICATE',
        message: `pins[] 中引脚 ${pin} 重复。`,
        path,
      })
      continue
    }
    seen.add(pin)
    const fn = typeof item.function === 'string' ? item.function.trim() : ''
    pins.push({
      pin,
      net: item.net.trim(),
      ...(fn === '' ? {} : { function: fn }),
    })
  }
  return pins
}

function readUsb(
  value: unknown,
  path: string,
  errors: FirmwareCheckError[],
): FirmwareUsb | undefined {
  if (value === undefined) return undefined
  if (
    !isRecord(value) ||
    (value.class !== 'cdc' && value.class !== 'hid') ||
    (value.productName !== undefined && typeof value.productName !== 'string')
  ) {
    errors.push({
      code: 'FIRMWARE_MANIFEST_INVALID',
      message: 'manifest 的 usb 需要 class=cdc|hid 与可选 productName。',
      path,
    })
    return undefined
  }
  const productName =
    typeof value.productName === 'string' && value.productName.trim() !== ''
      ? value.productName.trim()
      : undefined
  return {
    class: value.class,
    ...(productName === undefined ? {} : { productName }),
  }
}

function readI2cDevices(
  value: unknown,
  path: string,
  errors: FirmwareCheckError[],
): FirmwareI2cDevice[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    errors.push({
      code: 'FIRMWARE_MANIFEST_INVALID',
      message: 'manifest 的 i2cDevices 需要数组。',
      path,
    })
    return undefined
  }
  const devices: FirmwareI2cDevice[] = []
  const seen = new Set<number>()
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index]
    if (
      !isRecord(item) ||
      typeof item.blockId !== 'string' ||
      item.blockId.trim() === '' ||
      typeof item.kind !== 'string' ||
      item.kind.trim() === '' ||
      typeof item.address !== 'number' ||
      !Number.isInteger(item.address) ||
      item.address < 0x08 ||
      item.address > 0x77
    ) {
      errors.push({
        code: 'FIRMWARE_MANIFEST_INVALID',
        message: 'manifest 的 i2cDevices[] 需要 blockId/kind 字符串与 0x08–0x77 的整数 address。',
        path: `${path}#i2cDevices[${index}]`,
      })
      continue
    }
    if (seen.has(item.address)) {
      errors.push({
        code: 'FIRMWARE_MANIFEST_INVALID',
        message: `manifest 的 i2cDevices 中存在重复地址 0x${item.address.toString(16)}。`,
        path: `${path}#i2cDevices[${index}]`,
      })
      continue
    }
    seen.add(item.address)
    devices.push({
      blockId: item.blockId.trim(),
      kind: item.kind.trim(),
      address: item.address,
    })
  }
  return devices
}

function readManifest(
  root: string,
  errors: FirmwareCheckError[],
  evidence: FirmwareCheckEvidence[],
): FirmwareManifest | undefined {
  const path = join(root, 'hermod.firmware.json')
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    errors.push({
      code: 'FIRMWARE_MANIFEST_MISSING',
      message: '固件项目缺少 hermod.firmware.json。',
      path,
    })
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    errors.push({
      code: 'FIRMWARE_MANIFEST_INVALID',
      message: 'hermod.firmware.json 不是合法 JSON。',
      path,
    })
    return undefined
  }
  if (!isRecord(parsed)) {
    errors.push({
      code: 'FIRMWARE_MANIFEST_INVALID',
      message: 'hermod.firmware.json 必须是对象。',
      path,
    })
    return undefined
  }
  const language = typeof parsed.language === 'string' ? parsed.language.trim() : ''
  const target = typeof parsed.target === 'string' ? parsed.target.trim() : ''
  const entry = typeof parsed.entry === 'string' ? parsed.entry.trim() : ''
  if (language === '' || target === '' || entry === '') {
    errors.push({
      code: 'FIRMWARE_MANIFEST_INVALID',
      message: 'manifest 需要非空的 language、target 与 entry。',
      path,
    })
    return undefined
  }
  const sources = Array.isArray(parsed.sources)
    ? parsed.sources.filter((item): item is string => typeof item === 'string')
    : []
  const mcuRef =
    typeof parsed.mcuRef === 'string' && parsed.mcuRef.trim() !== ''
      ? parsed.mcuRef.trim()
      : undefined
  const pins = readPins(parsed.pins, path, errors)
  const usb = readUsb(parsed.usb, path, errors)
  const i2cDevices = readI2cDevices(parsed.i2cDevices, path, errors)
  evidence.push({
    kind: 'manifest',
    detail: `${language} · ${target} · entry ${entry}${
      pins === undefined ? '' : ` · ${pins.length} pin(s)`
    }${usb === undefined ? '' : ` · usb ${usb.class}`}${
      i2cDevices === undefined ? '' : ` · ${i2cDevices.length} i2c device(s)`
    }`,
  })
  return {
    language,
    target,
    entry,
    sources,
    ...(mcuRef === undefined ? {} : { mcuRef }),
    ...(pins === undefined ? {} : { pins }),
    ...(usb === undefined ? {} : { usb }),
    ...(i2cDevices === undefined ? {} : { i2cDevices }),
  }
}

/**
 * Compare the firmware manifest's optional pin contract with the schematic
 * pins Thor parsed for the declared MCU. Extra schematic pins are reported
 * as `unused`, not as errors: firmware may legitimately leave pins unclaimed.
 */
export function checkFirmwarePins(
  manifest: FirmwareManifest,
  pins: readonly FirmwarePinSource[],
): {
  errors: FirmwareCheckError[]
  evidence: FirmwareCheckEvidence[]
  pinCheck?: FirmwarePinCheck
} {
  const declared = manifest.pins ?? []
  if (declared.length === 0) return { errors: [], evidence: [] }
  const errors: FirmwareCheckError[] = []
  const evidence: FirmwareCheckEvidence[] = []
  const mcuRef = manifest.mcuRef?.trim() ?? ''
  if (mcuRef === '') {
    errors.push({
      code: 'FIRMWARE_MCU_MISSING',
      message: 'manifest 声明了 pins[]，但缺少 mcuRef（MCU 参考位号）。',
    })
    return { errors, evidence }
  }
  const mcuPins = pins.filter((pin) => pin.ref === mcuRef)
  if (mcuPins.length === 0) {
    errors.push({
      code: 'FIRMWARE_MCU_MISSING',
      message: `原理图中找不到元件 ${mcuRef} 的引脚。`,
    })
    return { errors, evidence }
  }
  const byPin = new Map(mcuPins.map((pin) => [pin.pin, pin]))
  let matched = 0
  let mismatched = 0
  let missing = 0
  for (const entry of declared) {
    const found = byPin.get(entry.pin)
    if (found === undefined) {
      missing += 1
      errors.push({
        code: 'FIRMWARE_PIN_MISSING',
        message: `${mcuRef}.${entry.pin} 不在原理图中。`,
      })
      continue
    }
    const actual = found.netName.trim()
    if (actual !== entry.net) {
      mismatched += 1
      errors.push({
        code: 'FIRMWARE_PIN_NET_MISMATCH',
        message: `${mcuRef}.${entry.pin} 期望网络 ${entry.net}，原理图为 ${
          actual === '' ? '(未连接)' : actual
        }。`,
      })
      continue
    }
    matched += 1
  }
  const declaredNames = new Set(declared.map((entry) => entry.pin))
  const unused = mcuPins.filter((pin) => !declaredNames.has(pin.pin)).length
  const pinCheck: FirmwarePinCheck = {
    mcuRef,
    declared: declared.length,
    matched,
    mismatched,
    missing,
    unused,
  }
  evidence.push({
    kind: 'pin',
    detail: `${mcuRef}: ${matched}/${declared.length} 引脚匹配；${mismatched} 网络不一致，${missing} 缺失，${unused} 个原理图引脚未声明。`,
  })
  return { errors, evidence, pinCheck }
}

/** Merge a schematic pin check into an existing firmware report. */
export function applyFirmwarePinCheck(
  report: FirmwareCheckReport,
  pins: readonly FirmwarePinSource[],
): FirmwareCheckReport {
  if (report.manifest === undefined) return report
  const result = checkFirmwarePins(report.manifest, pins)
  if (result.errors.length === 0 && result.evidence.length === 0) return report
  const errors = [...report.errors, ...result.errors]
  return {
    ...report,
    passed: errors.length === 0,
    errors,
    evidence: [...report.evidence, ...result.evidence],
    ...(result.pinCheck === undefined ? {} : { pinCheck: result.pinCheck }),
  }
}

/** Read back a persisted check report, ignoring malformed contract values. */
export function readFirmwareCheck(value: unknown): FirmwareCheckReport | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.passed !== 'boolean' ||
    typeof value.library_version !== 'string' ||
    typeof value.checkedAt !== 'string' ||
    !Array.isArray(value.errors) ||
    !Array.isArray(value.evidence)
  ) {
    return undefined
  }
  const errors: FirmwareCheckError[] = []
  for (const entry of value.errors) {
    if (!isRecord(entry) || typeof entry.code !== 'string' || typeof entry.message !== 'string') {
      return undefined
    }
    errors.push({
      code: entry.code,
      message: entry.message,
      ...(typeof entry.path === 'string' ? { path: entry.path } : {}),
    })
  }
  const evidence: FirmwareCheckEvidence[] = []
  for (const entry of value.evidence) {
    if (
      !isRecord(entry) ||
      typeof entry.kind !== 'string' ||
      typeof entry.detail !== 'string'
    ) {
      return undefined
    }
    evidence.push({
      kind: entry.kind as FirmwareCheckEvidence['kind'],
      detail: entry.detail,
    })
  }
  let manifest: FirmwareManifest | undefined
  if (isRecord(value.manifest)) {
    const { language, target, entry } = value.manifest
    if (
      typeof language === 'string' &&
      typeof target === 'string' &&
      typeof entry === 'string'
    ) {
      const ignored: FirmwareCheckError[] = []
      const mcuRef =
        typeof value.manifest.mcuRef === 'string' &&
        value.manifest.mcuRef.trim() !== ''
          ? value.manifest.mcuRef.trim()
          : undefined
      const pins = readPins(
        value.manifest.pins,
        'firmwareCheck.manifest',
        ignored,
      )
      manifest = {
        language,
        target,
        entry,
        sources: Array.isArray(value.manifest.sources)
          ? value.manifest.sources.filter(
              (item): item is string => typeof item === 'string',
            )
          : [],
        ...(mcuRef === undefined ? {} : { mcuRef }),
        ...(pins === undefined ? {} : { pins }),
      }
    }
  }
  let pinCheck: FirmwarePinCheck | undefined
  if (isRecord(value.pinCheck)) {
    const record = value.pinCheck
    if (
      typeof record.mcuRef === 'string' &&
      typeof record.declared === 'number' &&
      typeof record.matched === 'number' &&
      typeof record.mismatched === 'number' &&
      typeof record.missing === 'number' &&
      typeof record.unused === 'number'
    ) {
      pinCheck = {
        mcuRef: record.mcuRef,
        declared: record.declared,
        matched: record.matched,
        mismatched: record.mismatched,
        missing: record.missing,
        unused: record.unused,
      }
    }
  }
  return {
    passed: value.passed,
    library_version: value.library_version,
    errors,
    evidence,
    ...(manifest === undefined ? {} : { manifest }),
    ...(pinCheck === undefined ? {} : { pinCheck }),
    checkedAt: value.checkedAt,
  }
}

/** Check one firmware project directory without executing any build tool. */
export function checkFirmwareProject(root: string, checkedAt: string): FirmwareCheckReport {
  const errors: FirmwareCheckError[] = []
  const evidence: FirmwareCheckEvidence[] = []
  let manifest: FirmwareManifest | undefined

  let stat: ReturnType<typeof statSync> | undefined
  try {
    stat = statSync(root)
  } catch {
    stat = undefined
  }
  if (stat === undefined || !stat.isDirectory()) {
    return {
      passed: false,
      library_version: FIRMWARE_LIBRARY_VERSION,
      errors: [
        {
          code: 'FIRMWARE_PATH_MISSING',
          message: `固件项目路径不存在或不是目录：${root}`,
          path: root,
        },
      ],
      evidence,
      checkedAt,
    }
  }
  evidence.push({ kind: 'config', detail: `project ${root}` })

  manifest = readManifest(root, errors, evidence)
  if (manifest !== undefined) {
    const entryPath = safeRelative(root, manifest.entry)
    if (entryPath === undefined) {
      errors.push({
        code: 'FIRMWARE_UNSAFE_PATH',
        message: `入口文件必须是项目内的相对路径：${manifest.entry}`,
        path: manifest.entry,
      })
    } else {
      try {
        if (!statSync(entryPath).isFile()) throw new Error('not a file')
        evidence.push({ kind: 'entry', detail: manifest.entry })
      } catch {
        errors.push({
          code: 'FIRMWARE_ENTRY_MISSING',
          message: `入口文件不存在：${manifest.entry}`,
          path: entryPath,
        })
      }
    }
    const sources = manifest.sources.length === 0 ? [manifest.entry] : manifest.sources
    for (const source of sources) {
      const sourcePath = safeRelative(root, source)
      if (sourcePath === undefined) {
        errors.push({
          code: 'FIRMWARE_UNSAFE_PATH',
          message: `源文件必须是项目内的相对路径：${source}`,
          path: source,
        })
        continue
      }
      try {
        if (!statSync(sourcePath).isFile()) throw new Error('not a file')
        evidence.push({ kind: 'source', detail: source })
      } catch {
        errors.push({
          code: 'FIRMWARE_SOURCE_MISSING',
          message: `源文件不存在：${source}`,
          path: sourcePath,
        })
      }
    }
  }

  return {
    passed: errors.length === 0,
    library_version: FIRMWARE_LIBRARY_VERSION,
    errors,
    evidence,
    ...(manifest === undefined ? {} : { manifest }),
    checkedAt,
  }
}

/** One PlatformIO build result captured on the canvas. */
export interface FirmwareBuildResult {
  passed: boolean
  tool: string
  library_version: string
  errors: { code: string; message: string }[]
  evidence: { kind: string; detail: string }[]
  details: Record<string, JsonValue>
  completedAt: string
}

/** Read back a persisted build result, ignoring malformed contract values. */
export function readFirmwareBuildResult(
  value: unknown,
): FirmwareBuildResult | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.passed !== 'boolean' ||
    typeof value.tool !== 'string' ||
    typeof value.library_version !== 'string' ||
    typeof value.completedAt !== 'string' ||
    !Array.isArray(value.errors) ||
    !Array.isArray(value.evidence)
  ) {
    return undefined
  }
  const errors: FirmwareBuildResult['errors'] = []
  for (const entry of value.errors) {
    if (!isRecord(entry) || typeof entry.code !== 'string' || typeof entry.message !== 'string') {
      return undefined
    }
    errors.push({ code: entry.code, message: entry.message })
  }
  const evidence: FirmwareBuildResult['evidence'] = []
  for (const entry of value.evidence) {
    if (
      !isRecord(entry) ||
      typeof entry.kind !== 'string' ||
      typeof entry.detail !== 'string'
    ) {
      return undefined
    }
    evidence.push({ kind: entry.kind, detail: entry.detail })
  }
  const details = isRecord(value.details)
    ? (value.details as Record<string, JsonValue>)
    : {}
  return {
    passed: value.passed,
    tool: value.tool,
    library_version: value.library_version,
    errors,
    evidence,
    details,
    completedAt: value.completedAt,
  }
}

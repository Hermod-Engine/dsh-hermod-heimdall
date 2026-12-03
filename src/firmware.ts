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

export const FIRMWARE_LIBRARY_VERSION = 'hermod-firmware-check@0.1.0'

export interface FirmwareCheckError {
  code: string
  message: string
  path?: string
}

export interface FirmwareCheckEvidence {
  kind: 'manifest' | 'entry' | 'source' | 'config'
  detail: string
}

export interface FirmwareManifest {
  language: string
  target: string
  entry: string
  sources: string[]
}

export interface FirmwareCheckReport {
  passed: boolean
  library_version: string
  errors: FirmwareCheckError[]
  evidence: FirmwareCheckEvidence[]
  manifest?: FirmwareManifest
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
  evidence.push({
    kind: 'manifest',
    detail: `${language} · ${target} · entry ${entry}`,
  })
  return { language, target, entry, sources }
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
      manifest = {
        language,
        target,
        entry,
        sources: Array.isArray(value.manifest.sources)
          ? value.manifest.sources.filter(
              (item): item is string => typeof item === 'string',
            )
          : [],
      }
    }
  }
  return {
    passed: value.passed,
    library_version: value.library_version,
    errors,
    evidence,
    ...(manifest === undefined ? {} : { manifest }),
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

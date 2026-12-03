/**
 * Drawing-generation contract for the canvas workflow.
 *
 * Pure functions only: resolve which contract field feeds each drawing, pick
 * the executor, normalize its evidence envelope, and build the contract patch
 * written back after a successful export. Heimdall's canvas service wires
 * these to Thor/Magni; no source imports cross plugin boundaries.
 */

import type { JsonValue } from './canvas.js'

export const DRAWING_ARTIFACTS = [
  'schematic',
  'pcb',
  'bom',
  'step',
  'mechanical-drawing',
] as const
export type DrawingArtifact = (typeof DRAWING_ARTIFACTS)[number]

export const DRAWING_ARTIFACT_LABELS: Record<DrawingArtifact, string> = {
  schematic: '原理图',
  pcb: 'PCB 图纸',
  bom: 'BOM 清单',
  step: 'STEP 装配模型',
  'mechanical-drawing': '机械图纸',
}

export const DRAWING_ARTIFACT_EXECUTORS: Record<DrawingArtifact, 'thor' | 'magni'> = {
  schematic: 'thor',
  pcb: 'thor',
  bom: 'thor',
  step: 'thor',
  'mechanical-drawing': 'magni',
}

/** Artifacts whose preview is an inline SVG drawing. */
export const DRAWING_SVG_ARTIFACTS: readonly DrawingArtifact[] = [
  'schematic',
  'pcb',
  'mechanical-drawing',
]

export const MAX_DRAWING_SVG_BYTES = 2 * 1024 * 1024

export function isDrawingArtifact(value: unknown): value is DrawingArtifact {
  return typeof value === 'string' && (DRAWING_ARTIFACTS as readonly string[]).includes(value)
}

export interface DrawingSource {
  artifact: DrawingArtifact
  executor: 'thor' | 'magni'
  /** Contract field the source came from, for structured error messages. */
  field: string
  /** Electrical exports take a KiCad project path. */
  projectPath?: string
  /** Mechanical exports take one STEP path or an assembly. */
  stepPath?: string
  parts?: { id: string; stepPath: string }[]
}

export type DrawingSourceResolution =
  | { ok: true; source: DrawingSource }
  | { ok: false; field: string; message: string }

function readPath(contract: Record<string, JsonValue>, field: string): string | undefined {
  const value = contract[field]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function readParts(
  contract: Record<string, JsonValue>,
): { id: string; stepPath: string }[] | undefined {
  const raw = contract.parts
  if (!Array.isArray(raw)) return undefined
  const parts = raw.flatMap((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
    const entry = item as Record<string, unknown>
    if (typeof entry.id !== 'string' || typeof entry.stepPath !== 'string') return []
    if (entry.id.trim().length === 0 || entry.stepPath.trim().length === 0) return []
    return [{ id: entry.id, stepPath: entry.stepPath }]
  })
  return parts.length > 0 ? parts : undefined
}

function missingSource(
  artifact: DrawingArtifact,
  field: string,
  hint: string,
): DrawingSourceResolution {
  return {
    ok: false,
    field,
    message: `Contract field "${field}" is empty; ${hint} before generating the ${DRAWING_ARTIFACT_LABELS[artifact]} (${artifact}).`,
  }
}

/**
 * Resolve the source path for one artifact. Deterministic: only contract
 * fields are consulted, never titles or evidence prose.
 */
export function resolveDrawingSource(
  contract: Record<string, JsonValue>,
  artifact: DrawingArtifact,
): DrawingSourceResolution {
  switch (artifact) {
    case 'schematic': {
      const projectPath = readPath(contract, 'schematicPath')
      if (projectPath === undefined) {
        return missingSource(artifact, 'schematicPath', 'set the KiCad schematic project')
      }
      return { ok: true, source: { artifact, executor: 'thor', field: 'schematicPath', projectPath } }
    }
    case 'pcb':
    case 'step': {
      const projectPath = readPath(contract, 'boardPath')
      if (projectPath === undefined) {
        return missingSource(artifact, 'boardPath', 'set the KiCad PCB board')
      }
      return { ok: true, source: { artifact, executor: 'thor', field: 'boardPath', projectPath } }
    }
    case 'bom': {
      const projectPath = readPath(contract, 'schematicPath')
      if (projectPath === undefined) {
        return missingSource(artifact, 'schematicPath', 'set the KiCad schematic project')
      }
      return { ok: true, source: { artifact, executor: 'thor', field: 'schematicPath', projectPath } }
    }
    case 'mechanical-drawing': {
      const stepPath = readPath(contract, 'stepPath')
      if (stepPath !== undefined) {
        return {
          ok: true,
          source: { artifact, executor: 'magni', field: 'stepPath', stepPath },
        }
      }
      const parts = readParts(contract)
      if (parts !== undefined) {
        return {
          ok: true,
          source: { artifact, executor: 'magni', field: 'parts', parts },
        }
      }
      return missingSource(
        artifact,
        'stepPath',
        'export the STEP assembly or fill "stepPath"/"parts"',
      )
    }
  }
}

/** Output path reported by a Thor/Magni export payload. */
export function drawingResultPath(
  artifact: DrawingArtifact,
  details: Record<string, JsonValue>,
): string | undefined {
  const keys =
    artifact === 'bom' || artifact === 'step'
      ? ['resolvedOutputPath', 'path', 'svgPath', 'stepPath']
      : ['svgPath', 'resolvedOutputPath', 'path']
  for (const key of keys) {
    const value = details[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return undefined
}

export interface DrawingExecution {
  passed: boolean
  tool: string
  libraryVersion: string
  errors: { code: string; message: string }[]
  evidence: { kind: string; detail: string }[]
  details: Record<string, JsonValue>
}

/** Validate a Thor/Magni payload without importing its source types. */
export function normalizeDrawingResult(raw: unknown): DrawingExecution {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('Drawing executor returned a non-object result.')
  }
  const value = raw as Record<string, unknown>
  if (
    typeof value.passed !== 'boolean' ||
    typeof value.tool !== 'string' ||
    typeof value.library_version !== 'string' ||
    !Array.isArray(value.errors) ||
    !Array.isArray(value.evidence)
  ) {
    throw new TypeError('Drawing executor returned an invalid evidence envelope.')
  }
  const errors = value.errors.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new TypeError('Drawing executor returned an invalid error entry.')
    }
    const error = entry as Record<string, unknown>
    if (typeof error.code !== 'string' || typeof error.message !== 'string') {
      throw new TypeError('Drawing executor returned an invalid error entry.')
    }
    return { code: error.code, message: error.message }
  })
  const evidence = value.evidence.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new TypeError('Drawing executor returned an invalid evidence entry.')
    }
    const item = entry as Record<string, unknown>
    if (typeof item.kind !== 'string' || typeof item.detail !== 'string') {
      throw new TypeError('Drawing executor returned an invalid evidence entry.')
    }
    return { kind: item.kind, detail: item.detail }
  })
  const details =
    typeof value.details === 'object' && value.details !== null && !Array.isArray(value.details)
      ? (value.details as Record<string, JsonValue>)
      : {}
  return {
    passed: value.passed,
    tool: value.tool,
    libraryVersion: value.library_version,
    errors,
    evidence,
    details,
  }
}

export interface DrawingRecord {
  path: string
  at: string
  tool: string
  passed: boolean
  bytes?: number
  format?: string
}

function recordValue(record: DrawingRecord): Record<string, JsonValue> {
  const value: Record<string, JsonValue> = {
    path: record.path,
    at: record.at,
    tool: record.tool,
    passed: record.passed,
  }
  if (record.bytes !== undefined) value.bytes = record.bytes
  if (record.format !== undefined) value.format = record.format
  return value
}

/** Build the persisted `contract.drawings[artifact]` record from evidence. */
export function drawingRecord(
  artifact: DrawingArtifact,
  execution: DrawingExecution,
  at: string,
): DrawingRecord {
  const path = drawingResultPath(artifact, execution.details)
  if (path === undefined) {
    throw new TypeError(
      `${execution.tool} did not report an output path for the ${artifact} drawing.`,
    )
  }
  const bytes = execution.details.bytes
  const format = execution.details.format
  return {
    path,
    at,
    tool: execution.tool,
    passed: true,
    ...(typeof bytes === 'number' && Number.isFinite(bytes) ? { bytes } : {}),
    ...(typeof format === 'string' && format.length > 0 ? { format } : {}),
  }
}

/**
 * Contract patch for a successful generation. `step` also writes `stepPath`
 * back because the mechanical gate requires it; other artifacts only update
 * the machine-managed `drawings` index.
 */
export function drawingContractPatch(
  artifact: DrawingArtifact,
  record: DrawingRecord,
): Record<string, JsonValue> {
  const patch: Record<string, JsonValue> = {
    drawings: { [artifact]: recordValue(record) },
  }
  if (artifact === 'step') patch.stepPath = record.path
  return patch
}

/** Read one generated drawing record back from the contract. */
export function drawingFromContract(
  contract: Record<string, JsonValue>,
  artifact: DrawingArtifact,
): DrawingRecord | undefined {
  const drawings = contract.drawings
  if (typeof drawings !== 'object' || drawings === null || Array.isArray(drawings)) {
    return undefined
  }
  const raw = (drawings as Record<string, unknown>)[artifact]
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (
    typeof value.path !== 'string' ||
    typeof value.at !== 'string' ||
    typeof value.tool !== 'string' ||
    typeof value.passed !== 'boolean'
  ) {
    return undefined
  }
  return {
    path: value.path,
    at: value.at,
    tool: value.tool,
    passed: value.passed,
    ...(typeof value.bytes === 'number' ? { bytes: value.bytes } : {}),
    ...(typeof value.format === 'string' ? { format: value.format } : {}),
  }
}

/**
 * Structural contracts for executor evidence used by the stage gate.
 *
 * Heimdall never imports Thor/Magni source; it resolves their Cordis services
 * by key and only relies on this JSON shape.
 */

import type { JsonValue } from './canvas.js'

export const ELECTRICAL_SERVICE = 'hermodElectrical'
export const MECHANICAL_SERVICE = 'hermodMechanical'
export const FIRMWARE_SERVICE = 'hermodFirmware'

export const EVIDENCE_EXECUTORS = ['thor', 'magni', 'brokkr'] as const
export type EvidenceExecutor = (typeof EVIDENCE_EXECUTORS)[number]

export const EVIDENCE_CHECKS = [
  'erc',
  'drc',
  'geometry',
  'fea',
  'thermal',
  'tolerance',
  'dc',
  'firmware',
] as const
export type EvidenceCheckKind = (typeof EVIDENCE_CHECKS)[number]

export const EVIDENCE_LEVELS = ['Critical', 'Warning'] as const
export type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number]

export interface StageEvidenceRule {
  executor: EvidenceExecutor
  check: EvidenceCheckKind
  /** Contract field holding the schematic, board, or STEP path. */
  pathField?: string
  /** Contract field holding a structured FEA/thermal request object. */
  inputField?: string
  /** A required failure blocks the stage; optional failures are advisory. */
  required: boolean
  /** Treat the check as required when its path/input is present (absent = skip). */
  requiredWhenPresent?: boolean
  /** Hotspot level created when the check fails. */
  level: EvidenceLevel
}

export interface ExecutorError {
  code: string
  message: string
  refDes?: string
}

export interface ExecutorEvidenceItem {
  kind: string
  detail: string
}

/** Normalized evidence returned by Thor/Magni services. */
export interface ExecutorCheckResult {
  executor: EvidenceExecutor
  check: EvidenceCheckKind
  tool: string
  passed: boolean
  library_version: string
  errors: ExecutorError[]
  evidence: ExecutorEvidenceItem[]
  details: Record<string, JsonValue>
}

export interface EvidenceRequest {
  /** Resolved path from the rule's `pathField`; empty for structured checks. */
  path: string
  /** Structured request from the rule's `inputField` (FEA/thermal). */
  input?: Record<string, JsonValue>
  /** Enclosure description from the contract, for geometry checks. */
  enclosure?: unknown
  /** Multi-part assembly from the contract `parts` array, when present. */
  parts?: { id: string; stepPath: string }[]
  /** Full contract, for checks that cross-reference other fields (firmware pins). */
  contract?: Record<string, JsonValue>
}

export type RunEvidence = (
  rule: StageEvidenceRule,
  request: EvidenceRequest,
  signal?: AbortSignal,
) => Promise<ExecutorCheckResult>

/** Validate an executor service payload without importing its source types. */
export function normalizeExecutorResult(
  rule: StageEvidenceRule,
  raw: unknown,
): ExecutorCheckResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError(`${rule.executor}.${rule.check} returned a non-object result.`)
  }
  const value = raw as Record<string, unknown>
  if (
    typeof value.passed !== 'boolean' ||
    typeof value.tool !== 'string' ||
    typeof value.library_version !== 'string' ||
    !Array.isArray(value.errors) ||
    !Array.isArray(value.evidence)
  ) {
    throw new TypeError(`${rule.executor}.${rule.check} returned an invalid evidence envelope.`)
  }

  const errors = value.errors.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new TypeError(`${rule.executor}.${rule.check} returned an invalid error entry.`)
    }
    const error = entry as Record<string, unknown>
    if (typeof error.code !== 'string' || typeof error.message !== 'string') {
      throw new TypeError(`${rule.executor}.${rule.check} returned an invalid error entry.`)
    }
    return {
      code: error.code,
      message: error.message,
      ...(typeof error.refDes === 'string' ? { refDes: error.refDes } : {}),
    }
  })

  const evidence = value.evidence.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new TypeError(`${rule.executor}.${rule.check} returned an invalid evidence entry.`)
    }
    const item = entry as Record<string, unknown>
    if (typeof item.kind !== 'string' || typeof item.detail !== 'string') {
      throw new TypeError(`${rule.executor}.${rule.check} returned an invalid evidence entry.`)
    }
    return { kind: item.kind, detail: item.detail }
  })

  const details =
    typeof value.details === 'object' && value.details !== null && !Array.isArray(value.details)
      ? (value.details as Record<string, JsonValue>)
      : {}

  return {
    executor: rule.executor,
    check: rule.check,
    tool: value.tool,
    passed: value.passed,
    library_version: value.library_version,
    errors,
    evidence,
    details,
  }
}

export interface ElectricalServiceLike {
  runErc(request: { projectPath: string }, signal: AbortSignal): Promise<unknown>
  runDrc(request: { projectPath: string }, signal: AbortSignal): Promise<unknown>
  /** Optional: compile a design spec into a real KiCad schematic and run ERC. */
  generateSchematic?(
    request: {
      spec: Record<string, unknown>
      outputPath?: string
      outputDir?: string
      validate?: boolean
      kicadCliPath?: string
    },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: materialize the design spec as a PCB and run DRC. */
  generateBoard?(
    request: {
      spec: Record<string, unknown>
      outputPath?: string
      outputDir?: string
      validate?: boolean
      kicadCliPath?: string
    },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: export a schematic SVG and parsed netlist for the canvas viewer. */
  exportSchematic?(
    request: { projectPath: string; outputDir?: string },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: export a PCB layer SVG for the drawing workspace. */
  exportPcb?(
    request: { projectPath: string; outputPath?: string; layers?: string },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: export a BOM CSV for the drawing workspace. */
  exportBom?(
    request: { projectPath: string; outputPath?: string },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: export the board to STEP; Heimdall writes the path back. */
  exportStep?(
    request: { projectPath: string; outputPath?: string },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: export Gerber/drill/position files for the manufacturing package. */
  exportManufacturing?(
    request: { projectPath: string; outputDir?: string; layers?: string },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: closed-form lumped DC rail analysis. */
  dcAnalysis?(
    request: unknown,
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: run the deterministic DFM preflight (panelization, impedance). */
  checkDfm?(
    request: { projectPath: string; panel?: unknown; impedance?: unknown },
    signal: AbortSignal,
  ): Promise<unknown>
}

export interface FirmwareServiceLike {
  /** Optional: generate a deterministic PlatformIO project from a design spec. */
  generateFirmware?(
    request: {
      outputDir: string
      firmware: {
        language: string
        target: string
        entry: string
        mcuRef?: string
        pins?: { pin: string; net: string; function?: string }[]
      }
      environment?: string
    },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: build a PlatformIO project and return a Brokkr evidence envelope. */
  buildFirmware?(
    request: {
      projectDir: string
      environment?: string
      clean?: boolean
      timeoutSeconds?: number
      pioPath?: string
    },
    signal: AbortSignal,
  ): Promise<unknown>
}

export interface MechanicalServiceLike {
  geometryCheck(
    request: { parts: unknown[]; enclosure?: unknown },
    signal: AbortSignal,
  ): Promise<unknown>
  feaCheck(input: unknown, signal: AbortSignal): Promise<unknown>
  thermalCheck(input: unknown, signal: AbortSignal): Promise<unknown>
  /** Optional: closed-form worst-case/RSS tolerance stack-up. */
  toleranceCheck?(input: unknown, signal: AbortSignal): Promise<unknown>
  /** Optional: tessellate one STEP shape or an assembly for the canvas viewer. */
  exportMesh?(
    request: {
      stepPath?: string
      parts?: { id: string; stepPath: string }[]
      tolerance?: number
      maxTriangles?: number
    },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: build a CadQuery enclosure shell around a board STEP. */
  generateEnclosure?(
    request: {
      envelope: { min: number[]; max: number[] }
      boardStepPath: string
      outputPath?: string
      wallThicknessMm?: number
      clearanceMm?: number
      floorThicknessMm?: number
      supportDiameterMm?: number
      supportHeightMm?: number
      supportInsetMm?: number
      connectors?: {
        id: string
        kind?: string
        edge: 'left' | 'right' | 'front' | 'back'
        positionMm: number
        widthMm: number
        heightMm: number
      }[]
      openingMarginMm?: number
    },
    signal: AbortSignal,
  ): Promise<unknown>
  /** Optional: project a STEP model to a hidden-line SVG mechanical drawing. */
  exportDrawing?(
    request: {
      stepPath?: string
      parts?: { id: string; stepPath: string }[]
      view?: 'iso' | 'front' | 'top' | 'side'
      outputPath?: string
    },
    signal: AbortSignal,
  ): Promise<unknown>
}

/**
 * Manufacturing-package contract for the canvas workflow.
 *
 * Pure functions only: normalize Thor's `thor_export_manufacturing` evidence,
 * build the persisted `contract.manufacturing` record, and evaluate package
 * readiness deterministically. Node-side file probing is injected so tests can
 * run without a real KiCad install.
 */

import type { JsonValue } from './canvas.js'

export const MANUFACTURING_LIBRARY_VERSION = 'hermod-manufacturing@0.1.0'

export interface ManufacturingFile {
  name: string
  path: string
  bytes: number
}

export interface ManufacturingPosition {
  path: string
  bytes: number
  rowCount: number
  sideCounts: { top: number; bottom: number }
}

export interface ManufacturingFiles {
  gerber: {
    directory: string
    files: ManufacturingFile[]
    fileCount: number
    bytes: number
    edgeCuts: boolean
  }
  drill: {
    directory: string
    files: ManufacturingFile[]
    fileCount: number
    bytes: number
  }
  position: ManufacturingPosition
}

export interface ManufacturingIssue {
  code: string
  message: string
}

export interface ManufacturingCheckReport {
  passed: boolean
  checkedAt: string
  libraryVersion: string
  errors: ManufacturingIssue[]
  warnings: ManufacturingIssue[]
  totals: {
    gerber: number
    drill: number
    positionRows: number
    bytes: number
  }
}

export interface ManufacturingDfmCheck {
  code: string
  passed: boolean
  detail: string
}

export interface ManufacturingDfmBoard {
  segments: number
  closedPrimitives: number
  closed: boolean
  widthMm: number
  heightMm: number
  bboxAreaMm2: number
  origin?: [number, number]
}

export interface ManufacturingDfmPanel {
  checked: boolean
  reason?: string
  widthMm?: number
  heightMm?: number
  gapMm?: number
  edgeRailMm?: number
  usableWidthMm?: number
  usableHeightMm?: number
  columns?: number
  rows?: number
  count?: number
  utilization?: number
}

export interface ManufacturingDfmImpedanceRule {
  name?: string
  net?: string
  traceWidthMm: number
  targetOhm: number
  toleranceOhm: number
  computedOhm: number
  passed: boolean
}

export interface ManufacturingDfmImpedance {
  checked: boolean
  reason?: string
  stackup?: {
    dielectricHeightMm: number
    traceThicknessMm: number
    dielectricConstant: number
  }
  rules?: ManufacturingDfmImpedanceRule[]
}

export interface ManufacturingDfmReport {
  passed: boolean
  checkedAt: string
  tool: string
  libraryVersion: string
  board?: ManufacturingDfmBoard
  panel?: ManufacturingDfmPanel
  impedance?: ManufacturingDfmImpedance
  checks: ManufacturingDfmCheck[]
  errors: ManufacturingIssue[]
  warnings: ManufacturingIssue[]
}

export interface ManufacturingHandoffFile {
  name: string
  path: string
  bytes: number
  sha256: string
}

export interface ManufacturingHandoff {
  generatedAt: string
  packageGeneratedAt: string
  boardPath: string
  quantity: number
  transport: 'local'
  checksumAlgorithm: 'sha256'
  files: ManufacturingHandoffFile[]
  totals: { files: number; bytes: number }
  panel?: Record<string, JsonValue>
  impedance?: Record<string, JsonValue>
  note: string
}

export interface ManufacturingRecord {
  generatedAt: string
  boardPath: string
  tool: string
  libraryVersion: string
  files: ManufacturingFiles
  totalBytes: number
  check?: ManufacturingCheckReport
  dfm?: ManufacturingDfmReport
}

export interface ManufacturingExecution {
  passed: boolean
  tool: string
  libraryVersion: string
  errors: { code: string; message: string }[]
  evidence: { kind: string; detail: string }[]
  details: Record<string, JsonValue>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readFiles(value: unknown): ManufacturingFile[] | undefined {
  if (!Array.isArray(value)) return undefined
  const files: ManufacturingFile[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (record === undefined) return undefined
    if (
      typeof record.name !== 'string' ||
      typeof record.path !== 'string' ||
      typeof record.bytes !== 'number' ||
      !Number.isFinite(record.bytes)
    ) {
      return undefined
    }
    files.push({ name: record.name, path: record.path, bytes: record.bytes })
  }
  return files
}

/** Validate a Thor evidence envelope without importing its source types. */
export function normalizeManufacturingResult(raw: unknown): ManufacturingExecution {
  const value = asRecord(raw)
  if (value === undefined) {
    throw new TypeError('Manufacturing executor returned a non-object result.')
  }
  if (
    typeof value.passed !== 'boolean' ||
    typeof value.tool !== 'string' ||
    typeof value.library_version !== 'string' ||
    !Array.isArray(value.errors) ||
    !Array.isArray(value.evidence)
  ) {
    throw new TypeError('Manufacturing executor returned an invalid evidence envelope.')
  }
  const errors = value.errors.map((entry) => {
    const record = asRecord(entry)
    if (
      record === undefined ||
      typeof record.code !== 'string' ||
      typeof record.message !== 'string'
    ) {
      throw new TypeError('Manufacturing executor returned an invalid error entry.')
    }
    return { code: record.code, message: record.message }
  })
  const evidence = value.evidence.map((entry) => {
    const record = asRecord(entry)
    if (
      record === undefined ||
      typeof record.kind !== 'string' ||
      typeof record.detail !== 'string'
    ) {
      throw new TypeError('Manufacturing executor returned an invalid evidence entry.')
    }
    return { kind: record.kind, detail: record.detail }
  })
  return {
    passed: value.passed,
    tool: value.tool,
    libraryVersion: value.library_version,
    errors,
    evidence,
    details: (asRecord(value.details) ?? {}) as Record<string, JsonValue>,
  }
}

function readManufacturingFiles(details: Record<string, JsonValue>): ManufacturingFiles {
  const gerber = asRecord(details.gerber)
  const drill = asRecord(details.drill)
  const position = asRecord(details.position)
  if (gerber === undefined || drill === undefined || position === undefined) {
    throw new TypeError('Manufacturing executor did not report gerber, drill and position groups.')
  }
  const gerberFiles = readFiles(gerber.files)
  const drillFiles = readFiles(drill.files)
  if (gerberFiles === undefined || drillFiles === undefined) {
    throw new TypeError('Manufacturing executor returned an invalid file list.')
  }
  if (
    typeof gerber.directory !== 'string' ||
    typeof gerber.edgeCuts !== 'boolean' ||
    typeof drill.directory !== 'string' ||
    typeof position.path !== 'string'
  ) {
    throw new TypeError('Manufacturing executor returned an invalid group shape.')
  }
  const sideCounts = asRecord(position.sideCounts)
  if (
    sideCounts === undefined ||
    typeof sideCounts.top !== 'number' ||
    typeof sideCounts.bottom !== 'number' ||
    typeof position.bytes !== 'number' ||
    typeof position.rowCount !== 'number'
  ) {
    throw new TypeError('Manufacturing executor returned an invalid position summary.')
  }
  return {
    gerber: {
      directory: gerber.directory,
      files: gerberFiles,
      fileCount: gerberFiles.length,
      bytes: gerberFiles.reduce((sum, file) => sum + file.bytes, 0),
      edgeCuts: gerber.edgeCuts,
    },
    drill: {
      directory: drill.directory,
      files: drillFiles,
      fileCount: drillFiles.length,
      bytes: drillFiles.reduce((sum, file) => sum + file.bytes, 0),
    },
    position: {
      path: position.path,
      bytes: position.bytes,
      rowCount: position.rowCount,
      sideCounts: { top: sideCounts.top, bottom: sideCounts.bottom },
    },
  }
}

/** Build the persisted record from a successful Thor export. */
export function manufacturingRecord(
  execution: ManufacturingExecution,
  boardPath: string,
  at: string,
): ManufacturingRecord {
  if (!execution.passed) {
    throw new TypeError('Cannot build a manufacturing record from a failed export.')
  }
  const files = readManufacturingFiles(execution.details)
  const totalBytes =
    files.gerber.bytes + files.drill.bytes + files.position.bytes
  return {
    generatedAt: at,
    boardPath,
    tool: execution.tool,
    libraryVersion: execution.libraryVersion,
    files,
    totalBytes,
  }
}

function readIssueList(value: unknown): ManufacturingIssue[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const issues: ManufacturingIssue[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (record === undefined || typeof record.code !== 'string' || typeof record.message !== 'string') {
      return undefined
    }
    issues.push({ code: record.code, message: record.message })
  }
  return issues
}

function readDfmCheckList(value: unknown): ManufacturingDfmCheck[] | undefined {
  if (!Array.isArray(value)) return undefined
  const checks: ManufacturingDfmCheck[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (
      record === undefined ||
      typeof record.code !== 'string' ||
      typeof record.passed !== 'boolean' ||
      typeof record.detail !== 'string'
    ) {
      return undefined
    }
    checks.push({ code: record.code, passed: record.passed, detail: record.detail })
  }
  return checks
}

function readDfmBoard(value: unknown): ManufacturingDfmBoard | undefined | null {
  if (value === undefined) return undefined
  const record = asRecord(value)
  if (
    record === undefined ||
    typeof record.segments !== 'number' ||
    typeof record.closedPrimitives !== 'number' ||
    typeof record.closed !== 'boolean' ||
    typeof record.widthMm !== 'number' ||
    typeof record.heightMm !== 'number' ||
    typeof record.bboxAreaMm2 !== 'number'
  ) {
    return null
  }
  const origin = Array.isArray(record.origin) && record.origin.length === 2 &&
    typeof record.origin[0] === 'number' && typeof record.origin[1] === 'number'
    ? ([record.origin[0], record.origin[1]] as [number, number])
    : undefined
  return {
    segments: record.segments,
    closedPrimitives: record.closedPrimitives,
    closed: record.closed,
    widthMm: record.widthMm,
    heightMm: record.heightMm,
    bboxAreaMm2: record.bboxAreaMm2,
    ...(origin === undefined ? {} : { origin }),
  }
}

function readDfmPanel(value: unknown): ManufacturingDfmPanel | undefined | null {
  if (value === undefined) return undefined
  const record = asRecord(value)
  if (record === undefined || typeof record.checked !== 'boolean') return null
  const numeric = (key: string): number | undefined => {
    const candidate = record[key]
    return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined
  }
  return {
    checked: record.checked,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
    ...(numeric('widthMm') === undefined ? {} : { widthMm: numeric('widthMm') }),
    ...(numeric('heightMm') === undefined ? {} : { heightMm: numeric('heightMm') }),
    ...(numeric('gapMm') === undefined ? {} : { gapMm: numeric('gapMm') }),
    ...(numeric('edgeRailMm') === undefined ? {} : { edgeRailMm: numeric('edgeRailMm') }),
    ...(numeric('columns') === undefined ? {} : { columns: numeric('columns') }),
    ...(numeric('rows') === undefined ? {} : { rows: numeric('rows') }),
    ...(numeric('count') === undefined ? {} : { count: numeric('count') }),
    ...(numeric('utilization') === undefined
      ? {}
      : { utilization: numeric('utilization') }),
  } as ManufacturingDfmPanel
}

function readDfmImpedance(value: unknown): ManufacturingDfmImpedance | undefined | null {
  if (value === undefined) return undefined
  const record = asRecord(value)
  if (record === undefined || typeof record.checked !== 'boolean') return null
  const stackupRaw = asRecord(record.stackup)
  const stackup =
    stackupRaw !== undefined &&
    typeof stackupRaw.dielectricHeightMm === 'number' &&
    typeof stackupRaw.traceThicknessMm === 'number' &&
    typeof stackupRaw.dielectricConstant === 'number'
      ? {
          dielectricHeightMm: stackupRaw.dielectricHeightMm,
          traceThicknessMm: stackupRaw.traceThicknessMm,
          dielectricConstant: stackupRaw.dielectricConstant,
        }
      : undefined
  let rules: ManufacturingDfmImpedanceRule[] | undefined
  if (record.rules !== undefined) {
    if (!Array.isArray(record.rules)) return null
    rules = []
    for (const item of record.rules) {
      const rule = asRecord(item)
      if (
        rule === undefined ||
        typeof rule.traceWidthMm !== 'number' ||
        typeof rule.targetOhm !== 'number' ||
        typeof rule.toleranceOhm !== 'number' ||
        typeof rule.computedOhm !== 'number' ||
        typeof rule.passed !== 'boolean'
      ) {
        return null
      }
      rules.push({
        ...(typeof rule.name === 'string' ? { name: rule.name } : {}),
        ...(typeof rule.net === 'string' ? { net: rule.net } : {}),
        traceWidthMm: rule.traceWidthMm,
        targetOhm: rule.targetOhm,
        toleranceOhm: rule.toleranceOhm,
        computedOhm: rule.computedOhm,
        passed: rule.passed,
      })
    }
  }
  return {
    checked: record.checked,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
    ...(stackup === undefined ? {} : { stackup }),
    ...(rules === undefined ? {} : { rules }),
  }
}

/** Validate a Thor DFM envelope and flatten it for persistence. */
export function manufacturingDfmReport(raw: unknown, checkedAt: string): ManufacturingDfmReport {
  const execution = normalizeManufacturingResult(raw)
  const details = execution.details
  const board = readDfmBoard(details.board)
  const panel = readDfmPanel(details.panel)
  const impedance = readDfmImpedance(details.impedance)
  const checks = readDfmCheckList(details.checks)
  const warnings = readIssueList(details.warnings)
  if (
    board === null ||
    panel === null ||
    impedance === null ||
    checks === undefined ||
    warnings === undefined
  ) {
    throw new TypeError('DFM executor returned an invalid details payload.')
  }
  return {
    passed: execution.passed,
    checkedAt,
    tool: execution.tool,
    libraryVersion: execution.libraryVersion,
    ...(board === undefined ? {} : { board }),
    ...(panel === undefined ? {} : { panel }),
    ...(impedance === undefined ? {} : { impedance }),
    checks,
    errors: execution.errors,
    warnings,
  }
}

export interface ManufacturingProbe {
  /** Returns the byte size of an existing file, or undefined when missing. */
  stat: (path: string) => number | undefined
}

export interface ManufacturingCheckOptions {
  probe: ManufacturingProbe
  checkedAt: string
  /** BOM completeness errors; recorded as a warning, not a package blocker. */
  bomErrors?: number
  /** Latest DRC outcome; recorded as a warning, not a package blocker. */
  drcPassed?: boolean
  /** Optional DFM preflight; failed checks block package readiness. */
  dfm?: ManufacturingDfmReport
}

function issue(code: string, message: string): ManufacturingIssue {
  return { code, message }
}

function checkFile(
  file: ManufacturingFile,
  probe: ManufacturingProbe,
  errors: ManufacturingIssue[],
): void {
  const size = probe.stat(file.path)
  if (size === undefined) {
    errors.push(issue('MANUFACTURING_FILE_MISSING', `Package file is missing: ${file.path}`))
    return
  }
  if (size <= 0) {
    errors.push(issue('MANUFACTURING_FILE_EMPTY', `Package file is empty: ${file.path}`))
  }
}

/**
 * Deterministic package readiness. Errors block readiness; BOM gaps and a
 * failed DRC are warnings because design gates already own those verdicts.
 */
export function checkManufacturing(
  record: ManufacturingRecord,
  options: ManufacturingCheckOptions,
): ManufacturingCheckReport {
  const errors: ManufacturingIssue[] = []
  const warnings: ManufacturingIssue[] = []
  const boardSize = options.probe.stat(record.boardPath)
  if (boardSize === undefined) {
    errors.push(
      issue('MANUFACTURING_BOARD_MISSING', `Board source is missing: ${record.boardPath}`),
    )
  }
  if (record.files.gerber.files.length === 0) {
    errors.push(issue('MANUFACTURING_GERBER_MISSING', 'No Gerber files are recorded.'))
  }
  if (!record.files.gerber.edgeCuts) {
    errors.push(
      issue('MANUFACTURING_EDGE_CUTS_MISSING', 'No Edge.Cuts Gerber is recorded.'),
    )
  }
  if (record.files.drill.files.length === 0) {
    errors.push(issue('MANUFACTURING_DRILL_MISSING', 'No drill files are recorded.'))
  }
  if (record.files.position.rowCount === 0) {
    errors.push(
      issue('MANUFACTURING_POSITION_EMPTY', 'The position file has no component rows.'),
    )
  }
  for (const file of record.files.gerber.files) checkFile(file, options.probe, errors)
  for (const file of record.files.drill.files) checkFile(file, options.probe, errors)
  const positionSize = options.probe.stat(record.files.position.path)
  if (positionSize === undefined) {
    errors.push(
      issue(
        'MANUFACTURING_FILE_MISSING',
        `Package file is missing: ${record.files.position.path}`,
      ),
    )
  } else if (positionSize <= 0) {
    errors.push(
      issue(
        'MANUFACTURING_FILE_EMPTY',
        `Package file is empty: ${record.files.position.path}`,
      ),
    )
  }
  if (record.totalBytes <= 0) {
    errors.push(issue('MANUFACTURING_EMPTY', 'The package contains no bytes.'))
  }
  if ((options.bomErrors ?? 0) > 0) {
    warnings.push(
      issue(
        'MANUFACTURING_BOM_INCOMPLETE',
        `BOM completeness still reports ${options.bomErrors} error(s).`,
      ),
    )
  }
  if (options.drcPassed === false) {
    warnings.push(
      issue('MANUFACTURING_DRC_FAILED', 'The latest DRC report did not pass.'),
    )
  }
  if (options.dfm !== undefined) {
    for (const entry of options.dfm.errors) errors.push({ ...entry })
    for (const entry of options.dfm.warnings) warnings.push({ ...entry })
  }
  return {
    passed: errors.length === 0,
    checkedAt: options.checkedAt,
    libraryVersion: MANUFACTURING_LIBRARY_VERSION,
    errors,
    warnings,
    totals: {
      gerber: record.files.gerber.files.length,
      drill: record.files.drill.files.length,
      positionRows: record.files.position.rowCount,
      bytes: record.totalBytes,
    },
  }
}

function readCheck(value: unknown): ManufacturingCheckReport | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (
    typeof record.passed !== 'boolean' ||
    typeof record.checkedAt !== 'string' ||
    typeof record.libraryVersion !== 'string' ||
    !Array.isArray(record.errors) ||
    !Array.isArray(record.warnings)
  ) {
    return undefined
  }
  const totals = asRecord(record.totals)
  if (
    totals === undefined ||
    typeof totals.gerber !== 'number' ||
    typeof totals.drill !== 'number' ||
    typeof totals.positionRows !== 'number' ||
    typeof totals.bytes !== 'number'
  ) {
    return undefined
  }
  const readIssues = (entries: unknown[]): ManufacturingIssue[] | undefined => {
    const issues: ManufacturingIssue[] = []
    for (const entry of entries) {
      const item = asRecord(entry)
      if (item === undefined || typeof item.code !== 'string' || typeof item.message !== 'string') {
        return undefined
      }
      issues.push({ code: item.code, message: item.message })
    }
    return issues
  }
  const errors = readIssues(record.errors)
  const warnings = readIssues(record.warnings)
  if (errors === undefined || warnings === undefined) return undefined
  return {
    passed: record.passed,
    checkedAt: record.checkedAt,
    libraryVersion: record.libraryVersion,
    errors,
    warnings,
    totals: {
      gerber: totals.gerber,
      drill: totals.drill,
      positionRows: totals.positionRows,
      bytes: totals.bytes,
    },
  }
}

/** Read `contract.manufacturing` back; malformed records are ignored. */
function readDfmReport(value: unknown): ManufacturingDfmReport | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  if (
    typeof record.passed !== 'boolean' ||
    typeof record.checkedAt !== 'string' ||
    typeof record.tool !== 'string' ||
    typeof record.libraryVersion !== 'string'
  ) {
    return undefined
  }
  const board = readDfmBoard(record.board)
  const panel = readDfmPanel(record.panel)
  const impedance = readDfmImpedance(record.impedance)
  const checks = readDfmCheckList(record.checks)
  const errors = readIssueList(record.errors)
  const warnings = readIssueList(record.warnings)
  if (
    board === null ||
    panel === null ||
    impedance === null ||
    checks === undefined ||
    errors === undefined ||
    warnings === undefined
  ) {
    return undefined
  }
  return {
    passed: record.passed,
    checkedAt: record.checkedAt,
    tool: record.tool,
    libraryVersion: record.libraryVersion,
    ...(board === undefined ? {} : { board }),
    ...(panel === undefined ? {} : { panel }),
    ...(impedance === undefined ? {} : { impedance }),
    checks,
    errors,
    warnings,
  }
}

export function readManufacturing(
  contract: Record<string, JsonValue>,
): ManufacturingRecord | undefined {
  const raw = asRecord(contract.manufacturing)
  if (raw === undefined) return undefined
  if (
    typeof raw.generatedAt !== 'string' ||
    typeof raw.boardPath !== 'string' ||
    typeof raw.tool !== 'string' ||
    typeof raw.libraryVersion !== 'string' ||
    typeof raw.totalBytes !== 'number'
  ) {
    return undefined
  }
  const filesRaw = asRecord(raw.files)
  if (filesRaw === undefined) return undefined
  const gerber = asRecord(filesRaw.gerber)
  const drill = asRecord(filesRaw.drill)
  const position = asRecord(filesRaw.position)
  if (gerber === undefined || drill === undefined || position === undefined) return undefined
  const gerberFiles = readFiles(gerber.files)
  const drillFiles = readFiles(drill.files)
  const sideCounts = asRecord(position.sideCounts)
  if (
    gerberFiles === undefined ||
    drillFiles === undefined ||
    typeof gerber.directory !== 'string' ||
    typeof gerber.edgeCuts !== 'boolean' ||
    typeof drill.directory !== 'string' ||
    sideCounts === undefined ||
    typeof position.path !== 'string' ||
    typeof position.bytes !== 'number' ||
    typeof position.rowCount !== 'number' ||
    typeof sideCounts.top !== 'number' ||
    typeof sideCounts.bottom !== 'number'
  ) {
    return undefined
  }
  return {
    generatedAt: raw.generatedAt,
    boardPath: raw.boardPath,
    tool: raw.tool,
    libraryVersion: raw.libraryVersion,
    totalBytes: raw.totalBytes,
    files: {
      gerber: {
        directory: gerber.directory,
        files: gerberFiles,
        fileCount: gerberFiles.length,
        bytes: gerberFiles.reduce((sum, file) => sum + file.bytes, 0),
        edgeCuts: gerber.edgeCuts,
      },
      drill: {
        directory: drill.directory,
        files: drillFiles,
        fileCount: drillFiles.length,
        bytes: drillFiles.reduce((sum, file) => sum + file.bytes, 0),
      },
      position: {
        path: position.path,
        bytes: position.bytes,
        rowCount: position.rowCount,
        sideCounts: { top: sideCounts.top, bottom: sideCounts.bottom },
      },
    },
    ...(readCheck(raw.check) === undefined ? {} : { check: readCheck(raw.check) }),
    ...(readDfmReport(raw.dfm) === undefined ? {} : { dfm: readDfmReport(raw.dfm) }),
  }
}

function dfmValue(report: ManufacturingDfmReport): Record<string, JsonValue> {
  const value: Record<string, JsonValue> = {
    passed: report.passed,
    checkedAt: report.checkedAt,
    tool: report.tool,
    libraryVersion: report.libraryVersion,
    checks: report.checks.map((entry) => ({
      code: entry.code,
      passed: entry.passed,
      detail: entry.detail,
    })),
    errors: report.errors.map((entry) => ({ code: entry.code, message: entry.message })),
    warnings: report.warnings.map((entry) => ({ code: entry.code, message: entry.message })),
  }
  if (report.board !== undefined) {
    value.board = {
      segments: report.board.segments,
      closedPrimitives: report.board.closedPrimitives,
      closed: report.board.closed,
      widthMm: report.board.widthMm,
      heightMm: report.board.heightMm,
      bboxAreaMm2: report.board.bboxAreaMm2,
      ...(report.board.origin === undefined ? {} : { origin: report.board.origin }),
    }
  }
  if (report.panel !== undefined) {
    value.panel = {
      checked: report.panel.checked,
      ...(report.panel.reason === undefined ? {} : { reason: report.panel.reason }),
      ...(report.panel.widthMm === undefined ? {} : { widthMm: report.panel.widthMm }),
      ...(report.panel.heightMm === undefined ? {} : { heightMm: report.panel.heightMm }),
      ...(report.panel.gapMm === undefined ? {} : { gapMm: report.panel.gapMm }),
      ...(report.panel.edgeRailMm === undefined
        ? {}
        : { edgeRailMm: report.panel.edgeRailMm }),
      ...(report.panel.usableWidthMm === undefined
        ? {}
        : { usableWidthMm: report.panel.usableWidthMm }),
      ...(report.panel.usableHeightMm === undefined
        ? {}
        : { usableHeightMm: report.panel.usableHeightMm }),
      ...(report.panel.columns === undefined ? {} : { columns: report.panel.columns }),
      ...(report.panel.rows === undefined ? {} : { rows: report.panel.rows }),
      ...(report.panel.count === undefined ? {} : { count: report.panel.count }),
      ...(report.panel.utilization === undefined
        ? {}
        : { utilization: report.panel.utilization }),
    }
  }
  if (report.impedance !== undefined) {
    value.impedance = {
      checked: report.impedance.checked,
      ...(report.impedance.reason === undefined ? {} : { reason: report.impedance.reason }),
      ...(report.impedance.stackup === undefined
        ? {}
        : { stackup: { ...report.impedance.stackup } }),
      ...(report.impedance.rules === undefined
        ? {}
        : { rules: report.impedance.rules.map((rule) => ({ ...rule })) }),
    }
  }
  return value
}

function recordValue(record: ManufacturingRecord): Record<string, JsonValue> {
  const files: Record<string, JsonValue> = {
    gerber: {
      directory: record.files.gerber.directory,
      files: record.files.gerber.files.map((file) => ({
        name: file.name,
        path: file.path,
        bytes: file.bytes,
      })),
      fileCount: record.files.gerber.fileCount,
      bytes: record.files.gerber.bytes,
      edgeCuts: record.files.gerber.edgeCuts,
    },
    drill: {
      directory: record.files.drill.directory,
      files: record.files.drill.files.map((file) => ({
        name: file.name,
        path: file.path,
        bytes: file.bytes,
      })),
      fileCount: record.files.drill.fileCount,
      bytes: record.files.drill.bytes,
    },
    position: {
      path: record.files.position.path,
      bytes: record.files.position.bytes,
      rowCount: record.files.position.rowCount,
      sideCounts: {
        top: record.files.position.sideCounts.top,
        bottom: record.files.position.sideCounts.bottom,
      },
    },
  }
  const value: Record<string, JsonValue> = {
    generatedAt: record.generatedAt,
    boardPath: record.boardPath,
    tool: record.tool,
    libraryVersion: record.libraryVersion,
    files,
    totalBytes: record.totalBytes,
  }
  if (record.dfm !== undefined) {
    value.dfm = dfmValue(record.dfm)
  }
  if (record.check !== undefined) {
    value.check = {
      passed: record.check.passed,
      checkedAt: record.check.checkedAt,
      libraryVersion: record.check.libraryVersion,
      errors: record.check.errors.map((entry) => ({ code: entry.code, message: entry.message })),
      warnings: record.check.warnings.map((entry) => ({
        code: entry.code,
        message: entry.message,
      })),
      totals: {
        gerber: record.check.totals.gerber,
        drill: record.check.totals.drill,
        positionRows: record.check.totals.positionRows,
        bytes: record.check.totals.bytes,
      },
    }
  }
  return value
}

/** Contract patch for a generated package. */
export function manufacturingContractPatch(
  record: ManufacturingRecord,
): Record<string, JsonValue> {
  return { manufacturing: recordValue(record) }
}

function handoffValue(handoff: ManufacturingHandoff): Record<string, JsonValue> {
  return {
    generatedAt: handoff.generatedAt,
    packageGeneratedAt: handoff.packageGeneratedAt,
    boardPath: handoff.boardPath,
    quantity: handoff.quantity,
    transport: handoff.transport,
    checksumAlgorithm: handoff.checksumAlgorithm,
    files: handoff.files.map((file) => ({
      name: file.name,
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
    })),
    totals: { files: handoff.totals.files, bytes: handoff.totals.bytes },
    ...(handoff.panel === undefined ? {} : { panel: handoff.panel }),
    ...(handoff.impedance === undefined ? {} : { impedance: handoff.impedance }),
    note: handoff.note,
  }
}

/** Contract patch for the local-only board-house handoff manifest. */
export function manufacturingHandoffPatch(
  handoff: ManufacturingHandoff,
): Record<string, JsonValue> {
  return { manufacturingHandoff: handoffValue(handoff) }
}

/** Read `contract.manufacturingHandoff`; malformed records are ignored. */
export function readManufacturingHandoff(
  contract: Record<string, JsonValue>,
): ManufacturingHandoff | undefined {
  const raw = asRecord(contract.manufacturingHandoff)
  if (raw === undefined) return undefined
  if (
    typeof raw.generatedAt !== 'string' ||
    typeof raw.packageGeneratedAt !== 'string' ||
    typeof raw.boardPath !== 'string' ||
    typeof raw.quantity !== 'number' ||
    raw.transport !== 'local' ||
    raw.checksumAlgorithm !== 'sha256' ||
    typeof raw.note !== 'string' ||
    !Array.isArray(raw.files)
  ) {
    return undefined
  }
  const totals = asRecord(raw.totals)
  if (
    totals === undefined ||
    typeof totals.files !== 'number' ||
    typeof totals.bytes !== 'number'
  ) {
    return undefined
  }
  const files: ManufacturingHandoffFile[] = []
  for (const entry of raw.files) {
    const record = asRecord(entry)
    if (
      record === undefined ||
      typeof record.name !== 'string' ||
      typeof record.path !== 'string' ||
      typeof record.bytes !== 'number' ||
      typeof record.sha256 !== 'string'
    ) {
      return undefined
    }
    files.push({
      name: record.name,
      path: record.path,
      bytes: record.bytes,
      sha256: record.sha256,
    })
  }
  return {
    generatedAt: raw.generatedAt,
    packageGeneratedAt: raw.packageGeneratedAt,
    boardPath: raw.boardPath,
    quantity: raw.quantity,
    transport: 'local',
    checksumAlgorithm: 'sha256',
    files,
    totals: { files: totals.files, bytes: totals.bytes },
    ...(asRecord(raw.panel) === undefined ? {} : { panel: raw.panel as Record<string, JsonValue> }),
    ...(asRecord(raw.impedance) === undefined
      ? {}
      : { impedance: raw.impedance as Record<string, JsonValue> }),
    note: raw.note,
  }
}

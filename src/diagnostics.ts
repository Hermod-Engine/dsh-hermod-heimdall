/**
 * One-file diagnostic bundle for beta testers.
 *
 * The bundle is generated locally from the authoritative canvas snapshot, the
 * read-only workspace projection, runtime facts, and optional local telemetry
 * tails. It is never uploaded by Hermod; the tester downloads it and decides
 * whether to attach it to a feedback issue.
 */

import type { CanvasSnapshot, JsonValue } from './canvas.js'
import type { WorkspaceProjection } from './workspace.js'

export const DIAGNOSTICS_FORMAT = 'hermod-diagnostics@1'

export interface DiagnosticsCanvasSummary {
  id: string
  title: string
  stage: string
  state: string
  revision: number
  updatedAt: string
}

export interface DiagnosticsInput {
  canvas: CanvasSnapshot
  workspace: WorkspaceProjection
  canvases: readonly DiagnosticsCanvasSummary[]
  storePath?: string
  extras?: Record<string, JsonValue>
}

export interface DiagnosticsFailedCheck {
  stage: string
  check: string
  tool: string
  errorCodes: string[]
}

export interface DiagnosticsArtifactFailure {
  id: string
  title: string
  artifactKind: string | null
}

export interface DiagnosticsSummary {
  stage: string
  state: string
  revision: number
  decisions: { total: number; open: number; resolved: number }
  hotspots: { critical: number; warning: number; info: number }
  gates: { total: number; passed: number; failed: number }
  failedChecks: DiagnosticsFailedCheck[]
  failedArtifacts: DiagnosticsArtifactFailure[]
  debugCases: { total: number; open: number; confirmed: number; failed: number }
}

export interface DiagnosticsBundle {
  format: string
  generatedAt: string
  canvasId: string
  privacy: string
  summary: DiagnosticsSummary
  runtime: Record<string, JsonValue>
  canvas: CanvasSnapshot
  workspace: WorkspaceProjection
  canvases: DiagnosticsCanvasSummary[]
  extras: Record<string, JsonValue>
}

export interface DiagnosticsOutcome {
  filename: string
  bundle: DiagnosticsBundle
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'canvas'
}

export function summarizeDiagnostics(
  canvas: CanvasSnapshot,
  workspace: WorkspaceProjection,
): DiagnosticsSummary {
  const decisions = canvas.decisionNodes.length
  const openDecisions = canvas.decisionNodes.filter((node) => node.resolution === undefined).length
  const hotspots = { critical: 0, warning: 0, info: 0 }
  for (const hotspot of canvas.riskHotspots) {
    if (hotspot.level === 'Critical') hotspots.critical += 1
    else if (hotspot.level === 'Warning') hotspots.warning += 1
    else hotspots.info += 1
  }
  const failedChecks: DiagnosticsFailedCheck[] = []
  let passedGates = 0
  for (const report of canvas.gateReports) {
    if (report.passed) passedGates += 1
    for (const check of report.checks) {
      if (check.passed) continue
      failedChecks.push({
        stage: report.stage,
        check: check.check,
        tool: check.tool,
        errorCodes: [...new Set(check.errors.map((error) => error.code))],
      })
    }
  }
  const failedArtifacts: DiagnosticsArtifactFailure[] = workspace.nodes
    .filter((node) => node.kind === 'artifact' && node.status === 'failed')
    .map((node) => ({
      id: node.id,
      title: node.title,
      artifactKind: node.artifactKind ?? null,
    }))
  const debugCases = canvas.debugCases ?? []
  return {
    stage: canvas.stage,
    state: canvas.state,
    revision: canvas.revision,
    decisions: {
      total: decisions,
      open: openDecisions,
      resolved: decisions - openDecisions,
    },
    hotspots,
    gates: {
      total: canvas.gateReports.length,
      passed: passedGates,
      failed: canvas.gateReports.length - passedGates,
    },
    failedChecks,
    failedArtifacts,
    debugCases: {
      total: debugCases.length,
      open: debugCases.filter((entry) => entry.status === 'open' || entry.status === 'diagnosing').length,
      confirmed: debugCases.filter((entry) => entry.status === 'confirmed').length,
      failed: debugCases.filter((entry) => entry.resolution === 'failed').length,
    },
  }
}

export function buildDiagnostics(
  input: DiagnosticsInput,
  generatedAt = new Date().toISOString(),
): DiagnosticsOutcome {
  const canvasId = input.canvas.id
  const bundle: DiagnosticsBundle = {
    format: DIAGNOSTICS_FORMAT,
    generatedAt,
    canvasId,
    privacy:
      '本地生成，Hermod 不会上传。包含契约中的真实文件路径、调试现象与门禁证据；分享前请检查并按需脱敏。',
    summary: summarizeDiagnostics(input.canvas, input.workspace),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      dshHome: process.env.DSH_HOME ?? null,
      storePath: input.storePath ?? null,
      cwd: process.cwd(),
      envFlags: {
        HERMOD_PYTHON: (process.env.HERMOD_PYTHON ?? '') !== '',
        KICAD_CLI_PATH: (process.env.KICAD_CLI_PATH ?? '') !== '',
        PLATFORMIO_PATH: (process.env.PLATFORMIO_PATH ?? '') !== '',
      },
    },
    canvas: input.canvas,
    workspace: input.workspace,
    canvases: [...input.canvases],
    extras: input.extras ?? {},
  }
  const stamp = generatedAt.replace(/[:.]/g, '-')
  return {
    filename: `hermod-diagnostics-${safeSegment(canvasId)}-${stamp}.json`,
    bundle,
  }
}

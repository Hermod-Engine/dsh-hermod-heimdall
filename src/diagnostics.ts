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

export interface DiagnosticsBundle {
  format: string
  generatedAt: string
  canvasId: string
  privacy: string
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
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      dshHome: process.env.DSH_HOME ?? null,
      storePath: input.storePath ?? null,
      cwd: process.cwd(),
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

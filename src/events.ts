import type { CanvasSnapshot } from './canvas.js'

export type CanvasEventAction =
  | 'advance'
  | 'decision-resolved'
  | 'accepted'
  | 'rejected'
  | 'opened'
  | 'revised'
  | 'module-assigned'
  | 'module-removed'
  | 'hotspot-marked'
  | 'debug-reported'
  | 'debug-confirmed'

/**
 * Durable-in-process notification consumed by Kvasir. The payload is plain
 * JSON so plugins never import Heimdall internals across repositories.
 */
export interface HermodCanvasEvent {
  at: string
  action: CanvasEventAction
  summary: string
  canvas: CanvasSnapshot
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Heimdall published a canvas mutation or gate decision. */
    'hermod/canvas-event'(event: HermodCanvasEvent): void
  }
}

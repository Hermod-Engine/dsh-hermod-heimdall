/**
 * Authenticated HTTP bridge for the Hermod design panel.
 *
 * The generic `connection.rpc.handle()` registration resolves `webServer`
 * through the connection plugin's own inject face, which an out-of-tree plugin
 * cannot extend. This bridge registers a normal route on the shared web server
 * and reuses `connection.admit()` for launch-token/cookie authentication, then
 * speaks the same JSON-RPC envelope the browser's `rpc.call()` sends.
 *
 * `GET /hermod/events` is a Server-Sent Events stream over the same route and
 * authentication: it pushes `revision` events whenever a canvas changes,
 * replacing the `canvas.watch` long poll for the canvas UI. The long-poll
 * endpoint stays available for compatibility.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  dispatchCanvas,
  type CanvasService,
  type CanvasSubscription,
} from './canvas-service.js'

/** Absolute route prefix owned by Heimdall. */
export const CANVAS_RPC_CHANNEL = '/hermod'
/** Endpoint path under the prefix that opens the SSE revision stream. */
export const CANVAS_EVENTS_ENDPOINT = 'events'
/** Default heartbeat interval for idle SSE streams (15 seconds). */
export const CANVAS_STREAM_HEARTBEAT_MS = 15_000

/** Options for the canvas HTTP bridge. */
export interface CanvasRpcOptions {
  /** Heartbeat interval for open SSE streams (default 15 s). */
  heartbeatMs?: number
}

const MAX_BODY_BYTES = 1_048_576

interface ClientRequestEnvelope {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body exceeds 1 MiB'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  response.end(payload)
}

function endpointOf(pathname: string): string | undefined {
  if (!pathname.startsWith(`${CANVAS_RPC_CHANNEL}/`)) return undefined
  const endpoint = pathname.slice(CANVAS_RPC_CHANNEL.length + 1)
  if (endpoint.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined
  }
  return endpoint
}

function isEnvelope(value: unknown): value is ClientRequestEnvelope {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.type === 'client-request' &&
    typeof record.rpcId === 'string' &&
    typeof record.method === 'string'
  )
}

interface ActiveEventStream {
  end(): void
}

function openEventStream(
  service: CanvasService,
  params: URLSearchParams,
  request: IncomingMessage,
  response: ServerResponse,
  streams: Set<ActiveEventStream>,
  options: CanvasRpcOptions,
): void {
  const canvasId = params.get('canvasId') ?? ''
  const sinceParam = params.get('since') ?? ''
  const since = Number(sinceParam)
  if (canvasId.trim() === '' || sinceParam === '' || !Number.isInteger(since) || since < 0) {
    sendJson(response, 400, { error: 'canvasId and non-negative integer since are required' })
    return
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  const writable = (): boolean =>
    response.writableEnded !== true && response.destroyed !== true

  let closed = false
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let subscription: CanvasSubscription | undefined
  const stream: ActiveEventStream = { end }

  function write(chunk: string): void {
    if (!writable()) return
    try {
      response.write(chunk)
    } catch {
      end()
    }
  }

  function cleanup(): void {
    if (closed) return
    closed = true
    if (heartbeat !== undefined) {
      clearInterval(heartbeat)
      heartbeat = undefined
    }
    subscription?.close()
    subscription = undefined
    request.off('close', cleanup)
    response.off('close', cleanup)
    streams.delete(stream)
  }

  function end(): void {
    cleanup()
    if (writable()) response.end()
  }

  streams.add(stream)
  request.on('close', cleanup)
  response.on('close', cleanup)
  write(': hermod events\n\n')
  heartbeat = setInterval(
    () => write(': ping\n\n'),
    Math.max(10, options.heartbeatMs ?? CANVAS_STREAM_HEARTBEAT_MS),
  )
  heartbeat.unref?.()
  subscription = service.subscribe(canvasId, since, {
    onRevision: (result) => {
      write(`event: revision\ndata: ${JSON.stringify(result)}\n\n`)
    },
    onClose: () => end(),
  })
}

/**
 * Register `/hermod/*` when both the web server and the connection carrier are
 * mounted. Unauthenticated requests never reach the canvas dispatcher.
 * @param ctx - Heimdall plugin context with `webServer` and `connection` ready.
 * @param service - canvas service backing the endpoints.
 * @param options - optional stream settings (heartbeat interval for tests).
 * @returns a disposer removing the route and ending open SSE streams.
 */
export function registerCanvasRpc(
  ctx: Context,
  service: CanvasService,
  options: CanvasRpcOptions = {},
): () => void {
  const streams = new Set<ActiveEventStream>()
  const route = {
    kind: 'prefix' as const,
    path: CANVAS_RPC_CHANNEL,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      const admission = ctx.connection.admit(request)
      if ('rejection' in admission) {
        response.writeHead(admission.rejection)
        response.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }

      const url = new URL(request.url ?? '/', 'http://hermod.local')
      const endpoint = endpointOf(url.pathname)

      if (request.method === 'GET' && endpoint === CANVAS_EVENTS_ENDPOINT) {
        openEventStream(service, url.searchParams, request, response, streams, options)
        return
      }

      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'GET, POST' })
        response.end('method not allowed')
        return
      }
      const contentType = String(request.headers['content-type'] ?? '')
        .split(';', 1)[0]
        ?.trim()
        .toLowerCase()
      if (contentType !== 'application/json') {
        sendJson(response, 415, { error: 'content type must be application/json' })
        return
      }

      if (endpoint === undefined) {
        sendJson(response, 404, { error: 'unknown canvas endpoint' })
        return
      }

      let envelope: unknown
      try {
        envelope = JSON.parse(await readBody(request))
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
        return
      }
      if (!isEnvelope(envelope)) {
        sendJson(response, 400, { error: 'invalid client-request envelope' })
        return
      }
      if (envelope.method !== endpoint) {
        sendJson(response, 400, {
          error: `method ${JSON.stringify(envelope.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
        })
        return
      }

      const prefix = 'canvas.'
      const name = endpoint.startsWith(prefix) ? endpoint.slice(prefix.length) : endpoint
      const result = await dispatchCanvas(service, name, envelope.payload)
      sendJson(response, 200, { type: 'server-response', rpcId: envelope.rpcId, result })
    },
  }

  const unregister = ctx.webServer.register(route)
  return () => {
    unregister()
    for (const stream of [...streams]) stream.end()
  }
}

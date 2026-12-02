/**
 * Authenticated HTTP bridge for the Hermod design panel.
 *
 * The generic `connection.rpc.handle()` registration resolves `webServer`
 * through the connection plugin's own inject face, which an out-of-tree plugin
 * cannot extend. This bridge registers a normal route on the shared web server
 * and reuses `connection.admit()` for launch-token/cookie authentication, then
 * speaks the same JSON-RPC envelope the browser's `rpc.call()` sends.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dispatchCanvas, type CanvasService } from './canvas-service.js'

/** Absolute route prefix owned by Heimdall. */
export const CANVAS_RPC_CHANNEL = '/hermod'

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

/**
 * Register `/hermod/*` when both the web server and the connection carrier are
 * mounted. Unauthenticated requests never reach the canvas dispatcher.
 * @param ctx - Heimdall plugin context with `webServer` and `connection` ready.
 * @param service - canvas service backing the endpoints.
 * @returns a disposer removing the route.
 */
export function registerCanvasRpc(ctx: Context, service: CanvasService): () => void {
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

      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' })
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

      const endpoint = endpointOf(new URL(request.url ?? '/', 'http://hermod.local').pathname)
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

  return ctx.webServer.register(route)
}

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { CanvasStore } from '../src/canvas.js'
import { HermodCanvasService } from '../src/canvas-service.js'
import { CANVAS_RPC_CHANNEL, registerCanvasRpc } from '../src/canvas-rpc.js'

type RouteHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>

function createBridge(
  service: HermodCanvasService,
  options: { rejection?: 401 | 403; heartbeatMs?: number } = {},
): { handler: RouteHandler; dispose: () => void } {
  let handler: RouteHandler | undefined
  const ctx = {
    connection: {
      admit: () =>
        options.rejection === undefined
          ? { peer: { principal: 'owner' } }
          : { rejection: options.rejection },
    },
    webServer: {
      register(route: { kind: string; path: string; handler: RouteHandler }) {
        expect(route.kind).toBe('prefix')
        expect(route.path).toBe(CANVAS_RPC_CHANNEL)
        handler = route.handler
        return () => {
          handler = undefined
        }
      },
    },
  } as unknown as Context
  const dispose = registerCanvasRpc(ctx, service, {
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
  })
  return {
    handler: (request, response) => handler?.(request, response),
    dispose,
  }
}

class EventReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>
  readonly #decoder = new TextDecoder()
  #buffer = ''

  constructor(response: Response) {
    if (response.body === null) throw new Error('missing response body')
    this.#reader = response.body.getReader()
  }

  async nextBlock(): Promise<string[]> {
    for (;;) {
      const index = this.#buffer.indexOf('\n\n')
      if (index >= 0) {
        const block = this.#buffer.slice(0, index)
        this.#buffer = this.#buffer.slice(index + 2)
        return block.split('\n')
      }
      const { value, done } = await this.#reader.read()
      if (done) throw new Error('stream ended')
      this.#buffer += this.#decoder.decode(value, { stream: true })
    }
  }

  async nextEvent(timeoutMs = 2000): Promise<{ event?: string; data: string }> {
    const read = (async () => {
      for (;;) {
        const lines = await this.nextBlock()
        const payload = lines.filter((line) => !line.startsWith(':'))
        if (payload.length === 0) continue
        const data = payload
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n')
        if (data === '') continue
        const event = payload.find((line) => line.startsWith('event:'))?.slice(6).trim()
        return { ...(event === undefined ? {} : { event }), data }
      }
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out waiting for SSE event')), timeoutMs)
    })
    try {
      return await Promise.race([read, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  async nextLineStartingWith(prefix: string, timeoutMs = 2000): Promise<string> {
    const read = (async () => {
      for (;;) {
        const line = (await this.nextBlock()).find((entry) => entry.startsWith(prefix))
        if (line !== undefined) return line
      }
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${prefix}`)), timeoutMs)
    })
    try {
      return await Promise.race([read, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  cancel(): Promise<void> {
    return this.#reader.cancel()
  }
}

describe('canvas SSE event stream', () => {
  const servers: Server[] = []
  const controllers: AbortController[] = []

  afterEach(async () => {
    for (const controller of controllers.splice(0)) controller.abort()
    for (const server of servers.splice(0)) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  async function start(handler: RouteHandler): Promise<number> {
    const server = createServer((request, response) => {
      void handler(request, response)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing server port')
    return address.port
  }

  function serviceAt(): HermodCanvasService {
    const root = mkdtempSync(join(tmpdir(), 'heimdall-stream-'))
    return new HermodCanvasService(new CanvasStore({}), {
      watchIntervalMs: 10,
      designRoot: join(root, 'designs'),
    })
  }

  function track(controller: AbortController): AbortSignal {
    controllers.push(controller)
    return controller.signal
  }

  async function openStream(
    port: number,
    query: string,
    signal: AbortSignal,
  ): Promise<Response> {
    return await fetch(`http://127.0.0.1:${port}${CANVAS_RPC_CHANNEL}/events?${query}`, {
      signal,
    })
  }

  it('rejects unauthenticated requests before opening a stream', async () => {
    const service = serviceAt()
    const canvas = service.open({ stage: 'sourcing' })
    const bridge = createBridge(service, { rejection: 401 })
    const port = await start(bridge.handler)
    const response = await openStream(
      port,
      `canvasId=${canvas.id}&since=0`,
      track(new AbortController()),
    )
    expect(response.status).toBe(401)
    expect(await response.text()).toBe('unauthorized')
    bridge.dispose()
    service.dispose()
  })

  it('validates canvasId and since parameters', async () => {
    const service = serviceAt()
    const bridge = createBridge(service)
    const port = await start(bridge.handler)
    const signal = track(new AbortController())
    for (const query of ['canvasId=cv_1', 'canvasId=cv_1&since=-1', 'canvasId=cv_1&since=1.5', 'since=1']) {
      const response = await openStream(port, query, signal)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: expect.stringContaining('since') })
    }
    bridge.dispose()
    service.dispose()
  })

  it('pushes the current revision when stale and subsequent revisions as they happen', async () => {
    const service = serviceAt()
    const canvas = service.open({ stage: 'sourcing' })
    const baseline = service.revise(canvas.id, { note: 'baseline' })
    const revision = baseline.snapshot.revision
    expect(revision).toBeGreaterThan(0)
    const bridge = createBridge(service)
    const port = await start(bridge.handler)

    // Stale `since` receives the current revision immediately.
    const stale = await openStream(
      port,
      `canvasId=${canvas.id}&since=${revision - 1}`,
      track(new AbortController()),
    )
    expect(stale.status).toBe(200)
    expect(stale.headers.get('content-type')).toContain('text/event-stream')
    expect(stale.headers.get('cache-control')).toContain('no-cache')
    const staleReader = new EventReader(stale)
    const immediate = await staleReader.nextEvent()
    expect(immediate.event).toBe('revision')
    expect(JSON.parse(immediate.data)).toMatchObject({
      canvasId: canvas.id,
      revision,
      changed: true,
      state: 'Draft',
      stage: 'sourcing',
    })

    // Current `since` waits until a write bumps the revision.
    const live = await openStream(
      port,
      `canvasId=${canvas.id}&since=${revision}`,
      track(new AbortController()),
    )
    const liveReader = new EventReader(live)
    const revised = service.revise(canvas.id, { note: 'pushed' })
    const pushed = await liveReader.nextEvent()
    expect(pushed.event).toBe('revision')
    expect(JSON.parse(pushed.data)).toMatchObject({
      canvasId: canvas.id,
      revision: revised.snapshot.revision,
      changed: true,
      state: 'Draft',
      stage: 'sourcing',
    })
    await staleReader.cancel()
    await liveReader.cancel()
    bridge.dispose()
    service.dispose()
  })

  it('sends heartbeat comments on idle streams and ends streams on dispose', async () => {
    const service = serviceAt()
    const canvas = service.open({ stage: 'sourcing' })
    const bridge = createBridge(service, { heartbeatMs: 15 })
    const port = await start(bridge.handler)
    const response = await openStream(
      port,
      `canvasId=${canvas.id}&since=${canvas.revision}`,
      track(new AbortController()),
    )
    const reader = new EventReader(response)
    expect(await reader.nextLineStartingWith(': hermod events')).toBe(': hermod events')
    expect(await reader.nextLineStartingWith(': ping')).toBe(': ping')

    bridge.dispose()
    await expect(reader.nextEvent()).rejects.toThrow('stream ended')
    service.revise(canvas.id, { note: 'after-dispose' })
    service.dispose()
  })

  it('keeps the legacy POST canvas.watch endpoint working', async () => {
    const service = serviceAt()
    const canvas = service.open({ stage: 'sourcing' })
    const bridge = createBridge(service)
    const port = await start(bridge.handler)
    const response = await fetch(`http://127.0.0.1:${port}${CANVAS_RPC_CHANNEL}/canvas.watch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'r1',
        method: 'canvas.watch',
        payload: { canvasId: canvas.id, since: canvas.revision - 1 },
      }),
      signal: track(new AbortController()),
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      type: string
      rpcId: string
      result: { ok: boolean; value?: { changed: boolean; revision: number } }
    }
    expect(body.type).toBe('server-response')
    expect(body.rpcId).toBe('r1')
    expect(body.result).toMatchObject({
      ok: true,
      value: { changed: true, revision: canvas.revision },
    })
    bridge.dispose()
    service.dispose()
  })
})

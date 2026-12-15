import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { HarnessSessionCatalog, isFullSessionListPayload } from '../src/harness-session-catalog.js'
import type { LocalTypertGateway, TypertRpcResult } from '../src/typert-gateway-contract.js'

class FrameStream implements AsyncIterable<unknown> {
  endpoint = ''
  private readonly queue: unknown[] = []
  private readonly waiters: Array<(result: IteratorResult<unknown>) => void> = []
  private ended = false

  push(frame: unknown): void {
    if (this.ended) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value: frame, done: false })
    else this.queue.push(frame)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: () => {
        if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift(), done: false })
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise(resolve => { this.waiters.push(resolve) })
      },
      return: async () => {
        this.end()
        return { value: undefined, done: true }
      },
    }
  }
}

interface CatalogHarness {
  catalog: HarnessSessionCatalog
  streams: FrameStream[]
  dispatches: number
  signals: AbortSignal[]
  payloads: unknown[]
  peerOptions?: { interactions?: string }
  hold(): void
  release(): void
  setResult(result: TypertRpcResult | (() => never)): void
}

function catalogHarness(options: { controlRetryDelay?: (attempt: number) => Promise<void> } = {}): CatalogHarness {
  const streams: FrameStream[] = []
  const signals: AbortSignal[] = []
  const payloads: unknown[] = []
  const state: CatalogHarness = {
    catalog: undefined as unknown as HarnessSessionCatalog,
    streams,
    dispatches: 0,
    signals,
    payloads,
    hold() {
      held = true
      gate = new Promise(resolve => { releaseHold = resolve })
    },
    release() { releaseHold() },
    setResult(next) { result = next },
  }
  let held = false
  let releaseHold = () => {}
  let gate = Promise.resolve()
  let result: TypertRpcResult | (() => never) = { ok: true, value: { items: [{ sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 }] } }
  const peer = {
    supportsCarrier: true,
    peer: { id: 'catalog-peer' },
    async dispatch(_endpoint: string, payload: unknown, signal: AbortSignal) {
      state.dispatches += 1
      signals.push(signal)
      payloads.push(payload)
      if (held) await gate
      if (signal.aborted) throw signal.reason
      if (typeof result === 'function') result()
      return result
    },
    open(endpoint: string) {
      const stream = new FrameStream()
      stream.endpoint = endpoint
      streams.push(stream)
      return stream
    },
    failure: () => ({ code: 'UPSTREAM', message: 'failed', details: {} }),
    async dispose() { disposed = true },
  }
  let disposed = false
  const gateway = {
    supportsCarrier: true,
    createPeer(options: { interactions?: string }) {
      state.peerOptions = options
      return peer
    },
    disposeCount: () => disposed,
  }
  state.catalog = new HarnessSessionCatalog(gateway as unknown as LocalTypertGateway, {
    retryDelay: async () => {},
    controlRetryDelay: options.controlRetryDelay,
  })
  return state
}

async function flush(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve))
}

async function warm(harness: CatalogHarness): Promise<void> {
  harness.catalog.start()
  await flush()
  const events = harness.streams.find(stream => stream.endpoint === '$events') ?? harness.streams[0]
  events?.push({ type: 'ready', clientId: 'client' })
  await flush()
}

function itemsOf(result: TypertRpcResult): Record<string, unknown>[] {
  return result.ok && typeof result.value === 'object' && result.value !== null && 'items' in result.value
    && Array.isArray((result.value as { items?: unknown }).items)
    ? (result.value as { items: Record<string, unknown>[] }).items
    : []
}

describe('Harness session list cache', () => {
  it('keeps one in-memory catalogue across callers', async () => {
    await runScenarios([
      { name: 'second read uses memory', run: async () => {
        const harness = catalogHarness()
        await warm(harness)
        const first = itemsOf(await harness.catalog.read())
        first[0]!.title = 'changed by caller'
        const second = itemsOf(await harness.catalog.read())
        expect(harness.dispatches).toBe(1)
        expect(harness.payloads[0]).toEqual({ args: { _request: {} } })
        expect(second[0]).toMatchObject({ sessionId: 'a', title: 'A', cwd: '/work' })
        expect(harness.peerOptions).toEqual({ interactions: 'none' })
        await harness.catalog.stop()
      } },
      { name: 'concurrent reads share one fill', run: async () => {
        const harness = catalogHarness()
        await warm(harness)
        harness.hold()
        const left = harness.catalog.read()
        const right = harness.catalog.read()
        await flush()
        expect(harness.dispatches).toBe(1)
        harness.release()
        expect(itemsOf(await left)).toEqual(itemsOf(await right))
        await harness.catalog.stop()
      } },
      { name: 'caller abort leaves the fill running', run: async () => {
        const harness = catalogHarness()
        await warm(harness)
        harness.hold()
        const caller = new AbortController()
        const cancelled = harness.catalog.read(caller.signal)
        const joined = harness.catalog.read()
        await flush()
        caller.abort()
        await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
        expect(harness.signals[0]?.aborted).toBe(false)
        harness.release()
        expect(itemsOf(await joined)).toEqual([{ sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 }])
        expect(itemsOf(await harness.catalog.read())[0]?.sessionId).toBe('a')
        expect(harness.dispatches).toBe(1)
        await harness.catalog.stop()
      } },
      { name: 'upstream failure is not cached', run: async () => {
        const harness = catalogHarness()
        await warm(harness)
        harness.setResult({ ok: false, error: { code: 'gateway/failed', message: 'unavailable', details: {} } })
        await expect(harness.catalog.read()).resolves.toMatchObject({ ok: false, error: { code: 'gateway/failed' } })
        harness.setResult({ ok: true, value: { items: [{ sessionId: 'a', cwd: '/work', updatedAt: 10 }] } })
        expect(itemsOf(await harness.catalog.read())).toEqual([{ sessionId: 'a', cwd: '/work', updatedAt: 10 }])
        expect(harness.dispatches).toBe(2)
        await harness.catalog.stop()
      } },
      { name: 'thrown upstream failure is not cached', run: async () => {
        const harness = catalogHarness()
        await warm(harness)
        harness.setResult(() => { throw new Error('boom') })
        await expect(harness.catalog.read()).resolves.toMatchObject({ ok: false, error: { code: 'UPSTREAM' } })
        harness.setResult({ ok: true, value: { items: [{ sessionId: 'a', updatedAt: 1 }] } })
        expect(itemsOf(await harness.catalog.read())).toEqual([{ sessionId: 'a', updatedAt: 1 }])
        expect(harness.dispatches).toBe(2)
        await harness.catalog.stop()
      } },
      { name: 'events patch the published catalogue', run: async () => {
        const harness = catalogHarness()
        await warm(harness)
        expect(itemsOf(await harness.catalog.read())).toHaveLength(1)
        const stream = harness.streams.find(item => item.endpoint === '$events')!
        stream.push({ type: 'emit', event: 'api-session/updated', args: [{ sessionId: 'a', title: 'Renamed' }] })
        stream.push({ type: 'emit', event: 'api-session/status', args: ['a', true] })
        stream.push({ type: 'emit', event: 'api-session/activity', args: ['a', 4] })
        stream.push({ type: 'emit', event: 'api-session/activity', args: ['a', 12] })
        stream.push({ type: 'emit', event: 'api-session/added', args: [{ sessionId: 'b', cwd: '/other', updatedAt: 3 }] })
        stream.push({ type: 'emit', event: 'api-session/error', args: ['a', 'hidden'] })
        await flush()
        expect(itemsOf(await harness.catalog.read())).toEqual([
          { sessionId: 'a', cwd: '/work', title: 'Renamed', updatedAt: 12, running: true },
          { sessionId: 'b', cwd: '/other', updatedAt: 3 },
        ])
        stream.push({ type: 'emit', event: 'api-session/removed', args: ['a'] })
        stream.push({ type: 'emit', event: 'api-session/status', args: ['missing', false] })
        await flush()
        expect(itemsOf(await harness.catalog.read())).toEqual([{ sessionId: 'b', cwd: '/other', updatedAt: 3 }])
        expect(harness.dispatches).toBe(1)
        await harness.catalog.stop()
      } },
      { name: 'events during the fill are applied before publish', run: async () => {
        const harness = catalogHarness()
        await warm(harness)
        harness.hold()
        const pending = harness.catalog.read()
        await flush()
        const events = harness.streams.find(item => item.endpoint === '$events')
        events?.push({ type: 'emit', event: 'api-session/added', args: [{ sessionId: 'during', cwd: '/during' }] })
        events?.push({ type: 'emit', event: 'api-session/removed', args: ['a'] })
        await flush()
        harness.release()
        expect(itemsOf(await pending)).toEqual([{ sessionId: 'during', cwd: '/during' }])
        expect(itemsOf(await harness.catalog.read())).toEqual([{ sessionId: 'during', cwd: '/during' }])
        expect(harness.dispatches).toBe(1)
        await harness.catalog.stop()
      } },
      { name: 'event stream end drops the catalogue', run: async () => {
        const harness = catalogHarness()
        await warm(harness)
        await harness.catalog.read()
        harness.streams.find(item => item.endpoint === '$events')?.end()
        await flush()
        await harness.catalog.read()
        expect(harness.dispatches).toBe(2)
        expect(harness.streams.length).toBeGreaterThan(1)
        await harness.catalog.stop()
      } },
      { name: 'fill without ready is not published', run: async () => {
        const harness = catalogHarness()
        harness.catalog.start()
        await flush()
        expect(itemsOf(await harness.catalog.read())).toEqual([{ sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 }])
        await harness.catalog.read()
        expect(harness.dispatches).toBe(2)
        await harness.catalog.stop()
      } },
      { name: 'missing owner peer does not invent a catalogue', run: async () => {
        const catalog = new HarnessSessionCatalog({ supportsCarrier: true } as unknown as LocalTypertGateway, { retryDelay: async () => {} })
        expect(catalog.serves()).toBe(false)
        await expect(catalog.read()).resolves.toMatchObject({ ok: false, error: { code: 'HARNESS_UNAVAILABLE' } })
        const shared = { supportsCarrier: true, createPeer() { return shared } }
        const rejected = new HarnessSessionCatalog(shared as unknown as LocalTypertGateway, { retryDelay: async () => {} })
        expect(rejected.serves()).toBe(false)
        await catalog.stop()
        await rejected.stop()
      } },
    ])
  })

  it('serves full lists from the catalogue and leaves pagination on the Gateway', async () => {
    const harness = catalogHarness()
    const rows = [
      ...Array.from({ length: 2048 }, (_, index) => ({
        sessionId: `root-${index}`,
        updatedAt: index,
        ...(index === 0 ? { projections: { values: { title: 'Named', secret: 'x'.repeat(5000) } } } : {}),
      })),
      { sessionId: 'child', parentSessionId: 'root-0', updatedAt: 9_999, cwd: '/child' },
    ]
    harness.setResult({ ok: true, value: { items: rows } })
    await warm(harness)
    expect(itemsOf(await harness.catalog.read())).toHaveLength(2049)
    const bridgeDispatch = vi.fn(async () => ({ ok: true as const, value: { items: [{ sessionId: 'page' }] } }))
    const bridge = new HarnessRemoteBridge(
      { supportsCarrier: true, dispatch: bridgeDispatch, failure: () => ({ code: 'FAILED', message: '', details: {} }) } as unknown as LocalTypertGateway,
      vi.fn(async () => undefined),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      harness.catalog,
    )
    const listed = await bridge.call({ endpoint: 'session/list', payload: { args: {} } })
    const listedItems = itemsOf(listed)
    expect(listedItems).toHaveLength(2048)
    expect(listedItems.some(row => row.sessionId === 'child')).toBe(false)
    expect(listedItems[0]).toMatchObject({ sessionId: 'root-0', title: 'Named' })
    expect((listedItems[0]?.projections as { values: Record<string, unknown> }).values.secret).toBeUndefined()
    expect((listedItems[0]?.projections as { values: Record<string, unknown> }).values.title).toBe('Named')
    const cached = itemsOf(await harness.catalog.read())
    expect(cached).toHaveLength(2049)
    expect(cached.find(row => row.sessionId === 'child')).toMatchObject({ cwd: '/child' })
    expect((cached.find(row => row.sessionId === 'root-0')?.projections as { values: Record<string, unknown> }).values.secret).toHaveLength(5000)
    await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
    await bridge.call({ endpoint: 'session/list', payload: { args: { request: {} } } })
    expect(harness.dispatches).toBe(1)
    expect(bridgeDispatch).not.toHaveBeenCalled()

    await bridge.call({ endpoint: 'session/list', payload: { args: { _request: { cursor: 'page-2' } } } })
    await bridge.call({ endpoint: 'session/list', payload: { args: { __remoteCapabilityProbe: true } } })
    expect(bridgeDispatch).toHaveBeenNthCalledWith(1, 'session/list', { args: { _request: { cursor: 'page-2' } } }, expect.any(AbortSignal))
    expect(bridgeDispatch).toHaveBeenNthCalledWith(2, 'session/list', { args: { __remoteCapabilityProbe: true } }, expect.any(AbortSignal))
    expect(harness.dispatches).toBe(1)
    expect(isFullSessionListPayload({ args: {} })).toBe(true)
    expect(isFullSessionListPayload({ args: { _request: {} } })).toBe(true)
    expect(isFullSessionListPayload({ args: { request: {} } })).toBe(true)
    expect(isFullSessionListPayload({ args: { _request: { cursor: 'page-2' } } })).toBe(false)
    expect(isFullSessionListPayload({ args: { __remoteCapabilityProbe: true } })).toBe(false)
    await harness.catalog.stop()
  })

  it('keeps the Gateway list shape for third-party clients', async () => {
    const arrayHarness = catalogHarness()
    arrayHarness.setResult({ ok: true, value: [{ sessionId: 'raw', cwd: '/raw', updatedAt: 1 }] })
    await warm(arrayHarness)
    const listed = await arrayHarness.catalog.read()
    expect(listed).toEqual({ ok: true, value: [{ sessionId: 'raw', cwd: '/raw', updatedAt: 1 }] })
    if (listed.ok && Array.isArray(listed.value)) listed.value[0] = { sessionId: 'changed' }
    expect(await arrayHarness.catalog.read()).toEqual({ ok: true, value: [{ sessionId: 'raw', cwd: '/raw', updatedAt: 1 }] })
    expect(arrayHarness.dispatches).toBe(1)
    await arrayHarness.catalog.stop()

    const sessionsHarness = catalogHarness()
    sessionsHarness.setResult({ ok: true, value: { sessions: [{ sessionId: 's', cwd: '/s' }], nextCursor: 'next' } })
    await warm(sessionsHarness)
    expect(await sessionsHarness.catalog.read()).toEqual({
      ok: true,
      value: { sessions: [{ sessionId: 's', cwd: '/s' }], nextCursor: 'next' },
    })
    expect((await sessionsHarness.catalog.read()).ok).toBe(true)
    expect(sessionsHarness.dispatches).toBe(1)
    await sessionsHarness.catalog.stop()

    const blocked = catalogHarness()
    const peer = {
      supportsCarrier: true,
      async dispatch() {
        blocked.dispatches += 1
        return { ok: true as const, value: { items: [{ sessionId: 'kept', cwd: '/kept', updatedAt: 2 }], nextCursor: null } }
      },
      open() {
        throw Object.assign(new Error('forwarded Remote events require interactions=answer'), { code: 'gateway/interactions-forbidden' })
      },
      failure: () => ({ code: 'UPSTREAM', message: 'failed', details: {} }),
      async dispose() {},
    }
    const gateway = { supportsCarrier: true, createPeer: () => peer }
    const catalog = new HarnessSessionCatalog(gateway as unknown as LocalTypertGateway, { retryDelay: async () => {} })
    catalog.start()
    await flush()
    expect(itemsOf(await catalog.read())).toEqual([{ sessionId: 'kept', cwd: '/kept', updatedAt: 2 }])
    catalog.observe({ type: 'emit', event: 'api-session/updated', args: [{ sessionId: 'kept', title: 'Opened' }] })
    await flush()
    expect(itemsOf(await catalog.read())).toEqual([{ sessionId: 'kept', cwd: '/kept', updatedAt: 2, title: 'Opened' }])
    expect(blocked.dispatches).toBe(1)
    const bridgeDispatch = vi.fn(async () => ({ ok: true as const, value: [{ id: 'live' }] }))
    const failed = catalogHarness()
    await warm(failed)
    failed.setResult({ ok: false, error: { code: 'gateway/failed', message: 'no', details: {} } })
    const bridge = new HarnessRemoteBridge(
      { supportsCarrier: true, dispatch: bridgeDispatch, failure: () => ({ code: 'FAILED', message: '', details: {} }) } as unknown as LocalTypertGateway,
      vi.fn(async () => undefined),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      failed.catalog,
    )
    await expect(bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })).resolves.toEqual({
      ok: true,
      value: [{ id: 'live' }],
    })
    expect(bridgeDispatch).toHaveBeenCalledOnce()
    await catalog.stop()
    await failed.catalog.stop()
  })

  it('refetches when session/control names a session the snapshot does not have', async () => {
    const harness = catalogHarness()
    await warm(harness)
    expect(itemsOf(await harness.catalog.read())).toEqual([{ sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 }])
    expect(harness.dispatches).toBe(1)
    const control = harness.streams.find(stream => stream.endpoint === 'session/control')
    expect(control).toBeDefined()
    control?.push({ type: 'projection', sessionId: 'a', seq: 2, changes: [{ key: 'title', val: 'Still A' }] })
    control?.push({
      type: 'baseline',
      value: { projections: { a: { asOfSeq: 2, values: { title: 'Still A' } } } },
    })
    await flush()
    expect(harness.dispatches).toBe(1)

    harness.setResult({ ok: true, value: { items: [
      { sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 },
      { sessionId: 'new', cwd: '/new', title: 'New', updatedAt: 11 },
    ] } })
    control?.push({ type: 'projection', sessionId: 'new', seq: 1, changes: [{ key: 'title', val: 'New' }] })
    await flush()
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a', 'new'])
    expect(harness.dispatches).toBe(2)
    control?.push({ type: 'projection', sessionId: 'new', seq: 2, changes: [{ key: 'title', val: 'Renamed' }] })
    await flush()
    expect(harness.dispatches).toBe(2)
    await harness.catalog.stop()
  })

  it('publishes a new session from the connection that created it', async () => {
    const harness = catalogHarness()
    await warm(harness)
    await harness.catalog.read()
    const bridgeDispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'session/list') {
        return { ok: true as const, value: { items: [
          { sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 },
          { sessionId: 'created', cwd: '/created', title: 'Created', updatedAt: 12 },
        ] } }
      }
      return { ok: true as const, value: { sessionId: 'created' } }
    })
    const bridge = new HarnessRemoteBridge(
      { supportsCarrier: true, dispatch: bridgeDispatch, failure: () => ({ code: 'FAILED', message: '', details: {} }) } as unknown as LocalTypertGateway,
      vi.fn(async () => undefined),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      harness.catalog,
    )
    await bridge.call({ endpoint: 'session/create', payload: { args: { request: { workspaceId: 'w' } } } })
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a', 'created'])
    expect(harness.dispatches).toBe(1)
    expect(bridgeDispatch).toHaveBeenCalledTimes(2)
    await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
    expect(harness.dispatches).toBe(1)
    expect(bridgeDispatch).toHaveBeenCalledTimes(2)
    await harness.catalog.stop()
  })

  it('retries the creating connection when its first list omits the new session', async () => {
    const harness = catalogHarness()
    await warm(harness)
    await harness.catalog.read()
    let lists = 0
    const bridgeDispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'session/list') {
        lists += 1
        const items = [{ sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 }]
        if (lists > 1) items.push({ sessionId: 'created', cwd: '/created', title: 'Created', updatedAt: 12 })
        return { ok: true as const, value: { items } }
      }
      return { ok: true as const, value: { sessionId: 'created' } }
    })
    const bridge = new HarnessRemoteBridge(
      { supportsCarrier: true, dispatch: bridgeDispatch, failure: () => ({ code: 'FAILED', message: '', details: {} }) } as unknown as LocalTypertGateway,
      vi.fn(async () => undefined),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      harness.catalog,
    )
    await bridge.call({ endpoint: 'session/create', payload: { args: { request: { workspaceId: 'w' } } } })
    expect(lists).toBe(2)
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a', 'created'])
    expect(harness.dispatches).toBe(1)
    await bridge.call({ endpoint: 'session/list', payload: { args: {} } })
    expect(lists).toBe(2)
    await harness.catalog.stop()
  })

  it('does not keep a stale catalogue when the new session is still absent', async () => {
    const harness = catalogHarness()
    await warm(harness)
    await harness.catalog.read()
    let showCreated = false
    const bridgeDispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'session/list') {
        const items = [{ sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 }]
        if (showCreated) items.push({ sessionId: 'created', cwd: '/created', title: 'Created', updatedAt: 12 })
        return { ok: true as const, value: { items } }
      }
      if (endpoint === 'session/fork') return { ok: true as const, value: { session: { sessionId: 'created' } } }
      return { ok: true as const, value: { sessionId: 'created' } }
    })
    const bridge = new HarnessRemoteBridge(
      { supportsCarrier: true, dispatch: bridgeDispatch, failure: () => ({ code: 'FAILED', message: '', details: {} }) } as unknown as LocalTypertGateway,
      vi.fn(async () => undefined),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      harness.catalog,
    )
    await bridge.call({ endpoint: 'session/fork', payload: { args: { request: { sessionId: 'a' } } } })
    const missed = await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
    expect(itemsOf(missed).map(row => row.sessionId)).toEqual(['a'])
    showCreated = true
    const found = await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
    expect(itemsOf(found).map(row => row.sessionId)).toEqual(['a', 'created'])
    const cached = await bridge.call({ endpoint: 'session/list', payload: { args: { request: {} } } })
    expect(itemsOf(cached).map(row => row.sessionId)).toEqual(['a', 'created'])
    expect(bridgeDispatch.mock.calls.filter(([endpoint]) => endpoint === 'session/list')).toHaveLength(4)
    await harness.catalog.stop()
  })

  it('keeps a just-created session when a later catalogue read is stale', async () => {
    const harness = catalogHarness()
    await warm(harness)
    await harness.catalog.read()
    const bridgeDispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'session/list') {
        return { ok: true as const, value: { items: [
          { sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 },
          { sessionId: 'created', cwd: '/created', title: 'Created', updatedAt: 12 },
        ] } }
      }
      return { ok: true as const, value: { sessionId: 'created' } }
    })
    const bridge = new HarnessRemoteBridge(
      { supportsCarrier: true, dispatch: bridgeDispatch, failure: () => ({ code: 'FAILED', message: '', details: {} }) } as unknown as LocalTypertGateway,
      vi.fn(async () => undefined),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      harness.catalog,
    )
    await bridge.call({ endpoint: 'session/create', payload: { args: { request: { workspaceId: 'w' } } } })
    harness.setResult({ ok: true, value: { items: [
      { sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 },
      { sessionId: 'other', cwd: '/other', title: 'Other', updatedAt: 13 },
    ] } })
    const control = harness.streams.find(stream => stream.endpoint === 'session/control')
    control?.push({ type: 'projection', sessionId: 'other', seq: 1, changes: [{ key: 'title', val: 'Other' }] })
    await flush()
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a', 'created', 'other'])
    await harness.catalog.stop()
  })

  it('applies a forwarded session add before the catalogue event stream is ready', async () => {
    const harness = catalogHarness()
    harness.catalog.start()
    await flush()
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a'])
    harness.catalog.observe({ type: 'emit', event: 'api-session/added', args: [{ sessionId: 'b', cwd: '/b', updatedAt: 4 }] })
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a', 'b'])
    expect(harness.dispatches).toBe(2)
    harness.streams.find(stream => stream.endpoint === '$events')?.push({ type: 'ready', clientId: 'client' })
    await flush()
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a', 'b'])
    await harness.catalog.read()
    expect(harness.dispatches).toBe(3)
    await harness.catalog.stop()
  })

  it('reads again when session/control names a session the list did not contain yet', async () => {
    let releaseRetry = () => {}
    const harness = catalogHarness({
      controlRetryDelay: () => new Promise(resolve => { releaseRetry = resolve }),
    })
    await warm(harness)
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a'])
    const control = harness.streams.find(stream => stream.endpoint === 'session/control')
    control?.push({ type: 'projection', sessionId: 'late', seq: 1, changes: [{ key: 'title', val: 'Late' }] })
    await flush()
    expect(harness.dispatches).toBe(3)
    harness.setResult({ ok: true, value: { items: [
      { sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 },
      { sessionId: 'late', cwd: '/late', title: 'Late', updatedAt: 30 },
    ] } })
    releaseRetry()
    await flush()
    expect(itemsOf(await harness.catalog.read()).map(row => row.sessionId)).toEqual(['a', 'late'])
    expect(harness.dispatches).toBe(4)
    control?.push({ type: 'projection', sessionId: 'late', seq: 2, changes: [{ key: 'title', val: 'Later' }] })
    await flush()
    expect(harness.dispatches).toBe(4)
    await harness.catalog.stop()
  })

  it('refreshes from a forwarded session/control frame before the phone lists again', async () => {
    const harness = catalogHarness()
    await warm(harness)
    await harness.catalog.read()
    let control: FrameStream | undefined
    const bridge = new HarnessRemoteBridge(
      {
        supportsCarrier: true,
        async dispatch() {
          return { ok: true as const, value: { items: [] } }
        },
        open() {
          control = new FrameStream()
          return control
        },
        failure: () => ({ code: 'FAILED', message: '', details: {} }),
      } as unknown as LocalTypertGateway,
      vi.fn(async () => undefined),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      harness.catalog,
    )
    await bridge.openStream({ streamId: 'control-1', endpoint: 'session/control', payload: { args: {} } })
    harness.setResult({ ok: true, value: { items: [
      { sessionId: 'a', cwd: '/work', title: 'A', updatedAt: 10 },
      { sessionId: 'from-desktop', cwd: '/desk', title: 'Desktop', updatedAt: 20 },
    ] } })
    control?.push({ type: 'projection', sessionId: 'from-desktop', seq: 1, changes: [{ key: 'title', val: 'Desktop' }] })
    await flush()
    const listed = await bridge.call({ endpoint: 'session/list', payload: { args: {} } })
    expect(itemsOf(listed).map(row => row.sessionId)).toEqual(['a', 'from-desktop'])
    expect(harness.dispatches).toBe(2)
    await harness.catalog.stop()
  })
})

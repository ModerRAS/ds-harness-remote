import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'

/**
 * Process-wide Harness `session/list` catalogue.
 *
 * The fill uses this object's lifetime, not the remote connection that asked
 * for the list. A dropped phone or the bridge's 60s RPC timeout ends that
 * caller's wait and leaves the DSH read running.
 *
 * A `interactions: 'none'` peer cannot subscribe to `$events`, so a snapshot
 * taken at startup would hide every session created afterwards. Membership
 * refresh comes from this peer's own `session/control` stream, from control
 * frames already being forwarded to a phone, and from forwarded `$events`.
 * `session/create` and `session/fork` commit on the connection Peer. That
 * Peer reads `session/list` and installs the row before the RPC returns, so
 * the phone's follow-up list is a cache hit. A catalogue read that still
 * lacks a session just created is not published.
 */
export class HarnessSessionCatalog {
  private readonly lifetime = new AbortController()
  private readonly retryDelay: ((attempt: number) => Promise<void>) | undefined
  private readonly controlRetryDelay: ((attempt: number) => Promise<void>) | undefined
  private peer: LocalTypertGateway | undefined
  private peerAttempted = false
  private stopped = false
  private loop: Promise<void> | undefined
  private controlLoop: Promise<void> | undefined
  private generation = 0
  private eventsReady = false
  private published = false
  /** Official Gateway rejects `$events` on `interactions: 'none'`. The list still publishes. */
  private eventsBlocked = false
  /** A newer catalogue read was requested while a fill was already running. */
  private refreshAgain = false
  /** The in-flight fill missed a control-plane session id and may re-read once. */
  private controlFollowUp = false
  /** The in-flight fill missed a session created on the connection Peer and may re-read once. */
  private requiredFollowUp = false
  private readonly pendingControlIds = new Set<string>()
  private readonly controlMisses = new Map<string, number>()
  /** Control ids that stayed missing. The value is the timestamp when another frame may refresh. */
  private readonly ignoredControlUntil = new Map<string, number>()
  /** Session ids that must be in the next published snapshot. */
  private readonly requiredSessionIds = new Set<string>()
  /**
   * Sessions published from the connection that created them. A later catalogue
   * read can still be the pre-commit index; it must not replace these rows
   * until a read actually contains them.
   */
  private readonly installedSessionIds = new Set<string>()
  private controlRetry: Promise<void> | undefined
  private controlRetryToken = 0
  private rows: Record<string, unknown>[] = []
  private shape: ListShape = { kind: 'items', extras: {} }
  private buffer: SessionPatch[] = []
  private fill: Promise<TypertRpcResult> | undefined

  constructor(
    private readonly gateway: LocalTypertGateway | undefined,
    options: {
      retryDelay?: (attempt: number) => Promise<void>
      controlRetryDelay?: (attempt: number) => Promise<void>
    } = {},
  ) {
    this.retryDelay = options.retryDelay
    this.controlRetryDelay = options.controlRetryDelay
  }

  /** True when a dedicated read-only Peer can own the fill and `$events`. */
  serves(): boolean {
    return this.ensurePeer() !== undefined
  }

  start(): void {
    if (this.stopped || this.loop !== undefined) return
    if (this.ensurePeer() === undefined) return
    this.loop = this.runLoop()
    this.controlLoop = this.runControlLoop()
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.invalidate()
    this.lifetime.abort()
    await Promise.all([this.loop, this.controlLoop].map(task => task?.catch(() => undefined)))
    this.loop = undefined
    this.controlLoop = undefined
    const peer = this.peer
    this.peer = undefined
    await peer?.dispose?.().catch(() => undefined)
  }

  /** Published snapshot only. Does not start a catalogue fill. */
  warmSnapshot(): TypertRpcResult | undefined {
    if (this.stopped || !this.published) return undefined
    return presentList(this.shape, this.rows)
  }

  async read(caller?: AbortSignal): Promise<TypertRpcResult> {
    throwIfAborted(caller)
    if (!this.serves()) {
      return { ok: false, error: { code: 'HARNESS_UNAVAILABLE', message: 'The Host Harness gateway is unavailable.', details: {} } }
    }
    this.start()
    if (this.published) return presentList(this.shape, this.rows)
    let current = this.fill ?? this.beginFill()
    let result = await waitForCaller(current, caller)
    // A create or a control-plane hint can replace the fill while this caller waits.
    for (let hop = 0; hop < 4 && !this.published; hop += 1) {
      const next = this.fill
      if (next !== undefined && next !== current) {
        current = next
        result = await waitForCaller(current, caller)
        continue
      }
      const retry = this.controlRetry
      if (retry === undefined) break
      await waitForCaller(retry.then(() => ({ ok: true as const })), caller)
      const retried = this.fill
      if (retried === undefined || retried === current) break
      current = retried
      result = await waitForCaller(current, caller)
    }
    if (this.published) return presentList(this.shape, this.rows)
    return result
  }

  /**
   * Apply one `$events` frame already forwarded to an authenticated client.
   * A `interactions: 'none'` peer cannot open `$events` itself, and that
   * peer's handshake must not drop an add the phone has already seen.
   */
  observe(frame: unknown): void {
    if (this.stopped) return
    const patch = parseSessionPatch(frame)
    if (patch !== undefined) this.ingestForwarded(patch)
  }

  /**
   * A `session/control` baseline or projection names a live session. When that
   * session is missing from the snapshot, the snapshot is stale.
   */
  noteControlFrame(frame: unknown): void {
    if (this.stopped) return
    const ids = controlSessionIds(frame)
    if (ids.length === 0) return
    let missing = false
    for (const id of ids) {
      if (this.controlIgnored(id) || this.hasSession(id)) continue
      if (this.controlMisses.has(id) && this.controlRetry !== undefined) continue
      this.pendingControlIds.add(id)
      missing = true
    }
    if (!missing || !this.published) return
    this.queueRefresh()
  }

  /**
   * `session/create` and `session/fork` commit on the connection Peer. Hold
   * the snapshot so the next list cannot be the rows from before that commit.
   * The connection Peer installs the list that contains `sessionId`; this
   * does not start a catalogue-peer read, which can lag the commit.
   */
  expectSession(sessionId: string): void {
    if (this.stopped || sessionId.length === 0 || !this.serves()) return
    this.requiredSessionIds.add(sessionId)
    this.holdSnapshot()
  }

  /**
   * Merge an authoritative `session/list` into the snapshot. The list has to
   * contain every session {@link expectSession} is waiting for. Rows already
   * known stay, so one connection's visibility filter cannot wipe the catalogue.
   */
  install(result: TypertRpcResult): boolean {
    if (this.stopped || !result.ok) return false
    const captured = captureList(result)
    if (captured === undefined) return false
    if (this.missingIds(captured.rows, this.requiredSessionIds).length > 0) return false
    let merged = this.rows.slice()
    for (const row of captured.rows) merged = applyPatch(merged, { kind: 'upsert', row })
    const buffered = this.buffer.splice(0)
    for (const patch of buffered) merged = applyPatch(merged, patch)
    this.generation += 1
    this.refreshAgain = false
    this.rows = merged
    this.shape = captured.shape
    this.published = true
    this.requiredFollowUp = false
    this.controlFollowUp = false
    for (const id of this.requiredSessionIds) {
      if (this.hasSession(id)) this.installedSessionIds.add(id)
    }
    if (this.installedSessionIds.size > 256) this.installedSessionIds.clear()
    this.settlePresentSessions()
    return true
  }

  /** True when `result` omits a session that was just created on a connection Peer. */
  missingRequired(result: TypertRpcResult): boolean {
    if (this.requiredSessionIds.size === 0) return false
    const captured = captureList(result)
    if (captured === undefined) return true
    return this.missingIds(captured.rows, this.requiredSessionIds).length > 0
  }

  /** True while a created session still has to appear before the snapshot may be served. */
  pendingCreatedSession(): boolean {
    return this.requiredSessionIds.size > 0
  }

  /**
   * `session/create` and `session/fork` commit on the connection Peer before
   * the phone reads `session/list`. Drop the published bit so that read waits
   * for a list that contains the new session. Callers that know the new id
   * use {@link expectSession} instead of this catalogue-peer reread.
   */
  noteMembershipChanged(): void {
    if (this.stopped || !this.serves()) return
    this.queueRefresh()
  }

  private beginFill(): Promise<TypertRpcResult> {
    const generation = this.generation
    const promise = this.executeFill(generation).finally(() => {
      if (this.fill === promise) this.fill = undefined
      if (!this.refreshAgain || this.stopped || this.fill !== undefined) return
      // A connection Peer already installed a newer snapshot. Do not drop it.
      if (this.published && this.generation !== generation) {
        this.refreshAgain = false
        return
      }
      this.refreshAgain = false
      if (this.published) this.holdSnapshot()
      void this.beginFill()
    })
    this.fill = promise
    return promise
  }

  private async executeFill(generation: number): Promise<TypertRpcResult> {
    let result: TypertRpcResult
    try {
      result = await this.readOfficialList()
    } catch (error) {
      if (this.lifetime.signal.aborted || this.stopped) throw error
      return { ok: false, error: { code: 'FAILED', message: 'The session catalog read failed.', details: {} } }
    }
    if (!result.ok) return result
    const captured = captureList(result)
    if (captured === undefined) return result
    // A superseded fill must leave buffered `$events` patches for the next read.
    if (!this.canPublish(generation) || this.refreshAgain) {
      return presentList(captured.shape, this.preview(captured.rows))
    }
    let next = captured.rows
    const buffered = this.buffer.splice(0)
    for (const patch of buffered) next = applyPatch(next, patch)
    if (!this.canPublish(generation) || this.refreshAgain) {
      // The next fill still needs patches that arrived while this read was in flight.
      this.buffer = [...buffered, ...this.buffer]
      return presentList(captured.shape, next)
    }
    if (next.length === 0 && this.rows.length > 0 && this.seekingSession()) {
      this.buffer = [...buffered, ...this.buffer]
      return presentList(this.shape, this.preview(this.rows))
    }
    if (this.missingIds(next, this.requiredSessionIds).length > 0) {
      this.buffer = [...buffered, ...this.buffer]
      if (!this.requiredFollowUp) {
        this.requiredFollowUp = true
        return this.executeFill(generation)
      }
      this.requiredFollowUp = false
      return presentList(captured.shape, next)
    }
    const omittedInstalled = [...this.installedSessionIds].filter(id => !next.some(row => row.sessionId === id))
    if (omittedInstalled.length > 0) {
      let merged = this.rows.slice()
      for (const row of next) merged = applyPatch(merged, { kind: 'upsert', row })
      next = merged
    } else {
      this.installedSessionIds.clear()
    }
    this.rows = next
    this.shape = captured.shape
    this.published = true
    this.requiredFollowUp = false
    this.settlePresentSessions()
    if (this.pendingControlIds.size > 0 && !this.controlFollowUp) {
      this.holdSnapshot()
      this.controlFollowUp = true
      return this.executeFill(this.generation)
    }
    if (this.pendingControlIds.size > 0) {
      const missed = [...this.pendingControlIds]
      this.pendingControlIds.clear()
      this.controlFollowUp = false
      if (this.noteControlMisses(missed)) {
        this.published = false
        this.generation += 1
        return presentList(captured.shape, next)
      }
    }
    this.controlFollowUp = false
    return presentList(this.shape, this.rows)
  }

  /** Read `session/list`. A hunt for a missing session uses a one-shot peer when the gateway can mint one. */
  private async readOfficialList(): Promise<TypertRpcResult> {
    const live = this.ensurePeer()
    if (live === undefined) {
      return { ok: false, error: { code: 'HARNESS_UNAVAILABLE', message: 'The Host Harness gateway is unavailable.', details: {} } }
    }
    if (this.seekingSession()) {
      const fresh = await this.readOnFreshPeer()
      const captured = fresh?.ok === true ? captureList(fresh) : undefined
      // An empty one-shot peer is not a catalogue. Fall through to the long-lived peer
      // when this process already has rows, and also when the one-shot read failed.
      if (fresh?.ok === true && captured !== undefined && (captured.rows.length > 0 || this.rows.length === 0)) return fresh
    }
    try {
      return await live.dispatch('session/list', { args: { _request: {} } }, this.lifetime.signal)
    } catch (error) {
      if (this.lifetime.signal.aborted || this.stopped) throw error
      return { ok: false, error: describeFailure(live, error) }
    }
  }

  private seekingSession(): boolean {
    return this.requiredSessionIds.size > 0 || this.pendingControlIds.size > 0 || this.controlMisses.size > 0
  }

  private async readOnFreshPeer(): Promise<TypertRpcResult | undefined> {
    let created: LocalTypertGateway | undefined
    try {
      created = this.gateway?.createPeer?.({ interactions: 'none' })
    } catch {
      return undefined
    }
    if (created === undefined || created === this.gateway || created === this.peer) return undefined
    try {
      return await created.dispatch('session/list', { args: { _request: {} } }, this.lifetime.signal)
    } catch (error) {
      if (this.lifetime.signal.aborted || this.stopped) throw error
      return undefined
    } finally {
      await created.dispose?.().catch(() => undefined)
    }
  }

  private canPublish(generation: number): boolean {
    return generation === this.generation && !this.stopped && (this.eventsReady || this.eventsBlocked)
  }

  private async runLoop(): Promise<void> {
    let attempt = 0
    while (!this.stopped) {
      const peer = this.ensurePeer()
      if (peer === undefined) return
      try {
        await this.consumeOnce(peer)
      } catch (error) {
        // The official Gateway refuses `$events` unless the Peer can answer.
        // Retrying that open only invalidates a list the client still needs.
        if (isInteractionsForbidden(error)) {
          this.eventsBlocked = true
          return
        }
      }
      if (this.stopped) return
      this.invalidate()
      attempt += 1
      await this.pauseBeforeRetry(attempt)
      if (this.stopped) return
    }
  }

  private async runControlLoop(): Promise<void> {
    let attempt = 0
    while (!this.stopped) {
      const peer = this.ensurePeer()
      if (peer === undefined) return
      let failed = false
      try {
        await this.consumeControl(peer)
      } catch (error) {
        if (this.stopped || this.lifetime.signal.aborted) return
        // `session/control` is the passive membership feed. A Gateway that
        // cannot serve it must not spin, and must not drop a list `$events`
        // is still patching.
        if (isTerminalControlError(error)) return
        failed = true
      }
      if (this.stopped) return
      attempt = failed ? attempt + 1 : 1
      await this.pauseBeforeRetry(attempt)
    }
  }

  private async consumeControl(peer: LocalTypertGateway): Promise<void> {
    const controller = new AbortController()
    const onStop = () => controller.abort()
    if (this.lifetime.signal.aborted) return
    this.lifetime.signal.addEventListener('abort', onStop, { once: true })
    let iterator: AsyncIterator<unknown> | undefined
    try {
      const source = await peer.open('session/control', { args: {} }, controller.signal)
      iterator = source[Symbol.asyncIterator]()
      while (!this.stopped) {
        const next = await nextFrame(iterator, this.lifetime.signal)
        if (next.done || this.stopped) return
        this.noteControlFrame(next.value)
      }
    } finally {
      this.lifetime.signal.removeEventListener('abort', onStop)
      await iterator?.return?.().catch(() => undefined)
    }
  }

  private queueRefresh(): void {
    if (this.stopped || !this.serves()) return
    if (this.fill !== undefined) {
      this.refreshAgain = true
      this.holdSnapshot()
      return
    }
    this.holdSnapshot()
    void this.beginFill()
  }

  private hasSession(sessionId: string): boolean {
    return this.rows.some(row => row.sessionId === sessionId)
  }

  private missingIds(rows: readonly Record<string, unknown>[], ids: ReadonlySet<string>): string[] {
    if (ids.size === 0) return []
    const present = new Set(rows.map(row => row.sessionId))
    return [...ids].filter(id => !present.has(id))
  }

  private settlePresentSessions(): void {
    for (const id of this.pendingControlIds) {
      if (!this.hasSession(id)) continue
      this.pendingControlIds.delete(id)
      this.controlMisses.delete(id)
      this.ignoredControlUntil.delete(id)
    }
    for (const id of this.requiredSessionIds) {
      if (this.hasSession(id)) this.requiredSessionIds.delete(id)
    }
    for (const id of this.controlMisses.keys()) {
      if (!this.hasSession(id)) continue
      this.controlMisses.delete(id)
      this.ignoredControlUntil.delete(id)
    }
  }

  private controlIgnored(id: string): boolean {
    const until = this.ignoredControlUntil.get(id)
    if (until === undefined) return false
    if (until <= Date.now()) {
      this.ignoredControlUntil.delete(id)
      return false
    }
    return true
  }

  /** @returns true when another read is still scheduled. */
  private noteControlMisses(ids: readonly string[]): boolean {
    let waiting = false
    for (const id of ids) {
      const count = (this.controlMisses.get(id) ?? 0) + 1
      if (count >= 3) {
        this.controlMisses.delete(id)
        this.ignoredControlUntil.set(id, Date.now() + 5_000)
        if (this.ignoredControlUntil.size > 1024) this.ignoredControlUntil.clear()
        continue
      }
      this.controlMisses.set(id, count)
      waiting = true
    }
    if (waiting) this.scheduleControlRetry()
    return waiting
  }

  private scheduleControlRetry(): void {
    if (this.controlRetry !== undefined || this.stopped) return
    const token = this.controlRetryToken
    const delay = this.controlRetryDelay ?? ((attempt: number) => this.pauseBeforeRetry(attempt))
    this.controlRetry = delay(1).then(() => {
      if (this.controlRetryToken === token) this.controlRetry = undefined
      if (this.stopped || token !== this.controlRetryToken || this.controlMisses.size === 0) return
      this.queueRefresh()
    }, () => {
      if (this.controlRetryToken === token) this.controlRetry = undefined
    })
  }

  /** Unpublish without forgetting rows the next authoritative list still needs to merge. */
  private holdSnapshot(): void {
    this.generation += 1
    this.published = false
    this.controlFollowUp = false
    this.requiredFollowUp = false
  }

  private preview(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
    let next = rows.map(row => ({ ...row }))
    for (const patch of this.buffer) next = applyPatch(next, patch)
    return next
  }

  private async consumeOnce(peer: LocalTypertGateway): Promise<void> {
    const controller = new AbortController()
    const onStop = () => controller.abort()
    if (this.lifetime.signal.aborted) return
    this.lifetime.signal.addEventListener('abort', onStop, { once: true })
    let iterator: AsyncIterator<unknown> | undefined
    try {
      const source = await peer.open('$events', { args: {} }, controller.signal)
      iterator = source[Symbol.asyncIterator]()
      let ready = false
      while (!this.stopped) {
        const next = await nextFrame(iterator, this.lifetime.signal)
        if (next.done || this.stopped) return
        if (!ready) {
          if (isReadyFrame(next.value)) {
            ready = true
            this.eventsReady = true
          }
          continue
        }
        const patch = parseSessionPatch(next.value)
        if (patch !== undefined) this.ingest(patch)
      }
    } finally {
      this.lifetime.signal.removeEventListener('abort', onStop)
      await iterator?.return?.().catch(() => undefined)
    }
  }

  private ingest(patch: SessionPatch): void {
    if (this.stopped || (!this.eventsReady && !this.eventsBlocked)) return
    this.ingestForwarded(patch)
  }

  private ingestForwarded(patch: SessionPatch): void {
    if (this.stopped) return
    if (patch.kind === 'remove') this.installedSessionIds.delete(patch.sessionId)
    if (!this.published) {
      this.buffer.push(patch)
      return
    }
    this.rows = applyPatch(this.rows, patch)
    if (patch.kind === 'upsert') this.settlePresentSessions()
  }

  private invalidate(): void {
    this.generation += 1
    this.eventsReady = false
    this.published = false
    this.rows = []
    this.buffer = []
    this.controlFollowUp = false
    this.requiredFollowUp = false
    this.refreshAgain = false
    this.pendingControlIds.clear()
    this.controlMisses.clear()
    this.controlRetryToken += 1
    this.controlRetry = undefined
  }

  private async pauseBeforeRetry(attempt: number): Promise<void> {
    if (this.retryDelay !== undefined) {
      await this.retryDelay(attempt)
      return
    }
    const delay = Math.min(200 * 2 ** Math.min(Math.max(attempt, 1) - 1, 5), 5_000)
    await new Promise<void>(resolve => {
      if (this.lifetime.signal.aborted) {
        resolve()
        return
      }
      const finish = () => {
        clearTimeout(timer)
        this.lifetime.signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, delay)
      timer.unref?.()
      this.lifetime.signal.addEventListener('abort', finish, { once: true })
    })
  }

  private ensurePeer(): LocalTypertGateway | undefined {
    if (this.stopped) return undefined
    if (this.peer !== undefined) return this.peer
    if (this.peerAttempted) return undefined
    this.peerAttempted = true
    const created = this.gateway?.createPeer?.({ interactions: 'none' })
    if (created === undefined || created === this.gateway) return undefined
    this.peer = created
    return created
  }
}

/** Empty `session/list` bodies used by current clients. Paginated requests stay on the live Gateway. */
export function isFullSessionListPayload(payload: unknown): boolean {
  if (!isRecord(payload) || !isRecord(payload.args)) return false
  const top = Object.keys(payload)
  if (top.length !== 1 || top[0] !== 'args') return false
  const keys = Object.keys(payload.args)
  if (keys.length === 0) return true
  if (keys.length !== 1) return false
  const key = keys[0]
  if (key !== '_request' && key !== 'request') return false
  const request = payload.args[key]
  return isRecord(request) && Object.keys(request).length === 0
}

type SessionPatch =
  | { kind: 'upsert'; row: Record<string, unknown> }
  | { kind: 'remove'; sessionId: string }
  | { kind: 'status'; sessionId: string; running: boolean }
  | { kind: 'activity'; sessionId: string; updatedAt: number }

function parseSessionPatch(frame: unknown): SessionPatch | undefined {
  if (!isRecord(frame) || frame.type !== 'emit' || typeof frame.event !== 'string' || !Array.isArray(frame.args)) return undefined
  const args = frame.args
  switch (frame.event) {
    case 'api-session/added':
    case 'api-session/updated': {
      const row = copyRow(args[0])
      return typeof row?.sessionId === 'string' && row.sessionId.length > 0 ? { kind: 'upsert', row } : undefined
    }
    case 'api-session/removed': {
      const sessionId = args[0]
      return typeof sessionId === 'string' && sessionId.length > 0 ? { kind: 'remove', sessionId } : undefined
    }
    case 'api-session/status': {
      const sessionId = args[0]
      const running = args[1]
      return typeof sessionId === 'string' && sessionId.length > 0 && typeof running === 'boolean'
        ? { kind: 'status', sessionId, running }
        : undefined
    }
    case 'api-session/activity': {
      const sessionId = args[0]
      const updatedAt = args[1]
      return typeof sessionId === 'string' && sessionId.length > 0 && typeof updatedAt === 'number' && Number.isFinite(updatedAt)
        ? { kind: 'activity', sessionId, updatedAt }
        : undefined
    }
    default:
      return undefined
  }
}

function applyPatch(rows: readonly Record<string, unknown>[], patch: SessionPatch): Record<string, unknown>[] {
  switch (patch.kind) {
    case 'upsert': {
      const index = rows.findIndex(row => row.sessionId === patch.row.sessionId)
      if (index < 0) return [...rows, { ...patch.row }]
      const next = rows.slice()
      next[index] = { ...rows[index], ...patch.row }
      return next
    }
    case 'remove':
      return rows.filter(row => row.sessionId !== patch.sessionId)
    case 'status': {
      const index = rows.findIndex(row => row.sessionId === patch.sessionId)
      if (index < 0) return rows.slice()
      const next = rows.slice()
      next[index] = { ...rows[index], running: patch.running }
      return next
    }
    case 'activity': {
      const index = rows.findIndex(row => row.sessionId === patch.sessionId)
      if (index < 0) return rows.slice()
      const current = rows[index]?.updatedAt
      const baseline = typeof current === 'number' && Number.isFinite(current) ? current : Number.NEGATIVE_INFINITY
      if (!(patch.updatedAt > baseline)) return rows.slice()
      const next = rows.slice()
      next[index] = { ...rows[index], updatedAt: patch.updatedAt }
      return next
    }
  }
}

type ListShape =
  | { kind: 'array' }
  | { kind: 'items' | 'sessions'; extras: Record<string, unknown> }

function captureList(result: TypertRpcResult): { rows: Record<string, unknown>[]; shape: ListShape } | undefined {
  if (!result.ok) return undefined
  if (Array.isArray(result.value)) return { rows: rowsFrom(result.value), shape: { kind: 'array' } }
  if (!isRecord(result.value)) return undefined
  if (Array.isArray(result.value.items)) {
    return { rows: rowsFrom(result.value.items), shape: { kind: 'items', extras: extrasExcept(result.value, 'items') } }
  }
  if (Array.isArray(result.value.sessions)) {
    return { rows: rowsFrom(result.value.sessions), shape: { kind: 'sessions', extras: extrasExcept(result.value, 'sessions') } }
  }
  return undefined
}

function presentList(shape: ListShape, rows: readonly Record<string, unknown>[]): TypertRpcResult {
  const items = copyRows(rows)
  if (shape.kind === 'array') return { ok: true, value: items }
  return { ok: true, value: { ...shape.extras, [shape.kind]: items } }
}

function extrasExcept(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const extras: Record<string, unknown> = {}
  for (const [name, item] of Object.entries(value)) {
    if (name === key || name === '__proto__' || name === 'prototype' || name === 'constructor') continue
    extras[name] = item
  }
  return extras
}

function rowsFrom(items: readonly unknown[]): Record<string, unknown>[] {
  return items.flatMap(item => {
    const row = copyRow(item)
    return row === undefined ? [] : [row]
  })
}

function isInteractionsForbidden(error: unknown): boolean {
  return isRecord(error) && error.code === 'gateway/interactions-forbidden'
}

function isTerminalControlError(error: unknown): boolean {
  return isRecord(error) && (
    error.code === 'gateway/interactions-forbidden'
    || error.code === 'gateway/invocation-unavailable'
    || error.code === 'gateway/not-found'
  )
}

function controlSessionIds(frame: unknown): string[] {
  if (!isRecord(frame)) return []
  if (frame.type === 'baseline' && isRecord(frame.value) && isRecord(frame.value.projections)) {
    return Object.keys(frame.value.projections).filter(id =>
      id.length > 0 && id !== '__proto__' && id !== 'prototype' && id !== 'constructor')
  }
  if (frame.type === 'projection' && typeof frame.sessionId === 'string' && frame.sessionId.length > 0) {
    return [frame.sessionId]
  }
  return []
}

function copyRows(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map(row => ({ ...row }))
}

function copyRow(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const row: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue
    row[key] = item
  }
  return row
}

function isReadyFrame(value: unknown): boolean {
  return isRecord(value) && value.type === 'ready'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal)
}

function waitForCaller(fill: Promise<TypertRpcResult>, caller?: AbortSignal): Promise<TypertRpcResult> {
  if (caller === undefined) return fill
  throwIfAborted(caller)
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(abortReason(caller))
    }
    const cleanup = () => caller.removeEventListener('abort', onAbort)
    caller.addEventListener('abort', onAbort, { once: true })
    fill.then(result => {
      cleanup()
      if (caller.aborted) reject(abortReason(caller))
      else resolve(result)
    }, error => {
      cleanup()
      if (caller.aborted) reject(abortReason(caller))
      else reject(error)
    })
  })
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function describeFailure(peer: LocalTypertGateway, error: unknown): { code: string; message: string; details: Record<string, unknown> } {
  try {
    return peer.failure(error)
  } catch {
    return { code: 'FAILED', message: 'The session catalog read failed.', details: {} }
  }
}

function nextFrame(iterator: AsyncIterator<unknown>, signal: AbortSignal): Promise<IteratorResult<unknown>> {
  if (signal.aborted) return Promise.resolve({ value: undefined, done: true })
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (result: IteratorResult<unknown>) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = () => {
      void iterator.return?.().then(() => finish({ value: undefined, done: true }), () => finish({ value: undefined, done: true }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    iterator.next().then(result => finish(result), error => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

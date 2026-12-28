import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { accountDeviceDescriptorSchema, type AccountDeviceDescriptor } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { RefreshPolicy } from './config.js'

const TOKEN_SERIALIZE_CHUNK_SIZE = 512
const TOUCH_DEBOUNCE_MS = 250
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const SAFE_ERROR_CODE = /^[A-Z0-9_]{1,32}$/
const MAX_DEVICES_PER_ACCOUNT = 256
const MAX_TOKENS_PER_ACCOUNT = 16384
const MAX_ACCOUNTS = 128

export function redactPersistError(error: unknown): { errorName: string; errorCode?: string } {
  let errorName = 'Error'
  try {
    const name = error instanceof Error ? error.name : undefined
    if (typeof name === 'string' && SAFE_ERROR_NAME.test(name)) errorName = name
  } catch {
    errorName = 'Error'
  }
  let errorCode: string | undefined
  try {
    const code = (error as { code?: unknown } | null | undefined)?.code
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) errorCode = code
  } catch {
    errorCode = undefined
  }
  return errorCode !== undefined ? { errorName, errorCode } : { errorName }
}

export class ApiError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code) }
}
export const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
export const secret = (): string => randomBytes(32).toString('base64url')
export const equal = (left: string, right: string): boolean => timingSafeEqual(Buffer.from(hash(left)), Buffer.from(hash(right)))

/** Login names are case-insensitive. The stored display string is what membership hashes. */
export function accountKey(name: string): string {
  return name.trim().toLowerCase()
}

const tokenCoreSchema = z.object({
  kind: z.enum(['access', 'refresh']), deviceId: z.string(), expires: z.number(), used: z.boolean(),
  startedAt: z.number().int().optional(),
  recovery: z.object({
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    accessExpires: z.number().int().positive(),
    refreshExpires: z.number().int().positive().optional(),
  }).optional(),
})
const tokenSchema = tokenCoreSchema.extend({ accountKey: z.string().min(1).max(254).optional() })
const savedDeviceSchema = z.object({ descriptor: accountDeviceDescriptorSchema, revoked: z.boolean(), lastSeenAt: z.number() })
const accountSchema = z.object({
  account: z.string().min(1).max(254),
  salt: z.string(),
  verifier: z.string(),
  devices: z.record(z.string(), savedDeviceSchema),
})
const stateV1Schema = z.object({
  version: z.literal(1),
  account: z.string().min(1).max(254),
  salt: z.string(),
  verifier: z.string(),
  devices: z.record(z.string(), savedDeviceSchema),
  tokens: z.record(z.string(), tokenCoreSchema),
})
const stateSchema = z.object({
  version: z.literal(2),
  accounts: z.record(z.string(), accountSchema),
  tokens: z.record(z.string(), tokenSchema),
})
export type SavedDevice = z.infer<typeof savedDeviceSchema>
type SavedToken = Omit<z.infer<typeof tokenSchema>, 'accountKey'> & { accountKey: string }
type AccountRecord = z.infer<typeof accountSchema>
type State = Omit<z.infer<typeof stateSchema>, 'tokens'> & { tokens: Record<string, SavedToken> }
type SaveSnapshot = { accounts?: Record<string, AccountRecord>; tokens?: Record<string, SavedToken> }
type SaveOptions = { fromTouchTimer?: boolean }
type IssuedTokens = { accessToken: string; refreshToken: string; accessTokenExpiresAt: number; refreshTokenExpiresAt: number }
type MutationOptions = { authorize?: () => void; accountKey?: string }
const DAY = 86_400_000
const REFRESH_WINDOW = 30 * DAY
// Legacy rotations kept the exact deadline from the initial grant.
const grantStart = (record: SavedToken) => record.startedAt ?? record.expires - REFRESH_WINDOW

// Domain-separated HMACs keyed by the presented bearer, NOT its stored digest.
// The nonce alone cannot recover credentials from a copy of state.json.
function successor(token: string, nonce: string, deviceId: string) {
  const derive = (kind: string) => createHmac('sha256', token)
    .update(JSON.stringify(['ds-harness-remote/refresh/v1', deviceId, nonce, kind])).digest('base64url')
  return { accessToken: derive('access'), refreshToken: derive('refresh') }
}

function migrateV1(raw: unknown): State {
  const v1 = stateV1Schema.parse(raw)
  const key = accountKey(v1.account)
  if (!key) throw new Error('Invalid stored account.')
  const tokens: State['tokens'] = {}
  for (const [id, token] of Object.entries(v1.tokens)) tokens[id] = { ...token, accountKey: key }
  return {
    version: 2,
    accounts: {
      [key]: { account: v1.account.trim(), salt: v1.salt, verifier: v1.verifier, devices: v1.devices },
    },
    tokens,
  }
}

function ownerKey(token: { deviceId: string; accountKey?: string }, accounts: State['accounts'], fallback: string): string {
  if (token.accountKey) return token.accountKey
  for (const [key, account] of Object.entries(accounts)) {
    if (Object.hasOwn(account.devices, token.deviceId)) return key
  }
  return fallback
}

function loadState(file: string, fallbackKey: string): State | undefined {
  if (!existsSync(file)) return undefined
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }
  const state = raw?.version === 1 ? migrateV1(raw) : stateSchema.parse(raw)
  for (const token of Object.values(state.tokens)) {
    if (!token.accountKey) token.accountKey = ownerKey(token, state.accounts, fallbackKey)
  }
  return state as State
}

/** Single-process store. Only token digests and public identities reach disk. */
export class Store {
  private state: State
  private writeQueue: Promise<void> = Promise.resolve()
  private touchTimer: ReturnType<typeof setTimeout> | undefined
  private touchDirty = false
  /** Seed account used by direct store calls and by DSH_SERVER_ACCOUNT. */
  readonly seedKey: string
  /** Upstream callers receive only the device id. `invalidatedAccount` is set for the duration of the callback. */
  onInvalidate: (deviceId: string) => void = () => {}
  private invalidatedAccount: { accountKey: string; deviceId: string } | undefined
  onPersistError: (error: unknown) => void = error => {
    const { errorName, errorCode } = redactPersistError(error)
    console.error('Store background save failed:', errorCode ? `${errorName} (${errorCode})` : errorName)
  }
  private readonly dummySalt = secret()
  private readonly dummyVerifier: string
  constructor(private readonly file: string, account: string, password: string, private readonly refreshPolicy: RefreshPolicy = { sliding: false }) {
    this.dummyVerifier = scryptSync('unused-login-padding', this.dummySalt, 32).toString('hex')
    this.seedKey = accountKey(account)
    if (!this.seedKey) throw new Error('DSH_SERVER_ACCOUNT is required.')
    this.state = loadState(file, this.seedKey) ?? { version: 2, accounts: {}, tokens: {} }
    this.upsertSeed(account.trim(), password)
    this.saveSync()
  }
  /** Which account the in-flight `onInvalidate(deviceId)` call refers to. */
  invalidatedAccountKey(deviceId: string): string | undefined {
    return this.invalidatedAccount?.deviceId === deviceId ? this.invalidatedAccount.accountKey : undefined
  }
  private emitInvalidate(accountKey: string, deviceId: string): void {
    this.invalidatedAccount = { accountKey, deviceId }
    try { this.onInvalidate(deviceId) } finally { this.invalidatedAccount = undefined }
  }
  /** Seed devices stay at the top level so existing readers of `state.devices` keep working. */
  private header(accounts: Record<string, AccountRecord>): string {
    const seed = accounts[this.seedKey]
    return JSON.stringify({
      version: this.state.version,
      account: seed?.account ?? '',
      salt: seed?.salt ?? '',
      verifier: seed?.verifier ?? '',
      devices: seed?.devices ?? {},
      accounts,
    })
  }
  private saveSync(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    const header = this.header(this.state.accounts)
    writeFileSync(tmp, `${header.slice(0, -1)},"tokens":${JSON.stringify(this.state.tokens)}}`, { mode: 0o600 })
    renameSync(tmp, this.file)
  }
  private save(snapshot?: SaveSnapshot, options?: SaveOptions): Promise<void> {
    return this.saveAsync(snapshot, options)
  }
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn)
    this.writeQueue = run.then(() => undefined, () => undefined)
    return run
  }
  private scheduleTouchFlush(): void {
    if (this.touchTimer) return
    this.touchTimer = setTimeout(() => {
      this.touchTimer = undefined
      if (!this.touchDirty) return
      this.enqueue(async () => {
        if (!this.touchDirty) return
        await this.save(undefined, { fromTouchTimer: true })
      }).catch(error => {
        this.onPersistError(error)
      })
    }, TOUCH_DEBOUNCE_MS)
    this.touchTimer.unref()
  }
  private async saveAsync(snapshot?: SaveSnapshot, options?: SaveOptions): Promise<void> {
    const hadPendingTouch = this.touchDirty
    const hadPendingTimer = this.touchTimer !== undefined
    if (this.touchTimer) {
      clearTimeout(this.touchTimer)
      this.touchTimer = undefined
    }
    this.touchDirty = false
    try {
      const accounts = snapshot?.accounts ?? this.state.accounts
      const tokens = snapshot?.tokens ?? this.state.tokens
      const header = this.header(accounts)
      const tokenKeys = Object.keys(tokens)
      const parts: string[] = [header.slice(0, -1), ',"tokens":{']
      for (let i = 0; i < tokenKeys.length; i += TOKEN_SERIALIZE_CHUNK_SIZE) {
        if (i > 0) await new Promise<void>(resolve => setImmediate(resolve))
        const end = Math.min(i + TOKEN_SERIALIZE_CHUNK_SIZE, tokenKeys.length)
        const chunk: string[] = []
        for (let j = i; j < end; j++) {
          const key = tokenKeys[j]!
          const value = tokens[key]
          if (value === undefined) continue
          chunk.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`)
        }
        if (chunk.length > 0) {
          if (parts.length > 2) parts.push(',')
          parts.push(chunk.join(','))
        }
      }
      parts.push('}}')
      const payload = parts.join('')
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      await writeFile(tmp, payload, { mode: 0o600 })
      await rename(tmp, this.file)
    } catch (error) {
      if (hadPendingTouch) {
        this.touchDirty = true
        if (hadPendingTimer && !options?.fromTouchTimer) this.scheduleTouchFlush()
      }
      throw error
    }
  }
  private upsertSeed(display: string, password: string): void {
    const existing = this.state.accounts[this.seedKey]
    if (!existing) {
      const salt = secret()
      this.state.accounts[this.seedKey] = {
        account: display, salt, verifier: scryptSync(password, salt, 32).toString('hex'), devices: {},
      }
      return
    }
    const verifier = scryptSync(password, existing.salt, 32).toString('hex')
    if (equal(existing.verifier, verifier)) return
    existing.verifier = verifier
    for (const [id, value] of Object.entries(this.state.tokens)) {
      if (value.accountKey === this.seedKey) delete this.state.tokens[id]
    }
  }
  private record(key: string): AccountRecord {
    const account = Object.hasOwn(this.state.accounts, key) ? this.state.accounts[key] : undefined
    if (!account) throw new ApiError('DEVICE_NOT_FOUND', 404)
    return account
  }
  /** Stable membership id for one account. Distinct accounts never share it. */
  membershipId(key: string): string {
    return `account:${hash(this.record(key).account).slice(0, 16)}`
  }
  displayName(key: string): string {
    return this.record(key).account
  }
  login(email: string, password: string): { accountKey: string; account: string } {
    const key = accountKey(email)
    const account = key ? this.state.accounts[key] : undefined
    if (!account) {
      equal(scryptSync(password, this.dummySalt, 32).toString('hex'), this.dummyVerifier)
      throw new ApiError('AUTH_INVALID', 401)
    }
    const verifier = scryptSync(password, account.salt, 32).toString('hex')
    if (!equal(verifier, account.verifier)) throw new ApiError('AUTH_INVALID', 401)
    return { accountKey: key, account: account.account }
  }
  async registerAccount(email: string, password: string): Promise<{ accountKey: string; account: string }> {
    return this.enqueue(async () => {
      const display = email.trim()
      const key = accountKey(display)
      if (!key || display.length > 254 || password.length < 12 || password.length > 1024) throw new ApiError('INVALID_MESSAGE')
      if (this.state.accounts[key]) throw new ApiError('ACCOUNT_EXISTS', 409)
      if (Object.keys(this.state.accounts).length >= MAX_ACCOUNTS) throw new ApiError('RATE_LIMITED', 429)
      const salt = secret()
      const created: AccountRecord = {
        account: display, salt, verifier: scryptSync(password, salt, 32).toString('hex'), devices: {},
      }
      const accounts = { ...this.state.accounts, [key]: created }
      await this.save({ accounts })
      this.state.accounts = accounts
      return { accountKey: key, account: display }
    })
  }
  get(id: string, key = this.seedKey): SavedDevice {
    const account = this.record(key)
    const d = Object.hasOwn(account.devices, id) ? account.devices[id] : undefined
    if (!d) throw new ApiError('DEVICE_NOT_FOUND', 404)
    if (d.revoked) throw new ApiError('DEVICE_REVOKED', 403)
    return d
  }
  list(key = this.seedKey): SavedDevice[] {
    return Object.values(this.record(key).devices).filter(d => !d.revoked)
  }
  async register(descriptor: AccountDeviceDescriptor, options?: MutationOptions & { allowExisting?: boolean }): Promise<IssuedTokens> {
    return this.enqueue(async () => {
      options?.authorize?.()
      const key = options?.accountKey ?? this.seedKey
      const account = this.record(key)
      const allowExisting = options?.allowExisting ?? true
      const old = Object.hasOwn(account.devices, descriptor.deviceId) ? account.devices[descriptor.deviceId] : undefined
      if (old?.revoked) throw new ApiError('DEVICE_REVOKED', 403)
      if (old && !allowExisting) throw new ApiError('INVALID_MESSAGE', 409)
      if (old && (old.descriptor.identityKey !== descriptor.identityKey || old.descriptor.role !== descriptor.role)) throw new ApiError('PEER_IDENTITY_MISMATCH', 409)
      if (Object.values(account.devices).some(d => d.descriptor.deviceId !== descriptor.deviceId && d.descriptor.identityKey === descriptor.identityKey)) {
        throw new ApiError(allowExisting ? 'PEER_IDENTITY_MISMATCH' : 'INVALID_MESSAGE', 409)
      }
      if (!old && Object.keys(account.devices).length >= MAX_DEVICES_PER_ACCOUNT) throw new ApiError('RATE_LIMITED', 429)
      const oldLastSeenAt = old?.lastSeenAt ?? 0
      const oldClientVersion = old?.descriptor.clientVersion
      const oldHarnessVersion = old?.descriptor.role === 'host' ? old.descriptor.harnessVersion : undefined
      const candidateDevice: SavedDevice = { descriptor: { ...descriptor }, revoked: false, lastSeenAt: oldLastSeenAt }
      const candidateAccounts: Record<string, AccountRecord> = {
        ...this.state.accounts,
        [key]: { ...account, devices: { ...account.devices, [descriptor.deviceId]: candidateDevice } },
      }
      const { tokens: candidateTokens, issued } = this.prepareIssue(
        key,
        descriptor.deviceId,
        undefined,
        old ? descriptor.deviceId : undefined,
      )
      await this.save({ accounts: candidateAccounts, tokens: candidateTokens })
      const committedDescriptor: AccountDeviceDescriptor = { ...descriptor }
      let committedLastSeenAt = oldLastSeenAt
      const current = this.state.accounts[key]?.devices[descriptor.deviceId]
      if (old && current) {
        committedLastSeenAt = Math.max(oldLastSeenAt, current.lastSeenAt)
        if (current.descriptor.clientVersion !== oldClientVersion) {
          committedDescriptor.clientVersion = current.descriptor.clientVersion
        }
        if (old.descriptor.role === 'host' && committedDescriptor.role === 'host' && current.descriptor.role === 'host' && current.descriptor.harnessVersion !== oldHarnessVersion) {
          committedDescriptor.harnessVersion = current.descriptor.harnessVersion
        }
      }
      const latest = this.state.accounts[key] ?? account
      this.state.accounts[key] = {
        ...latest,
        devices: {
          ...latest.devices,
          [descriptor.deviceId]: { descriptor: committedDescriptor, revoked: false, lastSeenAt: committedLastSeenAt },
        },
      }
      this.state.tokens = candidateTokens
      if (old) this.emitInvalidate(key, descriptor.deviceId)
      return issued
    })
  }
  private prepareIssue(
    key: string,
    deviceId: string,
    previous?: { token: string; record: SavedToken },
    excludeDeviceId?: string,
  ): { tokens: Record<string, SavedToken>; issued: IssuedTokens } {
    const now = Date.now()
    const startedAt = previous ? grantStart(previous.record) : now
    const { sliding, maxLifetimeDays } = this.refreshPolicy
    const deadline = previous && !sliding ? previous.record.expires : now + REFRESH_WINDOW
    const refreshTokenExpiresAt = maxLifetimeDays === undefined
      ? deadline : Math.min(deadline, startedAt + maxLifetimeDays * DAY)
    if (refreshTokenExpiresAt <= now) throw new ApiError('TOKEN_EXPIRED', 401)
    const tokens: Record<string, SavedToken> = {}
    let tokenCount = 0
    const spent: string[] = []
    let otherLiveChain = false
    for (const id in this.state.tokens) {
      if (!Object.hasOwn(this.state.tokens, id)) continue
      const value = this.state.tokens[id]!
      if (value.expires <= now) continue
      if (value.accountKey !== key) {
        tokens[id] = value
        continue
      }
      if (excludeDeviceId && value.deviceId === excludeDeviceId) continue
      if (previous && value.kind === 'refresh' && value.deviceId === deviceId && grantStart(value) === startedAt) {
        if (value.used) spent.push(id)
        else if (value !== previous.record) otherLiveChain = true
      }
      tokens[id] = value
      tokenCount++
    }
    // Once the sole live refresh rotates, none of its ancestors can recover
    // again. Legacy stores may have multiple chains with the same start time.
    // Compact only this account's candidate snapshot, before checking its cap.
    if (!otherLiveChain && spent.length > 0) {
      // Keep one rejection-only digest for the prior generation's expiry error.
      const rejected = spent.pop()!
      tokens[rejected] = { kind: 'refresh', deviceId, accountKey: key, startedAt, expires: tokens[rejected]!.expires, used: true }
      for (const id of spent) delete tokens[id]
      tokenCount -= spent.length
    }
    if (tokenCount + 2 > MAX_TOKENS_PER_ACCOUNT) throw new ApiError('RATE_LIMITED', 429)
    const accessTokenExpiresAt = now + 60 * 60_000
    const nonce = secret()
    const { accessToken, refreshToken } = previous
      ? successor(previous.token, nonce, deviceId)
      : { accessToken: secret(), refreshToken: secret() }
    if (previous) tokens[hash(previous.token)] = {
      ...previous.record, used: true, recovery: { nonce, refreshExpires: refreshTokenExpiresAt, accessExpires: accessTokenExpiresAt },
    }
    tokens[hash(accessToken)] = { kind: 'access', deviceId, accountKey: key, expires: accessTokenExpiresAt, used: false }
    tokens[hash(refreshToken)] = { kind: 'refresh', deviceId, accountKey: key, startedAt, expires: refreshTokenExpiresAt, used: false }
    return { tokens, issued: { accessToken, refreshToken, accessTokenExpiresAt, refreshTokenExpiresAt } }
  }
  authenticate(token: string): SavedDevice & { accountKey: string } {
    const record = this.state.tokens[hash(token)]
    if (!record || record.kind !== 'access') throw new ApiError('AUTH_INVALID', 401)
    if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
    return { ...this.get(record.deviceId, record.accountKey), accountKey: record.accountKey }
  }
  async refresh(deviceId: string, token: string): Promise<IssuedTokens> {
    return this.enqueue(async () => {
      const record = this.state.tokens[hash(token)]
      if (!record || record.kind !== 'refresh' || record.deviceId !== deviceId) {
        if (this.refreshRevoked(deviceId)) throw new ApiError('DEVICE_REVOKED', 403)
        throw new ApiError('AUTH_INVALID', 401)
      }
      this.get(deviceId, record.accountKey)
      if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
      if (!record.used) {
        const { tokens: candidateTokens, issued } = this.prepareIssue(record.accountKey, deviceId, { token, record })
        // Commit consumption, recovery metadata and the successor together. A failed
        // write must leave the previous token usable both in memory and after restart.
        await this.save({ tokens: candidateTokens })
        this.state.tokens = candidateTokens
        return issued
      }
      // Legacy consumed tokens have no recovery record. Reject them without
      // invalidating credentials that may already be in use by this device.
      if (!record.recovery) throw new ApiError('AUTH_INVALID', 401)
      const pair = successor(token, record.recovery.nonce, deviceId)
      const next = this.state.tokens[hash(pair.refreshToken)]
      if (!next || next.kind !== 'refresh' || next.accountKey !== record.accountKey || next.deviceId !== deviceId || next.expires !== (record.recovery.refreshExpires ?? record.expires) || grantStart(next) !== grantStart(record)) {
        throw new ApiError('INTERNAL_ERROR', 503)
      }
      if (next.used) throw new ApiError('AUTH_INVALID', 401)
      const access = this.state.tokens[hash(pair.accessToken)]
      if (access ? access.kind !== 'access' || access.accountKey !== record.accountKey || access.deviceId !== deviceId || access.expires !== record.recovery.accessExpires
        : record.recovery.accessExpires > Date.now()) throw new ApiError('INTERNAL_ERROR', 503)
      // Return the original expiry, including an expired access bearer. The
      // recovered, still-valid refresh token can then rotate normally.
      return { ...pair, accessTokenExpiresAt: record.recovery.accessExpires, refreshTokenExpiresAt: next.expires }
    })
  }
  /** DEVICE_REVOKED only when every stored copy of this id is revoked. A live copy in another account stays hidden. */
  private refreshRevoked(deviceId: string): boolean {
    let seen = false
    for (const account of Object.values(this.state.accounts)) {
      const device = account.devices[deviceId]
      if (!device) continue
      seen = true
      if (!device.revoked) return false
    }
    return seen
  }
  async invalidate(deviceId: string, options?: MutationOptions): Promise<void> {
    await this.enqueue(async () => {
      const key = options?.accountKey ?? this.seedKey
      const candidateTokens: Record<string, SavedToken> = {}
      for (const id in this.state.tokens) {
        if (!Object.hasOwn(this.state.tokens, id)) continue
        const value = this.state.tokens[id]!
        if (value.accountKey === key && value.deviceId === deviceId) continue
        candidateTokens[id] = value
      }
      await this.save({ tokens: candidateTokens })
      this.state.tokens = candidateTokens
      this.emitInvalidate(key, deviceId)
    })
  }
  async revoke(id: string, options?: MutationOptions): Promise<void> {
    await this.enqueue(async () => {
      options?.authorize?.()
      const key = options?.accountKey ?? this.seedKey
      const device = this.get(id, key)
      const account = this.record(key)
      const candidateAccounts: Record<string, AccountRecord> = {
        ...this.state.accounts,
        [key]: { ...account, devices: { ...account.devices, [id]: { ...device, revoked: true } } },
      }
      const candidateTokens: Record<string, SavedToken> = {}
      for (const tokenId in this.state.tokens) {
        if (!Object.hasOwn(this.state.tokens, tokenId)) continue
        const value = this.state.tokens[tokenId]!
        if (value.accountKey === key && value.deviceId === id) continue
        candidateTokens[tokenId] = value
      }
      await this.save({ accounts: candidateAccounts, tokens: candidateTokens })
      device.revoked = true
      this.state.tokens = candidateTokens
      this.emitInvalidate(key, id)
    })
  }
  async rename(id: string, name: string, options?: MutationOptions): Promise<SavedDevice> {
    return this.enqueue(async () => {
      options?.authorize?.()
      const key = options?.accountKey ?? this.seedKey
      const device = this.get(id, key)
      const account = this.record(key)
      const candidateAccounts: Record<string, AccountRecord> = {
        ...this.state.accounts,
        [key]: { ...account, devices: { ...account.devices, [id]: { ...device, descriptor: { ...device.descriptor, name } } } },
      }
      await this.save({ accounts: candidateAccounts })
      device.descriptor.name = name
      return { ...device, descriptor: { ...device.descriptor } }
    })
  }
  touch(id: string, clientVersion?: string, harnessVersion?: string, key = this.seedKey): void {
    const d = this.get(id, key)
    d.lastSeenAt = Date.now()
    if (clientVersion) d.descriptor.clientVersion = clientVersion.slice(0, 64)
    if (d.descriptor.role === 'host' && harnessVersion) d.descriptor.harnessVersion = harnessVersion.slice(0, 64)
    this.touchDirty = true
    this.scheduleTouchFlush()
  }
  async flush(): Promise<void> {
    while (true) {
      await this.writeQueue
      if (this.touchTimer) {
        clearTimeout(this.touchTimer)
        this.touchTimer = undefined
      }
      if (!this.touchDirty) return
      await this.enqueue(async () => {
        if (!this.touchDirty) return
        await this.save()
      })
    }
  }
}

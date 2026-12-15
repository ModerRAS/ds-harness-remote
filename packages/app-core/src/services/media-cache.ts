import { decryptFrame, encryptFrame, fromBase64Url, toBase64Url } from '@ds-harness-remote/crypto'
import { MAX_PDF_PREVIEW_BYTES, MAX_PREVIEW_BYTES } from './workspace-file-preview'

const filesystem = () => import('expo-file-system/legacy')
const MEDIA_AAD = 'dsh-remote-private-media-v1'
const KEY_NAME = 'dshremote.browse-key.v1'
const MAX_TOTAL_BYTES = 64 * 1024 * 1024

export type MediaKind = 'attachment' | 'message-file' | 'workspace'

export interface MediaRecord {
  scope: string
  sessionId: string
  kind: MediaKind
  id: string
  mediaType: string
  data: string
  bytes: number
  width?: number
  height?: number
  mtimeMs?: number
  version?: string
  storedAt: number
}

interface PersistedMedia {
  records: MediaRecord[]
}

function recordKey(record: Pick<MediaRecord, 'scope' | 'sessionId' | 'kind' | 'id' | 'bytes' | 'mtimeMs' | 'version'>): string {
  if (record.kind === 'workspace') {
    return JSON.stringify([record.scope, record.sessionId, record.kind, record.id, record.bytes, record.mtimeMs ?? null, record.version ?? null])
  }
  return JSON.stringify([record.scope, record.sessionId, record.kind, record.id])
}

function latestKey(scope: string, sessionId: string, id: string): string {
  return JSON.stringify([scope, sessionId, 'workspace', id])
}

function decodedBytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(data.length * 3 / 4) - padding)
}

function objectLimit(mediaType: string): number {
  return mediaType === 'application/pdf' ? MAX_PDF_PREVIEW_BYTES : MAX_PREVIEW_BYTES
}

/** Encrypted LRU of preview bytes. Message snapshots stay free of `data:` URIs. */
export class MediaByteCache {
  private readonly records = new Map<string, MediaRecord>()
  private readonly latest = new Map<string, string>()
  private total = 0
  private secret?: Uint8Array
  private timer: ReturnType<typeof setTimeout> | undefined
  private writes = Promise.resolve()

  get(scope: string, sessionId: string, kind: MediaKind, id: string): MediaRecord | undefined {
    if (kind === 'workspace') return this.latestWorkspace(scope, sessionId, id)
    const record = this.records.get(recordKey({ scope, sessionId, kind, id, bytes: 0 }))
    if (record === undefined) return undefined
    this.touch(record)
    return record
  }

  latestWorkspace(scope: string, sessionId: string, id: string): MediaRecord | undefined {
    const key = this.latest.get(latestKey(scope, sessionId, id))
    if (key === undefined) return undefined
    const record = this.records.get(key)
    if (record === undefined) return undefined
    this.touch(record)
    return record
  }

  put(record: MediaRecord): boolean {
    const bytes = decodedBytes(record.data)
    if (bytes <= 0 || bytes > objectLimit(record.mediaType) || bytes !== record.bytes) return false
    const key = recordKey(record)
    this.forget(record.scope, record.sessionId, record.kind, record.id, record.kind === 'workspace' ? record : undefined)
    if (record.kind === 'workspace') this.forgetWorkspaceIdentity(record)
    if (!this.reserve(bytes)) return false
    const stored = { ...record, bytes, storedAt: record.storedAt || Date.now() }
    this.records.set(key, stored)
    this.total += bytes
    if (record.kind === 'workspace') this.latest.set(latestKey(record.scope, record.sessionId, record.id), key)
    this.schedule()
    return true
  }

  forget(scope: string, sessionId: string, kind: MediaKind, id: string, identity?: Pick<MediaRecord, 'bytes' | 'mtimeMs' | 'version'>): void {
    if (kind === 'workspace' && identity === undefined) {
      const key = this.latest.get(latestKey(scope, sessionId, id))
      if (key !== undefined) this.deleteKey(key)
      this.latest.delete(latestKey(scope, sessionId, id))
      this.schedule()
      return
    }
    this.deleteKey(recordKey({ scope, sessionId, kind, id, bytes: identity?.bytes ?? 0, mtimeMs: identity?.mtimeMs, version: identity?.version }))
    this.schedule()
  }

  /** Keep bytes already fetched in this process when a disk snapshot arrives later. */
  mergeMissing(records: readonly MediaRecord[]): void {
    for (const record of records) {
      if (this.records.has(recordKey(record))) continue
      this.put(record)
    }
  }

  exportEncrypted(secret: Uint8Array): string {
    const payload = new TextEncoder().encode(JSON.stringify({ records: [...this.records.values()] } satisfies PersistedMedia))
    return JSON.stringify(encryptFrame(secret, payload, MEDIA_AAD))
  }

  importEncrypted(secret: Uint8Array, payload: string): boolean {
    try {
      const decoded = JSON.parse(new TextDecoder().decode(decryptFrame(secret, JSON.parse(payload), MEDIA_AAD))) as PersistedMedia
      if (!Array.isArray(decoded.records)) return false
      this.mergeMissing(decoded.records.filter(isMediaRecord))
      return true
    } catch {
      return false
    }
  }

  bindSecret(secret: Uint8Array): void {
    this.secret = secret
  }

  private touch(record: MediaRecord): void {
    const key = recordKey(record)
    this.records.delete(key)
    this.records.set(key, record)
  }

  private forgetWorkspaceIdentity(record: MediaRecord): void {
    const pointer = latestKey(record.scope, record.sessionId, record.id)
    const previous = this.latest.get(pointer)
    if (previous !== undefined && previous !== recordKey(record)) this.deleteKey(previous)
  }

  private deleteKey(key: string): void {
    const current = this.records.get(key)
    if (current === undefined) return
    this.records.delete(key)
    this.total -= current.bytes
  }

  private reserve(bytes: number): boolean {
    if (bytes > MAX_TOTAL_BYTES) return false
    while (this.total + bytes > MAX_TOTAL_BYTES && this.records.size > 0) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      const record = this.records.get(oldest)
      this.deleteKey(oldest)
      if (record?.kind === 'workspace') {
        const pointer = latestKey(record.scope, record.sessionId, record.id)
        if (this.latest.get(pointer) === oldest) this.latest.delete(pointer)
      }
    }
    return this.total + bytes <= MAX_TOTAL_BYTES
  }

  private schedule(): void {
    if (this.secret === undefined) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.flush() }, 600)
  }

  private flush(): Promise<void> {
    const secret = this.secret
    if (secret === undefined) return this.writes
    const payload = this.exportEncrypted(secret)
    this.writes = this.writes.catch(() => undefined).then(async () => {
      const FileSystem = await filesystem()
      const path = mediaFile(FileSystem)
      await FileSystem.writeAsStringAsync(`${path}.tmp`, payload)
      await FileSystem.moveAsync({ from: `${path}.tmp`, to: path })
    }).catch(() => undefined)
    return this.writes
  }
}

function isMediaRecord(value: unknown): value is MediaRecord {
  if (value === null || typeof value !== 'object') return false
  const record = value as MediaRecord
  return (record.kind === 'attachment' || record.kind === 'message-file' || record.kind === 'workspace')
    && typeof record.scope === 'string'
    && typeof record.sessionId === 'string'
    && typeof record.id === 'string'
    && typeof record.mediaType === 'string'
    && typeof record.data === 'string'
    && typeof record.bytes === 'number'
}

export const sessionMediaCache = new MediaByteCache()

let hydrated = false

export async function hydrateMediaCache(): Promise<void> {
  if (hydrated) return
  hydrated = true
  try {
    const SecureStore = await import('expo-secure-store')
    const Crypto = await import('expo-crypto')
    const FileSystem = await filesystem()
    const savedKey = await SecureStore.getItemAsync(KEY_NAME)
    const secret = savedKey === null ? Crypto.getRandomBytes(32) : fromBase64Url(savedKey)
    if (savedKey === null) {
      await SecureStore.setItemAsync(KEY_NAME, toBase64Url(secret), { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })
    }
    sessionMediaCache.bindSecret(secret)
    const path = mediaFile(FileSystem)
    const info = await FileSystem.getInfoAsync(path)
    if (!info.exists) return
    const payload = await FileSystem.readAsStringAsync(path)
    if (!sessionMediaCache.importEncrypted(secret, payload)) {
      await FileSystem.deleteAsync(path, { idempotent: true })
    }
  } catch {
    // A phone without the secure store still keeps bytes for this process.
  }
}

function mediaFile(fs: typeof import('expo-file-system/legacy')): string {
  return `${fs.documentDirectory}remote-media.enc`
}

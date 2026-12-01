const MAX_MEDIA_BYTES = 64 * 1024 * 1024
const MAX_OBJECT_BYTES = 8 * 1024 * 1024

interface AttachmentEntry {
  bytes: number
  value: Record<string, unknown>
}

interface FileRangeEntry {
  bytes: number
  value: unknown
}

interface FileEntry {
  size?: number
  mtimeMs?: number
  exists: boolean
  stat?: unknown
  ranges: Map<string, FileRangeEntry>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodedBase64Bytes(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(value.length * 3 / 4) - padding)
}

function attachmentBytes(value: Record<string, unknown>): number | undefined {
  const data = typeof value.data === 'string' ? value.data : undefined
  if (data === undefined || data.length === 0) return undefined
  const bytes = decodedBase64Bytes(data)
  return bytes > 0 && bytes <= MAX_OBJECT_BYTES ? bytes : undefined
}

function touch<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
}

/** Bytes already shown for one remote Host. Survives a new client object; not shared across Hosts. */
export class RemoteMediaCache {
  private readonly attachments = new Map<string, AttachmentEntry>()
  private readonly files = new Map<string, FileEntry>()
  private total = 0

  rememberAttachment(sessionId: string, attachmentId: string, value: unknown): boolean {
    if (!isRecord(value)) return false
    const bytes = attachmentBytes(value)
    if (bytes === undefined) return false
    const key = attachmentKey(sessionId, attachmentId)
    this.forgetAttachment(sessionId, attachmentId)
    if (!this.reserve(bytes)) return false
    touch(this.attachments, key, { bytes, value })
    this.total += bytes
    return true
  }

  readAttachment(sessionId: string, attachmentId: string): Record<string, unknown> | undefined {
    const key = attachmentKey(sessionId, attachmentId)
    const entry = this.attachments.get(key)
    if (entry === undefined) return undefined
    touch(this.attachments, key, entry)
    return entry.value
  }

  forgetAttachment(sessionId: string, attachmentId: string): void {
    const key = attachmentKey(sessionId, attachmentId)
    const entry = this.attachments.get(key)
    if (entry === undefined) return
    this.attachments.delete(key)
    this.total -= entry.bytes
  }

  /** Pick inline image bytes out of a history, page, or follow payload. */
  rememberImages(sessionId: string, value: unknown): void {
    if (sessionId.length === 0) return
    visitImages(value, (attachmentId, image) => {
      this.rememberAttachment(sessionId, attachmentId, image)
    }, 0)
  }

  rememberStat(path: string, stat: unknown): void {
    if (!isRecord(stat) || typeof stat.size !== 'number' || typeof stat.exists !== 'boolean') return
    const current = this.files.get(path)
    const mtimeMs = typeof stat.mtimeMs === 'number' ? stat.mtimeMs : undefined
    if (stat.exists !== true) {
      this.forgetFile(path)
      touch(this.files, path, { exists: false, stat, ranges: new Map() })
      return
    }
    const sameIdentity = current !== undefined
      && current.exists
      && current.size === stat.size
      && current.mtimeMs === mtimeMs
    const ranges = sameIdentity && current !== undefined ? current.ranges : new Map<string, FileRangeEntry>()
    if (!sameIdentity && current !== undefined) this.subtractRanges(current)
    touch(this.files, path, { exists: true, size: stat.size, mtimeMs, stat, ranges })
  }

  readStat(path: string): unknown | undefined {
    const entry = this.files.get(path)
    if (entry?.stat === undefined) return undefined
    touch(this.files, path, entry)
    return entry.stat
  }

  rememberRange(path: string, offset: number, length: number, value: unknown): boolean {
    if (!isRecord(value) || typeof value.data !== 'string') return false
    const bytes = decodedBase64Bytes(value.data)
    if (bytes <= 0 || bytes > MAX_OBJECT_BYTES) return false
    const file = this.files.get(path) ?? { exists: true, ranges: new Map() }
    const key = `${offset}:${length}`
    const previous = file.ranges.get(key)
    if (previous !== undefined) {
      this.total -= previous.bytes
      file.ranges.delete(key)
    }
    if (!this.reserve(bytes)) {
      touch(this.files, path, file)
      return false
    }
    file.ranges.set(key, { bytes, value })
    this.total += bytes
    touch(this.files, path, file)
    return true
  }

  readRange(path: string, offset: number, length: number): unknown | undefined {
    const file = this.files.get(path)
    if (file === undefined || file.exists === false) return undefined
    const entry = file.ranges.get(`${offset}:${length}`)
    if (entry === undefined) return undefined
    touch(this.files, path, file)
    return entry.value
  }

  forgetFile(path: string): void {
    const file = this.files.get(path)
    if (file === undefined) return
    this.subtractRanges(file)
    this.files.delete(path)
  }

  clear(): void {
    this.attachments.clear()
    this.files.clear()
    this.total = 0
  }

  private subtractRanges(file: FileEntry): void {
    for (const range of file.ranges.values()) this.total -= range.bytes
    file.ranges.clear()
  }

  private reserve(bytes: number): boolean {
    if (bytes > MAX_MEDIA_BYTES) return false
    while (this.total + bytes > MAX_MEDIA_BYTES && (this.attachments.size > 0 || this.rangeCount() > 0)) {
      const oldestAttachment = this.attachments.keys().next().value
      if (oldestAttachment !== undefined) {
        const entry = this.attachments.get(oldestAttachment)
        this.attachments.delete(oldestAttachment)
        this.total -= entry?.bytes ?? 0
        continue
      }
      const oldestFile = this.files.keys().next().value
      if (oldestFile === undefined) break
      const file = this.files.get(oldestFile)
      const oldestRange = file?.ranges.keys().next().value
      if (file === undefined || oldestRange === undefined) {
        this.files.delete(oldestFile)
        continue
      }
      const range = file.ranges.get(oldestRange)
      file.ranges.delete(oldestRange)
      this.total -= range?.bytes ?? 0
    }
    return this.total + bytes <= MAX_MEDIA_BYTES
  }

  private rangeCount(): number {
    let count = 0
    for (const file of this.files.values()) count += file.ranges.size
    return count
  }
}

function attachmentKey(sessionId: string, attachmentId: string): string {
  return JSON.stringify([sessionId, attachmentId])
}

function visitImages(
  value: unknown,
  remember: (attachmentId: string, value: Record<string, unknown>) => void,
  depth: number,
): void {
  if (depth > 12 || value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) visitImages(item, remember, depth + 1)
    return
  }
  const block = value as Record<string, unknown>
  const attachment = isRecord(block.attachment) ? block.attachment : undefined
  const attachmentId = typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : undefined
  if (block.type === 'image' && attachmentId !== undefined && typeof block.data === 'string') {
    remember(attachmentId, {
      attachment,
      data: block.data,
      ...(typeof block.mediaType === 'string' ? { mediaType: block.mediaType } : {}),
    })
  }
  for (const child of Object.values(block)) {
    if (child !== null && typeof child === 'object') visitImages(child, remember, depth + 1)
  }
}

export function sessionAttachmentAddress(payload: unknown): { sessionId: string; attachmentId: string } | undefined {
  if (!isRecord(payload)) return undefined
  const args = isRecord(payload.args) ? payload.args : payload
  const request = isRecord(args.request) ? args.request : args
  const sessionId = typeof request.sessionId === 'string' ? request.sessionId : undefined
  const attachment = isRecord(request.attachment) ? request.attachment : undefined
  const attachmentId = typeof request.attachmentId === 'string'
    ? request.attachmentId
    : typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : undefined
  if (sessionId === undefined || sessionId.length === 0 || attachmentId === undefined || attachmentId.length === 0) return undefined
  return { sessionId, attachmentId }
}

export function isDefinitiveAttachmentMiss(code: string): boolean {
  return code === 'attachment-error'
    || code === 'NOT_FOUND'
    || code.endsWith('not-found')
    || code.endsWith('not_found')
}

export function rememberFileViewer(cache: RemoteMediaCache, endpoint: string, payload: unknown, value: unknown): void {
  if (!isRecord(payload) || typeof payload.path !== 'string') return
  if (endpoint === 'stat') cache.rememberStat(payload.path, value)
  if (endpoint === 'readRange' && typeof payload.offset === 'number' && typeof payload.length === 'number') {
    cache.rememberRange(payload.path, payload.offset, payload.length, value)
  }
}

export function cachedFileViewer(cache: RemoteMediaCache, endpoint: string, payload: unknown): unknown | undefined {
  if (!isRecord(payload) || typeof payload.path !== 'string') return undefined
  if (endpoint === 'stat') return cache.readStat(payload.path)
  if (endpoint === 'readRange' && typeof payload.offset === 'number' && typeof payload.length === 'number') {
    return cache.readRange(payload.path, payload.offset, payload.length)
  }
  return undefined
}

export function isTransportMediaFailure(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = 'code' in error ? error.code : undefined
  return code === 'TRANSPORT_CLOSED'
    || code === 'CLIENT_CLOSED'
    || code === 'REMOTE_NOT_CONNECTED'
    || code === 'remote/disconnected'
    || code === 'RPC_TIMEOUT'
    || code === 'RPC_ABORTED'
    || code === 'STREAM_TIMEOUT'
}

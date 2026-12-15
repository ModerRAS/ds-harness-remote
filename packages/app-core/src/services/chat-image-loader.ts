import { base64ToBytes, bytesToBase64 } from '@ds-harness-remote/protocol'
import type { ChatImage } from '../types'
import { imagePreviewMetadata, matchesPreviewMime, previewThumbnail, PREVIEW_IMAGE_MIMES, MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from './image-preview-metadata'
import { sessionMediaCache, type MediaKind } from './media-cache'
import { MAX_DOWNLOAD_BYTES } from './workspace-file-preview'

type LoadedImage = string | { uri: string; originalUri: () => string }
export type ChatImageLoader = (image: ChatImage, signal: AbortSignal) => Promise<LoadedImage>

/**
 * Build the `session/attachment` reference from a chat image. The 0.2.2 Host
 * verifies media type, byte length and dimensions when supplied, and can
 * recover the rest from session events. Messages recorded before the full ref
 * was persisted may only carry the id; keep every field we do have instead of
 * dropping back to an id-only reference when one dimension is missing.
 */
export function chatImageAttachmentReference(image: ChatImage): Record<string, unknown> {
  const { attachmentId } = image
  if (attachmentId === undefined) return {}
  return {
    attachmentId,
    ...(typeof image.mediaType === 'string' ? { mediaType: image.mediaType } : {}),
    ...(typeof image.bytes === 'number' ? { bytes: image.bytes } : {}),
    ...(typeof image.width === 'number' ? { width: image.width } : {}),
    ...(typeof image.height === 'number' ? { height: image.height } : {}),
    ...(typeof image.name === 'string' ? { name: image.name } : {}),
  }
}

/** All Host reads stay on the captured authenticated connection. Successful bytes also live in the media cache. */
export function createChatImageLoader(sources: {
  sessionId: string
  assertCurrent: () => void
  attachment: (sessionId: string, attachment: ChatImage, signal: AbortSignal) => Promise<unknown>
  workspace: (path: string, signal: AbortSignal) => Promise<{ data: string; mimeType: string; originalUri?: () => string }>
  cacheGet?: (image: ChatImage) => string | undefined
  cachePut?: (image: ChatImage, uri: string) => void
  cacheForget?: (image: ChatImage) => void
}): ChatImageLoader {
  return async (image, signal) => {
    const active = () => {
      if (signal.aborted) throw Object.assign(new Error('Image loading cancelled'), { code: 'RPC_ABORTED' })
      sources.assertCurrent()
    }
    const cached = sources.cacheGet?.(image)
    try {
      active()
    } catch (error) {
      if (signal.aborted || cached === undefined) throw error
      return cached
    }
    let uri: LoadedImage
    try {
      if (image.uri?.startsWith('data:')) {
        uri = await validatedImageDataUri(image.uri)
      } else if (image.attachmentId !== undefined) {
        const result = await sources.attachment(image.sessionId ?? sources.sessionId, image, signal)
        active()
        if (!record(result) || typeof result.data !== 'string') throw invalidImage('invalid')
        const echoed: Record<string, unknown> = record(result.attachment) ? result.attachment : {}
        // Only reject an explicit conflict with the supplied reference. Older
        // Hosts may echo just the id (or omit the verified fields entirely), so
        // an incomplete echo must not be treated as an invalid image.
        if (typeof echoed.attachmentId === 'string' && echoed.attachmentId !== image.attachmentId) throw invalidImage('invalid')
        if (image.bytes !== undefined && typeof echoed.bytes === 'number' && echoed.bytes !== image.bytes) throw invalidImage('invalid')
        if (image.width !== undefined && typeof echoed.width === 'number' && echoed.width !== image.width) throw invalidImage('invalid')
        if (image.height !== undefined && typeof echoed.height === 'number' && echoed.height !== image.height) throw invalidImage('invalid')
        const mediaType = typeof echoed.mediaType === 'string' ? echoed.mediaType
          : typeof image.mediaType === 'string' ? image.mediaType
            : typeof result.mediaType === 'string' ? result.mediaType : undefined
        if (mediaType === undefined) throw invalidImage('invalid')
        uri = await validatedImageDataUri(`data:${mediaType};base64,${result.data}`)
      } else {
        const path = chatImageWorkspacePath(image.uri ?? '')
        if (path === undefined) throw invalidImage('invalid-path')
        const result = await sources.workspace(path, signal)
        active()
        uri = await validatedImageDataUri(`data:${result.mimeType};base64,${result.data}`, MAX_IMAGE_PIXELS)
        if (result.originalUri && typeof uri === 'string') uri = { uri, originalUri: result.originalUri }
      }
    } catch (error) {
      if (isDefinitiveImageMiss(error)) {
        sources.cacheForget?.(image)
        throw error
      }
      if (cached !== undefined) return cached
      throw error
    }
    active()
    sources.cachePut?.(image, typeof uri === 'string' ? uri : uri.uri)
    return uri
  }
}

/** Only Host paths; reject network/protocol-relative URLs, encoded schemes and NUL. */
export function chatImageWorkspacePath(value: string): string | undefined {
  try {
    let path = value.trim()
    if (path.startsWith('file://')) {
      const url = new URL(path)
      if (url.hostname !== '') return undefined
      path = decodeURIComponent(url.pathname)
      if (/^\/[A-Za-z]:\//u.test(path)) path = path.slice(1)
    } else path = decodeURIComponent(path.split(/[?#]/u, 1)[0] ?? '')
    if (path.length === 0 || path.length > 4096 || /[\u0000-\u001f]/u.test(path)
      || /^[\\/]{2}/u.test(path)
      || (/^[a-z][a-z\d+.-]*:/iu.test(path) && !/^[A-Za-z]:[\\/]/u.test(path))) return undefined
    return path
  } catch { return undefined }
}

/** Comparison only. Never use the resolved key to read a file or infer access. */
export function workspaceImageKey(source: string, cwd?: string): string | undefined {
  if (source.startsWith('data:')) return undefined
  const path = chatImageWorkspacePath(source)
  if (!path) return undefined
  const absolute = /^(?:[A-Za-z]:[\\/]|[\\/])/u.test(path)
  const full = !absolute && cwd ? `${cwd}/${path}` : path
  return full.replace(/\\/gu, '/').split('/').filter((part, i) => part !== '.' && (i === 0 || part !== '')).join('/')
}

/** Resolve preview images relative to the Markdown file, keeping Host authority checks. */
export function markdownImageSource(source: string, file?: string): string | undefined {
  if (file === undefined || source.startsWith('data:')) return source
  const path = chatImageWorkspacePath(source)
  if (path === undefined) return undefined
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/u.test(path)) return source
  const base = file.replace(/\\/gu, '/').split('/').slice(0, -1)
  const absolute = base[0] === '' || /^[A-Za-z]:$/u.test(base[0] ?? '')
  const floor = absolute ? 1 : 0
  for (const segment of path.replace(/\\/gu, '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (base.length <= floor) return undefined
      base.pop()
    } else base.push(segment)
  }
  // The loader decodes once more; preserve literal percent/hash/question-mark filenames.
  return base.map(segment => encodeURIComponent(segment).replace(/%3A/giu, ':')).join('/')
}

const CHAT_ATTACHMENT_MAX_PIXELS = 40_000_000
const MAX_BASE64_PAYLOAD_LENGTH = Math.ceil(MAX_DOWNLOAD_BYTES / 3) * 4

export type ChatImageFailureReason =
  | 'unsupported'
  | 'bytes-too-large'
  | 'dimensions-too-large'
  | 'pixels-too-large'
  | 'invalid'
  | 'invalid-path'

/** Bound compressed bytes and decoded pixels before passing untrusted data to the native decoder. */
export async function validatedImageDataUri(uri: string, maxPixels = CHAT_ATTACHMENT_MAX_PIXELS): Promise<LoadedImage> {
  if (!uri.startsWith('data:')) throw invalidImage('invalid')
  const comma = uri.indexOf(',', 5)
  if (comma === -1 || comma > 128) throw invalidImage('invalid')
  const header = uri.slice(0, comma)
  const headerMatch = /^data:([^;,]+);base64$/u.exec(header)
  if (!headerMatch) {
    const mimeOnly = /^data:([^;,]+)/u.exec(header)
    if (mimeOnly && mimeOnly[1]!.startsWith('image/') && !PREVIEW_IMAGE_MIMES.has(mimeOnly[1]!)) {
      throw invalidImage('unsupported')
    }
    throw invalidImage('invalid')
  }
  const declaredMime = headerMatch[1]!
  if (!PREVIEW_IMAGE_MIMES.has(declaredMime)) throw invalidImage('unsupported')
  const payload = uri.slice(comma + 1)
  if (payload.length > MAX_BASE64_PAYLOAD_LENGTH) {
    throw invalidImage('bytes-too-large', { maxBytes: MAX_DOWNLOAD_BYTES })
  }
  if (!payload.length) throw invalidImage('invalid')
  const bytes = base64ToBytes(payload, { createError: () => invalidImage('invalid') })
  if (bytes.length > MAX_DOWNLOAD_BYTES) {
    throw invalidImage('bytes-too-large', { maxBytes: MAX_DOWNLOAD_BYTES })
  }
  // Only the final quartet can contain non-canonical padding bits.
  if (payload.endsWith('=') && bytesToBase64(bytes.subarray(bytes.length - bytes.length % 3)) !== payload.slice(-4)) {
    throw invalidImage('invalid')
  }
  const metadata = imagePreviewMetadata(bytes, maxPixels)
  if (!metadata.ok) {
    if (metadata.reason === 'unsupported') throw invalidImage('unsupported')
    if (metadata.reason === 'too-large') {
      if (!matchesPreviewMime(metadata.mimeType, declaredMime)) throw invalidImage('invalid')
      const data = await previewThumbnail(bytes, metadata.mimeType)
      if (data) return { uri: `data:image/jpeg;base64,${data}`, originalUri: () => uri }
      if (metadata.width > MAX_IMAGE_DIMENSION || metadata.height > MAX_IMAGE_DIMENSION) {
        throw invalidImage('dimensions-too-large', {
          width: metadata.width,
          height: metadata.height,
          maxDimension: MAX_IMAGE_DIMENSION,
        })
      }
      throw invalidImage('pixels-too-large', {
        width: metadata.width,
        height: metadata.height,
        maxPixels,
      })
    }
    throw invalidImage('invalid')
  }
  if (!matchesPreviewMime(metadata.mimeType, declaredMime)) throw invalidImage('invalid')
  return uri
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function invalidImage(reason: ChatImageFailureReason, details?: Record<string, unknown>): Error {
  return Object.assign(new Error('Image unavailable or outside preview limits'), {
    code: 'INVALID_IMAGE',
    details: { reason, ...details },
  })
}

export function isDefinitiveImageMiss(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || !('code' in error)) return false
  return error.code === 'INVALID_IMAGE' || error.code === 'IMAGE_REJECTED'
}

function imageKind(image: ChatImage): { kind: MediaKind; id: string } | undefined {
  if (image.attachmentId !== undefined) {
    return { kind: image.attachmentId.startsWith('sha256:') ? 'message-file' : 'attachment', id: image.attachmentId }
  }
  const path = chatImageWorkspacePath(image.uri ?? '')
  return path === undefined ? undefined : { kind: 'workspace', id: path }
}

export function cachedChatImageUri(scope: string, image: ChatImage): string | undefined {
  const sessionId = image.sessionId
  const located = imageKind(image)
  if (scope.length === 0 || sessionId === undefined || located === undefined) return undefined
  const hit = located.kind === 'workspace'
    ? sessionMediaCache.latestWorkspace(scope, sessionId, located.id)
    : sessionMediaCache.get(scope, sessionId, located.kind, located.id)
  return hit === undefined ? undefined : `data:${hit.mediaType};base64,${hit.data}`
}

export function rememberChatImage(scope: string, image: ChatImage, uri: string): void {
  const sessionId = image.sessionId
  const located = imageKind(image)
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/u.exec(uri)
  if (scope.length === 0 || sessionId === undefined || located === undefined || match === null) return
  const data = match[2]!
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  const bytes = Math.max(0, Math.floor(data.length * 3 / 4) - padding)
  sessionMediaCache.put({
    scope,
    sessionId,
    kind: located.kind,
    id: located.id,
    mediaType: match[1]!,
    data,
    bytes,
    ...(image.width !== undefined ? { width: image.width } : {}),
    ...(image.height !== undefined ? { height: image.height } : {}),
    storedAt: Date.now(),
  })
}

export function forgetChatImage(scope: string, image: ChatImage): void {
  const sessionId = image.sessionId
  const located = imageKind(image)
  if (scope.length === 0 || sessionId === undefined || located === undefined) return
  sessionMediaCache.forget(scope, sessionId, located.kind, located.id)
}

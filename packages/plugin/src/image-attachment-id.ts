import { createHash } from 'node:crypto'

/** SHA-256 of the canonical base64 payload, as lowercase hex. */
export function imageContentHash(canonicalBase64: string): string {
  return createHash('sha256').update(Buffer.from(canonicalBase64, 'base64')).digest('hex')
}

export function acpImageExtension(mimeType: string): string {
  return mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length)
}

/** Stable across live prompts and history replay. The prefix check stays `agy-image:`. */
export function acpImageAttachmentId(mimeType: string, canonicalBase64: string): string {
  return `agy-image:sha256:${imageContentHash(canonicalBase64)}.${acpImageExtension(mimeType)}`
}

/** Stable across live prompts and history replay. The prefix check stays `codex-image:`. */
export function codexImageAttachmentId(canonicalBase64: string): string {
  return `codex-image:sha256:${imageContentHash(canonicalBase64)}`
}

import { describe, expect, it } from 'vitest'
import { MediaByteCache } from '../src/services/media-cache'
import { createChatImageLoader } from '../src/services/chat-image-loader'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const pngBytes = Math.floor(png.length * 3 / 4) - 1
const uri = `data:image/png;base64,${png}`

function secret(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(32))
}

describe('media byte cache', () => {
  it('hits the same scope after a new connection and misses another scope', () => {
    const cache = new MediaByteCache()
    const record = {
      scope: 'host-a', sessionId: 's1', kind: 'attachment' as const, id: 'att-1',
      mediaType: 'image/png', data: png, bytes: pngBytes, storedAt: 1,
    }
    expect(cache.put(record)).toBe(true)
    expect(cache.get('host-a', 's1', 'attachment', 'att-1')?.data).toBe(png)
    expect(cache.get('host-b', 's1', 'attachment', 'att-1')).toBeUndefined()
    expect(cache.put({ ...record, bytes: record.bytes + 1 })).toBe(false)
  })

  it('treats a damaged ciphertext as a miss', () => {
    const cache = new MediaByteCache()
    const key = secret()
    cache.put({
      scope: 'host-a', sessionId: 's1', kind: 'attachment', id: 'att-1',
      mediaType: 'image/png', data: png, bytes: pngBytes, storedAt: 1,
    })
    const exported = cache.exportEncrypted(key)
    const restored = new MediaByteCache()
    expect(restored.importEncrypted(key, exported)).toBe(true)
    expect(restored.get('host-a', 's1', 'attachment', 'att-1')?.data).toBe(png)
    const damaged = new MediaByteCache()
    expect(damaged.importEncrypted(secret(), exported)).toBe(false)
    expect(damaged.get('host-a', 's1', 'attachment', 'att-1')).toBeUndefined()
    expect(damaged.importEncrypted(key, '{')).toBe(false)
  })

  it('serves a cached image when the connection generation no longer matches and does not store a transport failure', async () => {
    let calls = 0
    const attachment = async () => {
      calls += 1
      return { data: png }
    }
    const load = createChatImageLoader({
      sessionId: 's1',
      attachment,
      workspace: async () => { throw new Error('no') },
      assertCurrent: () => { throw new Error('Image connection expired') },
      cacheGet: () => uri,
    })
    await expect(load({ attachmentId: 'att-1', sessionId: 's1' }, new AbortController().signal)).resolves.toBe(uri)
    expect(calls).toBe(0)

    let stored = false
    const transport = createChatImageLoader({
      sessionId: 's1',
      attachment: async () => { throw Object.assign(new Error('closed'), { code: 'TRANSPORT_CLOSED' }) },
      workspace: async () => { throw new Error('no') },
      assertCurrent: () => undefined,
      cacheGet: () => undefined,
      cachePut: () => { stored = true },
    })
    await expect(transport({ attachmentId: 'att-1', sessionId: 's1' }, new AbortController().signal)).rejects.toMatchObject({ code: 'TRANSPORT_CLOSED' })
    expect(stored).toBe(false)
  })
})

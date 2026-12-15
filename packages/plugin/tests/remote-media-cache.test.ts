import { describe, expect, it } from 'vitest'
import type { RemoteClientCore } from '@ds-harness-remote/client-core'
import { RemoteTypertGateway } from '../src/remote-typert-gateway.js'
import { RemoteMediaCache, isDefinitiveAttachmentMiss } from '../src/remote-media-cache.js'
import { RemoteSessionHistoryCache } from '../src/session-history-cache.js'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='

function client(rpc: RemoteClientCore['rpc']): RemoteClientCore {
  return { rpc } as unknown as RemoteClientCore
}

describe('remote media cache', () => {
  it('returns a remembered attachment after the transport fails and drops a definitive miss', async () => {
    const cache = new RemoteMediaCache()
    const payload = { args: { request: { sessionId: 's1', attachmentId: 'att-1' } } }
    let calls = 0
    const rpc = (async () => {
      calls += 1
      if (calls === 1) return { ok: true, value: { attachment: { attachmentId: 'att-1' }, data: png } }
      if (calls === 2) throw Object.assign(new Error('closed'), { code: 'TRANSPORT_CLOSED' })
      return { ok: false, error: { code: 'attachment-error', message: 'gone', details: {} } }
    }) as RemoteClientCore['rpc']
    const gateway = new RemoteTypertGateway(client(rpc), undefined, undefined, false, new RemoteSessionHistoryCache(), cache)
    const signal = new AbortController().signal
    await expect(gateway.dispatch('session/attachment', payload, signal)).resolves.toMatchObject({ ok: true, value: { data: png } })
    await expect(gateway.dispatch('session/attachment', payload, signal)).resolves.toMatchObject({ ok: true, value: { data: png } })
    await expect(gateway.dispatch('session/attachment', payload, signal)).resolves.toMatchObject({ ok: false, error: { code: 'attachment-error' } })
    await expect(gateway.dispatch('session/attachment', payload, signal)).resolves.toMatchObject({ ok: false })
    expect(isDefinitiveAttachmentMiss('attachment-error')).toBe(true)
    expect(cache.readAttachment('s1', 'att-1')).toBeUndefined()
  })

  it('does not serve another session and keeps file ranges only while the stat identity matches', () => {
    const cache = new RemoteMediaCache()
    expect(cache.rememberAttachment('s1', 'att-1', { data: png })).toBe(true)
    expect(cache.readAttachment('s2', 'att-1')).toBeUndefined()
    cache.rememberStat('/work/a.png', { path: '/work/a.png', size: 4, mtimeMs: 10, exists: true, name: 'a.png', ext: 'png', mime: 'image/png', isDirectory: false })
    expect(cache.rememberRange('/work/a.png', 0, 4, { data: png, offset: 0, size: 4, eof: true })).toBe(true)
    expect(cache.readRange('/work/a.png', 0, 4)).toMatchObject({ data: png })
    cache.rememberStat('/work/a.png', { path: '/work/a.png', size: 8, mtimeMs: 11, exists: true, name: 'a.png', ext: 'png', mime: 'image/png', isDirectory: false })
    expect(cache.readRange('/work/a.png', 0, 4)).toBeUndefined()
    cache.rememberStat('/work/a.png', { path: '/work/a.png', size: 0, exists: false, name: 'a.png', ext: 'png', mime: 'image/png', isDirectory: false })
    expect(cache.readStat('/work/a.png')).toMatchObject({ exists: false })
  })

  it('remembers inline history images under their attachment id', () => {
    const cache = new RemoteMediaCache()
    cache.rememberImages('s1', {
      records: [{ event: { data: { content: [{ type: 'image', data: png, attachment: { attachmentId: 'att-9' } }] } } }],
    })
    expect(cache.readAttachment('s1', 'att-9')).toMatchObject({ data: png })
    expect(cache.readAttachment('s1', 'missing')).toBeUndefined()
  })
})

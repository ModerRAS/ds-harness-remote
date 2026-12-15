import { describe, expect, it, vi } from 'vitest'
import { followSnapshotHash } from '@ds-harness-remote/protocol'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { outlineLine, projectOutline } from '../src/session-outline.js'

const reasoning = '第一行\n第二行 ' + '思'.repeat(200)

function snapshot() {
  return {
    cursor: 4,
    throughSeq: 4,
    hasMore: false,
    header: { title: 'demo' },
    records: [
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 1,
          time: 1,
          data: { message: { content: [{ type: 'text', text: '你好' }] } },
        },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: 2,
          time: 2,
          data: {
            message: {
              content: [
                { type: 'reasoning', text: reasoning },
                { type: 'text', text: '可见回复' },
              ],
            },
          },
        },
      },
      {
        type: 'event',
        event: {
          type: 'tool/call',
          seq: 3,
          time: 3,
          data: { name: 'read_file', state: 'finished', arguments: 'x'.repeat(300) },
        },
      },
      {
        type: 'event',
        event: {
          type: 'tool/call',
          seq: 4,
          time: 4,
          data: { name: 'bash', state: 'running', arguments: 'y'.repeat(300) },
        },
      },
    ],
  }
}

describe('session outline', () => {
  it('keeps a single short line and the tool name', () => {
    const projected = projectOutline(snapshot())
    const message = projected.records[1]!.event.data.message
    if (message === undefined) throw new Error('missing assistant')
    const line = message.content[0] as Record<string, unknown>
    expect(message.content[1]).toEqual({ type: 'text', text: '可见回复' })
    expect(String(line.text).length).toBeLessThanOrEqual(120)
    expect(String(line.text).includes('\n')).toBe(false)
    expect(line.bodyRef).toEqual({ seq: 2, index: 0 })
    expect(outlineLine(reasoning).length).toBe(120)
    const tool = projected.records[2]!.event.data as Record<string, unknown>
    expect(tool.name).toBe('read_file')
    expect(tool.state).toBe('finished')
    expect(tool.arguments).toBeUndefined()
    expect(String(tool.summary).length).toBeLessThanOrEqual(120)
    expect(tool.bodyRef).toEqual({ seq: 3, index: 0 })
    expect(projected.records[3]!.event.data.arguments).toBe('y'.repeat(300))
  })

  it('serves an outline call without changing session/page, then returns only the asked body', async () => {
    const page = snapshot()
    const dispatch = vi.fn(async (endpoint: string) => {
      expect(endpoint).toBe('session/page')
      return { ok: true, value: page }
    })
    const bridge = new HarnessRemoteBridge({ dispatch, failure: () => ({ code: 'FAILED', message: '', details: {} }), supportsCarrier: true } as never, vi.fn(async () => undefined))
    const outlined = await bridge.call({
      endpoint: 'session/outline',
      payload: { args: { request: { address: { kind: 'session', sessionId: 's1' }, maxMessages: 16 } } },
    })
    expect(outlined.ok).toBe(true)
    if (outlined.ok !== true) return
    const value = outlined.value as { records: typeof page.records; snapshotHash: string; type: string }
    expect(value.type).toBe('snapshot')
    expect(value.snapshotHash).toBe(followSnapshotHash({ records: page.records, header: page.header }))
    expect(JSON.stringify(value.records)).not.toContain(reasoning)
    const full = await bridge.call({ endpoint: 'session/page', payload: { args: { request: {} } } })
    expect(full).toEqual({ ok: true, value: page })
    const same = await bridge.call({
      endpoint: 'session/outline',
      payload: { args: { request: { address: { kind: 'session', sessionId: 's1' }, resume: { hash: value.snapshotHash, cursor: 4 } } } },
    })
    expect(same).toMatchObject({ ok: true, value: { unchanged: true, snapshotHash: value.snapshotHash } })
    const bodies = await bridge.call({
      endpoint: 'session/bodies',
      payload: { args: { request: { address: { kind: 'session', sessionId: 's1' }, items: [{ seq: 2, index: 0 }, { seq: 3, index: 0 }] } } },
    })
    expect(bodies).toEqual({
      ok: true,
      value: {
        bodies: [
          { seq: 2, index: 0, text: reasoning },
          { seq: 3, index: 0, text: 'x'.repeat(300) },
        ],
      },
    })
    await bridge.closeAll()
  })
})

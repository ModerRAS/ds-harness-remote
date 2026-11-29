import { describe, expect, it, vi } from 'vitest'
import type { ChatItem } from '../src/types'
import { beginOutlineFill, collectOutlineTargets, prioritizeOutlineBody, stopOutlineFill } from '../src/services/outline-fill'

const message = (seq: number): ChatItem => ({
  kind: 'message',
  id: `m${seq}`,
  sessionId: 's',
  role: 'assistant',
  text: '可见',
  reasoning: '一行',
  outlineReasoning: { seq, index: 0 },
  createdAt: seq,
})

describe('outline fill', () => {
  it('asks from the newest summary and lets an expanded row jump ahead of the next batch', async () => {
    const loads: number[][] = []
    let release: (() => void) | undefined
    const first = new Promise<void>(resolve => { release = resolve })
    const apply = vi.fn()
    beginOutlineFill('s', [message(1), message(2), message(3), message(4), message(5)], async items => {
      loads.push(items.map(item => item.seq))
      if (loads.length === 1) await first
      return items.map(item => ({ ...item, text: '正文' }))
    }, apply)
    prioritizeOutlineBody('s', { seq: 1, index: 0 })
    release?.()
    await vi.waitFor(() => expect(loads.length).toBe(2))
    expect(loads[0]).toEqual([5, 4, 3, 2])
    expect(loads[1]?.[0]).toBe(1)
    expect(collectOutlineTargets([message(2), message(9)])).toEqual([{ seq: 9, index: 0 }, { seq: 2, index: 0 }])
    stopOutlineFill('s')
  })

  it('keeps the queue usable after a failed batch', async () => {
    const applied: number[] = []
    let attempts = 0
    beginOutlineFill('s-fail', [message(1), message(2)], async items => {
      attempts += 1
      if (attempts === 1) throw new Error('offline')
      return items.map(item => ({ ...item, text: '正文' }))
    }, bodies => applied.push(...bodies.map(body => body.seq)))
    await vi.waitFor(() => expect(attempts).toBe(1))
    prioritizeOutlineBody('s-fail', { seq: 2, index: 0 })
    await vi.waitFor(() => expect(applied).toEqual([2]))
    stopOutlineFill('s-fail')
  })
})
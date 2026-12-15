import { followSnapshotHash, type FollowResume, type OutlineBodyRef, type SessionBody } from '@ds-harness-remote/protocol'
import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'

export const OUTLINE_LINE_CHARS = 120
export const OUTLINE_BODY_BATCH = 4
export const OUTLINE_BODY_BYTES = 64 * 1024

const TOOL_EVENT_TYPES = new Set([
  'tool/call',
  'tool/result',
  'tool/ptc-dispatch',
  'tool/ptc-dispatch-start',
  'tool/code-dispatch',
  'tool/code-dispatch-start',
])

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function outlineLine(value: unknown): string {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value) ?? ''
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= OUTLINE_LINE_CHARS ? line : line.slice(0, OUTLINE_LINE_CHARS)
}

function runningRecord(record: unknown): boolean {
  const event = eventOf(record)
  if (event === undefined) return false
  if (event.type === 'assistant/chunk') return true
  const data = object(event.data) ? event.data : undefined
  const state = data?.state
  return state === 'running' || state === 'pending' || state === 'in_progress' || data?.streaming === true
}

function eventOf(record: unknown): Record<string, unknown> | undefined {
  if (!object(record)) return undefined
  if (object(record.event) && typeof record.event.type === 'string') return record.event
  if (typeof record.type === 'string' && typeof record.seq === 'number') return record
  return undefined
}

function recordSeq(record: unknown): number | undefined {
  const event = eventOf(record)
  return event !== undefined && typeof event.seq === 'number' ? event.seq : undefined
}

/** Framework copy. Running rows stay intact. Finished reasoning and tool bodies become one line. */
export function projectOutline<T>(value: T): T {
  if (!object(value) || !Array.isArray(value.records)) return value
  return {
    ...value,
    records: value.records.map(record => runningRecord(record) ? record : outlineRecord(record)),
  }
}

function outlineRecord(record: unknown): unknown {
  if (!object(record)) return record
  const event = eventOf(record)
  const seq = recordSeq(record)
  if (event === undefined || seq === undefined) return record
  const next = outlineEvent(event, seq)
  if (object(record.event)) return { ...record, event: next }
  return next
}

function outlineEvent(event: Record<string, unknown>, seq: number): Record<string, unknown> {
  const type = String(event.type)
  const data = object(event.data) ? { ...event.data } : undefined
  if (data === undefined) return event
  if (TOOL_EVENT_TYPES.has(type)) {
    const body = toolBody(data, type)
    if (body === undefined) return event
    const cleared = withoutToolBody(data)
    return {
      ...event,
      data: {
        ...cleared,
        summary: outlineLine(body),
        outline: true,
        bodyRef: { seq, index: 0 },
      },
    }
  }
  if (type !== 'assistant/message' && type !== 'user/message') return event
  const message = object(data.message) ? data.message : undefined
  const content = message !== undefined && Array.isArray(message.content) ? message.content : undefined
  if (content === undefined) return event
  return {
    ...event,
    data: { ...data, message: { ...message, content: outlineContent(content, seq) } },
  }
}

function outlineContent(content: unknown[], seq: number): unknown[] {
  let reasoningSeen = false
  let index = 0
  return content.map(block => {
    if (!object(block)) return block
    if (block.type === 'reasoning' && typeof block.text === 'string') {
      if (reasoningSeen) return { ...block, text: '' }
      reasoningSeen = true
      const joined = content.flatMap(item => object(item) && item.type === 'reasoning' && typeof item.text === 'string' ? [item.text] : []).join('\n')
      const slot = index
      index += 1
      return { ...block, text: outlineLine(joined), outline: true, bodyRef: { seq, index: slot } }
    }
    if (block.type === 'tool-call' || block.type === 'tool-result') {
      const body = block.arguments ?? block.input ?? block.output ?? block.content ?? block.text
      if (typeof body !== 'string' && !object(body) && !Array.isArray(body)) return block
      const slot = index
      index += 1
      const { arguments: _arguments, input: _input, output: _output, content: _content, ...rest } = block
      return { ...rest, text: outlineLine(body), outline: true, bodyRef: { seq, index: slot } }
    }
    return block
  })
}

function toolBody(data: Record<string, unknown>, type: string): unknown {
  if (type.endsWith('result')) return data.output ?? data.result ?? data.content
  return data.arguments ?? data.input ?? data.code ?? data.output ?? data.content
}

function withoutToolBody(data: Record<string, unknown>): Record<string, unknown> {
  const { arguments: _arguments, input: _input, output: _output, result: _result, code: _code, content: _content, ...rest } = data
  return rest
}

export function recordsAfterCursor(records: unknown[], cursor: number): unknown[] {
  return records.filter(record => {
    const seq = recordSeq(record)
    return seq === undefined || seq > cursor
  })
}

/** Original text for one `{ seq, index }` slot. */
export function bodyAt(record: unknown, index: number): string | undefined {
  const event = eventOf(record)
  const seq = recordSeq(record)
  if (event === undefined || seq === undefined) return undefined
  const found = collectBodies(event).find(item => item.index === index)
  return found?.text
}

function collectBodies(event: Record<string, unknown>): Array<{ index: number; text: string }> {
  const type = String(event.type)
  const data = object(event.data) ? event.data : undefined
  if (data === undefined) return []
  if (TOOL_EVENT_TYPES.has(type)) {
    const body = toolBody(data, type)
    return body === undefined ? [] : [{ index: 0, text: typeof body === 'string' ? body : JSON.stringify(body) ?? '' }]
  }
  const message = object(data.message) ? data.message : undefined
  const content = message !== undefined && Array.isArray(message.content) ? message.content : undefined
  if (content === undefined) return []
  const bodies: Array<{ index: number; text: string }> = []
  let index = 0
  let reasoningSeen = false
  for (const block of content) {
    if (!object(block)) continue
    if (block.type === 'reasoning' && typeof block.text === 'string') {
      if (reasoningSeen) continue
      reasoningSeen = true
      const joined = content.flatMap(item => object(item) && item.type === 'reasoning' && typeof item.text === 'string' ? [item.text] : []).join('\n')
      bodies.push({ index, text: joined })
      index += 1
      continue
    }
    if (block.type === 'tool-call' || block.type === 'tool-result') {
      const body = block.arguments ?? block.input ?? block.output ?? block.content ?? block.text
      if (typeof body !== 'string' && !object(body) && !Array.isArray(body)) continue
      bodies.push({ index, text: typeof body === 'string' ? body : JSON.stringify(body) ?? '' })
      index += 1
    }
  }
  return bodies
}

const MAX_CACHED_SESSIONS = 8
const MAX_CACHED_RECORDS = 2_000

export class OutlineRecordCache {
  private readonly sessions = new Map<string, Map<number, unknown>>()

  remember(addressKey: string, records: unknown[]): void {
    const existing = this.sessions.get(addressKey) ?? new Map<number, unknown>()
    for (const record of records) {
      const seq = recordSeq(record)
      if (seq === undefined) continue
      existing.set(seq, record)
    }
    while (existing.size > MAX_CACHED_RECORDS) {
      const oldest = existing.keys().next().value
      if (oldest === undefined) break
      existing.delete(oldest)
    }
    this.sessions.delete(addressKey)
    this.sessions.set(addressKey, existing)
    while (this.sessions.size > MAX_CACHED_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
  }

  get(addressKey: string, seq: number): unknown {
    return this.sessions.get(addressKey)?.get(seq)
  }
}

function requestOf(payload: unknown): Record<string, unknown> {
  if (!object(payload)) return {}
  const args = object(payload.args) ? payload.args : payload
  return object(args.request) ? args.request : args
}

function addressKey(address: unknown): string {
  return JSON.stringify(address ?? null)
}

function resumeOf(request: Record<string, unknown>): FollowResume | undefined {
  const resume = request.resume
  if (!object(resume) || typeof resume.hash !== 'string' || typeof resume.cursor !== 'number') return undefined
  if (!/^[a-f0-9]{64}$/.test(resume.hash) || !Number.isSafeInteger(resume.cursor) || resume.cursor < 0) return undefined
  return { hash: resume.hash, cursor: resume.cursor }
}

function snapshotFields(value: Record<string, unknown>, records: unknown[], hash: string, unchanged = false): Record<string, unknown> {
  const cursor = typeof value.cursor === 'number' ? value.cursor : typeof value.throughSeq === 'number' ? value.throughSeq : undefined
  const throughSeq = typeof value.throughSeq === 'number' ? value.throughSeq : cursor
  return {
    type: 'snapshot',
    ...(unchanged ? { unchanged: true, records: [] } : { records }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(throughSeq === undefined ? {} : { throughSeq }),
    hasMore: value.hasMore === true,
    snapshotHash: hash,
    ...(value.header === undefined ? {} : { header: value.header }),
    ...(value.assistantStream === undefined ? {} : { assistantStream: value.assistantStream }),
    ...(value.projections === undefined ? {} : { projections: value.projections }),
  }
}

export async function readSessionOutline(
  gateway: LocalTypertGateway,
  payload: unknown,
  signal: AbortSignal,
  cache: OutlineRecordCache,
  onRecords?: (records: unknown[]) => void,
): Promise<TypertRpcResult> {
  const request = requestOf(payload)
  const address = request.address
  const pageRequest: Record<string, unknown> = {
    ...(address === undefined ? {} : { address }),
    ...(typeof request.maxMessages === 'number' ? { maxMessages: request.maxMessages } : {}),
    ...(typeof request.beforeSeq === 'number' ? { beforeSeq: request.beforeSeq } : {}),
  }
  const result = await gateway.dispatch('session/page', { args: { request: pageRequest } }, signal)
  if (result.ok !== true || !object(result.value)) return result
  const records = Array.isArray(result.value.records) ? result.value.records : []
  cache.remember(addressKey(address), records)
  onRecords?.(records)
  const hash = followSnapshotHash({ records, header: result.value.header })
  const resume = resumeOf(request)
  if (resume !== undefined && resume.hash === hash) {
    return { ok: true, value: snapshotFields(result.value, [], hash, true) }
  }
  const projected = projectOutline({ records }).records as unknown[]
  const visible = resume === undefined ? projected : recordsAfterCursor(projected, resume.cursor)
  return { ok: true, value: snapshotFields(result.value, visible, hash) }
}

export async function readSessionBodies(
  gateway: LocalTypertGateway,
  payload: unknown,
  signal: AbortSignal,
  cache: OutlineRecordCache,
): Promise<TypertRpcResult> {
  const request = requestOf(payload)
  const address = request.address
  const items = Array.isArray(request.items) ? request.items.filter(isBodyRef).slice(0, OUTLINE_BODY_BATCH) : []
  const bodies: SessionBody[] = []
  let bytes = 0
  for (const item of items) {
    const record = await recordFor(gateway, cache, address, item.seq, signal)
    const text = record === undefined ? undefined : bodyAt(record, item.index)
    if (text === undefined) continue
    if (bodies.length > 0 && bytes + text.length > OUTLINE_BODY_BYTES) break
    bodies.push({ seq: item.seq, index: item.index, text })
    bytes += text.length
  }
  return { ok: true, value: { bodies } }
}

function isBodyRef(value: unknown): value is OutlineBodyRef {
  return object(value) && typeof value.seq === 'number' && typeof value.index === 'number'
}

async function recordFor(
  gateway: LocalTypertGateway,
  cache: OutlineRecordCache,
  address: unknown,
  seq: number,
  signal: AbortSignal,
): Promise<unknown> {
  const key = addressKey(address)
  const cached = cache.get(key, seq)
  if (cached !== undefined) return cached
  const result = await gateway.dispatch('session/page', {
    args: { request: { ...(address === undefined ? {} : { address }), beforeSeq: seq + 1, maxMessages: 8 } },
  }, signal)
  if (result.ok !== true || !object(result.value) || !Array.isArray(result.value.records)) return undefined
  cache.remember(key, result.value.records)
  return cache.get(key, seq)
}

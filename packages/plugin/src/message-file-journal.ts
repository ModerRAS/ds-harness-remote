import { MessageFileAttachments, type MessageFileAttachment } from './message-file-attachment.js'

interface JournalReadResult {
  ok: boolean
  value?: unknown
}

export type JournalReader = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
) => Promise<JournalReadResult>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Feed a session journal page into the attachment index, whatever list shape the Host used. */
export function observeJournalPage(files: MessageFileAttachments, sessionId: string, value: unknown): void {
  if (Array.isArray(value)) {
    files.observe(sessionId, { records: value })
    return
  }
  if (isRecord(value) && Array.isArray(value.events) && !Array.isArray(value.records)) {
    files.observe(sessionId, { records: value.events })
    return
  }
  files.observe(sessionId, value)
}

/**
 * One bridge lifetime of message-file references. A miss scans that session's
 * journal once; a path the journal never mentions stays denied.
 */
export class MessageFileJournal {
  private readonly scanned = new Set<string>()

  constructor(
    private readonly files: MessageFileAttachments,
    private readonly read: JournalReader,
  ) {}

  async reference(sessionId: string, path: string, signal: AbortSignal): Promise<MessageFileAttachment | undefined> {
    const ready = this.files.get(sessionId, path)
    if (ready !== undefined) return ready
    if (this.scanned.has(sessionId)) return undefined
    signal.throwIfAborted()
    await this.rebuild(sessionId, signal)
    this.scanned.add(sessionId)
    return this.files.get(sessionId, path)
  }

  clear(): void {
    this.scanned.clear()
    this.files.clear()
  }

  private async rebuild(sessionId: string, signal: AbortSignal): Promise<void> {
    const address = { kind: 'session', sessionId }
    try {
      const events = await this.read('session/events', { args: { request: { address } } }, signal)
      if (events.ok) observeJournalPage(this.files, sessionId, events.value)
    } catch (error) {
      if (signal.aborted) throw error
    }
    signal.throwIfAborted()

    let beforeSeq: number | undefined
    for (let page = 0; page < 10; page += 1) {
      signal.throwIfAborted()
      try {
        const request: Record<string, unknown> = {
          address,
          maxMessages: 200,
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        }
        const result = await this.read('session/page', { args: { request } }, signal)
        if (result.ok) observeJournalPage(this.files, sessionId, result.value)
        if (!result.ok || !isRecord(result.value)) break
        if (result.value.hasMore === true && typeof result.value.beforeSeq === 'number') {
          beforeSeq = result.value.beforeSeq
          continue
        }
        break
      } catch (error) {
        if (signal.aborted) throw error
        break
      }
    }
  }
}

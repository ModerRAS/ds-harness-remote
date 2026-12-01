import { describe, expect, it, vi } from 'vitest'
import { MessageFileAttachments } from '../src/message-file-attachment.js'
import { MessageFileJournal } from '../src/message-file-journal.js'

const attachment = { attachmentId: `sha256:${'ab'.repeat(32)}`, name: 'notes.txt', bytes: 4 }
const path = `.dsh-remote-message-file/${attachment.attachmentId}/${attachment.name}`

describe('message file journal rebuild', () => {
  it('resolves a reference from the session journal once, and denies an unmentioned path', async () => {
    const read = vi.fn(async (endpoint: string) => {
      if (endpoint === 'session/events') return { ok: false }
      return {
        ok: true,
        value: {
          records: [{
            event: { type: 'user/message', data: { role: 'user', content: [{ type: 'file', attachment }] } },
          }],
          hasMore: false,
        },
      }
    })
    const files = new MessageFileJournal(new MessageFileAttachments(), read)
    const signal = new AbortController().signal
    await expect(files.reference('s1', path, signal)).resolves.toEqual(attachment)
    await expect(files.reference('s1', path, signal)).resolves.toEqual(attachment)
    await expect(files.reference('s1', path.replace(attachment.name, 'other.txt'), signal)).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does not accept a path that the journal never referenced', async () => {
    const read = vi.fn(async () => ({ ok: true, value: { records: [], hasMore: false } }))
    const files = new MessageFileJournal(new MessageFileAttachments(), read)
    const signal = new AbortController().signal
    await expect(files.reference('s1', path, signal)).resolves.toBeUndefined()
    await expect(files.reference('s1', path, signal)).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('scans again after the bridge index is cleared', async () => {
    const read = vi.fn(async () => ({ ok: true, value: { records: [], hasMore: false } }))
    const files = new MessageFileJournal(new MessageFileAttachments(), read)
    const signal = new AbortController().signal
    await files.reference('s1', path, signal)
    files.clear()
    await files.reference('s1', path, signal)
    expect(read).toHaveBeenCalledTimes(4)
  })
})

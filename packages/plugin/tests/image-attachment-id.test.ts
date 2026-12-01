import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { AcpHistoryAccumulator } from '../src/acp/history-events.js'
import { contentBlocks } from '../src/codex/codex-image-codec.js'
import { acpImageAttachmentId, codexImageAttachmentId } from '../src/image-attachment-id.js'

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
const digest = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex')

describe('content-hash image attachment ids', () => {
  it('uses the same ACP and CodeX ids for the same bytes', () => {
    expect(acpImageAttachmentId('image/png', data)).toBe(`agy-image:sha256:${digest}.png`)
    expect(acpImageAttachmentId('image/jpeg', data)).toBe(`agy-image:sha256:${digest}.jpg`)
    expect(codexImageAttachmentId(data)).toBe(`codex-image:sha256:${digest}`)
    expect(acpImageAttachmentId('image/png', `${data.slice(0, -4)}AAAA`)).not.toBe(acpImageAttachmentId('image/png', data))
  })

  it('keeps CodeX ids stable when the replay seed changes', () => {
    const first = contentBlocks([{ type: 'image', mediaType: 'image/png', data }], 'session:item')
    const second = contentBlocks([{ type: 'image', mediaType: 'image/png', data }], 'other:item')
    expect(first[0]).toMatchObject({ attachment: { attachmentId: codexImageAttachmentId(data) } })
    expect(second[0]).toMatchObject({ attachment: { attachmentId: codexImageAttachmentId(data) } })
  })

  it('gives a history replay the same ACP id as a live prompt', () => {
    const history = new AcpHistoryAccumulator('native', 'antigravity')
    history.push({
      kind: 'notification',
      method: 'session/update',
      params: {
        sessionId: 'native',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data } },
      },
    })
    const finished = history.finish()
    const message = finished.events.find(entry => {
      const event = (entry as { event?: { type?: string } }).event
      return event?.type === 'user/message'
    }) as { event: { data: { content: Array<{ attachment?: { attachmentId?: string } }> } } }
    expect(message.event.data.content[0]?.attachment?.attachmentId).toBe(acpImageAttachmentId('image/png', data))
  })
})

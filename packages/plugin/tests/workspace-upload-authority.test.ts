import { describe, expect, it, vi } from 'vitest'
import type { HarnessSessionCatalog } from '../src/session-list-cache.js'
import { workspaceUploadRootResolver } from '../src/workspace-upload-authority.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'

it('uses the official authenticated Harness list and fails closed on unknown sessions, missing cwd and upstream denial', async () => {
  const dispatch = vi.fn(async () => ({ ok: true, value: { items: [
    { sessionId: 'visible', cwd: '/trusted/workspace' }, { sessionId: 'no-cwd' },
  ] } }))
  const gateway = { supportsCarrier: true, dispatch } as unknown as LocalTypertGateway
  const resolve = workspaceUploadRootResolver(gateway, () => true, vi.fn(), vi.fn())
  const signal = new AbortController().signal
  expect(await resolve('visible', signal)).toBe('/trusted/workspace')
  expect(dispatch).toHaveBeenCalledWith('session/list', { args: { _request: {} } }, signal)
  expect(await resolve('hidden', signal)).toBeUndefined()
  expect(await resolve('no-cwd', signal)).toBeUndefined()
  dispatch.mockResolvedValueOnce({ ok: false } as never)
  expect(await resolve('visible', signal)).toBeUndefined()
  await expect(workspaceUploadRootResolver(gateway, () => false, vi.fn(), vi.fn())('visible', signal)).rejects.toThrow()
})

it('reads the untrimmed session catalogue before asking the Gateway again', async () => {
  const dispatch = vi.fn()
  const gateway = { supportsCarrier: true, dispatch } as unknown as LocalTypertGateway
  const signal = new AbortController().signal
  const read = vi.fn(async () => ({ ok: true, value: { items: [
    { sessionId: 'child', parentSessionId: 'root', cwd: '/trusted/child' },
  ] } }))
  const catalog = { serves: () => true, read } as unknown as HarnessSessionCatalog
  const resolve = workspaceUploadRootResolver(gateway, () => true, vi.fn(), vi.fn(), catalog)
  expect(await resolve('child', signal)).toBe('/trusted/child')
  expect(dispatch).not.toHaveBeenCalled()
  expect(read).toHaveBeenCalledWith(signal)
  dispatch.mockResolvedValueOnce({ ok: true, value: [{ sessionId: 'child', cwd: '/from-gateway' }] })
  const denied = {
    serves: () => true,
    read: async () => ({ ok: false, error: { code: 'FAILED', message: '', details: {} } }),
  } as unknown as HarnessSessionCatalog
  expect(await workspaceUploadRootResolver(gateway, () => true, vi.fn(), vi.fn(), denied)('child', signal)).toBe('/from-gateway')
  expect(dispatch).toHaveBeenCalledOnce()
})

it('keeps CodeX/ACP namespace authority separate and never falls back to Harness for foreign or malformed IDs', async () => {
  const dispatch = vi.fn(), codex = vi.fn(async () => '/codex'), acp = vi.fn(() => '/acp')
  const resolve = workspaceUploadRootResolver({ supportsCarrier: true, dispatch } as unknown as LocalTypertGateway, () => true, codex, acp)
  const controller = new AbortController()
  expect(await resolve('codex:thread-1', controller.signal)).toBe('/codex')
  expect(codex).toHaveBeenCalledWith('thread-1')
  await expect(resolve('codex:../outside', controller.signal)).rejects.toThrow()
  for (const id of ['acp:a', 'antigravity:a', 'cursor:b', 'pi:c', 'opencode:d', 'claude:e']) expect(await resolve(id, controller.signal)).toBe('/acp')
  expect(dispatch).not.toHaveBeenCalled()
  controller.abort()
  await expect(resolve('visible', controller.signal)).rejects.toThrow()
  expect(dispatch).not.toHaveBeenCalled()
})

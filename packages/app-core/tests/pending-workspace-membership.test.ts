import { describe, expect, it } from 'vitest'
import {
  applyPendingWorkspaceMembership,
  pendingWorkspaceMembershipKey,
  rememberPendingWorkspaceMembership,
  workspaceIdForCurrentSession,
} from '../src/state/pending-workspace-membership'
import type { RemoteSession, WorkspaceView } from '../src/types'

const session = (sessionId: string, overrides: Partial<RemoteSession> = {}): RemoteSession => ({
  sessionId,
  updatedAt: 1,
  running: false,
  blank: true,
  ...overrides,
})

const workspace = (
  workspaceId: string,
  sessionIds: string[],
  overrides: Partial<WorkspaceView> = {},
): WorkspaceView => ({
  workspaceId,
  title: workspaceId,
  path: `/${workspaceId}`,
  sessionIds,
  createdAt: '',
  updatedAt: '',
  ...overrides,
})

describe('pending workspace membership', () => {
  it('keeps a harness session in the requested workspace when the snapshot has not attached it', () => {
    const created = session('new')
    const pending = rememberPendingWorkspaceMembership(undefined, created, 'repo')
    const applied = applyPendingWorkspaceMembership({
      pending,
      backend: 'harness',
      workspaces: [workspace('repo', ['older'])],
      sessions: [session('older', { blank: false }), created],
    })
    expect(applied.workspaces[0]?.sessionIds).toEqual(['new', 'older'])
    expect(applied.pending[pendingWorkspaceMembershipKey('harness', 'new')]).toBeDefined()
  })

  it('drops the hold once a snapshot assigns the session, including a different workspace', () => {
    const created = session('new')
    const pending = rememberPendingWorkspaceMembership(undefined, created, 'repo')
    const confirmed = applyPendingWorkspaceMembership({
      pending,
      backend: 'harness',
      workspaces: [workspace('repo', ['older', 'new'])],
      sessions: [created],
    })
    expect(confirmed.pending).toEqual({})
    expect(confirmed.workspaces[0]?.sessionIds).toEqual(['older', 'new'])

    const moved = applyPendingWorkspaceMembership({
      pending,
      backend: 'harness',
      workspaces: [workspace('repo', ['older']), workspace('other', ['new'])],
      sessions: [created],
    })
    expect(moved.pending).toEqual({})
    expect(moved.workspaces.find(item => item.workspaceId === 'repo')?.sessionIds).toEqual(['older'])
    expect(moved.workspaces.find(item => item.workspaceId === 'other')?.sessionIds).toEqual(['new'])
  })

  it('does not resurrect a harness session the session list no longer contains', () => {
    const created = session('new')
    const applied = applyPendingWorkspaceMembership({
      pending: rememberPendingWorkspaceMembership(undefined, created, 'repo'),
      backend: 'harness',
      workspaces: [workspace('repo', [])],
      sessions: [],
    })
    expect(applied.sessions).toEqual([])
    expect(applied.workspaces[0]?.sessionIds).toEqual([])
    expect(applied.pending).toEqual({})
  })

  it('keeps an unpublished codex thread in the requested workspace and session list', () => {
    const created = session('codex:hidden', { backend: 'codex', cwd: '/elsewhere' })
    const applied = applyPendingWorkspaceMembership({
      pending: rememberPendingWorkspaceMembership(undefined, created, 'codex:project:repo'),
      backend: 'codex',
      workspaces: [workspace('codex:project:repo', [], { backend: 'codex', path: '/repo' })],
      sessions: [],
    })
    expect(applied.sessions.map(item => item.sessionId)).toEqual(['codex:hidden'])
    expect(applied.workspaces[0]?.sessionIds).toEqual(['codex:hidden'])
    expect(applied.pending[pendingWorkspaceMembershipKey('codex', 'codex:hidden')]).toBeDefined()
  })

  it('leaves an explicit ungrouped create ungrouped when the current session has no workspace', () => {
    expect(workspaceIdForCurrentSession({
      selectedSession: session('s1'),
      workspaces: [workspace('repo', [])],
    })).toBeUndefined()
  })

  it('uses the current session membership, then the longest matching cwd', () => {
    const selected = session('s1', { cwd: '/repo/src/lib' })
    expect(workspaceIdForCurrentSession({
      selectedSession: selected,
      workspaces: [workspace('repo', ['s1'], { path: '/repo' }), workspace('src', [], { path: '/repo/src' })],
    })).toBe('repo')
    expect(workspaceIdForCurrentSession({
      selectedSession: session('s1', { cwd: '/repo/src/lib' }),
      workspaces: [workspace('repo', [], { path: '/repo' }), workspace('src', [], { path: '/repo/src' })],
    })).toBe('src')
    expect(workspaceIdForCurrentSession({
      selectedSession: session('s1', { cwd: 'C:\\repo\\src', backend: 'codex' }),
      workspaces: [workspace('codex:project:repo', [], { backend: 'codex', path: 'C:/repo' })],
    }, 'codex')).toBe('codex:project:repo')
  })
})

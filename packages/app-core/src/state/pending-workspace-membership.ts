import type { AgentBackend, RemoteSession, WorkspaceView } from '../types'

/**
 * A session asked for a workspace, but the next catalog snapshot may not
 * contain that membership yet. Harness publishes the session before it
 * attaches the workspace, and CodeX does not list a thread until its first
 * user message. Remember the requested workspace until a later snapshot
 * assigns the session, or the session disappears.
 */
export interface PendingWorkspaceMembership {
  backend: AgentBackend
  workspaceId: string
  session: RemoteSession
}

export function pendingWorkspaceMembershipKey(backend: AgentBackend, sessionId: string): string {
  return `${backend}\0${sessionId}`
}

export function rememberPendingWorkspaceMembership(
  pending: Record<string, PendingWorkspaceMembership> | undefined,
  session: RemoteSession,
  workspaceId: string,
): Record<string, PendingWorkspaceMembership> {
  const backend = session.backend ?? 'harness'
  return {
    ...(pending ?? {}),
    [pendingWorkspaceMembershipKey(backend, session.sessionId)]: {
      backend,
      workspaceId,
      session,
    },
  }
}

export function workspaceIdForCurrentSession(
  state: { selectedSession?: RemoteSession; workspaces: readonly WorkspaceView[] },
  targetBackend?: AgentBackend,
): string | undefined {
  const selected = state.selectedSession
  if (selected === undefined) return undefined
  const backend = targetBackend ?? selected.backend ?? 'harness'
  if ((selected.backend ?? 'harness') !== backend) return undefined
  const candidates = state.workspaces.filter(workspace => (workspace.backend ?? 'harness') === backend)
  const member = candidates.find(workspace => workspace.sessionIds.includes(selected.sessionId))
  if (member !== undefined) return member.workspaceId
  const cwd = selected.cwd
  if (cwd === undefined || cwd.length === 0) return undefined
  const matches = candidates
    .filter(workspace => workspace.path.length > 0 && workspacePathContains(workspace.path, cwd))
    .sort((left, right) => normalizeWorkspacePath(right.path).length - normalizeWorkspacePath(left.path).length)
  return matches[0]?.workspaceId
}

/**
 * Put remembered sessions back into the workspace that created them.
 * A snapshot that already assigns the session wins. A Harness session that
 * the session list no longer contains is dropped. A CodeX or ACP session
 * that the catalog omits entirely stays, because that catalog cannot see an
 * unpublished thread.
 */
export function applyPendingWorkspaceMembership(input: {
  pending: Record<string, PendingWorkspaceMembership> | undefined
  backend: AgentBackend
  workspaces: WorkspaceView[]
  sessions: RemoteSession[]
  archivedSessionIds?: readonly string[]
}): {
  pending: Record<string, PendingWorkspaceMembership>
  workspaces: WorkspaceView[]
  sessions: RemoteSession[]
} {
  const source = input.pending ?? {}
  const entries = Object.entries(source).filter(([, entry]) => entry.backend === input.backend)
  if (entries.length === 0) {
    return { pending: source, workspaces: input.workspaces, sessions: input.sessions }
  }

  const pending = { ...source }
  const archived = new Set(input.archivedSessionIds ?? [])
  const sessionById = new Map(input.sessions.map(session => [session.sessionId, session]))
  const ownerBySession = new Map<string, string>()
  for (const workspace of input.workspaces) {
    if ((workspace.backend ?? 'harness') !== input.backend) continue
    for (const sessionId of workspace.sessionIds) {
      if (!ownerBySession.has(sessionId)) ownerBySession.set(sessionId, workspace.workspaceId)
    }
  }

  const additions = new Map<string, string[]>()
  const extraSessions: RemoteSession[] = []
  for (const [key, entry] of entries) {
    const sessionId = entry.session.sessionId
    if (archived.has(sessionId)) {
      delete pending[key]
      continue
    }
    const listed = sessionById.has(sessionId)
    const owner = ownerBySession.get(sessionId)
    if (owner !== undefined) {
      delete pending[key]
      continue
    }
    if (!listed && input.backend === 'harness') {
      delete pending[key]
      continue
    }
    const target = input.workspaces.find(workspace =>
      workspace.workspaceId === entry.workspaceId && (workspace.backend ?? 'harness') === input.backend)
    if (target === undefined) continue
    if (!target.sessionIds.includes(sessionId)) {
      const ids = additions.get(target.workspaceId) ?? []
      if (!ids.includes(sessionId)) ids.push(sessionId)
      additions.set(target.workspaceId, ids)
    }
    if (!listed) extraSessions.push(entry.session)
  }

  const workspaces = additions.size === 0
    ? input.workspaces
    : input.workspaces.map(workspace => {
        const ids = (workspace.backend ?? 'harness') === input.backend
          ? additions.get(workspace.workspaceId)
          : undefined
        return ids === undefined ? workspace : { ...workspace, sessionIds: [...ids, ...workspace.sessionIds] }
      })
  return {
    pending,
    workspaces,
    sessions: extraSessions.length === 0 ? input.sessions : [...extraSessions, ...input.sessions],
  }
}

export function workspacePathContains(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeWorkspacePath(root)
  const normalizedCandidate = normalizeWorkspacePath(candidate)
  if (normalizedCandidate === normalizedRoot) return true
  if (normalizedRoot === '/' || /^[A-Za-z]:$/u.test(normalizedRoot)) return false
  return normalizedCandidate.startsWith(`${normalizedRoot}/`)
}

function normalizeWorkspacePath(path: string): string {
  const unified = path.replace(/\\/g, '/').replace(/\/+$/u, '')
  return unified.length === 0 ? '/' : unified
}

import { isValidAcpBackendId } from './acp/method-policy.js'
import { parseCodexSessionId } from './codex/session-id.js'
import type { HarnessSessionCatalog } from './session-list-cache.js'
import { RpcError } from './safe-error.js'
import type { LocalTypertGateway } from './typert-gateway-contract.js'

/** Resolve a session workspace root only through backend authority; never accept a Client cwd/path. */
export function resolveSessionWorkspaceRoot(
  gateway: LocalTypertGateway | undefined,
  supportsHarnessSessions: () => boolean,
  codex: (threadId: string) => Promise<string | undefined>,
  acp: (publicId: string) => string | Promise<string | undefined>,
  unavailableError: () => RpcError = unavailable,
  catalog?: HarnessSessionCatalog,
): (sessionId: string, signal: AbortSignal) => Promise<string | undefined> {
  return async (sessionId, signal) => {
    signal.throwIfAborted()
    if (sessionId.startsWith('codex:')) {
      const parsed = parseCodexSessionId(sessionId)
      if (!parsed) throw unavailableError()
      return codex(parsed.threadId)
    }
    const colonIndex = sessionId.indexOf(':')
    if (colonIndex > 0) {
      const prefix = sessionId.slice(0, colonIndex)
      if (
        prefix === 'acp'
        || (
          prefix !== 'codex'
          && prefix !== 'harness'
          && prefix === prefix.trim()
          && isValidAcpBackendId(prefix)
        )
      ) {
        return acp(sessionId)
      }
    }
    if (!gateway?.supportsCarrier || !supportsHarnessSessions()) throw unavailableError()
    // The official authenticated Peer filters this list by session visibility.
    // A warm catalogue already holds that peer's rows, including sessions the
    // outbound 2 048-row trim would drop.
    let result = catalog?.serves() === true
      ? await catalog.read(signal)
      : await gateway.dispatch('session/list', { args: { _request: {} } }, signal)
    if (catalog?.serves() === true && !result.ok) {
      result = await gateway.dispatch('session/list', { args: { _request: {} } }, signal)
    }
    signal.throwIfAborted()
    return sessionRows(result.ok ? result.value : undefined).find(item => item.sessionId === sessionId)?.cwd
  }
}

/** Resolve only through backend authority; never accept a Client cwd/path. */
export function workspaceUploadRootResolver(
  gateway: LocalTypertGateway | undefined,
  supportsHarnessSessions: () => boolean,
  codex: (threadId: string) => Promise<string | undefined>,
  acp: (publicId: string) => string,
  catalog?: HarnessSessionCatalog,
): (sessionId: string, signal: AbortSignal) => Promise<string | undefined> {
  return resolveSessionWorkspaceRoot(gateway, supportsHarnessSessions, codex, acp, unavailable, catalog)
}

function unavailable() {
  return new RpcError('UPLOAD_WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.')
}

function sessionRows(value: unknown): Array<{ sessionId?: string; cwd?: string }> {
  if (Array.isArray(value)) return value as Array<{ sessionId?: string; cwd?: string }>
  if (typeof value !== 'object' || value === null) return []
  const record = value as { items?: unknown; sessions?: unknown }
  if (Array.isArray(record.items)) return record.items as Array<{ sessionId?: string; cwd?: string }>
  if (Array.isArray(record.sessions)) return record.sessions as Array<{ sessionId?: string; cwd?: string }>
  return []
}

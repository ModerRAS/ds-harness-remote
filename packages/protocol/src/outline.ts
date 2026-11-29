/** One finished reasoning or tool body the phone can ask for later. */
export interface OutlineBodyRef {
  seq: number
  index: number
}

export interface SessionOutlineRequest {
  address: { kind: string; sessionId?: string; parentSessionId?: string; childSessionId?: string }
  maxMessages?: number
  beforeSeq?: number
  resume?: { hash: string; cursor: number }
}

export interface SessionOutlineSnapshot {
  type: 'snapshot'
  records: unknown[]
  cursor?: number
  throughSeq?: number
  hasMore: boolean
  snapshotHash: string
  unchanged?: true
  header?: unknown
  assistantStream?: unknown
  projections?: unknown
}

export interface SessionBodiesRequest {
  address: SessionOutlineRequest['address']
  items: OutlineBodyRef[]
}

export interface SessionBody {
  seq: number
  index: number
  text: string
}

export interface SessionBodiesResponse {
  bodies: SessionBody[]
}

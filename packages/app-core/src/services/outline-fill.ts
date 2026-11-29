import type { ChatItem } from '../types'

export interface OutlineTarget {
  seq: number
  index: number
}

interface OutlineJob {
  sessionId: string
  pending: OutlineTarget[]
  running: boolean
  stopped: boolean
  load: (items: OutlineTarget[]) => Promise<Array<OutlineTarget & { text: string }>>
  apply: (bodies: Array<OutlineTarget & { text: string }>) => void
}

const jobs = new Map<string, OutlineJob>()
const earlyPriority = new Map<string, OutlineTarget[]>()

const sameTarget = (a: OutlineTarget, b: OutlineTarget) => a.seq === b.seq && a.index === b.index

export function patchOutlineBodies(items: readonly ChatItem[], bodies: ReadonlyArray<OutlineTarget & { text: string }>): ChatItem[] | undefined {
  let changed = false
  const next = items.map(item => {
    const ref = item.kind === 'message' ? item.outlineReasoning : item.kind === 'tool' ? item.outlineBody : undefined
    const body = ref === undefined ? undefined : bodies.find(candidate => candidate.seq === ref.seq && candidate.index === ref.index)
    if (body === undefined) return item
    changed = true
    if (item.kind === 'message') return { ...item, reasoning: body.text, outlineReasoning: undefined }
    return { ...item, outlineBody: undefined, callDetail: { text: body.text, format: 'code' as const } }
  })
  return changed ? next : undefined
}

export function collectOutlineTargets(items: readonly ChatItem[]): OutlineTarget[] {
  const found: OutlineTarget[] = []
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item?.kind === 'message' && item.outlineReasoning !== undefined) found.push(item.outlineReasoning)
    if (item?.kind === 'tool' && item.outlineBody !== undefined) found.push(item.outlineBody)
  }
  return found
}

export function beginOutlineFill(
  sessionId: string,
  items: readonly ChatItem[],
  load: OutlineJob['load'],
  apply: OutlineJob['apply'],
): void {
  const preferred = earlyPriority.get(sessionId) ?? []
  earlyPriority.delete(sessionId)
  const pending = [
    ...preferred,
    ...collectOutlineTargets(items).filter(item => !preferred.some(first => sameTarget(first, item))),
  ]
  const job: OutlineJob = { sessionId, pending, running: false, stopped: false, load, apply }
  jobs.set(sessionId, job)
  void pump(job)
}

export function prioritizeOutlineBody(sessionId: string, target: OutlineTarget): void {
  const job = jobs.get(sessionId)
  if (job === undefined || job.stopped) {
    const queued = earlyPriority.get(sessionId) ?? []
    earlyPriority.set(sessionId, [target, ...queued.filter(item => !sameTarget(item, target))])
    return
  }
  job.pending = [target, ...job.pending.filter(item => !sameTarget(item, target))]
  void pump(job)
}

export function stopOutlineFill(sessionId: string): void {
  const job = jobs.get(sessionId)
  if (job !== undefined) job.stopped = true
  jobs.delete(sessionId)
  earlyPriority.delete(sessionId)
}

async function pump(job: OutlineJob): Promise<void> {
  if (job.running || job.stopped) return
  job.running = true
  try {
    while (!job.stopped && job.pending.length > 0 && jobs.get(job.sessionId) === job) {
      const batch = job.pending.splice(0, 4)
      try {
        const bodies = await job.load(batch)
        if (job.stopped || jobs.get(job.sessionId) !== job) return
        job.apply(bodies)
      } catch {
        // Leave the summaries in place. Expanding the row queues that one again.
      }
    }
  } finally {
    job.running = false
    if (!job.stopped && job.pending.length > 0 && jobs.get(job.sessionId) === job) void pump(job)
  }
}

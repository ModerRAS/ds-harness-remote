import { pathToFileURL } from 'node:url'

/** GitHub cancels a hosted job that never received a runner and records this annotation. */
export const UNACQUIRED_RUNNER =
  'The job was not acquired by Runner of type hosted even after multiple attempts'

/** Initial run plus three re-runs. Further attempts stay red for a person to inspect. */
export const MAX_RUN_ATTEMPTS = 4

/**
 * A job GitHub cancelled before any step ran, because no hosted runner was assigned.
 * Concurrency cancellations and jobs that already started are left alone.
 */
export function jobWasUnacquired(job, annotations) {
  if (!job || job.conclusion !== 'cancelled') return false
  if (Array.isArray(job.steps) && job.steps.length > 0) return false
  return (annotations ?? []).some((annotation) => annotation?.message === UNACQUIRED_RUNNER)
}

/**
 * Decide whether a finished CI run should re-run only the jobs that never acquired a runner.
 * A real build or test failure stays red.
 */
export function planUnacquiredRerun({
  run,
  jobs,
  annotationsByJobId,
  newerRunExists,
  pullRequestClosed,
}) {
  if (!run || run.status !== 'completed') {
    return { action: 'skip', reason: 'workflow run is not completed' }
  }
  if (run.conclusion === 'success') {
    return { action: 'skip', reason: 'workflow run already succeeded' }
  }
  if (newerRunExists) {
    return { action: 'skip', reason: 'a newer CI run superseded this one' }
  }
  if (pullRequestClosed) {
    return { action: 'skip', reason: 'pull request is closed' }
  }
  if ((run.run_attempt ?? 1) >= MAX_RUN_ATTEMPTS) {
    return { action: 'skip', reason: `run attempt ${run.run_attempt} reached the retry limit` }
  }

  const unsuccessful = (jobs ?? []).filter(
    (job) => job.conclusion !== 'success' && job.conclusion !== 'skipped',
  )
  if (unsuccessful.length === 0) {
    return { action: 'skip', reason: 'no unsuccessful jobs' }
  }

  const unacquired = unsuccessful.filter((job) =>
    jobWasUnacquired(job, annotationsByJobId?.[job.id] ?? annotationsByJobId?.[String(job.id)]),
  )
  if (unacquired.length !== unsuccessful.length) {
    return { action: 'skip', reason: 'a job failed for a reason other than runner acquisition' }
  }

  return {
    action: 'rerun',
    jobIds: unacquired.map((job) => job.id),
    reason: 'hosted runner was not acquired',
  }
}

function githubHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ds-harness-remote-rerun-unacquired',
  }
}

async function githubJson(token, url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...githubHeaders(token), ...(options.headers ?? {}) },
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`GitHub API ${response.status} for ${url}: ${text.slice(0, 300)}`)
  }
  return text ? JSON.parse(text) : null
}

async function githubPages(token, url, key) {
  const items = []
  let next = url
  while (next) {
    const response = await fetch(next, { headers: githubHeaders(token) })
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`GitHub API ${response.status} for ${next}: ${text.slice(0, 300)}`)
    }
    const payload = JSON.parse(text)
    items.push(...(key ? payload[key] ?? [] : payload))
    const link = response.headers.get('link') ?? ''
    const match = /<([^>]+)>;\s*rel="next"/.exec(link)
    next = match?.[1] ?? null
  }
  return items
}

async function pullRequestClosed(token, repository, run) {
  if (run.event !== 'pull_request') return false
  const owner = repository.split('/')[0]
  const pulls = await githubJson(
    token,
    `https://api.github.com/repos/${repository}/pulls?state=all&head=${encodeURIComponent(`${owner}:${run.head_branch}`)}&per_page=10`,
  )
  const match = (pulls ?? []).find((pull) => pull.head?.sha === run.head_sha) ?? pulls?.[0]
  return !match || match.state !== 'open'
}

async function newerRunExists(token, repository, run) {
  const runs = await githubJson(
    token,
    `https://api.github.com/repos/${repository}/actions/workflows/ci.yml/runs?branch=${encodeURIComponent(run.head_branch)}&event=${encodeURIComponent(run.event)}&per_page=20`,
  )
  return (runs.workflow_runs ?? []).some(
    (candidate) => candidate.id !== run.id && candidate.created_at > run.created_at,
  )
}

export async function rerunUnacquiredJobs({
  token,
  repository,
  runId,
  fetchImpl = fetch,
} = {}) {
  if (!token || !repository || !runId) {
    throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY, and RUN_ID are required')
  }
  // fetchImpl is accepted so tests can stay offline; production uses global fetch.
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const run = await githubJson(
      token,
      `https://api.github.com/repos/${repository}/actions/runs/${runId}`,
    )
    const jobs = await githubPages(
      token,
      `https://api.github.com/repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
      'jobs',
    )
    const annotationsByJobId = {}
    for (const job of jobs) {
      if (job.conclusion === 'success' || job.conclusion === 'skipped') continue
      annotationsByJobId[job.id] = await githubJson(
        token,
        `https://api.github.com/repos/${repository}/check-runs/${job.id}/annotations`,
      )
    }
    const plan = planUnacquiredRerun({
      run,
      jobs,
      annotationsByJobId,
      newerRunExists: await newerRunExists(token, repository, run),
      pullRequestClosed: await pullRequestClosed(token, repository, run),
    })
    if (plan.action !== 'rerun') {
      console.log(`Skip re-run: ${plan.reason}`)
      return plan
    }
    for (const jobId of plan.jobIds) {
      await githubJson(
        token,
        `https://api.github.com/repos/${repository}/actions/jobs/${jobId}/rerun`,
        { method: 'POST' },
      )
      console.log(`Re-ran job ${jobId}`)
    }
    return plan
  } finally {
    globalThis.fetch = previousFetch
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  rerunUnacquiredJobs({
    token: process.env.GITHUB_TOKEN,
    repository: process.env.GITHUB_REPOSITORY,
    runId: process.env.RUN_ID,
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}

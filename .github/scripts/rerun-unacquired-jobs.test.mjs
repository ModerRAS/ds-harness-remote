import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_RUN_ATTEMPTS,
  UNACQUIRED_RUNNER,
  jobWasUnacquired,
  planUnacquiredRerun,
} from './rerun-unacquired-jobs.mjs'

const unacquiredAnnotation = [{ message: UNACQUIRED_RUNNER }]

function run(overrides = {}) {
  return {
    status: 'completed',
    conclusion: 'failure',
    run_attempt: 1,
    ...overrides,
  }
}

describe('unacquired runner jobs', () => {
  it('recognizes a cancelled job that never started', () => {
    assert.equal(
      jobWasUnacquired({ conclusion: 'cancelled', steps: [] }, unacquiredAnnotation),
      true,
    )
  })

  it('ignores a cancellation after the job already started', () => {
    assert.equal(
      jobWasUnacquired(
        { conclusion: 'cancelled', steps: [{ name: 'Check out repository' }] },
        unacquiredAnnotation,
      ),
      false,
    )
  })

  it('re-runs only when every unsuccessful job missed its runner', () => {
    const plan = planUnacquiredRerun({
      run: run(),
      jobs: [
        { id: 1, conclusion: 'success', steps: [{ name: 'test' }] },
        { id: 2, conclusion: 'cancelled', steps: [] },
      ],
      annotationsByJobId: { 2: unacquiredAnnotation },
      newerRunExists: false,
      pullRequestClosed: false,
    })
    assert.deepEqual(plan, {
      action: 'rerun',
      jobIds: [2],
      reason: 'hosted runner was not acquired',
    })
  })

  it('leaves a real job failure red', () => {
    const plan = planUnacquiredRerun({
      run: run(),
      jobs: [
        { id: 1, conclusion: 'failure', steps: [{ name: 'Build release APK' }] },
        { id: 2, conclusion: 'cancelled', steps: [] },
      ],
      annotationsByJobId: { 2: unacquiredAnnotation },
      newerRunExists: false,
      pullRequestClosed: false,
    })
    assert.equal(plan.action, 'skip')
  })

  it('stops after the retry limit and when a newer run exists', () => {
    const jobs = [{ id: 2, conclusion: 'cancelled', steps: [] }]
    const annotationsByJobId = { 2: unacquiredAnnotation }
    assert.equal(
      planUnacquiredRerun({
        run: run({ run_attempt: MAX_RUN_ATTEMPTS }),
        jobs,
        annotationsByJobId,
        newerRunExists: false,
        pullRequestClosed: false,
      }).action,
      'skip',
    )
    assert.equal(
      planUnacquiredRerun({
        run: run(),
        jobs,
        annotationsByJobId,
        newerRunExists: true,
        pullRequestClosed: false,
      }).action,
      'skip',
    )
  })
})

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  VERSION_FILES,
  applyVersionBump,
  assertVersionSynced,
  countVersionToken,
  formatReleaseNotes,
  isRelayVersion,
  nextRelayVersion,
  parsePorcelain,
  planRelease,
  redactSecrets,
  repackPluginTarball,
  replaceVersionToken,
  visibleSubjects,
} from './fork-auto-release.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

describe('relay versions', () => {
  it('increments only the relay counter', () => {
    assert.equal(nextRelayVersion('0.6.10-relay.3'), '0.6.10-relay.4')
    assert.equal(nextRelayVersion('0.6.10-relay.9'), '0.6.10-relay.10')
    assert.equal(isRelayVersion('0.6.10-relay.1'), true)
    assert.equal(isRelayVersion('0.6.11'), false)
    assert.equal(isRelayVersion('0.6.10-relay.0'), false)
  })

  it('refuses a version that is not on the fork relay line', () => {
    assert.throws(() => nextRelayVersion('0.6.11'), /Refusing to auto-bump/)
    assert.throws(() => nextRelayVersion('v0.6.10-relay.3'), /Refusing to auto-bump/)
  })
})

describe('version token replacement', () => {
  it('does not treat a shorter relay number as a prefix of a longer one', () => {
    const content = 'keep 0.6.10-relay.30 and "0.6.10-relay.3"'
    assert.equal(countVersionToken(content, '0.6.10-relay.3'), 1)
    assert.equal(
      replaceVersionToken(content, '0.6.10-relay.3', '0.6.10-relay.4', 1),
      'keep 0.6.10-relay.30 and "0.6.10-relay.4"',
    )
  })

  it('rejects a count mismatch', () => {
    assert.throws(
      () => replaceVersionToken('0.6.10-relay.3 0.6.10-relay.3', '0.6.10-relay.3', '0.6.10-relay.4', 1),
      /found 2/,
    )
  })
})

describe('planRelease', () => {
  const released = {
    ciSha: 'feature',
    tipSha: 'feature',
    tipParentSha: 'previous',
    tipVersion: '0.6.10-relay.3',
    parentVersion: '0.6.10-relay.2',
    releaseTargetSha: 'released',
    releaseIsAncestor: true,
    nextTagTaken: false,
  }

  it('bumps main when the current relay version was already published', () => {
    assert.deepEqual(planRelease(released), {
      action: 'bump',
      fromVersion: '0.6.10-relay.3',
      toVersion: '0.6.10-relay.4',
      baseSha: 'feature',
    })
  })

  it('publishes a version that is already in the verified commit', () => {
    assert.deepEqual(planRelease({ ...released, tipVersion: '0.6.10-relay.4', releaseTargetSha: null }), {
      action: 'publish',
      version: '0.6.10-relay.4',
      repack: false,
    })
  })

  it('repacks the parent build when the bump commit was pushed but not released', () => {
    assert.deepEqual(planRelease({
      ciSha: 'feature',
      tipSha: 'bump',
      tipParentSha: 'feature',
      tipVersion: '0.6.10-relay.4',
      parentVersion: '0.6.10-relay.3',
      releaseTargetSha: null,
      releaseIsAncestor: false,
      nextTagTaken: false,
    }), {
      action: 'publish',
      version: '0.6.10-relay.4',
      repack: true,
      fromVersion: '0.6.10-relay.3',
    })
  })

  it('refreshes assets when this CI built the commit that is already released', () => {
    assert.deepEqual(planRelease({ ...released, releaseTargetSha: 'feature', releaseIsAncestor: false }), {
      action: 'refresh',
      version: '0.6.10-relay.3',
    })
  })

  it('leaves an already released tip to the CI run that built it', () => {
    assert.deepEqual(planRelease({
      ...released,
      ciSha: 'older',
      releaseTargetSha: 'feature',
      releaseIsAncestor: false,
    }), { action: 'skip', reason: 'already-released' })
  })

  it('lets the newer main CI create the release', () => {
    assert.deepEqual(planRelease({ ...released, ciSha: 'older', tipSha: 'newer' }), {
      action: 'skip',
      reason: 'newer-main-will-release',
    })
  })

  it('does not invent a prerelease below a plain upstream version', () => {
    assert.deepEqual(planRelease({
      ...released,
      tipVersion: '0.6.11',
      parentVersion: '0.6.10-relay.3',
    }), { action: 'skip', reason: 'version-is-not-a-relay-line' })
  })

  it('publishes a new plain version that has no release yet', () => {
    assert.deepEqual(planRelease({
      ...released,
      tipVersion: '0.6.11',
      releaseTargetSha: null,
    }), { action: 'publish', version: '0.6.11', repack: false })
  })

  it('fails closed when the release tag diverged from main', () => {
    assert.equal(planRelease({ ...released, releaseIsAncestor: false }).action, 'fail')
  })

  it('fails closed when the next tag is already taken', () => {
    assert.deepEqual(planRelease({ ...released, nextTagTaken: true }), {
      action: 'fail',
      reason: 'next-tag-already-exists',
      version: '0.6.10-relay.4',
    })
  })

  it('refuses a version that already looks like an upstream tag', () => {
    assert.equal(planRelease({ ...released, tipVersion: 'v0.6.11' }).reason, 'version-looks-like-an-upstream-tag')
  })
})

describe('release notes', () => {
  it('lists mainline subjects and says where the APK came from', () => {
    const notes = formatReleaseNotes({
      fromVersion: '0.6.10-relay.3',
      toVersion: '0.6.10-relay.4',
      subjects: ['刷新会话目录 (#6)', 'Bump the fork plugin to 0.6.10-relay.3 so Desktop can upgrade.'],
      commitSha: 'abcdef1234567890',
      apk: 'carried',
    })
    assert.match(notes, /可以从 0\.6\.10-relay\.3 升到 0\.6\.10-relay\.4/)
    assert.match(notes, /刷新会话目录/)
    assert.doesNotMatch(notes, /Bump the fork plugin/)
    assert.match(notes, /APK 沿用上一版/)
    assert.match(notes, /没有发到 npm/)
    assert.match(notes, /abcdef12/)
  })

  it('keeps only the first line subjects that a person would read', () => {
    assert.deepEqual(visibleSubjects(['  功能 (#7)', '', 'Bump the fork plugin to 0.6.10-relay.4 so Desktop can upgrade.']), ['功能 (#7)'])
  })
})

describe('version files', () => {
  it('keeps the repository version tokens in the release allowlist', () => {
    const version = JSON.parse(readFileSync(join(repoRoot, 'packages/plugin/package.json'), 'utf8')).version
    assert.doesNotThrow(() => assertVersionSynced(repoRoot, version))
  })

  it('bumps only the allowlisted files', () => {
    const root = mkdtempSync(join(tmpdir(), 'fork-version-'))
    try {
      for (const [rel] of VERSION_FILES) {
        const file = join(root, rel)
        mkdirSync(dirname(file), { recursive: true })
        const body = rel.endsWith('version.ts')
          ? "export const PLUGIN_VERSION = '0.6.10-relay.3'\n"
          : rel.endsWith('.js')
            ? 'var PLUGIN_VERSION = "0.6.10-relay.3";\n'
            : 'before 0.6.10-relay.3 after\n'
        writeFileSync(file, body)
      }
      applyVersionBump(root, '0.6.10-relay.3', '0.6.10-relay.4')
      assertVersionSynced(root, '0.6.10-relay.4')
      assert.equal(countVersionToken(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'), '0.6.10-relay.3'), 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('plugin tarball', () => {
  it('rewrites the packed plugin version and leaves longer relay numbers alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'fork-tarball-'))
    try {
      const pkg = join(root, 'src', 'package')
      mkdirSync(join(pkg, 'dist'), { recursive: true })
      writeFileSync(join(pkg, 'package.json'), '{"name":"ds-harness-remote","version":"0.6.10-relay.3"}\n')
      writeFileSync(join(pkg, 'dsh-plugin.json'), '{"version":"0.6.10-relay.3"}\n')
      writeFileSync(join(pkg, 'dist', 'index.js'), 'var PLUGIN_VERSION = "0.6.10-relay.3";\n')
      writeFileSync(join(pkg, 'dist', 'client.js'), 'old 0.6.10-relay.3; keep 0.6.10-relay.30;\n')
      const source = join(root, 'old.tgz')
      const dest = join(root, 'out', 'new.tgz')
      execFileSync('tar', ['-czf', source, '-C', join(root, 'src'), 'package'])
      repackPluginTarball({
        sourcePath: source,
        destPath: dest,
        fromVersion: '0.6.10-relay.3',
        toVersion: '0.6.10-relay.4',
      })
      const extract = join(root, 'extract')
      mkdirSync(extract)
      execFileSync('tar', ['-xzf', dest, '-C', extract])
      const packed = readFileSync(join(extract, 'package', 'package.json'), 'utf8')
      const client = readFileSync(join(extract, 'package', 'dist', 'client.js'), 'utf8')
      assert.match(packed, /0\.6\.10-relay\.4/)
      assert.doesNotMatch(packed, /0\.6\.10-relay\.3/)
      assert.match(client, /0\.6\.10-relay\.4/)
      assert.match(client, /0\.6\.10-relay\.30/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('log hygiene', () => {
  it('redacts credentials before they reach the workflow log', () => {
    const redacted = redactSecrets('https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz012345@github.com')
    assert.doesNotMatch(redacted, /ghp_abc/)
    assert.match(redacted, /redacted/)
  })

  it('reads porcelain paths after the status code', () => {
    assert.deepEqual(parsePorcelain('M  package.json\n M packages/plugin/src/version.ts\n'), [
      'package.json',
      'packages/plugin/src/version.ts',
    ])
  })
})

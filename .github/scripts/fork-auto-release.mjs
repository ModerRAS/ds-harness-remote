import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Fork versions stay on <base>-relay.<positive integer>, ahead of the upstream patch they fork. */
export const RELAY_VERSION = /^(\d+\.\d+\.\d+)-relay\.([1-9]\d*)$/

/**
 * Files whose plugin version token must move together.
 * Counts are occurrences of the exact version token, not the whole line.
 */
export const VERSION_FILES = [
  ['package.json', 1],
  ['dsh-plugin.json', 1],
  ['packages/plugin/package.json', 1],
  ['packages/plugin/dsh-plugin.json', 1],
  ['packages/plugin/src/version.ts', 1],
  ['packages/tui/package.json', 1],
  ['packages/p2p/package.json', 1],
  ['pnpm-lock.yaml', 1],
  ['packages/plugin/dist/index.js', 1],
]

/** Paths inside an npm pack tarball (`package/` prefix omitted). */
export const TARBALL_FILES = [
  ['package.json', 1],
  ['dsh-plugin.json', 1],
  ['dist/index.js', 1],
]

const TEXT_EXTENSIONS = new Set(['.js', '.json', '.ts', '.mjs', '.cjs', '.yml', '.yaml', '.md', '.txt', '.map'])

export function isRelayVersion(version) {
  return RELAY_VERSION.test(version)
}

export function nextRelayVersion(version) {
  const match = RELAY_VERSION.exec(version)
  if (!match) {
    throw new Error(`Refusing to auto-bump a version that is not <base>-relay.<positive integer>: ${version}`)
  }
  return `${match[1]}-relay.${Number(match[2]) + 1}`
}

function versionPattern(version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![0-9A-Za-z.-])${escaped}(?![0-9A-Za-z.-])`, 'g')
}

export function countVersionToken(content, version) {
  return content.match(versionPattern(version))?.length ?? 0
}

export function replaceVersionToken(content, from, to, expectedCount) {
  if (from === to) throw new Error('Refusing to replace a version with itself.')
  const found = countVersionToken(content, from)
  if (found !== expectedCount) {
    throw new Error(`Expected ${expectedCount} occurrence(s) of ${from}, found ${found}.`)
  }
  return content.replace(versionPattern(from), () => to)
}

export function applyVersionBump(root, from, to) {
  if (nextRelayVersion(from) !== to) {
    throw new Error(`Refusing to bump ${from} to ${to}; the next relay version is ${nextRelayVersion(from)}.`)
  }
  for (const [rel, count] of VERSION_FILES) {
    const file = join(root, rel)
    const next = replaceVersionToken(readFileSync(file, 'utf8'), from, to, count)
    writeFileSync(file, next)
  }
}

export function assertVersionSynced(root, version) {
  for (const [rel, count] of VERSION_FILES) {
    const found = countVersionToken(readFileSync(join(root, rel), 'utf8'), version)
    if (found !== count) {
      throw new Error(`${rel} has ${found} occurrence(s) of ${version}; expected ${count}.`)
    }
  }
}

/**
 * Decide what the fork release workflow should do for one successful main CI run.
 * Pure: callers resolve tags, ancestry, and the working tree.
 */
export function planRelease({
  ciSha,
  tipSha,
  tipParentSha,
  tipVersion,
  parentVersion,
  releaseTargetSha,
  releaseIsAncestor,
  nextTagTaken,
}) {
  if (typeof tipVersion !== 'string' || tipVersion.startsWith('v')) {
    return { action: 'fail', reason: 'version-looks-like-an-upstream-tag' }
  }
  if (releaseTargetSha == null) {
    if (tipSha === ciSha) return { action: 'publish', version: tipVersion, repack: false }
    if (
      tipParentSha === ciSha
      && parentVersion != null
      && isRelayVersion(parentVersion)
      && nextRelayVersion(parentVersion) === tipVersion
    ) {
      return { action: 'publish', version: tipVersion, repack: true, fromVersion: parentVersion }
    }
    return { action: 'skip', reason: 'unpublished-tip-is-not-this-build' }
  }
  if (releaseTargetSha === tipSha) {
    if (tipSha === ciSha) return { action: 'refresh', version: tipVersion }
    return { action: 'skip', reason: 'already-released' }
  }
  if (tipSha !== ciSha) return { action: 'skip', reason: 'newer-main-will-release' }
  if (!releaseIsAncestor) return { action: 'fail', reason: 'released-commit-is-not-an-ancestor' }
  if (!isRelayVersion(tipVersion)) return { action: 'skip', reason: 'version-is-not-a-relay-line' }
  const toVersion = nextRelayVersion(tipVersion)
  if (nextTagTaken) return { action: 'fail', reason: 'next-tag-already-exists', version: toVersion }
  return { action: 'bump', fromVersion: tipVersion, toVersion, baseSha: tipSha }
}

export function visibleSubjects(subjects) {
  return subjects
    .map(subject => subject.trim())
    .filter(subject => subject.length > 0 && !subject.startsWith('Bump the fork plugin to '))
}

export function formatReleaseNotes({ fromVersion, toVersion, subjects, commitSha, apk }) {
  const shown = visibleSubjects(subjects)
  const listed = shown.slice(0, 30).map(subject => `- ${subject.slice(0, 240)}`)
  const hidden = shown.length - listed.length
  const upgrade = fromVersion && fromVersion !== toVersion
    ? `桌面端可以从 ${fromVersion} 升到 ${toVersion}。`
    : `桌面端可以安装 ${toVersion}。`
  const apkLine = apk === 'built'
    ? '这次 CI 打了新的 Android APK。'
    : apk === 'carried'
      ? '这次提交没有新的 Android 包，APK 沿用上一版。'
      : '这次没有附上 Android APK。'
  const lines = [upgrade, '']
  if (listed.length > 0) lines.push(...listed, '')
  if (hidden > 0) lines.push(`- 另有 ${hidden} 个更早的提交。`, '')
  lines.push(`CI 从 ${commitSha.slice(0, 8)} 挂上了插件包。${apkLine}这是 fork 发布，没有发到 npm。`)
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`
}

export function parsePorcelain(porcelain) {
  return porcelain.split('\n').filter(line => line.length > 0).map(line => line.slice(3))
}

export function redactSecrets(text) {
  return String(text)
    .replace(/x-access-token:[^@\s]+/g, 'x-access-token:[redacted]')
    .replace(/ghp_[A-Za-z0-9]+/g, 'ghp_[redacted]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, 'github_pat_[redacted]')
}

function walkFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

function extensionOf(file) {
  const dot = file.lastIndexOf('.')
  return dot === -1 ? '' : file.slice(dot)
}

export function repackPluginTarball({ sourcePath, destPath, fromVersion, toVersion }) {
  if (nextRelayVersion(fromVersion) !== toVersion) {
    throw new Error(`Refusing to repack ${fromVersion} as ${toVersion}.`)
  }
  const work = mkdtempSync(join(tmpdir(), 'fork-release-'))
  try {
    const extract = join(work, 'extract')
    mkdirSync(extract)
    execFileSync('tar', ['-xzf', sourcePath, '-C', extract], { stdio: 'pipe' })
    const pkg = join(extract, 'package')
    if (!existsSync(join(pkg, 'package.json'))) throw new Error('Plugin tarball is missing package/package.json.')
    const replaced = new Set()
    for (const [rel, count] of TARBALL_FILES) {
      const file = join(pkg, rel)
      writeFileSync(file, replaceVersionToken(readFileSync(file, 'utf8'), fromVersion, toVersion, count))
      replaced.add(rel)
    }
    for (const file of walkFiles(pkg)) {
      const rel = relative(pkg, file).split('\\').join('/')
      if (replaced.has(rel)) continue
      if (TEXT_EXTENSIONS.has(extensionOf(file))) {
        const text = readFileSync(file, 'utf8')
        const count = countVersionToken(text, fromVersion)
        if (count === 0) continue
        writeFileSync(file, replaceVersionToken(text, fromVersion, toVersion, count))
        continue
      }
      if (countVersionToken(readFileSync(file).toString('latin1'), fromVersion) > 0) {
        throw new Error(`Refusing to rewrite a non-text file that still contains ${fromVersion}: ${rel}`)
      }
    }
    for (const file of walkFiles(pkg)) {
      if (countVersionToken(readFileSync(file).toString('latin1'), fromVersion) > 0) {
        throw new Error(`Plugin tarball still contains ${fromVersion} in ${relative(pkg, file)}.`)
      }
    }
    mkdirSync(dirname(destPath), { recursive: true })
    execFileSync('tar', ['-czf', destPath, '-C', extract, 'package'], { stdio: 'pipe' })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function run(command, args, { allowFailure = false } = {}) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
    }).trim()
  } catch (error) {
    const stderr = redactSecrets(error.stderr?.toString?.() ?? '')
    const stdout = redactSecrets(error.stdout?.toString?.() ?? '')
    const wrapped = new Error(redactSecrets(`${command} ${args.join(' ')} failed: ${stderr || stdout || error.message}`))
    wrapped.stderr = stderr
    wrapped.status = error.status
    if (allowFailure) return null
    throw wrapped
  }
}

function git(args, options) {
  return run('git', args, options)
}

function readVersion(sha) {
  const version = JSON.parse(git(['show', `${sha}:packages/plugin/package.json`])).version
  if (typeof version !== 'string' || version.length === 0 || version.startsWith('v')) {
    throw new Error(`Refusing plugin version ${String(version)}.`)
  }
  return version
}

function tagCommit(tag) {
  return git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], { allowFailure: true })
}

function isAncestor(ancestor, descendant) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { stdio: 'ignore' })
    return true
  } catch (error) {
    if (error.status === 1) return false
    throw error
  }
}

function commitSubjects(from, to) {
  if (!from || from === to || !isAncestor(from, to)) return []
  const log = git(['log', '--first-parent', '--format=%s', `${from}..${to}`])
  return log ? log.split('\n') : []
}

function ciTarball(version) {
  const path = join('release-assets', 'packages', 'workspace', `ds-harness-remote-${version}.tgz`)
  if (!existsSync(path)) throw new Error(`Plugin tarball not found: ${path}`)
  return path
}

function builtApk() {
  const path = join('release-assets', 'android', 'dsh-remote-android.apk')
  return existsSync(path) ? path : null
}

function carryApk(fromVersion) {
  if (!fromVersion || tagCommit(fromVersion) == null) return null
  const dir = join('release-assets', 'carried')
  mkdirSync(dir, { recursive: true })
  const downloaded = run('gh', [
    'release', 'download', fromVersion,
    '--pattern', 'dsh-remote-android.apk',
    '--dir', dir,
    '--clobber',
  ], { allowFailure: true })
  if (downloaded == null) return null
  const path = join(dir, 'dsh-remote-android.apk')
  return existsSync(path) ? path : null
}

function chooseApk(fromVersion) {
  const built = builtApk()
  if (built) return { path: built, kind: 'built' }
  const carried = carryApk(fromVersion)
  if (carried) return { path: carried, kind: 'carried' }
  return { path: null, kind: 'missing' }
}

function releaseExists(version) {
  return run('gh', ['release', 'view', version, '--json', 'tagName'], { allowFailure: true }) != null
}

function sleep(seconds) {
  execFileSync('sleep', [String(seconds)], { stdio: 'ignore' })
}

function publishRelease({ version, sha, notes, files }) {
  const createArgs = [
    'release', 'create', version, ...files,
    '--target', sha,
    '--title', version,
    '--notes-file', notes,
    '--latest',
  ]
  let last = null
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const url = run('gh', createArgs)
      console.log(url)
      return
    } catch (error) {
      last = error
      if (releaseExists(version)) {
        run('gh', ['release', 'upload', version, ...files, '--clobber'])
        console.log(`Updated existing release ${version}.`)
        return
      }
      if (attempt < 3) sleep(attempt * 2)
    }
  }
  throw last
}

function writeNotes(notes) {
  const path = join('release-assets', 'notes.md')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, notes)
  return path
}

function pluginAsset(version, { repack, fromVersion }) {
  if (!repack) return ciTarball(version)
  const dest = join('release-assets', `ds-harness-remote-${version}.tgz`)
  repackPluginTarball({
    sourcePath: ciTarball(fromVersion),
    destPath: dest,
    fromVersion,
    toVersion: version,
  })
  return dest
}

function publish({ version, fromVersion, sha, repack, subjects }) {
  const apk = chooseApk(fromVersion)
  const notes = writeNotes(formatReleaseNotes({
    fromVersion,
    toVersion: version,
    subjects,
    commitSha: sha,
    apk: apk.kind,
  }))
  const files = [pluginAsset(version, { repack, fromVersion })]
  if (apk.path) files.push(apk.path)
  publishRelease({ version, sha, notes, files })
}

function bumpAndPush(plan) {
  git(['checkout', '--detach', plan.baseSha])
  const dirty = git(['status', '--porcelain', '--untracked-files=no'])
  if (dirty) throw new Error(`Refusing to bump a dirty worktree:\n${dirty}`)
  assertVersionSynced(process.cwd(), plan.fromVersion)
  applyVersionBump(process.cwd(), plan.fromVersion, plan.toVersion)
  const paths = VERSION_FILES.map(([rel]) => rel)
  git(['add', '--', ...paths])
  const changed = parsePorcelain(git(['status', '--porcelain', '--untracked-files=no']))
  const extra = changed.filter(path => !paths.includes(path))
  const missing = paths.filter(path => !changed.includes(path))
  if (extra.length > 0 || missing.length > 0) {
    throw new Error(`Version bump touched unexpected files. extra=${extra.join(',')} missing=${missing.join(',')}`)
  }
  git([
    '-c', 'user.name=github-actions[bot]',
    '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit',
    '-m', `Bump the fork plugin to ${plan.toVersion} so Desktop can upgrade.`,
    '-m', '[fork-auto-release]',
    '-m', '[skip ci]',
  ])
  const sha = git(['rev-parse', 'HEAD'])
  try {
    git(['push', 'origin', `${sha}:refs/heads/main`])
  } catch (error) {
    const stderr = error.stderr ?? ''
    if (/non-fast-forward|fetch first|Updates were rejected/.test(stderr)) {
      console.log('::notice::main moved before the version bump could be pushed. A newer CI run will release.')
      return null
    }
    throw error
  }
  return sha
}

const FAIL_MESSAGES = {
  'version-looks-like-an-upstream-tag': 'Refusing a plugin version that looks like an upstream v* tag.',
  'released-commit-is-not-an-ancestor': 'The existing release tag is not an ancestor of main. Refusing to publish a diverged history.',
  'next-tag-already-exists': 'The next relay tag already exists. Refusing to overwrite it.',
}

function main() {
  if (process.env.FORK_AUTO_RELEASE !== '1') {
    throw new Error('FORK_AUTO_RELEASE=1 is required.')
  }
  if (process.env.GITHUB_REPOSITORY !== 'ModerRAS/ds-harness-remote') {
    throw new Error('Refusing to release outside ModerRAS/ds-harness-remote.')
  }
  const ciSha = process.env.CI_SHA
  if (!ciSha) throw new Error('CI_SHA is required.')

  git(['fetch', 'origin', 'main', '--tags', '--force'])
  const tipSha = git(['rev-parse', 'origin/main'])
  const tipVersion = readVersion(tipSha)
  const tipParentSha = git(['rev-parse', '--verify', '--quiet', `${tipSha}^`], { allowFailure: true })
  const parentVersion = tipParentSha ? readVersion(tipParentSha) : null
  const releaseTargetSha = tagCommit(tipVersion)
  const releaseIsAncestor = releaseTargetSha != null && releaseTargetSha !== tipSha
    ? isAncestor(releaseTargetSha, tipSha)
    : false
  const nextTagTaken = isRelayVersion(tipVersion) && tagCommit(nextRelayVersion(tipVersion)) != null
  const plan = planRelease({
    ciSha,
    tipSha,
    tipParentSha,
    tipVersion,
    parentVersion,
    releaseTargetSha,
    releaseIsAncestor,
    nextTagTaken,
  })
  console.log(JSON.stringify(plan))

  if (plan.action === 'skip') {
    console.log(`::notice::Fork auto-release skipped (${plan.reason}).`)
    return
  }
  if (plan.action === 'fail') {
    throw new Error(FAIL_MESSAGES[plan.reason] ?? plan.reason)
  }
  if (plan.action === 'refresh') {
    const files = [ciTarball(plan.version)]
    const apk = builtApk()
    if (apk) files.push(apk)
    run('gh', ['release', 'upload', plan.version, ...files, '--clobber'])
    return
  }
  if (plan.action === 'bump') {
    const previous = releaseTargetSha
    const sha = bumpAndPush(plan)
    if (!sha) return
    publish({
      version: plan.toVersion,
      fromVersion: plan.fromVersion,
      sha,
      repack: true,
      subjects: commitSubjects(previous, plan.baseSha),
    })
    return
  }
  const fromSha = parentVersion ? tagCommit(parentVersion) : null
  publish({
    version: plan.version,
    fromVersion: plan.repack ? plan.fromVersion : parentVersion,
    sha: tipSha,
    repack: plan.repack,
    subjects: commitSubjects(plan.repack ? tagCommit(plan.fromVersion) : fromSha, tipSha),
  })
}

function isDirectRun() {
  const entry = process.argv[1]
  return entry != null && import.meta.url === pathToFileURL(entry).href
}

if (isDirectRun()) {
  try {
    main()
  } catch (error) {
    console.error(redactSecrets(error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}

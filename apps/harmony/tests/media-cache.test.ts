import { build } from 'esbuild'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const bundlePath = join(here, '.media-cache-bundle.mjs')

interface MediaModule {
  HarmonyMediaCache: new () => {
    hostId: string
    useHost(hostId: string): boolean
    read(sessionId: string, attachmentId: string): string
    remember(hostId: string, sessionId: string, attachmentId: string, data: string): boolean
    exportSealed(key: Uint8Array): string
    importSealed(key: Uint8Array, payload: string): boolean
  }
}

const kitStub = `
export const cryptoFramework = {
  createRandom: () => ({
    generateRandomSync: (len) => ({ data: new Uint8Array(len).map((_, i) => (i * 7 + 13) & 0xff) })
  })
}
`

let media!: MediaModule

beforeAll(async () => {
  const entryPath = join(here, '.media-cache-entry.ts')
  writeFileSync(entryPath, `export { HarmonyMediaCache } from ${JSON.stringify(join(etsRoot, 'services', 'MediaCache.ets'))}\n`)
  try {
    const result = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      loader: { '.ets': 'ts' },
      resolveExtensions: ['.ets', '.ts', '.js'],
      plugins: [{
        name: 'kit-stub',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^@kit\./ }, () => ({ path: 'kit', namespace: 'kit-stub' }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'kit-stub' }, () => ({ contents: kitStub, loader: 'ts' }))
        },
      }],
    })
    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  } finally {
    rmSync(entryPath, { force: true })
  }
  media = (await import(`file://${bundlePath}?t=${Date.now()}`)) as MediaModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='

describe('Harmony media cache', () => {
  it('keeps bytes for the same host, drops them for another host, and rejects a damaged file', () => {
    const cache = new media.HarmonyMediaCache()
    const key = new Uint8Array(32).map((_, index) => index + 1)
    expect(cache.remember('host-a', 's1', 'att-1', png)).toBe(true)
    expect(cache.read('s1', 'att-1')).toBe(png)
    expect(cache.read('s2', 'att-1')).toBe('')
    const sealed = cache.exportSealed(key)
    const restored = new media.HarmonyMediaCache()
    expect(restored.importSealed(key, sealed)).toBe(true)
    expect(restored.hostId).toBe('host-a')
    expect(restored.read('s1', 'att-1')).toBe(png)
    const other = new Uint8Array(key)
    other[0] ^= 1
    expect(restored.importSealed(other, sealed)).toBe(false)
    expect(restored.read('s1', 'att-1')).toBe(png)
    expect(cache.useHost('host-b')).toBe(true)
    expect(cache.read('s1', 'att-1')).toBe('')
    expect(cache.remember('host-b', 's1', 'att-1', 'A'.repeat(((8 * 1024 * 1024) + 1) / 3 * 4))).toBe(false)
  })
})

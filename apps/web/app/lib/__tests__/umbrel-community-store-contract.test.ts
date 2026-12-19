import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

// The Umbrel community app store is rendered from self-host/umbrel/silentsuite by
// scripts/umbrel-community-store-render.py. Umbrel requires the app id to start with the store
// id and derives container hostnames from it; everything else must stay identical to the package.

const repoRoot = resolve(__dirname, '../../../../..')
const packageDir = resolve(repoRoot, 'self-host/umbrel/silentsuite')
const out = mkdtempSync(join(tmpdir(), 'umbrel-store-'))
execFileSync('python3', [resolve(repoRoot, 'scripts/umbrel-community-store-render.py'), out])
afterAll(() => rmSync(out, { recursive: true, force: true }))

const store = parse(readFileSync(join(out, 'umbrel-app-store.yml'), 'utf8')) as { id: string; name: string }
const appFolders = readdirSync(out).filter((name) => statSync(join(out, name)).isDirectory())
const appId = appFolders[0]
const appDir = join(out, appId)
const manifest = parse(readFileSync(join(appDir, 'umbrel-app.yml'), 'utf8')) as Record<string, any>
const composeText = readFileSync(join(appDir, 'docker-compose.yml'), 'utf8')
const exportsText = readFileSync(join(appDir, 'exports.sh'), 'utf8')
const varPrefix = `APP_${appId.toUpperCase().replaceAll('-', '_')}_`

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
}

describe('Umbrel community app store', () => {
  it('follows the community store layout', () => {
    expect(store).toEqual({ id: 'silentsuite', name: 'SilentSuite' })
    expect(appFolders).toEqual(['silentsuite-silentsuite'])
    expect(appId.startsWith(`${store.id}-`)).toBe(true)
    expect(manifest.id).toBe(appId)
  })

  it('points the icon at a file in this repository', () => {
    const prefix = 'https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/'
    expect(manifest.icon.startsWith(prefix)).toBe(true)
    expect(existsSync(resolve(repoRoot, manifest.icon.slice(prefix.length)))).toBe(true)
  })

  it('uses the store app id for hostnames and exported variables', () => {
    const compose = parse(composeText) as { services: Record<string, any> }
    expect(compose.services.app_proxy.environment.APP_HOST).toBe(`${appId}_router_1`)
    const exported = [...exportsText.matchAll(/^export (\w+)=/gm)].map((match) => match[1])
    expect(exported.length).toBeGreaterThan(0)
    for (const name of exported) expect(name.startsWith(varPrefix)).toBe(true)
    const used = new Set([...composeText.matchAll(/\$\{(APP_\w+)\}/g)].map((match) => match[1]))
    for (const name of used) {
      if (name !== 'APP_DATA_DIR' && name !== 'APP_PASSWORD') expect(exported).toContain(name)
    }
    for (const path of files(appDir)) {
      expect(readFileSync(path, 'utf8')).not.toMatch(/(?<![\w-])silentsuite_(router|web|server|postgres)_1\b/)
    }
  })

  it('is otherwise identical to the Umbrel package', () => {
    const sourceFiles = files(packageDir).map((path) => relative(packageDir, path)).sort()
    expect(files(appDir).map((path) => relative(appDir, path)).sort()).toEqual(sourceFiles)
    for (const rel of sourceFiles) {
      const undone = readFileSync(join(appDir, rel), 'utf8')
        .replace(/^id: .*\nicon: .*$/m, 'id: silentsuite')
        .replaceAll(`${appId}_`, 'silentsuite_')
        .replaceAll(varPrefix, 'APP_SILENTSUITE_')
        .replaceAll(`app-${appId}-seed-`, 'app-silentsuite-seed-')
      expect(undone, rel).toBe(readFileSync(join(packageDir, rel), 'utf8'))
    }
  })
})

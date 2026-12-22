/**
 * Which local packages a foundation bundles — `src/foundation/libraries.js`.
 *
 * A library is any local package a foundation depends on, and its files are the foundation's
 * sources too. Measured 2026-11-09: with only a library's file changed, `uniweb build` kept the
 * foundation's old `dist/`, and the prerendered page had the old component while the site's JS had
 * the new one, because the freshness check walked the foundation's own folder alone.
 */

import { describe, test, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { installedPackagesOf, librariesOf as librariesWithDependents } from '../src/foundation/libraries.js'

// Each library as these tests name it: by its name and folder (`from`, the package depending on
// it, has a test of its own below).
const librariesOf = (dir) => librariesWithDependents(dir).map(({ name, dir: at }) => ({ name, dir: at }))

const roots = []
afterEach(() => roots.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

/** A workspace folder; its real path, since a macOS temp folder is behind a link. */
function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'uw-libraries-')))
  roots.push(root)
  return root
}

function pkg(dir, json) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(json))
  return dir
}

/** `node_modules/<name>` in `fromDir`, linked to `target`, as pnpm and npm link a local package. */
function link(fromDir, name, target) {
  const at = join(fromDir, 'node_modules', name)
  mkdirSync(dirname(at), { recursive: true })
  symlinkSync(target, at, 'dir')
}

const names = (libs) => libs.map((l) => l.name)

describe('a local package a foundation depends on is a library', () => {
  test('each with the package that depends on it: the foundation, or the library that uses it', () => {
    const ws = workspace()
    const tokens = pkg(join(ws, 'tokens'), { name: 'tokens' })
    const ui = pkg(join(ws, 'ui'), { name: 'ui', dependencies: { tokens: 'file:../tokens' } })
    const classic = pkg(join(ws, 'classic'), { name: 'classic', dependencies: { ui: 'file:../ui' } })
    expect(librariesWithDependents(classic).map(({ name, from }) => [name, from])).toEqual([
      ['ui', classic],
      ['tokens', ui]
    ])
    expect(tokens).toBe(join(ws, 'tokens'))
  })

  test('⭐ the recipe: a package beside it, by a `file:` path', () => {
    const ws = workspace()
    const shared = pkg(join(ws, 'shared'), { name: '@acme/shared' })
    const classic = pkg(join(ws, 'classic'), { name: 'classic', dependencies: { '@acme/shared': 'file:../shared' } })
    link(classic, '@acme/shared', shared)
    expect(librariesOf(classic)).toEqual([{ name: '@acme/shared', dir: shared }])
  })

  test('a `file:` path names the folder to edit before any install', () => {
    const ws = workspace()
    const shared = pkg(join(ws, 'libraries', 'ui'), { name: 'ui' })
    const classic = pkg(join(ws, 'foundations', 'classic'), { dependencies: { ui: 'file:../../libraries/ui' } })
    expect(librariesOf(classic)).toEqual([{ name: 'ui', dir: shared }])
  })

  test("pnpm's copy of a `file:` package from outside the workspace: the folder it names, not the copy", () => {
    const ws = workspace()
    const outside = pkg(join(ws, 'acme-shared'), { name: '@acme/shared' })
    const classic = pkg(join(ws, 'project', 'classic'), { dependencies: { '@acme/shared': 'file:../../acme-shared' } })
    const copy = pkg(join(ws, 'project', 'node_modules', '.pnpm', 'acme-shared@file+..+acme-shared', 'node_modules', '@acme', 'shared'), {
      name: '@acme/shared'
    })
    link(classic, '@acme/shared', copy)
    expect(librariesOf(classic)).toEqual([{ name: '@acme/shared', dir: outside }])
  })

  test('a `link:` path, and a `workspace:` spec found where pnpm linked it', () => {
    const ws = workspace()
    const a = pkg(join(ws, 'a'), { name: 'a' })
    const b = pkg(join(ws, 'b'), { name: 'b' })
    const classic = pkg(join(ws, 'classic'), { dependencies: { a: 'link:../a', b: 'workspace:*' } })
    link(classic, 'b', b)
    expect(librariesOf(classic)).toEqual([
      { name: 'a', dir: a },
      { name: 'b', dir: b }
    ])
  })

  test('a version range npm hoisted to the root, linked to the workspace package', () => {
    const ws = workspace()
    const shared = pkg(join(ws, 'shared'), { name: '@acme/shared' })
    const classic = pkg(join(ws, 'classic'), { dependencies: { '@acme/shared': '*' } })
    link(ws, '@acme/shared', shared)
    expect(librariesOf(classic)).toEqual([{ name: '@acme/shared', dir: shared }])
  })

  test('the foundation’s devDependencies count: it bundles what it imports, whichever list names it', () => {
    const ws = workspace()
    const shared = pkg(join(ws, 'shared'), { name: 'shared' })
    const classic = pkg(join(ws, 'classic'), { devDependencies: { shared: 'file:../shared' } })
    expect(names(librariesOf(classic))).toEqual(['shared'])
    expect(librariesOf(classic)[0].dir).toBe(shared)
  })
})

describe('what is not a library', () => {
  test('CONTROL: an installed package, a copy of a release inside node_modules', () => {
    const ws = workspace()
    const classic = pkg(join(ws, 'classic'), { dependencies: { '@uniweb/kit': '~1.7.18', lodash: '^4' } })
    const kit = pkg(join(ws, 'node_modules', '.pnpm', '@uniweb+kit@1.7.18', 'node_modules', '@uniweb', 'kit'), { name: '@uniweb/kit' })
    link(classic, '@uniweb/kit', kit)
    pkg(join(classic, 'node_modules', 'lodash'), { name: 'lodash' })
    expect(librariesOf(classic)).toEqual([])
  })

  test('a package the build leaves to the runtime, even linked from the workspace', () => {
    const ws = workspace()
    const core = pkg(join(ws, 'core'), { name: '@uniweb/core' })
    const classic = pkg(join(ws, 'classic'), { dependencies: { '@uniweb/core': 'workspace:*' } })
    link(classic, '@uniweb/core', core)
    expect(librariesOf(classic)).toEqual([])
  })

  test('peerDependencies, which the foundation provides', () => {
    const ws = workspace()
    pkg(join(ws, 'kit'), { name: '@uniweb/kit' })
    const shared = pkg(join(ws, 'shared'), { name: 'shared', peerDependencies: { '@uniweb/kit': 'file:../kit' } })
    const classic = pkg(join(ws, 'classic'), { dependencies: { shared: 'file:../shared' } })
    expect(librariesOf(classic)).toEqual([{ name: 'shared', dir: shared }])
  })

  test("a library's devDependencies, which are its own tools", () => {
    const ws = workspace()
    pkg(join(ws, 'test-helpers'), { name: 'test-helpers' })
    const shared = pkg(join(ws, 'shared'), { name: 'shared', devDependencies: { 'test-helpers': 'file:../test-helpers' } })
    const classic = pkg(join(ws, 'classic'), { dependencies: { shared: 'file:../shared' } })
    expect(librariesOf(classic)).toEqual([{ name: 'shared', dir: shared }])
  })

  test('a `file:` tarball, and a path that leads nowhere', () => {
    const ws = workspace()
    writeFileSync(join(ws, 'x.tgz'), '')
    const classic = pkg(join(ws, 'classic'), { dependencies: { x: 'file:../x.tgz', gone: 'file:../gone' } })
    expect(librariesOf(classic)).toEqual([])
  })
})

describe("a library's libraries", () => {
  test('are the foundation’s too, each once', () => {
    const ws = workspace()
    const tokens = pkg(join(ws, 'tokens'), { name: 'tokens' })
    const ui = pkg(join(ws, 'ui'), { name: 'ui', dependencies: { tokens: 'file:../tokens' } })
    const data = pkg(join(ws, 'data'), { name: 'data', dependencies: { tokens: 'file:../tokens' } })
    const classic = pkg(join(ws, 'classic'), { dependencies: { ui: 'file:../ui', data: 'file:../data' } })
    expect(librariesOf(classic)).toEqual([
      { name: 'ui', dir: ui },
      { name: 'tokens', dir: tokens },
      { name: 'data', dir: data }
    ])
  })

  test('a library that depends back on the foundation ends there', () => {
    const ws = workspace()
    const ui = pkg(join(ws, 'ui'), { name: 'ui', dependencies: { classic: 'file:../classic' } })
    const classic = pkg(join(ws, 'classic'), { name: 'classic', dependencies: { ui: 'file:../ui' } })
    expect(librariesOf(classic)).toEqual([{ name: 'ui', dir: ui }])
  })

  test('a package with no package.json has none', () => {
    const ws = workspace()
    mkdirSync(join(ws, 'bare'))
    expect(librariesOf(join(ws, 'bare'))).toEqual([])
  })
})

describe('a package installed from a release', () => {
  /** `name` installed in `fromDir` as pnpm installs one: a link into the store. */
  function installed(ws, fromDir, name, json = {}) {
    const copy = pkg(join(ws, 'node_modules', '.pnpm', `${name.replace('/', '+')}@1.0.0`, 'node_modules', name), { name, version: '1.0.0', ...json })
    link(fromDir, name, copy)
    return copy
  }

  test('⭐ each one the foundation depends on: its real folder, where Node finds it, and what depends on it', () => {
    const ws = workspace()
    const classic = pkg(join(ws, 'classic'), { dependencies: { '@acme/sections': '^1.0.0' }, devDependencies: { charts: '~2.0.0' } })
    const sections = installed(ws, classic, '@acme/sections')
    const charts = installed(ws, classic, 'charts')
    expect(installedPackagesOf(classic)).toEqual([
      { name: '@acme/sections', dir: sections, at: join(classic, 'node_modules', '@acme/sections'), from: classic },
      { name: 'charts', dir: charts, at: join(classic, 'node_modules', 'charts'), from: classic }
    ])
  })

  test('one npm hoisted to the root', () => {
    const ws = workspace()
    const classic = pkg(join(ws, 'classic'), { dependencies: { charts: '^1.0.0' } })
    const charts = pkg(join(ws, 'node_modules', 'charts'), { name: 'charts' })
    expect(installedPackagesOf(classic)).toEqual([{ name: 'charts', dir: charts, at: charts, from: classic }])
  })

  test("one a library of the foundation depends on, by that library; the foundation's own first", () => {
    const ws = workspace()
    const ui = pkg(join(ws, 'ui'), { name: 'ui', dependencies: { charts: '^1.0.0', shared: '^1.0.0' }, devDependencies: { tool: '^1.0.0' } })
    const classic = pkg(join(ws, 'classic'), { dependencies: { ui: 'file:../ui', shared: '^1.0.0' } })
    for (const name of ['charts', 'shared', 'tool']) installed(ws, ui, name)
    installed(ws, classic, 'shared')
    expect(installedPackagesOf(classic).map(({ name, from }) => [name, from])).toEqual([
      ['shared', classic],
      ['charts', ui]
    ])
  })

  test('CONTROL: not a library of the workspace, a copy of one, an external, or one not installed', () => {
    const ws = workspace()
    const ui = pkg(join(ws, 'ui'), { name: 'ui' })
    pkg(join(ws, 'beside'), { name: 'beside' })
    const classic = pkg(join(ws, 'classic'), { dependencies: { ui: 'workspace:*', beside: 'file:../beside', react: '^19.0.0', gone: '^1.0.0' } })
    link(classic, 'ui', ui)
    installed(ws, classic, 'beside')
    installed(ws, classic, 'react')
    expect(installedPackagesOf(classic)).toEqual([])
  })

  test('⭐ deep: what those depend on too, each once, as pnpm lays them out', () => {
    const ws = workspace()
    const store = (name, json = {}) => pkg(join(ws, 'node_modules', '.pnpm', `${name}@1.0.0`, 'node_modules', name), { name, ...json })
    const classic = pkg(join(ws, 'classic'), { dependencies: { sections: '^1.0.0' } })
    const sections = store('sections', { dependencies: { charts: '^1.0.0', react: '^19.0.0' }, optionalDependencies: { fast: '^1.0.0' }, devDependencies: { tool: '^1.0.0' } })
    const charts = store('charts', { dependencies: { scale: '^1.0.0' } })
    const scale = store('scale', { dependencies: { charts: '^1.0.0' } }) // each needs the other
    link(classic, 'sections', sections)
    // pnpm links what a package depends on beside it, in its folder of the store
    const beside = (dir, name, target) => symlinkSync(target, join(dirname(dir), name), 'dir')
    beside(sections, 'charts', charts)
    beside(sections, 'tool', store('tool'))
    beside(sections, 'react', store('react'))
    beside(charts, 'scale', scale)
    beside(scale, 'charts', charts)
    expect(installedPackagesOf(classic, { deep: true })).toEqual([
      { name: 'sections', dir: sections, at: join(classic, 'node_modules', 'sections'), from: classic },
      { name: 'charts', dir: charts, at: join(dirname(sections), 'charts'), from: sections },
      { name: 'scale', dir: scale, at: join(dirname(charts), 'scale'), from: charts }
    ])
    expect(names(installedPackagesOf(classic))).toEqual(['sections'])
  })

  test('deep: as npm lays them out, hoisted beside each other, one kept inside another at its own version', () => {
    const ws = workspace()
    const at = (path, json) => pkg(join(ws, 'node_modules', path), json)
    const ui = pkg(join(ws, 'ui'), { name: 'ui', dependencies: { charts: '^1.0.0' } })
    const classic = pkg(join(ws, 'classic'), { dependencies: { ui: 'file:../ui', sections: '^1.0.0' } })
    link(ws, 'ui', ui)
    at('sections', { name: 'sections', dependencies: { scale: '^1.0.0' } })
    at('charts', { name: 'charts', dependencies: { scale: '^2.0.0' } })
    at('scale', { name: 'scale', version: '1.0.0' })
    at('charts/node_modules/scale', { name: 'scale', version: '2.0.0' })
    expect(installedPackagesOf(classic, { deep: true }).map(({ at: path }) => path.slice(join(ws, 'node_modules').length + 1))).toEqual([
      'sections',
      'charts',
      'scale',
      'charts/node_modules/scale'
    ])
  })
})

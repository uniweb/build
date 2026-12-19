/**
 * How a site's `defineSiteConfig` options combine with the framework's: the way Vite merges a
 * config. A list the site names is added to the framework's, and a value it names replaces it.
 *
 * The framework's entries are load-bearing: React in `optimizeDeps.include` is what keeps a site
 * from ending up with two copies of it. A site adding one package to `exclude` is asking for one
 * more exclusion, not volunteering to restate the framework's list. When replacement was the
 * behaviour, doing so silently dropped React from prebundling and the site broke somewhere entirely
 * unrelated: in a real debugging session it sent the diagnosis off for two rounds before anyone
 * noticed the list had changed.
 *
 * ⛔ That was then mended for those two lists alone. Until 2026-12-19 a site's own `resolve.dedupe`
 * was dropped, and its own `define` took the place of the one the runtime reads its settings from.
 */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineSiteConfig } from '../src/site/config.js'

let root
let cwd

async function makeSite() {
  root = await mkdtemp(join(tmpdir(), 'uniweb-merge-'))
  const siteDir = join(root, 'site')
  const foundationDir = join(root, 'src')

  await mkdir(join(siteDir, 'pages', 'home'), { recursive: true })
  await writeFile(join(siteDir, 'site.yml'), 'name: Test\nfoundation: src\n')
  await writeFile(
    join(siteDir, 'package.json'),
    JSON.stringify({ name: 'site', dependencies: { src: 'file:../src' } })
  )
  await mkdir(foundationDir, { recursive: true })
  await writeFile(join(foundationDir, 'package.json'), JSON.stringify({ name: 'src' }))

  cwd = process.cwd()
  process.chdir(siteDir)
  return siteDir
}

afterEach(async () => {
  delete process.env.VITE_FOUNDATION_MODE
  if (cwd) process.chdir(cwd)
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
  cwd = undefined
})

describe('optimizeDeps merging', () => {
  it('keeps the framework list when a site adds an exclusion', async () => {
    await makeSite()

    const config = await defineSiteConfig({ optimizeDeps: { exclude: ['my-linked-pkg'] } })

    expect(config.optimizeDeps.exclude).toContain('my-linked-pkg')
    expect(config.optimizeDeps.exclude).toContain('#foundation')
    // The part that used to vanish, and whose loss showed up nowhere near here.
    expect(config.optimizeDeps.include).toContain('react')
    expect(config.optimizeDeps.include).toContain('react-dom')
  })

  it('keeps the framework list when a site adds an inclusion', async () => {
    await makeSite()

    const config = await defineSiteConfig({ optimizeDeps: { include: ['some-cjs-dep'] } })

    expect(config.optimizeDeps.include).toContain('some-cjs-dep')
    expect(config.optimizeDeps.include).toContain('react-router-dom')
    expect(config.optimizeDeps.exclude).toContain('#foundation')
  })

  it('lets other optimizeDeps keys override outright', async () => {
    // `force` is a single value, not a list of requirements — an override there
    // means what it says.
    await makeSite()

    const config = await defineSiteConfig({ optimizeDeps: { force: true } })

    expect(config.optimizeDeps.force).toBe(true)
    expect(config.optimizeDeps.include).toContain('react')
  })

  it('is unchanged when a site passes nothing', async () => {
    await makeSite()

    const config = await defineSiteConfig()

    expect(config.optimizeDeps.exclude).toEqual(['#foundation'])
    expect(config.optimizeDeps.include).toEqual([
      'react', 'react-dom', 'react-dom/client', 'react-dom/server', 'react-router-dom',
    ])
  })
})

describe('every other option merges the same way', () => {
  const VAR = '__FOUNDATION_CONFIG__'

  it('a define of the site’s own keeps the one the runtime reads', async () => {
    await makeSite()
    const { define } = await defineSiteConfig({ define: { __RELEASE__: '"42"' } })
    expect(define.__RELEASE__).toBe('"42"')
    expect(JSON.parse(define[VAR]).mode).toBe('bundled')
  })

  it('resolve keeps React single, and takes the site’s own names and aliases', async () => {
    await makeSite()
    process.env.VITE_FOUNDATION_MODE = 'runtime' // where the framework has aliases of its own
    const plain = await defineSiteConfig()
    const { resolve } = await defineSiteConfig({ resolve: { dedupe: ['three'], conditions: ['acme'], alias: { '@art': '/art' } } })
    expect(resolve.dedupe).toEqual([...plain.resolve.dedupe, 'three'])
    expect(resolve.conditions).toEqual(['acme'])
    expect(resolve.alias).toEqual({ ...plain.resolve.alias, '@art': '/art' })
    expect(Object.keys(plain.resolve.alias).length, 'CONTROL: there are aliases to keep').toBeGreaterThan(0)
  })

  it('a port is the site’s own option’s, then site.yml’s; the command line’s comes before both', async () => {
    const siteDir = await makeSite()
    await writeFile(join(siteDir, 'site.yml'), 'name: Test\nfoundation: src\nbuild:\n  port: 4100\n')
    expect((await defineSiteConfig()).server.port).toBe(4100)
    expect((await defineSiteConfig({ server: { port: 4200 } })).server.port).toBe(4200)
    process.env.UNIWEB_DEV_PORT = '4300'
    try {
      expect((await defineSiteConfig({ server: { port: 4200 } })).server).toMatchObject({ port: 4300, strictPort: true })
    } finally {
      delete process.env.UNIWEB_DEV_PORT
    }
  })
})

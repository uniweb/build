/**
 * What a build of a site reads, its dev server serves, as the same kind of value: in every layout a
 * project can have, and wherever the foundation, a package or a mounted directory is
 * (`site/served-files.js`).
 *
 * One site, laid out each way, is served and built. Each file it reads holds a marker of its own, and
 * is reached by a different form of reference: the ones a browser asks for by itself, when the code
 * runs. ⚠️ So every import is a dynamic one. Vite transforms what a module imports statically before
 * the browser asks for it, and what that skips is what went wrong.
 *
 * ⛔ Until 2026-12-19 each layout but the first failed here. With several sites in a project,
 * `import('./x.svg?raw')` threw and `import('./x.mjs?worker&url')` gave the file's own exports
 * instead of its address, with nothing said and the built site right.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, createServer, resolveConfig } from 'vite'
import { defineSiteConfig } from '../src/site/config.js'
import { REFUSED_FILES, servedFiles } from '../src/site/served-files.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CWD = process.cwd()
const dirs = []
afterEach(() => {
  process.chdir(CWD)
  vi.restoreAllMocks()
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

const temp = (at) => {
  const dir = mkdtempSync(at)
  dirs.push(dir)
  return dir
}

function write(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
  }
}

// A one-pixel PNG, with the marker after its data, where a decoder stops reading.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const picture = (marker) => Buffer.concat([PIXEL, Buffer.from(marker)])

/** The files one package, the foundation or an installed one, is reached by. */
const reached = (by) => ({
  'raw.txt': `<${by} raw>`,
  'url.txt': `<${by} url>`,
  'worker.mjs': `export default class NotAnAddress {}\nself.postMessage('<${by} worker>')\n`,
  'font.css': `@font-face { font-family: ${by}; src: url(./font.woff2) }\n`,
  'font.woff2': `<${by} font>`,
  'named.png': picture(`<${by} named>`)
})

const MARKERS = ['own', 'pkg'].flatMap((by) => ['raw', 'url', 'worker', 'font', 'named'].map((form) => `<${by} ${form}>`))

/**
 * A project in `top/ws`, its one site on one foundation, which uses a package and a mounted directory.
 *
 * @param {{ site: string, foundation: string, pkg?: string }} layout - folders under `top`; `pkg` is
 *   where the package's files are, when a link in `node_modules` stands for them
 */
function project({ site, foundation, pkg }) {
  const top = temp(join(HERE, '.tmp-served-'))
  const hub = join(top, foundation)
  const at = join(top, site)
  write(top, { 'ws/pnpm-workspace.yaml': `packages:\n  - '${relative('ws', site)}'\n  - '${relative('ws', foundation)}'\n` })
  write(hub, {
    'package.json': { name: 'hub', type: 'module', main: './_entry.generated.js', exports: { '.': './_entry.generated.js', './styles': './styles.css' }, dependencies: { 'probe-pkg': '*' } },
    'main.js': 'export default {}\n',
    'styles.css': "@import 'probe-pkg/font.css';\n@import './files/font.css';\n",
    'sections/Probe/index.jsx': `
      export const probes = {
        '<own raw>': () => import('../../files/raw.txt?raw'),
        '<own url>': () => import('../../files/url.txt?url'),
        '<own worker>': () => import('../../files/worker.mjs?worker&url'),
        '<pkg raw>': () => import('probe-pkg/raw.txt?raw'),
        '<pkg url>': () => import('probe-pkg/url.txt?url'),
        '<pkg worker>': () => import('probe-pkg/worker.mjs?worker&url'),
        '<own named>': () => new URL('../../files/named.png', import.meta.url).href,
        '<pkg named>': () => import('probe-pkg/named.js')
      }
      export default function Probe() { return <p ref={() => { globalThis.probes = probes }}>probe</p> }
    `
  })
  write(join(hub, 'files'), reached('own'))
  const installed = join(hub, 'node_modules/probe-pkg')
  const files = pkg ? join(top, pkg) : installed
  write(files, {
    'package.json': { name: 'probe-pkg', type: 'module' },
    'named.js': "export default new URL('./named.png', import.meta.url).href\n",
    ...reached('pkg')
  })
  if (pkg) {
    mkdirSync(dirname(installed), { recursive: true })
    symlinkSync(files, installed)
  }
  write(top, { 'handbook/intro.md': '---\ntype: Probe\n---\n\n![A picture](./pic.png)\n', 'handbook/pic.png': PIXEL })
  write(at, {
    'package.json': { name: 'one', type: 'module', dependencies: { hub: `file:${relative(site, foundation)}` } },
    'site.yml': `name: One\nfoundation: hub\npaths:\n  pages/handbook: ${relative(site, 'handbook')}\n`,
    'entry.js': "import '#foundation/styles'\nimport { start } from '@uniweb/runtime'\nstart({ config: __FOUNDATION_CONFIG__, foundation: import('#foundation') })\n",
    'index.html': '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>',
    'pages/home/page.yml': 'title: Home\n',
    'pages/home/1-probe.md': '---\ntype: Probe\n---\n\n# Probe\n'
  })
  return at
}

const quiet = () => ['log', 'warn', 'info'].forEach((m) => vi.spyOn(console, m).mockImplementation(() => {}))

/** The site's own config. The package is not prebundled: a page asks for its files, not a bundle's. */
async function configOf(site, options = {}) {
  process.chdir(site)
  const config = await defineSiteConfig({ tailwind: false, optimizeDeps: { exclude: ['probe-pkg'] }, ...options })
  return { ...config, root: site, configFile: false, logLevel: 'silent' }
}

/** What the code receives from each probe, asking the dev server as a browser does, and then `also`. */
async function served(site, also = () => {}) {
  const config = await configOf(site)
  const server = await createServer({ ...config, cacheDir: join(site, '.vite'), server: { ...config.server, host: '127.0.0.1', port: 0, hmr: false } })
  await server.listen()
  try {
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`
    const get = async (url, dest = 'script') => {
      const r = await fetch(new URL(url, origin), { headers: { accept: '*/*', 'sec-fetch-dest': dest, 'sec-fetch-mode': 'cors' } })
      return { ok: r.ok, status: r.status, script: /javascript/.test(r.headers.get('content-type') ?? ''), body: Buffer.from(await r.arrayBuffer()).toString('latin1') }
    }
    const marker = (text) => MARKERS.find((m) => text.includes(m))
    /** The address `new URL('…', import.meta.url)` gives in a module served at `at`. */
    const namedIn = (code, at) => {
      const [, path] = code.match(/new URL\(["']([^"']+)["'],\s*(?:'' \+ )?import\.meta\.url\)/) ?? []
      return path && new URL(path, new URL(at, origin)).href
    }
    /** What an address the code was given holds. */
    const fileAt = async (url, dest) => {
      const { ok, status, body } = await get(url, dest)
      return ok ? marker(body) ?? 'another file' : `${status} for ${basename(url)}`
    }

    // Follow the page's imports to the section, as the browser loads them.
    const html = (await get('/', 'document')).body
    const modules = new Map()
    const queue = ['/entry.js']
    for (let url; (url = queue.shift()); ) {
      if (modules.has(url)) continue
      const got = await get(url)
      modules.set(url, got.body)
      if (/\/\.vite\/|\/@vite\//.test(url)) continue
      for (const [, next] of got.body.matchAll(/(?:from|import)\s*"(\/[^"]+)"/g)) queue.push(next)
      for (const [, next] of got.body.matchAll(/import\("(\/[^"]*(?:_entry\.generated|main)\.js[^"]*)"\)/g)) queue.push(next)
    }
    const [at, code] = [...modules].find(([url]) => url.endsWith('/sections/Probe/index.jsx')) ?? []
    if (!code) throw new Error(`the section was not reached: ${[...modules.keys()].join(', ')}`)

    const out = {}
    for (const [, probe, url] of code.matchAll(/"(<[^"]+>)": \(\) => import\("([^"]+)"\)/g)) {
      const { ok, status, script, body } = await get(url)
      if (!ok || !script) {
        out[probe] = ok ? 'the file itself' : `${status}`
        continue
      }
      const named = namedIn(body, url)
      const value = named ?? body.match(/export default "([^"]+)"/)?.[1]
      out[probe] = value === undefined ? 'no address and no text' : /^<.*>$/.test(value) ? value : await fileAt(value, named ? 'image' : 'worker')
    }
    out['<own named>'] = await fileAt(namedIn(code, at), 'image')
    for (const css of [...modules.values()].filter((body) => body.includes('@font-face'))) {
      for (const [, url] of css.matchAll(/url\(\\?["']?([^)"'\\]+font\.woff2[^)"'\\]*)/g)) {
        const found = await fileAt(url, 'font')
        out[found] = found
      }
    }
    const [, pic] = html.match(/"(\/[^"]*\/pic\.png)"/) ?? []
    return { values: out, picture: pic ? (await get(pic, 'image')).status : 'not on the page', also: await also(get) }
  } finally {
    await server.close()
  }
}

/** The markers a build ships, in a file of their own or inlined in one. */
async function shipped(site) {
  const config = await configOf(site, { build: { outDir: join(site, 'dist') } })
  await build(config)
  const files = readdirSync(join(site, 'dist'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  const texts = files.map((e) => readFileSync(join(e.parentPath, e.name), 'latin1'))
  const inlined = texts.flatMap((t) => [...t.matchAll(/;base64,([A-Za-z0-9+/=]+)/g)].map((m) => Buffer.from(m[1], 'base64').toString('latin1')))
  const all = [...texts, ...inlined].join('\n').replace(/%(3C|3E|20)/gi, (c) => decodeURIComponent(c))
  return MARKERS.filter((m) => all.includes(m))
}

const LAYOUTS = {
  'a site beside its foundation': { site: 'ws/site', foundation: 'ws/src' },
  'a pair in each folder': { site: 'ws/docs/site', foundation: 'ws/docs/src' },
  'foundations and sites in folders of their own': { site: 'ws/sites/one', foundation: 'ws/foundations/hub' },
  'several sites on one foundation, in a project': { site: 'ws/acme/sites/one', foundation: 'ws/acme/src' },
  'a foundation outside the project': { site: 'ws/sites/one', foundation: 'elsewhere/hub' },
  'packages in a store outside the project': { site: 'ws/sites/one', foundation: 'ws/foundations/hub', pkg: 'store/links/probe-pkg/node_modules/probe-pkg' }
}

describe('the dev server serves what a build reads', () => {
  it.each(Object.entries(LAYOUTS))('⭐ %s', async (_, layout) => {
    quiet()
    const site = project(layout)
    expect(await shipped(site)).toEqual(MARKERS)
    const { values, picture: pic } = await served(site)
    expect(values).toEqual(Object.fromEntries(MARKERS.map((m) => [m, m])))
    expect(pic, 'a picture in a directory mounted from outside').toBe(200)
  }, 30_000)
})

describe('and keeps back what is not the page’s', () => {
  it('⭐ refuses what the project keeps private, and what is beside the files it needs', async () => {
    quiet()
    const site = project(LAYOUTS['a foundation outside the project'])
    const top = join(site, '../../..')
    // A stray package.json, as in a home folder, over everything; code of no package of its own below it.
    write(top, {
      'package.json': { name: 'home' },
      'private.txt': 'private',
      'elsewhere/shared/tone.js': "export const tone = 'calm'\n",
      'elsewhere/beside.txt': 'beside the foundation',
      'handbook/unnamed.txt': 'in the mounted directory, named by no page',
      'ws/README.md': 'in the project',
      'ws/.env': 'SECRET=1',
      'ws/sites/one/.uniweb/dev-server.json': '{"token":"t"}'
    })
    const section = join(top, 'elsewhere/hub/sections/Probe/index.jsx')
    writeFileSync(section, "import { tone } from '../../../shared/tone.js'\nexport { tone }\n" + readFileSync(section, 'utf8'))

    const { values, also } = await served(site, async (get) => {
      const at = async (path) => (await get(`/@fs${join(top, path)}`, 'empty')).status
      return {
        'the project': await at('ws/README.md'),
        'its environment': await at('ws/.env'),
        'the dev server’s token': await at('ws/sites/one/.uniweb/dev-server.json'),
        'beside the foundation': await at('elsewhere/beside.txt'),
        'above a file of no package': await at('private.txt'),
        'in a mounted directory': await at('handbook/unnamed.txt')
      }
    })
    expect(values['<own named>'], 'CONTROL: the page’s code loaded').toBe('<own named>')
    expect(also).toEqual({
      'the project': 200,
      'its environment': 403,
      'the dev server’s token': 403,
      'beside the foundation': 403,
      'above a file of no package': 403,
      'in a mounted directory': 403
    })
  }, 30_000)

  it('the project is the workspace, or the site’s own folder where there is none', () => {
    const top = temp(join(tmpdir(), 'uw-served-'))
    write(top, { 'ws/package.json': { workspaces: ['sites/*'] }, 'ws/sites/one/site.yml': 'name: One\n', 'alone/site.yml': 'name: Alone\n' })
    const first = (site) => servedFiles(join(top, site)).allow[0]
    expect(first('ws/sites/one')).toBe(join(top, 'ws'))
    expect(first('alone')).toBe(join(top, 'alone'))
  })

  it('a site’s own lists are added to it', async () => {
    const top = temp(join(tmpdir(), 'uw-served-'))
    write(top, { 'site/site.yml': 'name: One\nfoundation: https://example.com/entry.js\n', 'site/pages/home/page.yml': 'title: Home\n' })
    quiet()
    process.chdir(join(top, 'site'))
    const plain = (await defineSiteConfig({ tailwind: false })).server.fs
    const own = (await defineSiteConfig({ tailwind: false, server: { fs: { allow: ['../more'], deny: ['*.private'], strict: 'extended' } } })).server.fs
    expect(own).toEqual({ allow: [...plain.allow, '../more'], deny: [...plain.deny, '*.private'], strict: 'extended' })
  })

  it('refuses all that Vite refuses by itself, which a list of ours replaces', async () => {
    const theirs = (await resolveConfig({ configFile: false, root: temp(join(tmpdir(), 'uw-served-')) }, 'serve')).server.fs.deny
    expect(theirs.length).toBeGreaterThan(3)
    expect(REFUSED_FILES).toEqual(expect.arrayContaining(theirs))
  })
})

/**
 * A project's own foundation, loaded by its address as a published site loads one: what a site's
 * `dev:runtime` script runs. Its dev server answers at the two addresses the page is told, with the
 * foundation's built code and its stylesheet, under whatever base the site has.
 *
 * ⛔ Until 2026-12-19 the page asked for `foundation.js`, which no foundation build writes, and a site
 * with a `base` asked under it and was not answered.
 */

import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { defineSiteConfig } from '../src/site/config.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CWD = process.cwd()
let root
afterEach(() => {
  process.chdir(CWD)
  delete process.env.VITE_FOUNDATION_MODE
  vi.restoreAllMocks()
  if (root) rmSync(root, { recursive: true, force: true })
})

function project(settings) {
  root = mkdtempSync(join(HERE, '.tmp-by-address-'))
  const files = {
    'src/package.json': '{ "name": "fnd", "version": "1.0.0", "type": "module", "main": "./_entry.generated.js" }',
    'src/vite.config.js': `import { defineFoundationConfig } from ${JSON.stringify(new URL('../src/foundation/config.js', import.meta.url).href)}\nexport default defineFoundationConfig({ tailwind: false })\n`,
    'src/main.js': 'export default {}\n',
    'src/styles.css': '.probe { color: rebeccapurple }\n',
    'src/sections/Probe/index.jsx': 'export default function Probe() { return <p className="probe">a probe</p> }\n',
    'site/package.json': '{ "name": "site", "type": "module", "dependencies": { "fnd": "file:../src" } }',
    'site/site.yml': `name: One\nfoundation: fnd\n${settings}`,
    'site/index.html': '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
    'site/pages/home/1-probe.md': '---\ntype: Probe\n---\n\n# Probe\n'
  }
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), body)
  }
  return join(root, 'site')
}

it.each([
  ['at the root', '', '/foundation/entry.js'],
  ['under a base', 'base: /docs/\n', '/docs/foundation/entry.js']
])('⛔ a site %s is given its foundation’s code and styles at the addresses its page asks for', async (_, settings, entry) => {
  for (const m of ['log', 'warn', 'info']) vi.spyOn(console, m).mockImplementation(() => {})
  const site = project(settings)
  process.chdir(site)
  process.env.VITE_FOUNDATION_MODE = 'runtime'
  const config = await defineSiteConfig({ tailwind: false })
  const told = JSON.parse(config.define.__FOUNDATION_CONFIG__)
  expect(told).toEqual({ mode: 'runtime', url: entry, cssUrl: entry.replace('entry.js', 'assets/style.css') })

  // Nothing here runs the page, so its packages are not prebundled: that work outlives the server, and
  // writes to the folder after it is removed.
  const server = await createServer({
    ...config, root: site, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true, include: [] },
    server: { ...config.server, host: '127.0.0.1', port: 0, hmr: false }
  })
  try {
    await server.listen()
    const get = async (url) => {
      const r = await fetch(`http://127.0.0.1:${server.httpServer.address().port}${url}`)
      return [r.status, r.headers.get('content-type'), await r.text()]
    }
    expect(await get(told.url)).toEqual([200, 'application/javascript', expect.stringContaining('a probe')])
    expect(await get(told.cssUrl)).toEqual([200, 'text/css', expect.stringMatching(/\.probe\s*\{/)])
  } finally {
    await server.close()
  }
}, 30000)

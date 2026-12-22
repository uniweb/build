/**
 * ⭐ A static build renders a foundation with the renderer's own React and core, as the page in a browser
 * gives it the site's (`src/renderer-modules.js`).
 *
 * ⛔ Until 2026-12-20 Node answered a built foundation's `import 'react'` from where the foundation sits. One
 * kept in another workspace, or with another version of React installed, brought a second React, and every
 * page whose sections call a hook was skipped: "a hook call failed". One with no `@uniweb/core` of its own
 * did not load.
 *
 * In a Node process of its own, since the test runner resolves a module's imports itself.
 *
 * ⚠️ Reaches `@uniweb/runtime/ssr`, a BUILT artifact: `pnpm -C framework/runtime build:ssr`.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import module, { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const roots = []
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

const SHELL = '<!doctype html><html><head><title>t</title></head><body><div id="root"></div></body></html>'
const section = (type) => ({ type, content: { type: 'doc', content: [] }, params: {}, subsections: [] })

// A built module whose one section calls a hook, its shared imports left as a foundation build leaves them.
const entry = (type, words) => `
import { createElement, useState } from 'react'
import { jsx } from 'react/jsx-runtime'
import * as core from '@uniweb/core'
export default { meta: { ${type}: {} } }
export const ${type} = () => {
  const [n] = useState(3)
  return jsx('p', { children: '${words} ' + n + (typeof core === 'object' ? '' : ' no core') })
}
`

// One whose section loads its app with `lazy`, from a module of its own.
const LAZY_ENTRY = `
import { createElement, lazy, Suspense } from 'react'
const App = lazy(() => import('./app.js'))
export default { meta: { Members: {} } }
export const Members = () => createElement(Suspense, { fallback: createElement('p', null, 'loading') }, createElement(App))
`
const LAZY_APP = `
import { createElement } from 'react'
export default () => createElement('p', null, 'the app')
`

/** A site, and beside it a foundation that installed its own copy of React, and of core unless told otherwise. */
function project({ extension = false, core = true, lazyApp = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'prerender-one-react-'))
  roots.push(root)
  const write = (rel, body) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), typeof body === 'string' ? body : JSON.stringify(body))
  }
  const react = dirname(realpathSync(createRequire(import.meta.url).resolve('react/package.json')))
  const own = (at) => cpSync(react, join(root, at, 'node_modules/react'), { recursive: true })
  write('site/dist/index.html', SHELL)
  write('site/dist/site-content.json', {
    config: { name: 'T', defaultLanguage: 'en', ...(extension ? { extensions: ['/effects/entry.js'] } : {}) },
    theme: {},
    pages: lazyApp
      ? ['/', '/a', '/b'].map((route) => ({ route, id: route, title: route, isIndex: route === '/', sections: [section('Members')] }))
      : [{ route: '/', id: 'home', title: 'Home', isIndex: true, sections: [section('Counts'), ...(extension ? [section('Glows')] : [])] }]
  })
  write('elsewhere/foundation/package.json', { name: 'f', type: 'module' })
  write('elsewhere/foundation/dist/entry.js', lazyApp ? LAZY_ENTRY : entry('Counts', 'Counted to'))
  if (lazyApp) write('elsewhere/foundation/dist/app.js', LAZY_APP)
  own('elsewhere/foundation')
  if (core) {
    mkdirSync(join(root, 'elsewhere/foundation/node_modules/@uniweb'))
    symlinkSync(realpathSync(fileURLToPath(new URL('../node_modules/@uniweb/core', import.meta.url))), join(root, 'elsewhere/foundation/node_modules/@uniweb/core'))
  }
  if (extension) {
    write('site/dist/effects/package.json', { name: 'e', type: 'module' })
    write('site/dist/effects/entry.js', entry('Glows', 'Glowed for'))
    own('site/dist/effects')
  }
  return root
}

const PRERENDER = fileURLToPath(new URL('../src/prerender.js', import.meta.url))

/** The build's prerender over the project, and what `then` makes of the process after it. */
async function rendered(root, then = 'null') {
  const script = `
const { prerenderSite } = await import(${JSON.stringify(PRERENDER)})
const { skipped } = await prerenderSite(${JSON.stringify(join(root, 'site'))}, { foundationDir: ${JSON.stringify(join(root, 'elsewhere/foundation'))} })
process.stdout.write(JSON.stringify({ skipped, after: await ${then} }))
`
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script])
  const file = join(root, 'site/dist/index.html')
  return { ...JSON.parse(stdout), said: stderr, html: existsSync(file) ? readFileSync(file, 'utf8') : '' }
}

describe.skipIf(!module.registerHooks)('a foundation with a React of its own', () => {
  it('⭐ renders the pages whose sections call a hook', async () => {
    const { skipped, said, html } = await rendered(project())
    expect(skipped).toEqual([])
    expect(html).toContain('Counted to 3')
    expect(said).toBe('')
  })

  it('⭐ and so does an extension with one, neither with a core', async () => {
    const { skipped, html } = await rendered(project({ extension: true, core: false }))
    expect(skipped).toEqual([])
    expect(html).toContain('Counted to 3')
    expect(html).toContain('Glowed for 3')
  })

  // ⛔ Until 2026-12-22 the first page drawn held the fallback, with this machine's paths in a note of
  // React's, and every page after it the app, which the browser then replaced with the fallback.
  it('⭐ every page holds the fallback of a component loaded with lazy, whichever was drawn first', async () => {
    const root = project({ lazyApp: true })
    const { skipped } = await rendered(root)
    expect(skipped).toEqual([])
    for (const page of ['', 'a/', 'b/']) {
      const html = readFileSync(join(root, `site/dist/${page}index.html`), 'utf8')
      expect(html, page).toContain('<!--$!--><p>loading</p><!--/$-->')
      expect(html, page).not.toContain('the app')
      expect(html, page).not.toContain('file://')
    }
  })

  it('CONTROL — the process is left as it was: what is imported after a build is answered from its own place', async () => {
    const root = project({ core: false })
    const after = join(root, 'elsewhere/foundation/dist/after.js')
    writeFileSync(after, "import * as core from '@uniweb/core'\nexport default core\n")
    const { after: said } = await rendered(root, `import(${JSON.stringify(after)}).then(() => 'loaded', (err) => err.message)`)
    expect(said).toContain("Cannot find package '@uniweb/core'")
  })
})

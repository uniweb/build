/**
 * ⭐ `uniweb dev` SERVES A SITE'S LANGUAGES AS `uniweb build` MAKES THEM, AND FOLLOWS ITS TRANSLATIONS.
 *
 * ⛔ Until 2026-12-09 a language the site lists, with no translation file yet, was served the default
 * language's content, so each of its pages was the runtime's not-found page where a build made the
 * page in the source's words. And the translations were watched only where they were when the server
 * started, so what a first `uniweb i18n init`, a pull or a script wrote was shown as the server first
 * read it until a restart, and a site's own `i18n.localesDir` was never watched.
 *
 * Driven in Vite's dev order (configureServer, then buildStart), against a stand-in for its server.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { siteContentPlugin } from '../src/site/plugin.js'
import { computeHash } from '../src/i18n/index.js'

function fakeServer() {
  const stack = []
  const sent = []
  return {
    middlewares: { use: (fn) => stack.push(fn) },
    ws: { send: (message) => sent.push(message) },
    sent,
    async call(url) {
      const req = { url, method: 'GET', headers: { host: 'site.test' } }
      const res = { statusCode: 0, headers: {}, body: undefined, setHeader(k, v) { this.headers[k] = v }, end(b) { this.body = b } }
      let passed = false
      for (const fn of stack) {
        await fn(req, res, () => { passed = true })
        if (res.body !== undefined) break
      }
      return { ...res, passed }
    },
  }
}

const HOME = '---\ntype: Hero\n---\n# Home\n'
const french = (text) => JSON.stringify({ [computeHash('Home')]: text })

// A watch is given 5 s to see a change, so a test that waits on one has longer than that to finish:
// under the whole suite's load, Vitest's default of 5 s ended such a test before its watch had answered.
describe('uniweb dev and a site’s languages', { timeout: 15000 }, () => {
  let root
  let plugin
  let server
  let saved
  beforeEach(() => {
    saved = [console.log, console.warn]
    console.log = () => {}
    console.warn = () => {}
  })
  afterEach(async () => {
    plugin?.closeBundle()
    plugin = undefined
    ;[console.log, console.warn] = saved
    if (root) await rm(root, { recursive: true, force: true })
    root = undefined
  })

  async function write(rel, text) {
    await mkdir(dirname(join(root, rel)), { recursive: true })
    await writeFile(join(root, rel), text)
  }

  async function serve(files) {
    root = await mkdtemp(join(tmpdir(), 'uniweb-dev-translations-'))
    for (const [rel, text] of Object.entries({ 'pages/home/1-hero.md': HOME, ...files })) await write(rel, text)
    plugin = siteContentPlugin({ sitePath: './' })
    await plugin.configResolved({ root, publicDir: join(root, 'public'), build: { outDir: 'dist' }, command: 'serve', base: '/' })
    server = fakeServer()
    plugin.configureServer(server)
    await plugin.buildStart()
    // The server opens its watches one after another, and on macOS each restarts the event stream they
    // share: a write in that moment, before anyone could make one, is seen by none.
    await new Promise((done) => setTimeout(done, 100))
  }

  // The home page's heading in a language, as the dev server serves it; null when it serves none.
  async function heading(locale) {
    const res = await server.call(`/${locale}/site-content.json`)
    if (res.body === undefined) return null
    const content = JSON.parse(res.body)
    const doc = JSON.stringify(content.pages[0].sections[0].content)
    return { locale: content.config.activeLocale, text: doc.match(/"text":"([^"]*)"/)?.[1] }
  }

  // What a watch is given time to see.
  async function until(check, ms = 5000) {
    const end = Date.now() + ms
    for (;;) {
      const value = await check()
      if (value || Date.now() > end) return value
      await new Promise((done) => setTimeout(done, 50))
    }
  }

  it('⭐ a language the site lists has its pages before anything is translated', async () => {
    await serve({ 'site.yml': 'name: S\nlanguages: [en, fr]\n' })
    expect(await heading('fr')).toEqual({ locale: 'fr', text: 'Home' })
  })

  it('a prefix that names no language of the site is left to the routes', async () => {
    await serve({ 'site.yml': 'name: S\nlanguages: [en, fr]\n' })
    expect(await heading('de')).toBeNull()
  })

  it('⭐ translations written after the server started are followed, records’ included', async () => {
    await serve({ 'site.yml': 'name: S\nlanguages: [en, fr]\n' })
    expect((await heading('fr')).text).toBe('Home')

    await write('locales/fr.json', french('Accueil'))
    expect(await until(async () => (await heading('fr')).text === 'Accueil')).toBe(true)
    // Read once, the file is held: only the watch sees it change.
    await write('locales/fr.json', french('Bienvenue'))
    expect(await until(async () => (await heading('fr')).text === 'Bienvenue')).toBe(true)

    const reloads = server.sent.length
    await write('locales/records/fr.json', '{}')
    expect(await until(() => server.sent.length > reloads)).toBe(true)
  })

  it('⭐ a translations directory replaced while the server runs is followed', async () => {
    await serve({ 'site.yml': 'name: S\nlanguages: [en, fr]\n', 'locales/fr.json': french('Accueil') })
    expect((await heading('fr')).text).toBe('Accueil')

    await rm(join(root, 'locales'), { recursive: true, force: true })
    await write('locales/fr.json', french('Bienvenue'))
    expect(await until(async () => (await heading('fr')).text === 'Bienvenue')).toBe(true)
  })

  it('⭐ a site’s own `i18n.localesDir` is the one watched', async () => {
    await serve({ 'site.yml': 'name: S\nlanguages: [en, fr]\ni18n:\n  localesDir: translations\n', 'translations/fr.json': french('Accueil') })
    expect((await heading('fr')).text).toBe('Accueil')

    await write('translations/fr.json', french('Bienvenue'))
    expect(await until(async () => (await heading('fr')).text === 'Bienvenue')).toBe(true)
  })
})

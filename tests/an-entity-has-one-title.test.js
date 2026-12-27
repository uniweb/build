/**
 * ⭐ AN ENTITY HAS ONE TITLE, WHEREVER IT IS NAMED: on its page and in the preview of a link to it, in the
 * site's search and in `llms.txt`, in each language, built, in dev and from a host's records. Its data
 * schema says which fields make it, and none of those places holds the schema: each is handed the answer
 * by a step of its own (`foundation/entity-titles.js`).
 *
 * Real builds of a small project, read as they are written. ⛔ In uniweb 1.44.18 the steps were tested one
 * by one and none of the lines that join them: with those lines gone, every test still passed.
 *
 * ⚠️ The pages are rendered by `@uniweb/runtime/ssr`, a BUILT artifact: rebuild it (`pnpm -C
 * framework/runtime build:ssr`) after changing the runtime or core, or this reads stale code.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'
import { generateRecordSearchIndex, recordRoutes, renderSiteIndex } from '@uniweb/projections'
import { collectSiteRecords } from '@uniweb/runtime/ssr'
import { defineFoundationConfig } from '../src/foundation/config.js'
import { buildLocalizedSite, computeHash } from '../src/i18n/index.js'
import { prerenderSite } from '../src/prerender.js'
import { defineSiteConfig } from '../src/site/config.js'
import { siteContentPlugin } from '../src/site/plugin.js'

const HERE = resolve(fileURLToPath(import.meta.url), '..')
const CWD = process.cwd()
const section = (name) => `export default function ${name}({ content }) { return <p>{JSON.stringify(content.data)}</p> }\n`

const FILES = {
  'src/package.json': '{ "name": "hub", "version": "1.0.0", "type": "module", "main": "./_entry.generated.js" }',
  'src/main.js': 'export default {}\n',
  'src/styles.css': '',
  'src/schemas/member.yml': 'name: member\ntitle: [given, family]\nfields:\n  given: string\n  family: string\n  role: string\n',
  'src/schemas/gala.yml': 'name: gala\ntitle: [topic, held_on]\nfields:\n  topic: string\n  held_on: date\n',
  'src/sections/Plain/index.jsx': section('Plain'),
  'src/sections/Person/index.jsx': section('Person'),
  'src/sections/Person/meta.js': "export default { title: 'Person', data: { person: { schema: '@/member', single: true } } }\n",
  // A data key with no type: what it shows is its query's to say.
  'src/sections/Gala/index.jsx': section('Gala'),
  'src/sections/Gala/meta.js': "export default { title: 'Gala', data: { galas: {} } }\n",

  'site/package.json': '{ "name": "site", "type": "module", "dependencies": { "hub": "file:../src" } }',
  'site/index.html': '<!doctype html><html lang="en"><head><title>Hub</title></head><body><div id="root"></div></body></html>',
  'site/site.yml': 'name: Hub\nfoundation: hub\nlanguages: [en, fr]\nqueries:\n  people: { schema: "@/member" }\n  galas: { schema: "@/gala" }\n',
  'site/pages/home/1-plain.md': '---\ntype: Plain\n---\n\n# Hub\n',
  // Its sections have the records under a key of the page's own.
  'site/pages/people/page.yml': 'title: People\nfetch: { query: people, as: staff }\n',
  'site/pages/people/1-plain.md': '---\ntype: Plain\n---\n\n# People\n',
  'site/pages/people/[slug]/1-person.md': '---\ntype: Person\n---\n',
  'site/pages/galas/page.yml': 'title: Galas\nquery: galas\n',
  'site/pages/galas/1-plain.md': '---\ntype: Plain\n---\n\n# Galas\n',
  'site/pages/galas/[slug]/1-gala.md': '---\ntype: Gala\n---\n',
  'site/records/member/alice.yml': 'given: Alice\nfamily: Tremblay\nrole: Biologist\n',
  'site/records/member/sukarno.yml': 'family: Sukarno\n',
  'site/records/gala/spring.yml': "topic: Spring gala\nheld_on: '2026-05-01'\n",
  'site/locales/records/fr.json': JSON.stringify({ [computeHash('Spring gala')]: 'Gala du printemps' }),
}

const TITLES = {
  en: { '/people/alice': 'Alice Tremblay', '/people/sukarno': 'Sukarno', '/galas/spring': 'Spring gala 2026-05-01' },
  fr: { '/people/alice': 'Alice Tremblay', '/people/sukarno': 'Sukarno', '/galas/spring': 'Gala du printemps 2026-05-01' },
}

/** What a search index and an `llms.txt` call each record, by its address. */
const inIndex = (index) => Object.fromEntries(index.entries.filter((e) => e.type === 'record').map((e) => [e.route, e.title]))
const inAgentIndex = (text) =>
  Object.fromEntries([...text.matchAll(/\[([^\]]*)\]\((?:\/fr)?(\/(?:people|galas)\/[^)]*)\.md\)/g)].map(([, title, route]) => [route, title]))

describe('an entity has one title, wherever it is named', { timeout: 60000 }, () => {
  let root
  let site
  const quiet = ['log', 'warn', 'info']
  const said = Object.fromEntries(quiet.map((name) => [name, console[name]]))

  beforeAll(async () => {
    for (const name of quiet) console[name] = () => {}
    root = mkdtempSync(join(HERE, '.tmp-one-title-'))
    for (const [path, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    site = join(root, 'site')
    // As `uniweb build` does, step by step: the foundation, the site, its other languages, its pages.
    for (const [dir, config] of [['src', () => defineFoundationConfig({ tailwind: false })], ['site', () => defineSiteConfig({ tailwind: false })]]) {
      process.chdir(join(root, dir))
      await build({ ...(await config()), root: join(root, dir), configFile: false, logLevel: 'silent' })
    }
    await buildLocalizedSite(site, { locales: ['en', 'fr'], outputDir: join(site, 'dist'), projections: true })
    copyFileSync(join(site, 'dist/index.html'), join(site, 'dist/fr/index.html'))
    await prerenderSite(site, { foundationDir: join(root, 'src') })
  }, 60000)

  afterAll(() => {
    process.chdir(CWD)
    Object.assign(console, said)
    rmSync(root, { recursive: true, force: true })
  })

  const built = (path) => readFileSync(join(site, 'dist', path), 'utf8')

  it.each(['en', 'fr'])('⭐ built, in %s: its page, a link to it, the search index and llms.txt', (locale) => {
    const at = locale === 'en' ? '' : `${locale}/`
    for (const [route, title] of Object.entries(TITLES[locale])) {
      const html = built(`${at}${route.slice(1)}/index.html`)
      expect(html.match(/<title>([^<]*)<\/title>/)[1]).toBe(`${title} | Hub`)
      expect(html).toContain(`<meta property="og:title" content="${title}">`)
    }
    const unprefixed = (titles) => Object.fromEntries(Object.entries(titles).map(([route, title]) => [route.replace(/^\/fr/, ''), title]))
    expect(unprefixed(inIndex(JSON.parse(built(`${at}search-index.json`))))).toEqual(TITLES[locale])
    expect(inAgentIndex(built(`${at}llms.txt`))).toEqual(TITLES[locale])
  })

  it('what names it on the way is in nothing the site serves', () => {
    const files = readdirSync(join(site, 'dist'), { recursive: true }).filter((path) => statSync(join(site, 'dist', path)).isFile())
    expect(files.length).toBeGreaterThan(20)
    expect(files.filter((path) => built(path).includes('$title'))).toEqual([])
  })

  it.each(['en', 'fr'])('in dev, in %s: the search index and llms.txt', async (locale) => {
    const stack = []
    const plugin = siteContentPlugin({ sitePath: './' })
    process.chdir(site)
    await plugin.configResolved({ root: site, publicDir: join(site, 'public'), build: { outDir: 'dist' }, command: 'serve', base: '/' })
    plugin.configureServer({ middlewares: { use: (fn) => stack.push(fn) }, ws: { send() {} } })
    try {
      await plugin.buildStart()
      const get = async (url) => {
        const res = { setHeader() {}, end(body) { this.body = body } }
        for (const fn of stack) if (res.body === undefined) await fn({ url, method: 'GET', headers: { host: 'site.test' } }, res, () => {})
        return res.body
      }
      const at = locale === 'en' ? '' : `/${locale}`
      expect(inIndex(JSON.parse(await get(`${at}/search-index.json`)))).toEqual(TITLES[locale])
      expect(inAgentIndex(await get(`${at}/llms.txt`))).toEqual(TITLES[locale])
    } finally {
      plugin.closeBundle()
    }
  })

  // A host asks for the records where the foundation is loaded, and makes these where it isn't: what
  // crosses between the two is data alone.
  it('⭐ from a host’s records: the search index and llms.txt', async () => {
    const foundation = await import(pathToFileURL(join(root, 'src/dist/entry.js')).href)
    const content = JSON.parse(built('site-content.json'))
    content.config.services = { records: '/_query/{locale}' }
    // As a backend serves the foundation's own types, and with no compiled file.
    for (const query of Object.values(content.config.queries)) Object.assign(query, { schema: query.schema.replace('@/', '@acme/'), path: undefined })
    const held = {
      people: [{ $uuid: '1', $name: 'alice', brief: { given: 'Alice', family: 'Tremblay' } }, { $uuid: '2', $name: 'sukarno', brief: { family: 'Sukarno' } }],
      galas: [{ $uuid: '3', $name: 'spring', brief: { topic: 'Spring gala', held_on: '2026-05-01' } }],
    }
    const answer = { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ data: held, whole: { people: true, galas: true } }) }
    const collected = await collectSiteRecords(content, { locale: 'en', whole: true, foundation, fetch: async () => answer })
    const { records } = JSON.parse(JSON.stringify(collected))
    const entries = recordRoutes(content).flatMap((route) => generateRecordSearchIndex(route.name, route, records[route.name], 'en').entries)
    expect(inIndex({ entries })).toEqual(TITLES.en)
    expect(inAgentIndex(renderSiteIndex(content, { records: entries }))).toEqual(TITLES.en)
  })
})

/**
 * ⭐ AN ENTITY IS SHOWN ONE WAY WHEREVER NOTHING DRAWS IT: on its page's head and in the preview of a link
 * to it, in the site's search and in `llms.txt`, in each language, built, in dev and from a host's records.
 * Its data schema says which fields stand for it (`preview`), and none of those places holds the schema:
 * each is handed the answer by a step of its own (`foundation/entity-previews.js`).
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
import { collectSiteRecords, createPageRenderer, initPrerender, prefetchAndHydrate } from '@uniweb/runtime/ssr'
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
  'src/schemas/member.yml': 'name: member\npreview: { title: [given, family], description: [motto, role], thumbnail: portrait }\nfields:\n  given: string\n  family: string\n  role: string\n  motto: string\n  portrait: image\n',
  'src/schemas/gala.yml': 'name: gala\npreview: { title: [topic, held_on], description: pitch, image: poster }\nfields:\n  topic: string\n  held_on: date\n  pitch: string\n  poster: image\n',
  'src/sections/Plain/index.jsx': section('Plain'),
  'src/sections/Person/index.jsx': section('Person'),
  'src/sections/Person/meta.js': "export default { title: 'Person', data: { person: { schema: '@/member', single: true } } }\n",
  // A data key with no type: what it shows is its query's to say.
  'src/sections/Gala/index.jsx': section('Gala'),
  'src/sections/Gala/meta.js': "export default { title: 'Gala', data: { galas: {} } }\n",
  // Nobody wrote a line for these: an article, a person with a role, a service, whose text is in a file of
  // its own and never on its card, and a type of the foundation's that says nothing.
  'src/schemas/town.yml': 'name: town\nfields:\n  name: string\n  summary: string\n  description: markdown\n',
  // Someone wrote one for this type's, and it has no longer text, so it has no function: core's rule reads it.
  'src/schemas/trail.yml': 'name: trail\nfields:\n  name: string\n  summary: string\n',
  'src/sections/Story/index.jsx': section('Story'),
  'src/sections/Story/meta.js': "export default { title: 'Story', data: { story: { schema: '@std/article', single: true, whole: true } } }\n",
  'src/sections/Contact/index.jsx': section('Contact'),
  'src/sections/Contact/meta.js': "export default { title: 'Contact', data: { contact: { schema: '@std/person', single: true } } }\n",
  'src/sections/Job/index.jsx': section('Job'),
  'src/sections/Job/meta.js': "export default { title: 'Job', data: { job: { schema: '@std/service', single: true, whole: true } } }\n",
  'src/sections/Town/index.jsx': section('Town'),
  'src/sections/Town/meta.js': "export default { title: 'Town', data: { town: { schema: '@/town', single: true } } }\n",
  'src/sections/Trail/index.jsx': section('Trail'),
  'src/sections/Trail/meta.js': "export default { title: 'Trail', data: { trail: { schema: '@/trail', single: true } } }\n",

  'site/package.json': '{ "name": "site", "type": "module", "dependencies": { "hub": "file:../src" } }',
  'site/index.html': '<!doctype html><html lang="en"><head><title>Hub</title></head><body><div id="root"></div></body></html>',
  'site/site.yml': 'name: Hub\nfoundation: hub\nlanguages: [en, fr]\nseo: { origin: https://hub.test, image: /img/hub.png }\nqueries:\n  people: { schema: "@/member" }\n  galas: { schema: "@/gala" }\n  stories: { schema: "@std/article" }\n  contacts: { schema: "@std/person" }\n  jobs: { schema: "@std/service" }\n  towns: { schema: "@/town" }\n  trails: { schema: "@/trail" }\n',
  'site/pages/home/1-plain.md': '---\ntype: Plain\n---\n\n# Hub\n',
  // Its sections have the records under a key of the page's own.
  'site/pages/people/page.yml': 'title: People\nfetch: { query: people, as: staff }\n',
  'site/pages/people/1-plain.md': '---\ntype: Plain\n---\n\n# People\n',
  'site/pages/people/[slug]/1-person.md': '---\ntype: Person\n---\n',
  'site/pages/galas/page.yml': 'title: Galas\nquery: galas\n',
  'site/pages/galas/1-plain.md': '---\ntype: Plain\n---\n\n# Galas\n',
  'site/pages/galas/[slug]/1-gala.md': '---\ntype: Gala\n---\n',
  ...Object.fromEntries(['stories/Story', 'contacts/Contact', 'jobs/Job', 'towns/Town', 'trails/Trail'].flatMap((each) => {
    const [name, type] = each.split('/')
    return [[`site/pages/${name}/page.yml`, `title: ${name}\nquery: ${name}\n`], [`site/pages/${name}/1-plain.md`, '---\ntype: Plain\n---\n\n# All\n'], [`site/pages/${name}/[slug]/1-one.md`, `---\ntype: ${type}\n---\n`]]
  })),
  'site/public/img/alice.jpg': '',
  'site/public/img/spring.jpg': '',
  'site/records/member/alice.yml': 'given: Alice\nfamily: Tremblay\nrole: Biologist\nmotto: Rivers first\nportrait: /img/alice.jpg\n',
  'site/records/member/sukarno.yml': 'family: Sukarno\nrole: Statesman\n',
  'site/records/gala/spring.yml': "topic: Spring gala\nheld_on: '2026-05-01'\npitch: An evening of song\nposter: /img/spring.jpg\n",
  'site/records/std/article/mill.md': '---\nbrief:\n  title: The mill\n---\n\nThe mill has run on *river water* since 1870.\n',
  'site/records/std/person/ada.md': `---\nname: Ada Byron\nrole: Head of Engines\n---\n\n${'## At the lab\n\nAda designs the **calculating engines** of the [north lab](https://lab.test).\n\n- Engines\n- Numbers\n'}`,
  'site/records/std/service/roofs.md': '---\nbrief:\n  name: Roofs\n---\n\n## What we do\n\nWe repair **slate** and tile.\n',
  'site/records/town/ebro.yml': 'name: Ebro Delta\ndescription: |\n  ## Getting there\n\n  The **Ebro Delta** is one of the largest wetlands.\n\n  - By train\n',
  'site/records/town/vic.yml': 'name: Vic\nsummary: A market town under the hills\ndescription: |\n  The market has met **every Saturday** since 1400.\n',
  'site/records/trail/ridge.yml': 'name: Ridge Trail\nsummary: Four hours along the ridge\n',
  'site/locales/records/fr.json': JSON.stringify(Object.fromEntries(Object.entries({
    'Spring gala': 'Gala du printemps', 'An evening of song': 'Une soirée de chansons',
    'A market town under the hills': 'Un bourg au pied des collines', 'Four hours along the ridge': 'Quatre heures sur la crête',
  }).map(([en, fr]) => [computeHash(en), fr]))),
}

/** What stands for each, in each language: its title and its line, then what a link to it shows beside them. */
const UNWRITTEN = {
  '/stories/mill': ['The mill', 'The mill has run on river water since 1870.'],
  '/contacts/ada': ['Ada Byron', 'Ada designs the calculating engines of the north lab.'],
  '/jobs/roofs': ['Roofs', 'We repair slate and tile.'],
  '/towns/ebro': ['Ebro Delta', 'The Ebro Delta is one of the largest wetlands.'],
}
const SHOWN = {
  en: { ...UNWRITTEN, '/people/alice': ['Alice Tremblay', 'Rivers first'], '/people/sukarno': ['Sukarno', 'Statesman'], '/galas/spring': ['Spring gala 2026-05-01', 'An evening of song'], '/towns/vic': ['Vic', 'A market town under the hills'], '/trails/ridge': ['Ridge Trail', 'Four hours along the ridge'] },
  fr: { ...UNWRITTEN, '/people/alice': ['Alice Tremblay', 'Rivers first'], '/people/sukarno': ['Sukarno', 'Statesman'], '/galas/spring': ['Gala du printemps 2026-05-01', 'Une soirée de chansons'], '/towns/vic': ['Vic', 'Un bourg au pied des collines'], '/trails/ridge': ['Ridge Trail', 'Quatre heures sur la crête'] },
}
const PICTURES = {
  ...Object.fromEntries([...Object.keys(UNWRITTEN), '/towns/vic', '/trails/ridge'].map((route) => [route, ['https://hub.test/img/hub.png', 'summary_large_image']])),
  '/people/alice': ['https://hub.test/img/alice.jpg', 'summary'],
  '/people/sukarno': ['https://hub.test/img/hub.png', 'summary_large_image'], // no portrait: the site's own
  '/galas/spring': ['https://hub.test/img/spring.jpg', 'summary_large_image'],
}

/** What a search index and an `llms.txt` say of each record, by its address. */
const inIndex = (index) => Object.fromEntries(index.entries.filter((e) => e.type === 'record').map((e) => [e.route, [e.title, e.excerpt]]))
const inAgentIndex = (text) =>
  Object.fromEntries([...text.matchAll(/\[([^\]]*)\]\([^)]*?(\/(?:people|galas|stories|contacts|jobs|towns|trails)\/[^)]*)\.md\)(?:: (.*))?/g)].map(([, title, route, line]) => [route, [title, line]]))
const tag = (html, name) => html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)">`))?.[1]

describe('an entity is shown one way, wherever nothing draws it', { timeout: 60000 }, () => {
  let root
  let site
  const quiet = ['log', 'warn', 'info']
  const said = Object.fromEntries(quiet.map((name) => [name, console[name]]))

  beforeAll(async () => {
    for (const name of quiet) console[name] = () => {}
    root = mkdtempSync(join(HERE, '.tmp-one-preview-'))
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
    for (const [route, [title, line]] of Object.entries(SHOWN[locale])) {
      const html = built(`${at}${route.slice(1)}/index.html`)
      expect(html.match(/<title>([^<]*)<\/title>/)[1]).toBe(`${title} | Hub`)
      expect(['og:title', 'twitter:title', 'description', 'og:description', 'twitter:description'].map((name) => tag(html, name))).toEqual([title, title, line, line, line])
      expect(['og:image', 'twitter:card'].map((name) => tag(html, name))).toEqual(PICTURES[route])
      expect(tag(html, 'twitter:image')).toBe(PICTURES[route][0])
    }
    const unprefixed = (shown) => Object.fromEntries(Object.entries(shown).map(([route, said]) => [route.replace(/^\/fr/, ''), said]))
    expect(unprefixed(inIndex(JSON.parse(built(`${at}search-index.json`))))).toEqual(SHOWN[locale])
    expect(inAgentIndex(built(`${at}llms.txt`))).toEqual(SHOWN[locale])
  })

  it('what marks it on the way is in nothing the site serves', () => {
    const files = readdirSync(join(site, 'dist'), { recursive: true }).filter((path) => statSync(join(site, 'dist', path)).isFile())
    expect(files.length).toBeGreaterThan(20)
    expect(files.filter((path) => /\$title|\$description/.test(built(path)))).toEqual([])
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
      expect(inIndex(JSON.parse(await get(`${at}/search-index.json`)))).toEqual(SHOWN[locale])
      expect(inAgentIndex(await get(`${at}/llms.txt`))).toEqual(SHOWN[locale])
    } finally {
      plugin.closeBundle()
    }
  })

  /** What a host works with: the foundation, the content a backend serves, with no compiled file, and its records service. */
  async function host() {
    const foundation = await import(pathToFileURL(join(root, 'src/dist/entry.js')).href)
    const content = JSON.parse(built('site-content.json'))
    content.config.services = { records: '/_query/{locale}' }
    // As a backend names the foundation's own types.
    for (const query of Object.values(content.config.queries)) Object.assign(query, { schema: query.schema.replace('@/', '@acme/'), path: undefined })
    const doc = (...blocks) => ({ type: 'doc', content: blocks.map(([type, text]) => ({ type, content: [{ type: 'text', text }] })) })
    const store = { '@acme/member': [
      // A picture as its file's details, which is how an upload may be kept.
      { $uuid: '1', $name: 'alice', brief: { given: 'Alice', family: 'Tremblay', role: 'Biologist', motto: 'Rivers first', portrait: { url: '/img/alice.jpg', mime: 'image/jpeg', size: 9 } } },
      { $uuid: '2', $name: 'sukarno', brief: { family: 'Sukarno', role: 'Statesman' } },
    ],
    '@acme/gala': [{ $uuid: '3', $name: 'spring', brief: { topic: 'Spring gala', held_on: '2026-05-01', pitch: 'An evening of song', poster: '/img/spring.jpg' } }],
    // An article has its text in a section of its own, which its card leaves out.
    '@std/article': [{ $uuid: '4', $name: 'mill', brief: { title: 'The mill' }, body: { content: doc(['heading', 'How it began'], ['paragraph', 'The mill has run on river water since 1870.']) } }],
    '@std/person': [{ $uuid: '5', $name: 'ada', brief: { name: 'Ada Byron', role: 'Head of Engines', bio: '## At the lab\n\nAda designs the **calculating engines** of the [north lab](https://lab.test).\n\n- Engines' } }],
    '@std/service': [{ $uuid: '7', $name: 'roofs', brief: { name: 'Roofs' }, body: { description: doc(['heading', 'What we do'], ['paragraph', 'We repair slate and tile.']) } }],
    '@acme/town': [{ $uuid: '6', $name: 'ebro', brief: { name: 'Ebro Delta', description: '## Getting there\n\nThe **Ebro Delta** is one of the largest wetlands.\n\n- By train' } }, { $uuid: '8', $name: 'vic', brief: { name: 'Vic', summary: 'A market town under the hills', description: 'The market has met **every Saturday** since 1400.' } }],
    '@acme/trail': [{ $uuid: '9', $name: 'ridge', brief: { name: 'Ridge Trail', summary: 'Four hours along the ridge' } }] }
    const fetch = async (url, { body }) => {
      const data = {}
      for (const [key, asked] of Object.entries(JSON.parse(body))) {
        const wanted = Object.values(asked.narrow?.match || {})[0]
        const held = store[asked.schema].filter((record) => !wanted || record.$name === wanted)
        data[key] = asked.whole ? held : held.map(({ brief, body, ...record }) => ({ ...record, ...brief }))
      }
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ data, whole: Object.fromEntries(Object.entries(JSON.parse(body)).map(([key, asked]) => [key, asked.whole === true])) }) }
    }
    return { foundation, content, fetch }
  }

  it.each(Object.keys(SHOWN.en))('⭐ as a host renders it, from its records service: the page %s', async (route) => {
    const { foundation, content, fetch } = await host()
    const website = initPrerender(structuredClone(content), foundation, []).activeWebsite
    const fetchedData = await prefetchAndHydrate({ website, content, route, fetch })
    const { outcome, html } = createPageRenderer({ website, shell: built('index.html') }).render(route, { fetchedData })
    expect(outcome).toBe('rendered')
    const [title, line] = SHOWN.en[route]
    expect(html.match(/<title>([^<]*)<\/title>/)[1]).toBe(`${title} | Hub`)
    expect(['og:title', 'description', 'og:description', 'og:image', 'twitter:card'].map((name) => tag(html, name))).toEqual([title, line, line, ...PICTURES[route]])
  })

  // A host asks for the records where the foundation is loaded, and makes these where it isn't: what
  // crosses between the two is data alone.
  it('⭐ from a host’s records: the search index and llms.txt', async () => {
    const { foundation, content, fetch } = await host()
    const { records } = JSON.parse(JSON.stringify(await collectSiteRecords(content, { locale: 'en', whole: true, foundation, fetch })))
    const entries = recordRoutes(content).flatMap((route) => generateRecordSearchIndex(route.name, route, records[route.name], 'en').entries)
    expect(inIndex({ entries })).toEqual(SHOWN.en)
    expect(inAgentIndex(renderSiteIndex(content, { records: entries }))).toEqual(SHOWN.en)
  })
})

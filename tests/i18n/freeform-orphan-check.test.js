/**
 * The free-form orphan and stale check judges the files the renderer reads — no more,
 * no less.
 *
 * ⛔ Measured on the `international` template: `locales/freeform/es/pages/about/story.md`
 * was reported "orphaned" while the Spanish page rendered it. The renderer
 * (`loadFreeformTranslation`) tries `page-ids/<page id>/<section>.md` and then
 * `pages/<route>/<section>.md`; the check knew only the first when a page has an `id`,
 * so every route-addressed file on such a page read as orphaned — and was never checked
 * for staleness. It also walked top-level page sections only, where the renderer
 * translates subsections, the 404 page and layout areas too.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildLocalizedContent, buildFreeformPath, computeSourceHash, discoverFreeformTranslations, freeformPathsFor, freeformSourceIndex } from '../../src/i18n/index.js'

let ROOT
let warnings
let saved
const w = (rel, body) => {
  const p = join(ROOT, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body, null, 2))
}
const doc = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
const section = (stableId, text, subsections = []) => ({ id: stableId, stableId, content: doc(text), subsections })

const STORY = doc('Our story')
const siteContent = () => ({
  config: { name: 'T' },
  pages: [
    { route: '/about', id: 'ae274cc8', title: 'About', sections: [{ ...section('story', 'Our story'), subsections: [section('detail', 'The detail')] }] },
  ],
  notFound: { route: '/404', title: 'Not found', sections: [section('lost', 'Lost')] },
  layouts: { default: { header: { sections: [section('brand', 'Brand')] } } },
})

let logs
const run = async () => {
  warnings = []
  logs = []
  await buildLocalizedContent(ROOT, { locales: ['es'] })
  return warnings
}
const manifestOf = () => {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'locales/freeform/es/.manifest.json'), 'utf8'))
  } catch {
    return null
  }
}
const orphaned = () => warnings.filter((m) => m.includes('orphaned')).map((m) => m.replace(/^.*orphaned: /, ''))
const stale = () => warnings.filter((m) => m.includes('stale')).map((m) => m.replace(/^.*stale: /, '').replace(/ \(.*$/, ''))
const notRead = () => warnings.filter((m) => m.includes('not read')).map((m) => m.replace(/^.*not read: /, ''))

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'freeform-orphans-'))
  saved = [console.warn, console.log]
  console.warn = (m) => warnings.push(String(m))
  console.log = (m) => logs?.push(String(m))
  w('dist/site-content.json', siteContent())
  w('locales/freeform/es/pages/about/story.md', 'Nuestra historia\n')
})
afterEach(() => {
  ;[console.warn, console.log] = saved
  rmSync(ROOT, { recursive: true, force: true })
})

describe('a route-addressed file on a page with an id', () => {
  it('is rendered — and is not reported orphaned', async () => {
    w('locales/freeform/es/.manifest.json', { 'pages/about/story.md': { hash: computeSourceHash(STORY), recorded: '2025-01-28' } })
    await run()
    // CONTROL — the renderer reads it
    const es = JSON.parse(readFileSync(join(ROOT, 'dist/es/site-content.json'), 'utf8'))
    expect(JSON.stringify(es.pages[0].sections[0].content)).toContain('Nuestra historia')
    expect(orphaned()).toEqual([])
  })

  it('is checked for staleness at the path it has', async () => {
    w('locales/freeform/es/.manifest.json', { 'pages/about/story.md': { hash: 'deadbeef', recorded: '2025-01-28' } })
    await run()
    expect(stale()).toEqual(['es/pages/about/story.md'])
  })

  it('an entry for a section that does not exist is still orphaned, at either path', async () => {
    w('locales/freeform/es/.manifest.json', {
      'pages/about/story.md': { hash: computeSourceHash(STORY), recorded: '2025-01-28' },
      'pages/about/gone.md': { hash: 'aaaaaaaa', recorded: '2025-01-28' },
      'page-ids/ae274cc8/gone.md': { hash: 'aaaaaaaa', recorded: '2025-01-28' },
    })
    await run()
    expect(orphaned().sort()).toEqual(['es/page-ids/ae274cc8/gone.md', 'es/pages/about/gone.md'])
  })
})

describe('every section the renderer translates is one the check knows', () => {
  it('a subsection, the 404 page, and a layout area — by id and by route', async () => {
    w('locales/freeform/es/.manifest.json', {
      'page-ids/ae274cc8/story.md': { hash: computeSourceHash(STORY), recorded: '2025-01-28' },
      'pages/about/detail.md': { hash: computeSourceHash(doc('The detail')), recorded: '2025-01-28' },
      'pages/404/lost.md': { hash: computeSourceHash(doc('Lost')), recorded: '2025-01-28' },
      'pages/layout/header/brand.md': { hash: computeSourceHash(doc('Brand')), recorded: '2025-01-28' },
    })
    await run()
    expect(orphaned()).toEqual([])
  })

  it('a record translation is the record lane\'s, not a page\'s to call orphaned', async () => {
    w('locales/freeform/es/.manifest.json', { 'records/article/hello.md': { hash: 'aaaaaaaa', recorded: '2025-01-28' } })
    await run()
    expect(orphaned()).toEqual([])
  })
})

// ⛔ A PUBLISHED BUILD CARRIES NO DRAFTS. A translation of a `hidden:` section translated
// nothing in it and was reported orphaned at every build, while `uniweb i18n status
// --freeform`, which reads the source, counted it up to date. The source holds the section.
describe('a translation of a draft section', () => {
  // A home page of its own, so About keeps its route: a site's only page is its home.
  const source = (sections) => {
    w('site.yml', 'name: T\nindex: home\n')
    w('pages/home/1-hello.md', 'Welcome\n')
    w('pages/about/page.yml', 'title: About\nid: ae274cc8\n')
    w('pages/about/1-story.md', 'Our story\n')
    for (const [file, body] of Object.entries(sections)) w(`pages/about/${file}`, body)
  }
  const manifest = () =>
    w('locales/freeform/es/.manifest.json', {
      'pages/about/story.md': { hash: computeSourceHash(STORY), recorded: '2025-01-28' },
      'pages/about/faq.md': { hash: 'aaaaaaaa', recorded: '2025-01-28' },
    })

  it('is not reported orphaned: the site\'s source holds its section', async () => {
    source({ '2-faq.md': '---\nhidden: true\n---\n\nQuestions\n' })
    w('locales/freeform/es/pages/about/faq.md', 'Preguntas\n')
    manifest()
    await run()
    expect(orphaned()).toEqual([])
  })

  it('control: one that no section of the source holds is still orphaned', async () => {
    source({})
    manifest()
    await run()
    expect(orphaned()).toEqual(['es/pages/about/faq.md'])
  })

  it('a new one is not named as read by no page either', async () => {
    source({ '2-faq.md': '---\nhidden: true\n---\n\nQuestions\n' })
    w('locales/freeform/es/pages/about/faq.md', 'Preguntas\n')
    await run()
    expect(notRead()).toEqual([])
    // CONTROL — one no section of the source holds is
    source({})
    rmSync(join(ROOT, 'pages/about/2-faq.md'))
    await run()
    expect(notRead()).toEqual(['es/pages/about/faq.md. No page has a section it translates there.'])
  })
})

// ⛔ A NEW FREE-FORM FILE WAS NEVER REGISTERED. The build registers a translation it finds
// with no manifest entry, recording the hash of the source it translates, so a later
// source change reads as stale. It compared the manifest's keys (`pages/about/story.md`)
// against discovered paths with no `pages/` or `page-ids/` prefix (`about/story.md`), so
// nothing ever matched: no file was registered, and no edit to a source ever showed.
describe('a new free-form file is registered by the build', () => {
  it('discovery names each file by the path the manifest keys it by', async () => {
    w('locales/freeform/es/page-ids/ae274cc8/intro.md', 'Intro\n')
    w('locales/freeform/es/records/article/hello.md', 'Hola\n')
    const found = await discoverFreeformTranslations('es', join(ROOT, 'locales'))
    expect(found).toEqual({
      pages: ['pages/about/story.md'],
      pageIds: ['page-ids/ae274cc8/intro.md'],
      records: ['records/article/hello.md'],
    })
  })

  it('records the source hash of a file it has no entry for — once', async () => {
    expect(manifestOf()).toBeNull()
    await run()
    expect(manifestOf()).toEqual({ 'pages/about/story.md': { hash: computeSourceHash(STORY), recorded: expect.any(String) } })
    expect(logs.filter((m) => m.includes('registered'))).toEqual(['[i18n] Free-form translation registered: es/pages/about/story.md (new file)'])

    await run()
    expect(logs.filter((m) => m.includes('registered'))).toEqual([])
  })

  it('and a source changed after registration then reads as stale', async () => {
    await run()
    const edited = siteContent()
    edited.pages[0].sections[0].content = doc('Our story, revised')
    w('dist/site-content.json', edited)
    await run()
    expect(stale()).toEqual(['es/pages/about/story.md'])
  })

  it('a file that translates no section is not registered, and is named as read by no page', async () => {
    w('locales/freeform/es/pages/about/nowhere.md', 'Nada\n')
    await run()
    expect(Object.keys(manifestOf())).toEqual(['pages/about/story.md'])
    // ⛔ Until 2026-12-20 it was passed by without a word.
    expect(notRead()).toEqual(['es/pages/about/nowhere.md. No page has a section it translates there.'])
  })
})

// ⭐ One index of what a site's content says about its free-form translations, for the
// build's check and for the CLI's `status --freeform`, `update-hash` and `prune --freeform`.
describe('freeformSourceIndex', () => {
  it('holds every path the renderer reads, with the source hash a translation there is checked against', () => {
    const { validPaths, sourceHashes } = freeformSourceIndex(siteContent())
    expect([...validPaths].sort()).toEqual([
      'page-ids/ae274cc8/detail.md', 'page-ids/ae274cc8/story.md',
      'pages/404/lost.md', 'pages/about/detail.md', 'pages/about/story.md', 'pages/layout/header/brand.md',
    ])
    expect(sourceHashes['pages/about/story.md']).toBe(computeSourceHash(STORY))
    expect(sourceHashes['page-ids/ae274cc8/story.md']).toBe(computeSourceHash(STORY))
  })

  it('cannot judge a record translation, nor one for a page whose sections the content does not carry', () => {
    // A prerendered site with split content rewrites `site-content.json` without page sections.
    const split = siteContent()
    split.pages.push({ route: '/team', id: 'b1b2', title: 'Team' })
    const { canJudge } = freeformSourceIndex(split)
    expect(canJudge('records/article/hello.md')).toBe(false)
    expect(canJudge('pages/team/intro.md')).toBe(false)
    expect(canJudge('page-ids/b1b2/intro.md')).toBe(false)
    // CONTROL — a page whose sections it does carry, and a subpage of the unseen one
    expect(canJudge('pages/about/gone.md')).toBe(true)
    expect(canJudge('pages/team/members/intro.md')).toBe(true)
  })
})

// ⛔ A PARAMETRIC PAGE'S TRANSLATIONS WENT UNDER ITS ROUTE'S `:slug` until 2026-12-09: a
// directory no page has, which Windows cannot create. They sit under its directory's name.
describe('a page with a parameter in its route', () => {
  const posts = () => ({
    config: { name: 'T' },
    pages: [
      { route: '/blog/:slug', title: 'Post', sections: [section('article', 'The article')] },
      { route: '/docs/:path*', title: 'Doc', sections: [section('body', 'The body')] },
    ],
  })

  it('keeps its translations under its directory’s name, which the renderer reads', async () => {
    w('dist/site-content.json', posts())
    w('locales/freeform/es/pages/blog/[slug]/article.md', 'El artículo\n')
    w('locales/freeform/es/pages/docs/[...path]/body.md', 'El cuerpo\n')
    expect(freeformPathsFor({ stableId: 'article' }, { route: '/blog/:slug' })).toEqual(['pages/blog/[slug]/article.md'])
    expect(buildFreeformPath({ stableId: 'body' }, { route: '/docs/:path*' })).toBe('pages/docs/[...path]/body.md')
    await run()
    const es = JSON.parse(readFileSync(join(ROOT, 'dist/es/site-content.json'), 'utf8'))
    expect(JSON.stringify(es.pages[0].sections[0].content)).toContain('El artículo')
    expect(JSON.stringify(es.pages[1].sections[0].content)).toContain('El cuerpo')
    expect(orphaned()).toEqual([])
  })

  it('a `:` that starts no parameter is text, and stays in the path', () => {
    expect(buildFreeformPath({ stableId: 'intro' }, { route: '/Note:-a-thing' })).toBe('pages/Note:-a-thing/intro.md')
  })

  it('one left under the route’s `:slug` is named with where it goes, and never called orphaned', async () => {
    w('dist/site-content.json', posts())
    w('locales/freeform/es/.manifest.json', {
      'pages/blog/:slug/article.md': { hash: computeSourceHash(doc('The article')), recorded: '2025-01-28' },
    })
    await run()
    expect(orphaned()).toEqual([])
    expect(warnings.join('\n')).toContain('move it to es/pages/blog/[slug]/article.md')
    // So `prune --freeform`, which deletes what it is told is orphaned, leaves it.
    expect(freeformSourceIndex(posts()).canJudge('pages/blog/:slug/article.md')).toBe(false)
  })
})

// ⛔ A TRANSLATION KEPT WHERE ITS PAGE'S OWN FILES ARE WAS READ BY NOTHING, AND NOTHING SAID SO. A
// translation sits at its page's route. The homepage's route is `/`, so its sections' translations
// are directly under `pages/`: one kept under the homepage's directory (`pages/home/hero.md`) showed
// in no language, a build passed it by without a word, and `uniweb i18n status --freeform` listed
// it as having no source to compare with. So with a number that orders a directory or a section,
// which is no part of its name. Found on a site ported with its translations, 2026-12-20.
describe('a translation kept under its page’s directory rather than at its route', () => {
  const site = () => ({
    config: { name: 'T' },
    pages: [
      { route: '/', sourcePath: '/home', isIndex: true, title: 'Home', sections: [section('hero', 'Hello')] },
      { route: '/about', id: 'ae274cc8', title: 'About', sections: [section('story', 'Our story')] },
    ],
  })
  const homeHero = () => JSON.stringify(JSON.parse(readFileSync(join(ROOT, 'dist/es/site-content.json'), 'utf8')).pages[0].sections[0].content)

  it('the homepage’s is read directly under pages/', async () => {
    w('dist/site-content.json', site())
    w('locales/freeform/es/pages/hero.md', 'Hola\n')
    await run()
    expect(homeHero()).toContain('Hola')
    expect(notRead()).toEqual([])
  })

  it('one under the homepage’s directory, or with its numbers, is named with where it goes', async () => {
    w('dist/site-content.json', site())
    w('locales/freeform/es/pages/home/hero.md', 'Hola\n')
    w('locales/freeform/es/pages/2-about/1-story.md', 'Nuestra historia\n')
    await run()
    // CONTROL — nothing reads it there
    expect(homeHero()).not.toContain('Hola')
    expect(notRead().map((m) => m.replace(/\. .*: move it to /, ' → '))).toEqual([
      'es/pages/2-about/1-story.md → es/pages/about/story.md',
      'es/pages/home/hero.md → es/pages/hero.md',
    ])
    // Not registered, and never called orphaned: it holds a translation, in the wrong place.
    expect(Object.keys(manifestOf())).toEqual(['pages/about/story.md'])
    expect(orphaned()).toEqual([])
  })

  it('one the manifest lists is named the same way, and not called orphaned', async () => {
    w('dist/site-content.json', site())
    w('locales/freeform/es/pages/home/hero.md', 'Hola\n')
    w('locales/freeform/es/.manifest.json', {
      'pages/about/story.md': { hash: computeSourceHash(STORY), recorded: '2025-01-28' },
      'pages/home/hero.md': { hash: computeSourceHash(doc('Hello')), recorded: '2025-01-28' },
    })
    await run()
    expect(orphaned()).toEqual([])
    expect(notRead()).toHaveLength(1)
    expect(notRead()[0]).toMatch(/^es\/pages\/home\/hero\.md\. .*move it to es\/pages\/hero\.md$/)
  })

  it('readAt says where a page reads it, and canJudge never calls it orphaned', () => {
    const { readAt, canJudge } = freeformSourceIndex(site())
    expect(readAt('pages/home/hero.md')).toBe('pages/hero.md')
    expect(readAt('pages/1-home/hero.md')).toBe('pages/hero.md')
    expect(readAt('pages/home/1-hero.md')).toBe('pages/hero.md')
    expect(readAt('pages/3-about/story.md')).toBe('pages/about/story.md')
    // A path a page reads, and one no page would read anywhere, have no other place.
    expect(readAt('pages/hero.md')).toBeNull()
    expect(readAt('pages/home/gone.md')).toBeNull()
    expect(readAt('page-ids/ae274cc8/story.md')).toBeNull()
    expect(canJudge('pages/home/hero.md')).toBe(false)
    expect(canJudge('pages/home/gone.md')).toBe(true)
  })

  it('a digit that is part of a name stays in it', () => {
    const named = site()
    named.pages.push({ route: '/3d-printing', title: '3D', sections: [section('intro', 'Intro')] })
    const { readAt, validPaths } = freeformSourceIndex(named)
    expect(validPaths.has('pages/3d-printing/intro.md')).toBe(true)
    expect(readAt('pages/3d-printing/intro.md')).toBeNull()
    expect(readAt('pages/2-3d-printing/intro.md')).toBe('pages/3d-printing/intro.md')
  })
})

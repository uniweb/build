/**
 * A statically built site's record pages in its projections (`site/record-projections.js`): each
 * record of a parametric page is a page of the site, listed and written as a host lists and writes
 * it. Until 2026-10-25 the static build listed none of them.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compiledData, recordProjections, routeOnDisk } from '../src/site/record-projections.js'

const roots = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A site with a talks list and its `[slug]` page, the list's records compiled under `dataRoot`. */
function talksSite(records, { whole = {} } = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'record-projections-'))
  roots.push(dataRoot)
  mkdirSync(join(dataRoot, 'data', 'talks'), { recursive: true })
  writeFileSync(join(dataRoot, 'data', 'talks.json'), JSON.stringify(records))
  for (const [handle, record] of Object.entries(whole)) {
    writeFileSync(join(dataRoot, 'data', 'talks', `${handle}.json`), JSON.stringify(record))
  }
  const content = {
    config: {},
    pages: [
      { route: '/talks', title: 'Talks', fetch: { query: 'talks', path: '/data/talks.json', as: 'talks' }, sections: [] },
      { route: '/talks/:slug', parent: '/talks', isDynamic: true, title: 'Talk', sections: [] },
    ],
  }
  return { content, dataRoot }
}

describe('recordProjections', () => {
  test('⭐ each record is a page: a search entry, and a markdown page at its own route', async () => {
    const { content, dataRoot } = talksSite(
      [
        { $name: 'getting-started', title: 'Getting Started', abstract: 'An introduction.' },
        { $name: 'deep-dive', title: 'Deep Dive', abstract: 'The details, in depth.' },
      ],
      { whole: { 'getting-started': { $name: 'getting-started', title: 'Getting Started', body: 'The whole talk.' } } }
    )
    const { indexes, entries, pages } = await recordProjections(content, { read: compiledData(dataRoot), locale: 'en' })

    expect(indexes).toHaveLength(1)
    expect(entries.map((entry) => [entry.type, entry.route, entry.title])).toEqual([
      ['record', '/talks/getting-started', 'Getting Started'],
      ['record', '/talks/deep-dive', 'Deep Dive'],
    ])
    expect(pages.map((page) => page.route)).toEqual(['/talks/getting-started', '/talks/deep-dive'])
    // The record's own file holds it whole, and that is what its page's markdown carries.
    expect(pages[0].markdown).toContain('The whole talk.')
    expect(pages[1].markdown).toContain('The details, in depth.')
  })

  // ⛔ Until 2026-12-26 a page that gives its query a key of its own (`as: sessions`) lost what the site's
  // query says: its `limit`, its `search:` and, in uniweb 1.44.18, the title its records' type gives.
  test('⛔ whatever key the page has the records under, they are the query’s', async () => {
    const { content, dataRoot } = talksSite([
      { $name: 'ada', first: 'Ada', last: 'Lovelace', abstract: 'On engines.' },
      { $name: 'alan', first: 'Alan', last: 'Turing', abstract: 'On numbers.' },
    ])
    content.pages[0].fetch.as = 'sessions'
    content.config.queries = { talks: { limit: 1, search: { fields: ['last'] } } }
    const { indexes, entries, pages } = await recordProjections(content, {
      read: compiledData(dataRoot),
      locale: 'en',
      previews: { talks: (talk) => ({ title: `${talk.first} ${talk.last}` }) },
    })
    expect(indexes[0].group).toBe('talks')
    expect(entries.map(({ group, title, content: words }) => [group, title, words])).toEqual([['talks', 'Ada Lovelace', 'Lovelace']])
    expect(pages.map((page) => page.route)).toEqual(['/talks/ada'])
  })

  test('a record is listed by what its data schema says of it, and its page’s markdown says nothing of it', async () => {
    const { content, dataRoot } = talksSite([{ $name: 'ada', first: 'Ada', last: 'Lovelace', abstract: 'On engines.' }])
    const read = compiledData(dataRoot)
    const named = await recordProjections(content, { read, locale: 'en', previews: { talks: (e) => ({ title: `${e.first} ${e.last}`, description: e.abstract }) } })
    expect(named.entries.map((entry) => [entry.title, entry.excerpt])).toEqual([['Ada Lovelace', 'On engines.']])
    expect(named.pages[0].markdown).not.toMatch(/\$title|\$description/)
    // CONTROL — with nothing to name it, by its file's name
    const plain = await recordProjections(content, { read, locale: 'en' })
    expect(plain.entries.map((entry) => [entry.title, entry.excerpt])).toEqual([['ada', 'Ada Lovelace On engines.']])
    expect(plain.pages).toEqual(named.pages)
  })

  test('⭐ its line comes from the record whole, where the text is, and its entry stays its card’s', async () => {
    const { content, dataRoot } = talksSite([{ $name: 'ada', title: 'Engines' }])
    const files = compiledData(dataRoot)
    const read = (path) => (path === '/data/talks/ada.json' ? { $name: 'ada', brief: { title: 'Engines' }, body: { text: 'On engines.' } } : files(path))
    const { entries } = await recordProjections(content, { read, locale: 'en', previews: { talks: (e) => ({ description: e.body?.text }) } })
    expect(entries.map((entry) => [entry.title, entry.excerpt, entry.content])).toEqual([['Engines', 'On engines.', 'Engines']])
  })

  // ⛔ Until 2026-11-22 every record in the compiled file was a page here, while the prerender
  // makes a page for each record of the query's set: the file holds every record its fixed `where`
  // selects, with the branch each sits in (`$branch`), and the runtime applies `scope` and `limit`.
  // A site whose services sat in two branches listed pages for the other branch that don't exist.
  test('the pages are the query’s set: its scope and its limit, as the prerender makes them', async () => {
    const { content, dataRoot } = talksSite([
      { $name: 'keynote', title: 'Keynote', $branch: 'main' },
      { $name: 'workshop', title: 'Workshop', $branch: 'main/day-2' },
      { $name: 'dinner', title: 'Dinner', $branch: 'social' },
    ])
    content.config.queries = { talks: { scope: 'main' } }
    const scoped = await recordProjections(content, { read: compiledData(dataRoot), locale: 'en' })
    expect(scoped.pages.map((page) => page.route)).toEqual(['/talks/keynote', '/talks/workshop'])
    expect(scoped.entries.map((entry) => entry.route)).toEqual(['/talks/keynote', '/talks/workshop'])

    content.config.queries = { talks: { scope: 'main', limit: 1 } }
    expect((await recordProjections(content, { read: compiledData(dataRoot), locale: 'en' })).pages.map((page) => page.route)).toEqual(['/talks/keynote'])

    // A scope the route binds has no page to bind it here: every page's records are listed.
    content.config.queries = { talks: { scope: ':dir' } }
    expect((await recordProjections(content, { read: compiledData(dataRoot), locale: 'en' })).pages).toHaveLength(3)
  })

  test('a query with no compiled file has no record pages to list — a host’s records are its own', async () => {
    const { content, dataRoot } = talksSite([{ $name: 'a', title: 'A' }])
    content.pages[0].fetch = { query: 'talks', as: 'talks' }
    expect(await recordProjections(content, { read: compiledData(dataRoot) })).toEqual({ indexes: [], entries: [], pages: [] })
  })

  test('a site with no parametric page has none', async () => {
    const content = { config: {}, pages: [{ route: '/', sections: [] }] }
    expect((await recordProjections(content, { read: compiledData(tmpdir()) })).pages).toEqual([])
  })

  test('a language’s records are read as its caller reads them — an index in that language', async () => {
    const { content } = talksSite([])
    content.config.activeLocale = 'fr'
    const files = { '/data/talks.json': [{ $name: 'premiers-pas', title: 'Premiers pas' }] }
    const { indexes, pages } = await recordProjections(content, { read: async (path) => files[path] ?? null })
    expect(indexes[0].locale).toBe('fr')
    expect(pages.map((page) => page.route)).toEqual(['/talks/premiers-pas'])
  })
})

describe('routeOnDisk', () => {
  test('a record’s URL route, decoded segment by segment for the file a static host serves it from', () => {
    expect(routeOnDisk('/libros/a%C3%B1o')).toBe('/libros/año')
    expect(routeOnDisk('/talks/getting-started')).toBe('/talks/getting-started')
    expect(routeOnDisk('/bad/%E0%A4%A')).toBe('/bad/%E0%A4%A')
  })
})

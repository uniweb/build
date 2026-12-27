import { expandDynamicPages } from '../src/prerender.js'

/**
 * Prerender expands a parametric page into one concrete page per record of its
 * ROUTE QUERY (/blog/:slug → /blog/post-1, …). The route query is chosen by the
 * rule every lane reads it with (`routeQuery`, `@uniweb/core/fetch-config`): the
 * page's own query, its parent's, the site's, or its sections' shared key.
 *
 * Static children must win over that catch-all — the SPA's Website.getPage
 * checks exact static routes before the `:param` loop, so SSG has to match it.
 * The write loops downstream are keyed on `page.route` and last-writer-wins, so
 * an unguarded collision (a record whose slug equals a static sibling's segment)
 * would silently overwrite the static page's HTML.
 */

const noop = () => {}
const blog = (as = 'articles') => ({ route: '/blog', isDynamic: false, fetch: { query: as, path: `/data/${as}.json`, as } })
/** What the parent page fetched, by binding key — the shape `executeAllFetches` records. */
const parentData = (items, as = 'articles', route = '/blog') => ({ pages: new Map([[route, new Map([[as, items]])]]) })

describe('expandDynamicPages', () => {
  const template = { route: '/blog/:slug', isDynamic: true, paramName: 'slug' }

  it('expands one concrete page per record', () => {
    const out = expandDynamicPages([blog(), template], parentData([{ $name: 'post-1' }, { $name: 'post-2' }]), noop)
    const routes = out.map((p) => p.route)
    expect(routes).toContain('/blog/post-1')
    expect(routes).toContain('/blog/post-2')
    expect(out.every((p) => !p.isDynamic)).toBe(true)
  })

  // ⭐ A route query that binds the URL's last segment to a field (`where: { slug: ':slug' }`, 2026-09-27)
  // expands over that field — the way an external API's records, which have no `$name`, get pages.
  it('expands by the field the route query binds `:slug` to', () => {
    const queries = { articles: { url: 'https://api.test/articles', where: { slug: ':slug' } } }
    const out = expandDynamicPages([blog(), template], parentData([{ slug: 'first' }, { slug: 'second' }]), noop, undefined, { queries })
    const routes = out.map((p) => p.route)
    expect(routes).toContain('/blog/first')
    expect(routes).toContain('/blog/second')
    // CONTROL — unbound, the same records have no `$name` and get no page
    const unbound = expandDynamicPages([blog(), template], parentData([{ slug: 'first' }]), noop)
    expect(unbound.map((p) => p.route)).not.toContain('/blog/first')
  })

  it('skips a record whose route collides with a static sibling (static wins)', () => {
    // A static /blog/about authored alongside the [slug] template, and a record
    // that also carries slug:'about'. The static page must survive; the record
    // is skipped rather than clobbering it.
    const staticAbout = { route: '/blog/about', isDynamic: false }
    const out = expandDynamicPages([blog(), staticAbout, template], parentData([{ $name: 'about' }, { $name: 'post-1' }]), noop)

    // Exactly one page claims /blog/about, and it's the static one.
    const aboutPages = out.filter((p) => p.route === '/blog/about')
    expect(aboutPages).toHaveLength(1)
    expect(aboutPages[0]).toBe(staticAbout)
    expect(aboutPages[0].dynamicContext).toBeUndefined()

    // The non-colliding record still expands.
    expect(out.some((p) => p.route === '/blog/post-1')).toBe(true)
  })

  it('bakes the route binding into dynamicContext — the three variables, no `schema`, never the records', () => {
    // allItems/currentItem used to be embedded here, duplicating the whole
    // collection onto every prerendered page. The runtime re-finds the record
    // from the fetched collection, so only the routing keys are needed — and the
    // key the URL narrows is worked out where it is read (`schema` deleted 2026-09-11).
    const items = [
      { $name: 'post-1', title: 'One', body: 'x'.repeat(5000) },
      { $name: 'post-2', title: 'Two', body: 'y'.repeat(5000) },
    ]
    const out = expandDynamicPages([blog(), template], parentData(items), noop)
    const post1 = out.find((p) => p.route === '/blog/post-1')
    expect(post1.dynamicContext).toEqual({
      templateRoute: '/blog/:slug',
      params: { slug: 'post-1', path: 'post-1', dir: '' },
      paramName: 'slug',
      paramValue: 'post-1',
    })
    // No record data leaked in via the context (neither the item nor its siblings).
    expect(JSON.stringify(post1.dynamicContext)).not.toContain('body')
    expect(JSON.stringify(post1.dynamicContext)).not.toContain('post-2')
  })

  it('skips records without a param value', () => {
    const out = expandDynamicPages([blog(), template], parentData([{ $name: 'post-1' }, { title: 'no slug' }]), noop)
    expect(out.filter((p) => p.route?.startsWith('/blog/'))).toHaveLength(1)
  })

  it('keeps the template inline when its route query has no build-time data', () => {
    const out = expandDynamicPages([blog(), template], {}, noop)
    expect(out).toContain(template)
    expect(out.find((p) => p.route === '/blog/:slug')?.isDynamic).toBe(true)
  })

  it('keeps the template inline when nothing names a query for its URL to narrow', () => {
    const lines = []
    const out = expandDynamicPages([{ route: '/blog', isDynamic: false }, template], parentData([{ $name: 'x' }]), (l) => lines.push(l))
    expect(out).toContain(template)
    expect(lines.some((l) => l.includes('no query for its URL to narrow'))).toBe(true)
  })

  it('titles each page by the record, by the one rule the SPA reads — `recordTitle` (2026-09-14)', () => {
    // ⛔ Until then only a `title` field named the page, so a person — a `name`, no
    // `title` — kept the template's own title, which a bracket folder fills with its name.
    const titled = { ...template, title: '[slug]' }
    const out = expandDynamicPages([blog(), titled], parentData([
      { $name: 'ada', name: 'Ada Lovelace' },
      { $name: 'bare' },
      { $name: 'post', title: 'A Post', name: 'Not this' },
    ]), noop)
    const title = (route) => out.find((p) => p.route === route).title
    expect(title('/blog/ada')).toBe('Ada Lovelace')
    expect(title('/blog/bare')).toBe('bare')
    expect(title('/blog/post')).toBe('A Post')
  })

  it('a link to each page shows its record\'s image — `recordImage`, the SPA\'s rule (2026-10-05)', () => {
    const withImage = { ...template, seo: { image: '/og/blog.png' } }
    const out = expandDynamicPages([blog(), withImage], parentData([
      { $name: 'pictured', title: 'P', image: '/img/p.jpg' },
      { $name: 'bare', title: 'B' },
    ]), noop)
    const seo = (route) => out.find((p) => p.route === route).seo
    expect(seo('/blog/pictured').image).toBe('/img/p.jpg')
    // the page's own image serves a record that has none
    expect(seo('/blog/bare').image).toBe('/og/blog.png')
  })

  it('describes each page by its record\'s text — `recordDescription`, the SPA\'s rule (2026-11-06)', () => {
    // ⛔ Until then a rich-text `description` was taken as it came: `[object Object]`.
    const body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }] }
    const out = expandDynamicPages([blog(), template], parentData([
      { $name: 'plain', title: 'P', description: 'Short.' },
      { $name: 'rich', title: 'R', description: body, excerpt: 'In short.' },
      { $name: 'body-only', title: 'B', description: body },
    ]), noop)
    const description = (route) => out.find((p) => p.route === route).description
    expect(description('/blog/plain')).toBe('Short.')
    expect(description('/blog/rich')).toBe('In short.')
    expect(description('/blog/body-only')).toBeUndefined()
  })
})

describe('the route query decides what a parametric page expands over (ruled 2026-09-11)', () => {
  it('the page\'s own query — the template\'s own `page.yml`', () => {
    const own = { route: '/team/:slug', isDynamic: true, paramName: 'slug', fetch: { query: 'people', path: '/data/people.json', as: 'people' } }
    const out = expandDynamicPages(
      [{ route: '/team', isDynamic: false }, own],
      { pages: new Map([['/team/:slug', new Map([['people', [{ $name: 'ada' }]]])]]) },
      noop,
    )
    expect(out.map((p) => p.route)).toContain('/team/ada')
  })

  it('the site\'s query for a TOP-LEVEL parametric page that declares none', () => {
    const t = { route: '/:slug', isDynamic: true, paramName: 'slug' }
    const out = expandDynamicPages(
      [{ route: '/', isDynamic: false }, t],
      { site: new Map([['people', [{ $name: 'ada' }]]]) },
      noop,
      undefined,
      { siteFetch: { query: 'people', path: '/data/people.json', as: 'people' } },
    )
    expect(out.map((p) => p.route)).toContain('/ada')
  })

  it('⛔ and not for a deeper one — the site is the virtual root page (ruled 2026-09-13)', () => {
    const t = { route: '/team/:slug', parent: '/team', isDynamic: true, paramName: 'slug' }
    const out = expandDynamicPages(
      [{ route: '/team', isDynamic: false }, t],
      { site: new Map([['people', [{ $name: 'ada' }]]]) },
      noop,
      undefined,
      { siteFetch: { query: 'people', path: '/data/people.json', as: 'people' } },
    )
    expect(out).toContain(t)
    expect(out.map((p) => p.route)).not.toContain('/team/ada')
  })

  it('the FIRST declared query — one that is not prerendered keeps the page for runtime, not the second', () => {
    // ⛔ This expanded over the first PRERENDERED fetch until 2026-09-11, while the
    // SPA narrowed the first declared: two answers to what the URL names.
    const parent = { route: '/blog', isDynamic: false, fetch: [
      { query: 'articles', path: '/data/articles.json', as: 'articles', prerender: false },
      { query: 'authors', path: '/data/authors.json', as: 'authors' },
    ] }
    const t = { route: '/blog/:slug', isDynamic: true, paramName: 'slug' }
    const out = expandDynamicPages([parent, t], parentData([{ $name: 'jane' }], 'authors'), noop)
    expect(out).toContain(t)
    expect(out.map((p) => p.route)).not.toContain('/blog/jane')
  })

  it('[uuid] expands by the record\'s identity, $uuid, else a plain uuid field', () => {
    const t = { route: '/blog/:uuid', isDynamic: true, paramName: 'uuid' }
    const out = expandDynamicPages([blog(), t], parentData([{ $uuid: '019e', $name: 'a' }, { uuid: 'abc' }]), noop)
    expect(out.map((p) => p.route)).toEqual(expect.arrayContaining(['/blog/019e', '/blog/abc']))
  })

  it('[id] expands by the field, whatever its type — the value is a URL segment', () => {
    const t = { route: '/blog/:id', isDynamic: true, paramName: 'id' }
    const out = expandDynamicPages([blog(), t], parentData([{ id: 42 }]), noop)
    const page = out.find((p) => p.route === '/blog/42')
    expect(page.dynamicContext).toMatchObject({ paramName: 'id', paramValue: '42', params: { id: '42', slug: '42' } })
  })

  it('a page nested inside a parametric page expands with it — its route query is the page above', () => {
    const slugPage = { route: '/blog/:slug', isDynamic: true, paramName: 'slug', fetch: { query: 'articles', path: '/data/articles.json', as: 'articles' } }
    const cv = { route: '/blog/:slug/cv', parent: '/blog/:slug', isDynamic: true, paramName: 'slug' }
    const out = expandDynamicPages(
      [blog(), slugPage, cv],
      { pages: new Map([['/blog', new Map([['articles', [{ $name: 'post-1' }]]])], ['/blog/:slug', new Map([['articles', [{ $name: 'post-1' }]]])]]) },
      noop,
    )
    expect(out.map((p) => p.route)).toEqual(expect.arrayContaining(['/blog/post-1', '/blog/post-1/cv']))
  })

  it('a nested page whose route query sits TWO levels up expands with its capturing page (ruled 2026-09-13)', () => {
    // ⛔ Until then it looked one parent up, found nothing on the `[slug]` page, and stayed for runtime
    const slugPage = { route: '/blog/:slug', parent: '/blog', isDynamic: true, paramName: 'slug' }
    const cv = { route: '/blog/:slug/cv', parent: '/blog/:slug', isDynamic: true, paramName: 'slug', fetch: { query: 'cvs', path: '/data/cvs.json', as: 'cvs' } }
    const out = expandDynamicPages([blog(), slugPage, cv], parentData([{ $name: 'post-1' }, { $name: 'post-2' }]), noop)
    expect(out.map((p) => p.route)).toEqual(expect.arrayContaining(['/blog/post-1', '/blog/post-1/cv', '/blog/post-2/cv']))
    expect(out.find((p) => p.route === '/blog/post-2/cv').dynamicContext).toMatchObject({ templateRoute: '/blog/:slug/cv', paramValue: 'post-2' })
  })

  it('a route with a parameter the records cannot fill stays for the runtime', () => {
    const t = { route: '/orgs/:org/members/:slug', isDynamic: true, paramName: 'slug', fetch: { query: 'members', path: '/data/members.json', as: 'members' } }
    const out = expandDynamicPages([t], { pages: new Map([['/orgs/:org/members/:slug', new Map([['members', [{ $name: 'ada' }]]])]]) }, noop)
    expect(out).toContain(t)
  })
})

describe('records with no value for the route param are COUNTED, not only logged', () => {
  const template = { route: '/blog/:slug', isDynamic: true, paramName: 'slug' }

  it('says the total once, naming the template, the param and how many records were affected', () => {
    const lines = []
    expandDynamicPages(
      [blog(), template],
      parentData([{ $name: 'a' }, { title: 'one' }, { title: 'two' }, { $name: 'b' }, { title: 'three' }]),
      (l) => lines.push(l)
    )
    const summary = lines.filter((l) => l.includes('no page was generated'))
    expect(summary).toHaveLength(1)
    expect(summary[0]).toContain('3 of 5')
    // a `[slug]` page names a record by `$name` unless its route query binds `:slug` to a field
    expect(summary[0]).toContain('"$name"')
    expect(summary[0]).toContain('/blog/:slug')
    // and no longer one line per record
    expect(lines.filter((l) => l.includes('Skipping item without'))).toHaveLength(0)
  })

  it('hands the count back on `stats` so a caller can assert or refuse on it', () => {
    const stats = {}
    expandDynamicPages([blog(), template], parentData([{ $name: 'a' }, { title: 'unnamed' }]), noop, stats)
    expect(stats.unrouted).toEqual({ '/blog/:slug': 1 })
  })

  it('CONTROL — says nothing when every record has the param', () => {
    const lines = []
    const stats = {}
    expandDynamicPages([blog(), template], parentData([{ $name: 'a' }]), (l) => lines.push(l), stats)
    expect(lines.some((l) => l.includes('no page was generated'))).toBe(false)
    expect(stats.unrouted).toEqual({})
  })
})

// ⛔ Ruled 2026-09-27 [Diego]: a record does not carry its branch, so its page under `[...path]`
// is written where its `$route` points — its handle alone, as under `[slug]`. Until then the
// expansion prefixed the record's `path`: `/blog/rust/2025/my-post`.
describe('a [...path] template expands over the handle', () => {
  const template = { route: '/blog/:path*', isDynamic: true, paramName: 'slug' }

  it('emits one page per record at its handle, with the three variables baked', () => {
    const out = expandDynamicPages(
      [blog('posts'), template],
      // an authored `path` is the record's data, never a directory of its URL
      parentData([{ $name: 'my-post', path: 'rust/2025' }, { $name: 'top' }], 'posts'),
      noop
    )
    const routes = out.map((p) => p.route)
    expect(routes).toContain('/blog/my-post')
    expect(routes).toContain('/blog/top')
    expect(routes.some((r) => r.includes('rust'))).toBe(false)
    const page = out.find((p) => p.route === '/blog/my-post')
    expect(page.dynamicContext).toEqual({
      templateRoute: '/blog/:path*',
      params: { path: 'my-post', dir: '', slug: 'my-post' },
      paramName: 'slug',
      paramValue: 'my-post',
    })
    expect(out.find((p) => p.route === '/blog/top').dynamicContext.params).toEqual({ path: 'top', dir: '', slug: 'top' })
  })

  it('a `$` in the handle is written as it is, never read as a replacement pattern', () => {
    const out = expandDynamicPages([blog('posts'), template], parentData([{ $name: 'a$&b' }], 'posts'), noop)
    expect(out.map((p) => p.route)).toContain('/blog/a$&b')
  })

  it('a record with no slug is counted as unrouted, as under [slug]', () => {
    const stats = {}
    expandDynamicPages([blog('posts'), template], parentData([{ path: 'a', title: 'x' }], 'posts'), noop, stats)
    expect(stats.unrouted).toEqual({ '/blog/:path*': 1 })
  })
})

describe('a `multi` route field expands member-wise (ruled 2026-09-12 [Diego])', () => {
  // The case the rule is for is not tag pages: it is a Model field TYPED `multi`
  // that holds ONE value — `department: ['biology']` — which an author routes as
  // `[department]` and thinks of as a scalar. Expanded whole it baked
  // `/depts/biology` only by accident of `String(['biology'])`; two values baked
  // `/tags/a%2Cb`, a URL no lane matches.
  const list = { route: '/tags', isDynamic: false, fetch: { query: 'items', path: '/data/items.json', as: 'items' } }
  const template = { route: '/tags/:tag', isDynamic: true, paramName: 'tag' }
  const data = (items) => parentData(items, 'items', '/tags')

  it('one page per member, and a `multi` holding one value gets exactly one', () => {
    const out = expandDynamicPages([list, template], data([
      { $name: 'a', tag: ['x', 'y'] },
      { $name: 'b', tag: ['z'] },
      { $name: 'c', tag: 'plain' },
    ]), noop)
    const routes = out.map((p) => p.route).filter((r) => r.startsWith('/tags/'))
    expect(routes.sort()).toEqual(['/tags/plain', '/tags/x', '/tags/y', '/tags/z'])
  })

  it('each page binds the member it was expanded for', () => {
    const out = expandDynamicPages([list, template], data([{ $name: 'a', tag: ['x', 'y'] }]), noop)
    expect(out.find((p) => p.route === '/tags/y').dynamicContext).toMatchObject({
      templateRoute: '/tags/:tag',
      paramName: 'tag',
      paramValue: 'y',
    })
  })

  it('⛔ two records claiming one route — the first keeps it, and the build says so', () => {
    // A non-unique route field makes ties normal. Which record is first is this
    // lane's order and a hosted site orders by its own store, so it is said out
    // loud rather than discovered as a different record on the same URL.
    const said = []
    const out = expandDynamicPages([list, template], data([
      { $name: 'a', tag: ['x'] },
      { $name: 'b', tag: ['x'] },
    ]), (m) => said.push(m))
    expect(out.filter((p) => p.route === '/tags/x')).toHaveLength(1)
    // the FIRST record titles it — by its handle, having no `title` or `name` (`recordTitle`)
    expect(out.find((p) => p.route === '/tags/x').title).toBe('a')
    expect(said.some((m) => /claimed by more than one items record/.test(m))).toBe(true)
  })

  it('empty and duplicate members drop; a record with none is counted unrouted', () => {
    const stats = { unrouted: {} }
    const out = expandDynamicPages([list, template], data([
      { $name: 'a', tag: ['x', '', 'x', null] },
      { $name: 'b' },
      { $name: 'c', tag: [] },
    ]), noop, stats)
    expect(out.map((p) => p.route).filter((r) => r.startsWith('/tags/'))).toEqual(['/tags/x'])
    expect(stats.unrouted['/tags/:tag']).toBe(2)
  })
})

describe('an expanded page is shown as the browser shows it (`Website#entityPreview`)', () => {
  const template = { route: '/team/:slug', isDynamic: true, paramName: 'slug', title: 'Member', seo: { image: '/og/team.png' } }
  const list = { route: '/team', isDynamic: false, fetch: { query: 'team', path: '/data/team.json', as: 'team' } }
  const records = [{ $name: 'ada', first: 'Ada', last: 'Lovelace', field: 'Engines', photo: '/ada.jpg' }]
  const pageWith = (foundations, read) => {
    const { title, description, seo } = expandDynamicPages([list, template], parentData(records, 'team', '/team'), noop, undefined, { queries: { team: { schema: '@acme/member' } }, foundations, read })
      .find((p) => p.route === '/team/ada')
    return JSON.parse(JSON.stringify({ title, description, seo }))
  }

  it('by the foundation\u2019s function for its type, else by the usual names', () => {
    const preview = (e) => ({ title: `${e.first} ${e.last}`, description: e.field, thumbnail: e.photo })
    expect(pageWith([{ default: { previews: { '@/member': preview } } }])).toEqual({ title: 'Ada Lovelace', description: 'Engines', seo: { image: '/ada.jpg', narrowImage: true } })
    // CONTROL \u2014 with none, the last of the usual names is the file's, and the page keeps its own picture
    expect(pageWith([{ default: {} }])).toEqual({ title: 'ada', seo: { image: '/og/team.png' } })
  })

  // A line may come from a text its card doesn't have, as an article's does.
  it('\u2b50 from the record whole, where its own file is, else from its card', () => {
    const preview = (e) => ({ title: e.brief ? 'whole' : 'card', description: e.about?.text })
    const foundations = [{ default: { previews: { '@/member': preview } } }]
    const asked = []
    const read = (path) => (asked.push(path), { $name: 'ada', brief: {}, about: { text: 'On engines.' } })
    expect(pageWith(foundations, read)).toMatchObject({ title: 'whole', description: 'On engines.' })
    expect(asked).toEqual(['/data/team/ada.json'])
    expect(pageWith(foundations, () => null)).toEqual({ title: 'card', seo: { image: '/og/team.png' } })
    // CONTROL \u2014 no file is read for a type that says nothing
    asked.length = 0
    pageWith([{ default: {} }], read)
    expect(asked).toEqual([])
  })
})

// ⭐ A record reaches a component in ONE shape, on a static site and a hosted one alike:
// the shape a host's records service answers — measured 2026-09-24 on a local backend —
// the brief's fields at the top, every other section under its own name, a markdown body
// in the schema's content body field (ruled 2026-09-24 [Diego]: static is "the same as
// hosted"). ⛔ Until then the static build compiled a record as its file held it, its body
// in `content` at the top, which no host delivers.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { processQueries, writeQueryFiles } from '../src/site/query-processor.js'
import { extractRecordContent, buildLocalizedRecords, translateRecordData } from '../src/i18n/records.js'

let ROOT
let SITE
let saved

const w = (rel, body) => {
  const p = join(ROOT, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body))
}
const read = (rel) => JSON.parse(readFileSync(join(SITE, rel), 'utf8'))
const textOf = (doc) => [...JSON.stringify(doc).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1])

// A site whose foundation is local and UNBUILT — no `dist/` — as under `pnpm dev`: the
// schemas are read from its source.
function site(queriesYml) {
  w('site/site.yml', 'name: T\nfoundation: "@acme/base"\n')
  w('site/queries.yml', queriesYml)
  w('site/package.json', { name: 'site', dependencies: { '@acme/base': 'file:../fdn' } })
  w('fdn/package.json', { name: '@acme/base', type: 'module', main: './_entry.generated.js' })
  // A brief, and a body in a section of its own — `@std/article`'s layout.
  w(
    'fdn/schemas/post.yml',
    [
      'name: post',
      'sections:',
      '  card:',
      '    brief: true',
      '    fields: { title: { type: string, required: true }, slug: string, date: date }',
      '  details:',
      '    fields: { content: richtext, author: string }',
      '',
    ].join('\n')
  )
  // The `fields:` shorthand, its body a markup text field.
  w('fdn/schemas/bio.yml', 'name: bio\nfields:\n  name: string\n  text: markdown\n')
  // A reference: a talk names its speaker.
  w('fdn/schemas/speaker.yml', 'name: speaker\nfields:\n  name: string\n  role: string\n')
  w('fdn/schemas/talk.yml', "name: talk\nfields:\n  title: string\n  speaker: { ref: '@/speaker' }\n  panel: { ref: '@/speaker', many: true }\n")
  // A brief and a list, and no field a markdown body could fill.
  w(
    'fdn/schemas/course.yml',
    'name: course\nsections:\n  identity:\n    brief: true\n    fields: { title: string }\n  modules:\n    many: true\n    fields: { title: string }\n'
  )
}

const compile = async (queries) => {
  const byQuery = await processQueries(SITE, queries, undefined, '/')
  await writeQueryFiles(SITE, byQuery, queries)
  return byQuery
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'records-delivered-'))
  SITE = join(ROOT, 'site')
  saved = [console.log, console.warn]
  console.log = () => {}
  console.warn = () => {}
})
afterEach(() => {
  ;[console.log, console.warn] = saved
  rmSync(ROOT, { recursive: true, force: true })
})

describe('a record of a data schema is delivered as a host delivers it', () => {
  it('the brief at the top, another section under its name, the body in its content field', async () => {
    site('posts:\n  schema: "@/post"\n')
    w('site/records/post/hello.md', '---\ncard:\n  title: Hello\n  date: 2026-01-02\ndetails:\n  author: Ada\n---\n\nThe body.\n')
    const { posts } = await compile({ posts: { schema: '@/post' } })
    const [post] = posts
    expect(post).toMatchObject({ title: 'Hello', date: '2026-01-02', $name: 'hello' })
    expect(post).not.toHaveProperty('slug')
    expect(post.details.author).toBe('Ada')
    expect(textOf(post.details.content)).toEqual(['The body.'])
    // Nothing of the file's shape, and no body at the top.
    expect(post).not.toHaveProperty('card')
    expect(post).not.toHaveProperty('content')
  })

  it('$name is the file\'s handle, even where the brief declares a `slug` of its own', async () => {
    site('posts:\n  schema: "@/post"\n')
    w('site/records/post/2026-hello.md', '---\ncard:\n  title: Hello\n  slug: hello-world\n---\n\nBody.\n')
    const [post] = (await compile({ posts: { schema: '@/post' } })).posts
    expect(post.$name).toBe('2026-hello')
    expect(post.slug).toBe('hello-world')
  })

  it('a query sorts by a brief field, which the delivered record holds at the top', async () => {
    site('posts:\n  schema: "@/post"\n  sort: date desc\n')
    w('site/records/post/old.md', '---\ncard:\n  title: Old\n  date: 2025-01-01\n---\n')
    w('site/records/post/new.md', '---\ncard:\n  title: New\n  date: 2026-01-01\n---\n')
    const { posts } = await compile({ posts: { schema: '@/post', sort: 'date desc' } })
    expect(posts.map((p) => p.title)).toEqual(['New', 'Old'])
  })

  it('a `where` outside the brief answers as the records service does: a path through its section', async () => {
    // A bare field outside the brief is missing on every delivered record; a dotted path that
    // starts at the section reaches it — the query language's rule on both lanes.
    site('posts:\n  schema: "@/post"\n')
    w('site/records/post/a.md', '---\ncard:\n  title: A\ndetails:\n  author: Ada\n---\n')
    w('site/records/post/b.md', '---\ncard:\n  title: B\ndetails:\n  author: Bob\n---\n')
    const byPath = await processQueries(SITE, { posts: { schema: '@/post', where: { 'details.author': 'Ada' } } }, undefined, '/')
    expect(byPath.posts.map((p) => p.title)).toEqual(['A'])
    const bare = await processQueries(SITE, { posts: { schema: '@/post', where: { author: 'Ada' } } }, undefined, '/')
    expect(bare.posts).toEqual([])
  })

  it('a YAML record, and a `many` section — delivered as a list under its name', async () => {
    site('courses:\n  schema: "@/course"\n')
    w('site/records/course/rust.yml', 'identity:\n  title: Rust 101\nmodules:\n  - title: Basics\n  - title: Ownership\n')
    const [course] = (await compile({ courses: { schema: '@/course' } })).courses
    expect(course).toMatchObject({ title: 'Rust 101', $name: 'rust' })
    expect(course.modules.map((m) => m.title)).toEqual(['Basics', 'Ownership'])
    expect(course).not.toHaveProperty('identity')
  })

  it('a markup `text` body field holds the markdown source, as a host delivers it', async () => {
    site('bios:\n  schema: "@/bio"\n')
    w('site/records/bio/ada.md', '---\nname: Ada\n---\n\nWrote the *first* program.\n')
    const [bio] = (await compile({ bios: { schema: '@/bio' } })).bios
    expect(bio.text).toBe('\nWrote the *first* program.\n')
    expect(bio).not.toHaveProperty('content')
  })

  // ⭐ One shape on both lanes [Diego, 2026-11-11]: a push refuses such a body, so no host holds it,
  // and the build leaves it out too. ⛔ Until then it was delivered as `content`, at the top.
  it('a body its schema has no field for is left out, as a host has no place for it', async () => {
    site('courses:\n  schema: "@/course"\n')
    w('site/records/course/go.md', '---\nidentity:\n  title: Go\n---\n\nNo field holds this.\n')
    const [course] = (await compile({ courses: { schema: '@/course' } })).courses
    expect(course).not.toHaveProperty('content')
    expect(course.title).toBe('Go')
  })

  it('a field its schema lacks is left out of the list and of the record whole, at any depth', async () => {
    site('courses:\n  schema: "@/course"\n')
    w('site/records/course/go.md', '---\nidentity:\n  title: Go\n  level: easy\norder: 3\n---\n')
    const [course] = (await compile({ courses: { schema: '@/course' } })).courses
    expect(course).not.toHaveProperty('order')
    expect(course).not.toHaveProperty('level')
    expect(course.title).toBe('Go')
    // The record whole, as its own file serves it.
    const whole = course[Symbol.for('uniweb.query.whole')]
    expect(whole.identity).toEqual({ title: 'Go' })
    expect(whole).not.toHaveProperty('order')
  })

  it('⛔ a record with no data schema stops the build, naming its folder and the file to write', async () => {
    site('notes:\n  schema: "@/note"\n')
    w('site/records/note/hi.md', '---\ntitle: Hi\n---\n\nText.\n')
    await expect(compile({ notes: { schema: '@/note' } })).rejects.toThrow(
      /Every record needs a data schema[\s\S]*records\/note\/ — @\/note, read by query "notes"[\s\S]*schemas\/note\.yml/
    )
  })

  it('⛔ …and so does a folder no query reads', async () => {
    site('posts:\n  schema: "@/post"\n')
    w('site/records/post/hello.md', '---\ncard:\n  title: Hello\n---\n\nThe body.\n')
    w('site/records/note/hi.md', '---\ntitle: Hi\n---\n\nText.\n')
    await expect(compile({ posts: { schema: '@/post' } })).rejects.toThrow(/records\/note\/ — @\/note\n/)
  })

  it('CONTROL — a record whose data schema the build cannot read is compiled as its file holds it', async () => {
    // A schema of another scope may be registered where this build cannot read it: the push
    // checks it against the backend, so the build does not refuse it.
    site('notes:\n  schema: "@other/note"\n')
    w('site/records/other/note/hi.md', '---\ntitle: Hi\n---\n\nText.\n')
    const [note] = (await compile({ notes: { schema: '@other/note' } })).notes
    expect(note).toMatchObject({ title: 'Hi', $name: 'hi' })
    expect(textOf(note.content)).toEqual(['Text.'])
  })

  it('⛔ a record written in the retired flat form stops the build, naming where each key goes', async () => {
    site('posts:\n  schema: "@/post"\n')
    w('site/records/post/flat.md', '---\ntitle: Flat\nauthor: Ada\n---\n\nBody.\n')
    await expect(compile({ posts: { schema: '@/post' } })).rejects.toThrow(
      /records\/post\/flat\.md: @\/post records are written by section.*"title" under "card:"; "author" under "details:"/
    )
  })

  it('a list carries briefs — the other sections are left out of it, and the record\'s file holds them', async () => {
    site('posts:\n  schema: "@/post"\n')
    w('site/records/post/hello.md', '---\ncard:\n  title: Hello\n---\n\nThe body.\n')
    await compile({ posts: { schema: '@/post' } })
    expect(read('public/data/posts.json')[0]).toMatchObject({ title: 'Hello' })
    expect(read('public/data/posts.json')[0]).not.toHaveProperty('details')
    expect(textOf(read('public/data/posts/hello.json').details.content)).toEqual(['The body.'])
  })

  it('⭐ a brief field that shares a section\'s name — the list keeps it, the record\'s file holds both', async () => {
    // Sections are field namespaces (ruled 2026-09-26 [Diego]): `details` is a brief field AND a
    // section. The list's brief keeps the field, and holds no section.
    site('books:\n  schema: "@/book"\n')
    w(
      'fdn/schemas/book.yml',
      'name: book\nsections:\n  brief:\n    brief: true\n    fields: { title: string, details: string }\n  details:\n    fields: { pages: integer }\n'
    )
    w('site/records/book/frankenstein.yml', 'brief:\n  title: Frankenstein\n  details: A gothic novel\ndetails:\n  pages: 280\n')
    await compile({ books: { schema: '@/book' } })
    expect(read('public/data/books.json')[0]).toMatchObject({ $name: 'frankenstein', title: 'Frankenstein', details: 'A gothic novel' })
    expect(read('public/data/books/frankenstein.json')).toEqual({
      $name: 'frankenstein',
      brief: { title: 'Frankenstein', details: 'A gothic novel' },
      details: { pages: 280 },
    })
  })

  it('⭐ a query path reads the record as stored — `details` the brief\'s field, `details.pages` the section', async () => {
    site('books:\n  schema: "@/book"\n')
    w(
      'fdn/schemas/book.yml',
      'name: book\nsections:\n  brief:\n    brief: true\n    fields: { title: string, details: string }\n  details:\n    fields: { pages: integer }\n'
    )
    w('site/records/book/frankenstein.yml', 'brief:\n  title: Frankenstein\n  details: gothic\ndetails:\n  pages: 280\n')
    w('site/records/book/dracula.yml', 'brief:\n  title: Dracula\n  details: gothic\ndetails:\n  pages: 418\n')
    w('site/records/book/emma.yml', 'brief:\n  title: Emma\n  details: comedy\ndetails:\n  pages: 474\n')
    const names = async (query) => (await compile({ books: { schema: '@/book', ...query } })).books.map((r) => r.$name)
    expect(await names({ where: { details: 'gothic' }, sort: 'title' })).toEqual(['dracula', 'frankenstein'])
    expect(await names({ where: { 'details.pages': { gte: 400 } }, sort: 'title' })).toEqual(['dracula', 'emma'])
    expect(await names({ where: { 'brief.details': 'comedy' } })).toEqual(['emma'])
    expect(await names({ sort: '-details.pages' })).toEqual(['emma', 'dracula', 'frankenstein'])
  })

  // ⭐ A query named for a data key holds records of the key's type (ruled 2026-09-25 [Diego]): a push
  // sends them as that type, and since 2026-09-27 the static build delivers them as that type too.
  it('⭐ a query named for a data key is delivered as the key\'s type — its record\'s file as stored', async () => {
    site('articles: {}\n')
    w('fdn/sections/Article/meta.js', "export default { title: 'Article', data: { articles: { schema: '@/post', whole: true } } }\n")
    w('fdn/sections/Article/index.jsx', 'export default function Article() { return null }\n')
    w('site/records/articles/hello.md', '---\ncard:\n  title: Hello\n---\n\nThe body.\n')
    await compile({ articles: { schema: '@/articles' } })
    expect(read('public/data/articles.json')[0]).toMatchObject({ $name: 'hello', title: 'Hello' })
    const whole = read('public/data/articles/hello.json')
    expect(whole.card).toEqual({ title: 'Hello' })
    expect(textOf(whole.details.content)).toEqual(['The body.'])
  })

  it('CONTROL — a query that asked for its schema explicitly is not typed by a data key', async () => {
    site('articles:\n  schema: "@/articles"\n')
    w('fdn/sections/Article/meta.js', "export default { title: 'Article', data: { articles: { schema: '@/post', whole: true } } }\n")
    w('fdn/sections/Article/index.jsx', 'export default function Article() { return null }\n')
    w('site/records/articles/hello.md', '---\ntitle: Hello\n---\n\nThe body.\n')
    // The author named `@/articles`, which no data schema defines: the build stops, rather than
    // reading the records as the key's `@/post`.
    await expect(compile({ articles: { schema: '@/articles' } })).rejects.toThrow(/records\/articles\/ — @\/articles/)
  })

  it('@std schemas resolve without a foundation of their own — from the build\'s copy', async () => {
    site('articles:\n  schema: "@std/article"\n')
    w('site/records/std/article/hi.md', '---\nbrief:\n  title: Hi\n---\n\nBody text.\n')
    const [article] = (await compile({ articles: { schema: '@std/article' } })).articles
    expect(article.title).toBe('Hi')
    expect(textOf(article.body.content)).toEqual(['Body text.'])
  })
})

describe('a reference is delivered as a host delivers it — { entity, brief }', () => {
  it('the record it names, reduced to its brief, and its id when its file carries one', async () => {
    site('talks:\n  schema: "@/talk"\n')
    w('site/records/speaker/ada.yml', '$uuid: OWN-ADA\nname: Ada Lovelace\nrole: Keynote\n')
    w('site/records/speaker/grace.yml', 'name: Grace Hopper\n')
    w('site/records/talk/opening.yml', 'title: Opening\nspeaker: ada\npanel: [ada, grace]\n')
    const [talk] = (await compile({ talks: { schema: '@/talk' } })).talks
    expect(talk.speaker).toEqual({ entity: 'OWN-ADA', brief: { name: 'Ada Lovelace', role: 'Keynote' } })
    expect(talk.panel).toEqual([
      { entity: 'OWN-ADA', brief: { name: 'Ada Lovelace', role: 'Keynote' } },
      { brief: { name: 'Grace Hopper' } },
    ])
  })

  it('a name no record answers to is delivered as written, and said', async () => {
    site('talks:\n  schema: "@/talk"\n')
    w('site/records/talk/ghost.yml', 'title: Ghost\nspeaker: nobody\n')
    const warnings = []
    console.warn = (m) => warnings.push(String(m))
    const [talk] = (await compile({ talks: { schema: '@/talk' } })).talks
    expect(talk.speaker).toBe('nobody')
    expect(warnings.some((m) => /"speaker" names "nobody", and no record of @\/speaker is called that/.test(m))).toBe(true)
  })
})

describe('a reference to a draft is left out wherever the draft is (2026-12-19)', () => {
  // As a host leaves out a reference to a record kept off the site: the field is absent, and a list
  // loses the element. Until then a component received the draft's name where it reads a card.
  const talks = { talks: { schema: '@/talk' } }
  const setup = () => {
    site('talks:\n  schema: "@/talk"\n')
    w('site/records/speaker/ada.yml', 'name: Ada Lovelace\n')
    w('site/records/speaker/secret.yml', '$uuid: OWN-SECRET\nname: Not Announced\ndraft: true\n')
  }
  const compiled = async (options) => {
    const warnings = []
    console.warn = (m) => warnings.push(String(m))
    const byQuery = await processQueries(SITE, talks, undefined, '/', options)
    await writeQueryFiles(SITE, byQuery, talks)
    return { talk: byQuery.talks[0], warnings }
  }

  it('the field is absent and a list loses the element, in the list and in the record whole', async () => {
    setup()
    w('site/records/talk/opening.yml', 'title: Opening\nspeaker: secret\npanel: [ada, secret]\n')
    const { warnings } = await compiled()
    for (const record of [read('public/data/talks.json')[0], read('public/data/talks/opening.json')]) {
      expect(record.$name).toBe('opening')
      const held = record.brief ?? record // the record whole keeps its fields under their section
      expect(held.title).toBe('Opening')
      expect(held).not.toHaveProperty('speaker')
      expect(held.panel).toEqual([{ brief: { name: 'Ada Lovelace' } }])
    }
    // It names a record, so there is nothing to warn about, and nothing of the draft is written.
    expect(warnings.filter((m) => /is called that/.test(m))).toEqual([])
    expect(readFileSync(join(SITE, 'public/data/talks.json'), 'utf8')).not.toMatch(/secret|Not Announced/i)
    expect(readFileSync(join(SITE, 'public/data/talks/opening.json'), 'utf8')).not.toMatch(/secret|Not Announced/i)
  })

  it('a list of drafts alone is an empty list', async () => {
    setup()
    w('site/records/talk/opening.yml', 'title: Opening\npanel: [secret]\n')
    expect((await compiled()).talk.panel).toEqual([])
  })

  it('named by its own id too', async () => {
    setup()
    w('site/records/talk/opening.yml', 'title: Opening\nspeaker: OWN-SECRET\n')
    expect((await compiled()).talk).not.toHaveProperty('speaker')
  })

  it('a preview that shows drafts (`uniweb dev --hidden`) delivers its card', async () => {
    setup()
    w('site/records/talk/opening.yml', 'title: Opening\nspeaker: secret\n')
    const { talk } = await compiled({ includeDrafts: true })
    expect(talk.speaker).toEqual({ entity: 'OWN-SECRET', brief: { name: 'Not Announced' } })
  })

  it('a name a delivered record has as well is that record, inside a card too', async () => {
    // Two files of one type can share a name: `ada.yml`, and a draft of another `ada` in `ada.md`.
    setup()
    w('fdn/schemas/speaker.yml', "name: speaker\nfields:\n  name: string\n  mentor: { ref: '@/speaker' }\n")
    w('site/records/speaker/ada.yml', 'name: Ada Lovelace\nmentor: mary\n')
    w('site/records/speaker/ada.md', '---\nname: Another Ada\ndraft: true\n---\n')
    w('site/records/speaker/mary.yml', 'name: Mary Somerville\n')
    w('site/records/speaker/mary.md', '---\nname: Another Mary\ndraft: true\n---\n')
    w('site/records/talk/opening.yml', 'title: Opening\nspeaker: ada\n')
    expect((await compiled()).talk.speaker).toEqual({ brief: { name: 'Ada Lovelace', mentor: 'mary' } })
  })

  it('inside a list of rows, the row stays without it', async () => {
    setup()
    w('fdn/schemas/talk.yml', "name: talk\nfields:\n  title: string\n  credits: { type: object, many: true, fields: { who: { ref: '@/speaker' }, role: string } }\n")
    w('site/records/talk/opening.yml', 'title: Opening\ncredits:\n  - { who: secret, role: Host }\n  - { who: ada, role: Guest }\n')
    expect((await compiled()).talk.credits).toEqual([{ role: 'Host' }, { who: { brief: { name: 'Ada Lovelace' } }, role: 'Guest' }])
  })

  it('a card names its own references, less one to a draft', async () => {
    // One hop, as on a host: a reference inside a card is a name, never opened. A draft's name is
    // its file's, which says what the draft is, so it is left out there as well.
    setup()
    w('fdn/schemas/speaker.yml', "name: speaker\nfields:\n  name: string\n  employer: { ref: '@/company' }\n  clients: { ref: '@/company', many: true }\n")
    w('fdn/schemas/company.yml', 'name: company\nfields:\n  name: string\n')
    w('site/records/company/acme.yml', 'name: Acme\n')
    w('site/records/company/stealth.yml', 'name: Stealth\ndraft: true\n')
    w('site/records/speaker/ada.yml', 'name: Ada Lovelace\nemployer: stealth\nclients: [acme, stealth]\n')
    w('site/records/talk/opening.yml', 'title: Opening\nspeaker: ada\n')
    expect((await compiled()).talk.speaker).toEqual({ brief: { name: 'Ada Lovelace', clients: ['acme'] } })
    expect((await compiled({ includeDrafts: true })).talk.speaker).toEqual({
      brief: { name: 'Ada Lovelace', employer: 'stealth', clients: ['acme', 'stealth'] },
    })
  })

  it('in every language the site is built in', async () => {
    setup()
    w('site/records/talk/opening.yml', 'title: Opening\nspeaker: secret\npanel: [ada, secret]\n')
    await compiled()
    await buildLocalizedRecords(SITE, { locales: ['es'], outputDir: join(SITE, 'dist') })
    expect(read('dist/es/data/talks.json')[0].panel).toEqual([{ brief: { name: 'Ada Lovelace' } }])
    expect(readFileSync(join(SITE, 'dist/es/data/talks.json'), 'utf8')).not.toMatch(/secret/i)
    expect(readFileSync(join(SITE, 'dist/es/data/talks/opening.json'), 'utf8')).not.toMatch(/secret/i)
  })
})

describe('a delivered record is translated where it holds its body', () => {
  const queries = { posts: { schema: '@/post' } }
  const setup = async () => {
    site('posts:\n  schema: "@/post"\n')
    w('site/records/post/hello.md', '---\ncard:\n  title: Hello\n---\n\n## A heading\n\nThe body.\n')
    await compile(queries)
  }
  const spanish = async () => {
    const manifest = await extractRecordContent(SITE)
    const hashOf = (source) => Object.entries(manifest.units).find(([, u]) => u.source === source)?.[0]
    return {
      manifest,
      translations: { [hashOf('Hello')]: 'Hola', [hashOf('A heading')]: 'Un encabezado', [hashOf('The body.')]: 'El cuerpo.' },
    }
  }

  it('extraction finds the body in its section, and names it by its path', async () => {
    await setup()
    const { manifest } = await spanish()
    const heading = Object.values(manifest.units).find((u) => u.source === 'A heading')
    // Under the path the record holds its body at; the rest is the page extractor's name for the
    // element (`extractUnitsFromDoc`) — a record's body makes the units a page section's does.
    expect(heading.field).toBe('details.content.subtitle')
    expect(heading.contexts).toEqual([{ record: 'post/hello' }])
  })

  it('a localized build translates the body where it is held', async () => {
    await setup()
    const { translations } = await spanish()
    w('site/locales/records/es.json', translations)
    await buildLocalizedRecords(SITE, { locales: ['es'], outputDir: join(SITE, 'dist') })
    // a record's own file holds it AS STORED (2026-09-27) — its brief under `card`
    const record = read('dist/es/data/posts/hello.json')
    expect(record.card.title).toBe('Hola')
    expect(textOf(record.details.content)).toEqual(['Un encabezado', 'El cuerpo.'])
  })

  it('a free-form translation lands where the record holds its body', async () => {
    await setup()
    w('site/locales/freeform/es/records/post/hello.md', 'Cuerpo libre.\n')
    const record = read('public/data/posts/hello.json')
    const out = await translateRecordData(record, 'posts', SITE, {
      locale: 'es',
      localesDir: join(SITE, 'locales'),
      freeformEnabled: true,
    })
    expect(out.card.title).toBe('Hello')
    expect(textOf(out.details.content)).toEqual(['Cuerpo libre.'])
    expect(out).not.toHaveProperty('content')
  })

  it('a list, which holds briefs, gets no body from one, in a build and under `uniweb dev` (2026-12-19)', async () => {
    await setup()
    w('site/locales/freeform/es/records/post/hello.md', 'Cuerpo libre.\n')
    const source = read('public/data/posts.json')
    await buildLocalizedRecords(SITE, { locales: ['es'], outputDir: join(SITE, 'dist') })
    const dev = await translateRecordData(source, 'posts', SITE, {
      locale: 'es',
      localesDir: join(SITE, 'locales'),
      freeformEnabled: true,
    })
    for (const [item] of [read('dist/es/data/posts.json'), dev]) {
      expect(Object.keys(item).sort()).toEqual(Object.keys(source[0]).sort())
      // its excerpt, which the build derives, is the translated body's
      expect(item.excerpt).toBe('Cuerpo libre.')
    }
  })
})

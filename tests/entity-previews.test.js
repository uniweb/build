/**
 * What stands for an entity where nothing draws it, by its type (`foundation/entity-previews.js`): the
 * function the foundation's build writes into the entry for each data schema that declares a `preview`, or
 * has a longer text to take a line from, which core calls for a page about one and the preview of a link to
 * it, a search result and a line of `llms.txt` (2026-12-26, the title; 2026-12-27, all of it).
 */
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { recordDescription } from '@uniweb/core/route-match'
import { schemas as standard } from '@uniweb/schemas'
import { schemas as academic } from '@uniweb/schemas/academic'
import { validateAndNormalizeSchema } from '@uniweb/schemas/format'
import { generateEntryPoint } from '../src/generate-entry.js'
import { openingOf, schemaPreview, untitledTypes } from '../src/foundation/entity-previews.js'

const roots = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * A foundation with one section type of that `data:`, and its own schemas: a name with no extension is a
 * YAML file, and `more` holds any other file of its source. Its entry, as text and loaded.
 */
async function entryOf(data, schemas = {}, more = {}) {
  const root = mkdtempSync(join(tmpdir(), 'entity-previews-'))
  roots.push(root)
  const src = join(root, 'src')
  mkdirSync(join(src, 'sections', 'Show'), { recursive: true })
  mkdirSync(join(src, 'schemas'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@acme/hub', version: '1.0.0', type: 'module' }))
  writeFileSync(join(src, 'main.js'), "export default { name: '@acme/hub' }\n")
  writeFileSync(join(src, 'sections', 'Show', 'meta.js'), `export default ${JSON.stringify({ title: 'Show', data })}\n`)
  writeFileSync(join(src, 'sections', 'Show', 'index.js'), 'export default function Show() { return null }\n')
  for (const [name, text] of Object.entries(schemas)) writeFileSync(join(src, 'schemas', name.includes('.') ? name : `${name}.yml`), text)
  for (const [path, text] of Object.entries(more)) {
    mkdirSync(dirname(join(src, path)), { recursive: true })
    writeFileSync(join(src, path), text)
  }
  const file = join(src, '_entry.generated.mjs')
  await generateEntryPoint(src, file)
  return { source: readFileSync(file, 'utf8'), entry: (await import(pathToFileURL(file).href)).default, src, file }
}

const COURSE = 'name: course\npreview: { title: [code, topic] }\nfields:\n  code: string\n  topic: string\n  seats: number\n'

describe('the previews of a foundation’s types', () => {
  it('⭐ names an entity from the fields its schema says, as a card and whole', async () => {
    const { entry } = await entryOf({ person: { schema: '@academic/profile', single: true }, courses: '@/course' }, { course: COURSE })
    const person = entry.previews['@academic/profile']
    const card = { first_name: 'Alice', family_name: 'Tremblay', short_bio: 'Rivers', position_title: 'Professor', photo: '/alice.jpg' }
    const shown = { title: 'Alice Tremblay', description: 'Rivers', image: undefined, thumbnail: '/alice.jpg' }
    expect(person({ $uuid: 'u', ...card })).toEqual(shown)
    expect(person({ $uuid: 'u', brief: card, about: {} })).toEqual(shown)
    expect(entry.previews['@/course']({ code: 101, topic: ' Cells ' }).title).toBe('101 Cells')
  })

  it('⭐ a line and a picture are the first of their fields that hold one, a picture by its address', async () => {
    const show = 'name: show\npreview: { description: [pitch, seats], image: [banner, still], thumbnail: poster }\nfields:\n  pitch: text\n  seats: number\n  banner: image\n  still: image\n  poster: image\n'
    const { entry } = await entryOf({ shows: '@/show' }, { show })
    const shown = (card) => {
      const { title, description, image, thumbnail } = entry.previews['@/show'](card)
      expect(title).toBe('')
      return [description, image, thumbnail]
    }
    expect(shown({ pitch: ' Loud. ', seats: 40, banner: '/b.jpg', still: '/s.jpg', poster: '/p.jpg' })).toEqual(['Loud.', '/b.jpg', '/p.jpg'])
    expect(shown({ pitch: '  ', seats: 40, banner: null, still: { url: '/s.jpg', mime: 'image/jpeg', size: 9 } })).toEqual(['40', '/s.jpg', undefined])
    expect(shown({ pitch: { en: 'Loud.' }, banner: {}, poster: { src: '/p.jpg' } })).toEqual([undefined, undefined, '/p.jpg'])
    expect(shown({})).toEqual([undefined, undefined, undefined])
  })

  it('skips a field that is empty or holds no text, so a single name stands alone', async () => {
    const { entry } = await entryOf({ person: '@academic/profile' })
    const person = (card) => entry.previews['@academic/profile'](card).title
    expect(person({ family_name: 'Sukarno' })).toBe('Sukarno')
    expect(person({ first_name: '  ', family_name: 'Sukarno' })).toBe('Sukarno')
    expect(person({ first_name: { en: 'Alice' }, family_name: null })).toBe('')
  })

  it('CONTROL — a foundation whose types declare none, and have no longer text, carries nothing for it', async () => {
    const { source, entry } = await entryOf({ slots: '@std/session', degrees: '@std/qualification', room: '@/room', inline: { a: 'string' } }, { room: 'name: room\nfields:\n  name: string\n  description: text\n  summary: string\n' })
    expect(entry).not.toHaveProperty('previews')
    expect(source).not.toContain('_preview')
    expect(source).toContain('export default { meta, capabilities, layoutMeta }')
  })

  it('leaves out a type it can’t read, which the build’s own schema step stops on', async () => {
    const { entry } = await entryOf({ a: '@/missing', b: '@academic/profile' })
    expect(Object.keys(entry.previews)).toEqual(['@academic/profile'])
  })

  it('reads the foundation’s own schema again at each edit', async () => {
    const { src, file } = await entryOf({ courses: '@/course' }, { course: COURSE })
    writeFileSync(join(src, 'schemas', 'course.yml'), COURSE.replace('[code, topic]', 'topic'))
    expect((await generateEntryPoint(src, file)).written).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('"@/course": _previewOf(["brief"], {"title":["topic"]})')
  })

  // ⛔ In build 1.29.15 the first read of a `.js` schema was the one a dev server kept, and so was that of a
  // type `schemas.config.js` routes to a file of the foundation's: an edit showed after a restart.
  it('⛔ …one written as a module, and one it routes to a file, included', async () => {
    const module = (title) => `export default { name: 'course', preview: { title: ${JSON.stringify(title)} }, fields: { code: 'string', topic: 'string' } }\n`
    const { src, file } = await entryOf({ courses: '@/course', talks: '@guild/talk' }, { 'course.js': module('code'), '_talk.yml': COURSE }, {
      'schemas.config.js': "export default { '@guild/talk': './schemas/_talk.yml' }\n",
    })
    const line = () => readFileSync(file, 'utf8').match(/const _previews = .*/)[0]
    expect(line()).toBe('const _previews = { "@/course": _previewOf(["brief"], {"title":["code"]}), "@guild/talk": _previewOf(["brief"], {"title":["code","topic"]}) }')
    writeFileSync(join(src, 'schemas', 'course.js'), module('topic'))
    writeFileSync(join(src, 'schemas', '_talk.yml'), COURSE.replace('[code, topic]', 'topic'))
    await generateEntryPoint(src, file)
    expect(line()).toBe('const _previews = { "@/course": _previewOf(["brief"], {"title":["topic"]}), "@guild/talk": _previewOf(["brief"], {"title":["topic"]}) }')
  })

  it('reads the brief where it is: by its own name, unmarked, or inside another section', () => {
    const named = (sections, entity) =>
      schemaPreview(validateAndNormalizeSchema({ name: 'player', preview: { title: ['nick', 'no'] }, sections }, '@/player'))(entity).title
    const fields = { nick: 'string', no: 'number' }
    const stats = { fields: { nick: 'string' } }
    expect(named({ card: { brief: true, fields }, stats }, { card: { nick: 'Ace', no: 7 }, stats: { nick: 'x' } })).toBe('Ace 7')
    expect(named({ card: { fields }, stats }, { card: { nick: 'Ace', no: 7 }, stats: { nick: 'x' } })).toBe('Ace 7')
    const nested = { person: { sections: { card: { brief: true, fields }, stats } } }
    expect(named(nested, { person: { card: { nick: 'Ace', no: 7 }, stats: { nick: 'x' } } })).toBe('Ace 7')
    expect(named(nested, { $uuid: 'u', nick: 'Ace', no: 7 })).toBe('Ace 7') // its card
  })

  // ⛔ In build 1.29.15 the section was asked for first, so such a card had no title at all.
  it('⛔ a text field named as the brief itself is no section', async () => {
    const { entry } = await entryOf({ cases: '@/case' }, { case: 'name: case\npreview: { title: [code, topic] }\nfields:\n  code: string\n  topic: string\n  brief: text\n' })
    const card = { code: 'C-1', topic: 'Smith', brief: 'A dispute over a fence' }
    expect(entry.previews['@/case'](card).title).toBe('C-1 Smith')
    expect(entry.previews['@/case']({ $uuid: 'u', brief: card }).title).toBe('C-1 Smith')
  })

  // ⛔ In build 1.29.15 a type had to be named in a `data:`, so the page about a gala went by its file's
  // name while the site's search, which reads the schemas, had its title.
  it('⛔ names its own types where a data key gives none (`galas: {}`)', async () => {
    const { entry } = await entryOf({ galas: {} }, { gala: 'name: gala\npreview: { title: [topic, held_on] }\nfields:\n  topic: string\n  held_on: date\n' })
    expect(entry.previews['@/gala']({ topic: 'Spring gala', held_on: '2026-05-01' }).title).toBe('Spring gala 2026-05-01')
  })

  it('holds a type with no preview as saying nothing where another of its name has one', async () => {
    const { entry } = await entryOf({ slots: '@std/session', degrees: '@std/qualification' }, { session: COURSE.replace('course', 'session') })
    expect(Object.keys(entry.previews)).toEqual(['@/session', '@std/session'])
    expect(entry.previews['@std/session']).toBeNull()
  })

  // ⛔ In build 1.29.15 the entry held `const titles` beside `import titles`, and nothing loaded.
  it('⛔ leaves a layout any name', async () => {
    const layout = 'export default function Previews() { return null }\n'
    const { entry } = await entryOf({ courses: '@/course' }, { course: COURSE }, { 'layouts/previews/index.js': layout, 'layouts/previewOf/index.js': layout })
    expect(Object.keys(entry.capabilities.layouts)).toEqual(['previewOf', 'previews'])
    expect(entry.previews['@/course']({ topic: 'Cells' }).title).toBe('Cells')
  })
})

describe('a line nobody wrote: the first words of an entity’s text', () => {
  const doc = (...content) => ({ type: 'doc', content })
  const paragraph = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
  const lineOf = (schema, entity) => schemaPreview(validateAndNormalizeSchema({ name: 'town', ...schema }, '@/town'))?.(entity).description

  it('⭐ an article’s, once it is held whole, after the excerpt its author wrote', async () => {
    const { source, entry } = await entryOf({ news: '@std/article' })
    const article = entry.previews['@std/article']
    const body = { content: doc({ type: 'heading', content: [{ type: 'text', text: 'How it began' }] }, paragraph('The mill runs on river water.')) }
    expect(article({ $uuid: 'u', brief: { title: 'The mill' }, body }).description).toBe('The mill runs on river water.')
    expect(article({ $uuid: 'u', brief: { title: 'The mill', excerpt: 'In short.' }, body }).description).toBe('In short.')
    expect(article({ $uuid: 'u', title: 'The mill' }).description).toBeUndefined() // its card has no text
    // Safari before 16.4 refuses a file with a look-behind in it.
    expect(source).not.toMatch(/\(\?<[=!]/)
  })

  it('a person’s bio before their role, and their role with no bio', async () => {
    const { entry } = await entryOf({ team: '@std/person' })
    const person = (card) => entry.previews['@std/person'](card).description
    expect(person({ role: 'Head of Engines', bio: '## Work\n\nAda designs the **calculating engines**.' })).toBe('Ada designs the calculating engines.')
    expect(person({ role: 'Head of Engines', bio: '- Engines\n- Numbers' })).toBe('Head of Engines')
    expect(person({ role: 'Head of Engines', bio: 'Ada designs engines.', shortBio: 'Makes *engines*' })).toBe('Makes *engines*') // a line, as written
  })

  // ⛔ Until then such a page was described by the Markdown itself, and before an excerpt its author wrote.
  it('⛔ a type that says nothing: its usual names, one written as a line first, then its body', () => {
    const delta = 'The **Ebro Delta** is a wetland.'
    const flat = { fields: { name: 'string', description: 'markdown', excerpt: 'string' } }
    expect(lineOf(flat, { description: delta })).toBe('The Ebro Delta is a wetland.')
    expect(lineOf(flat, { description: delta, excerpt: 'Rice and birds' })).toBe('Rice and birds')
    const named = { sections: { brief: { brief: true, fields: { name: 'string', description: 'string' } }, visit: { fields: { text: 'richtext' } } } }
    expect(lineOf(named, { brief: { description: 'Rice and birds' }, visit: { text: doc(paragraph('By train.')) } })).toBe('Rice and birds')
    expect(lineOf(named, { brief: {}, visit: { text: doc(paragraph('By train.')) } })).toBe('By train.')
    // ⛔ In the browser of a static site whose pages have no HTML made ahead, a card is all there is, and
    // the build puts the start of a Markdown body on it. At first such a page lost the line it had.
    expect(lineOf(named, { name: 'Ebro Delta', excerpt: 'Getting there By train.' })).toBe('Getting there By train.')
    // CONTROL — none for a type with no longer text, nor for one no page is about
    expect(lineOf({ fields: { name: 'string', description: 'string' } }, {})).toBeUndefined()
    expect(lineOf({ ...flat, linkable: false }, { description: delta })).toBeUndefined()
  })

  // ⛔ Until 2026-12-28 a `summary` was passed over: a town's page took the start of the text that goes on
  // from the line its author had written.
  it('⭐ the summary someone wrote, before a text that goes on from it, and after a line written for search', () => {
    const inBrief = { fields: { name: 'string', summary: 'string', description: 'markdown' } }
    expect(lineOf(inBrief, { summary: 'Rice and birds', description: 'The **Ebro Delta** is a wetland.' })).toBe('Rice and birds')
    expect(lineOf(inBrief, { summary: '  ', description: 'The **Ebro Delta** is a wetland.' })).toBe('The Ebro Delta is a wetland.')
    const ownSection = { sections: { brief: { brief: true, fields: { name: 'string', summary: 'text' } }, visit: { fields: { text: 'richtext' } } } }
    expect(lineOf(ownSection, { brief: { summary: 'Rice and birds' }, visit: { text: doc(paragraph('By train.')) } })).toBe('Rice and birds')
    // One written as rich text gives its first words, as the docs' course has it.
    expect(lineOf({ fields: { name: 'string', summary: 'richtext' } }, { summary: doc(paragraph('Rice and birds.')) })).toBe('Rice and birds.')
    // A type that names its own line keeps to it.
    expect(lineOf({ preview: { description: 'motto' }, fields: { motto: 'string', summary: 'string', about: 'markdown' } }, { summary: 'Rice and birds', about: 'By train.' })).toBe('By train.')
  })

  // The names are in two places: a page whose type has no function goes by core's rule.
  it('⭐ takes the usual names as core does, so a type reads the same with a function and without', () => {
    const names = ['description', 'summary', 'excerpt']
    const withText = { fields: { name: 'string', ...Object.fromEntries(names.map((name) => [name, 'string'])), about: 'markdown' } }
    for (let held = 0; held < 8; held++) {
      const card = Object.fromEntries(names.filter((_, i) => held & (1 << i)).map((name) => [name, `Its ${name}`]))
      expect(lineOf(withText, card)).toBe(recordDescription(card))
    }
  })

  it('⭐ each shared type’s, in the order it is looked for', async () => {
    const refs = Object.entries({ '@std': standard, '@academic': academic }).flatMap(([scope, types]) => Object.keys(types).map((name) => `${scope}/${name}`))
    const { source } = await entryOf(Object.fromEntries(refs.map((ref, i) => [`k${i}`, ref])))
    const lines = [...source.matchAll(/"(@[^"]+)": _previewOf\(\["brief"\], (\{.*?\})(?:, _openingOf)?\)/g)]
      .map(([, ref, parts]) => [ref, (JSON.parse(parts).description || []).map((field) => [].concat(field).join('.') + (Array.isArray(field) ? '…' : '')).join(', ')])
    expect(Object.fromEntries(lines)).toEqual({
      '@academic/group': 'summary, about.description…, excerpt',
      '@academic/profile': 'short_bio, position_title, biography.text…, excerpt',
      '@academic/project': 'summary, about.abstract…, excerpt',
      '@academic/publication': 'about.abstract…, excerpt',
      '@academic/unit': 'about.description…, excerpt',
      '@std/article': 'excerpt, body.content…',
      '@std/event': 'shortDescription, description…',
      '@std/issue': 'summary',
      '@std/location': 'summary, body.description…, excerpt',
      '@std/offer': 'summary, details…',
      '@std/opportunity': 'summary, description…',
      '@std/person': 'shortBio, bio…, role',
      '@std/position': 'summary',
      '@std/product': 'summary, body.description…, excerpt',
      '@std/project': 'summary, tagline, description…',
      '@std/publication': 'abstract…',
      '@std/service': 'summary, body.description…, excerpt',
      '@std/task': 'notes.content…, excerpt',
      '@std/testimonial': 'quote',
    })
  })

  // Markdown has no parser on a page, so three patterns read it: each case is held to the real reader too.
  it.each([
    ['Two days of **engines**, *large* and __small__, in the _old_ hall.', 'Two days of engines, large and small, in the old hall.'],
    ['# Hello\nRight after its heading.\n\n## Next\n\nAnd more.', 'Right after its heading. And more.'],
    ['We offer:\n- Tours\n- Tastings\n\nBook ahead.', 'We offer: Book ahead.'],
    ['1. One\n2. Two\n\n* Three\n\n> A quote\n\n---\n\nThe text.', 'The text.'],
    ['| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter the table.', 'After the table.'],
    ['```js\nconst a = 1\n\n# not a heading\n```\n\nAfter `the code`.', 'After the code.'],
    ['See [the map](https://hall.test/map_(old) "Map"){target=_blank}, [here]{accent} and [**there**](/x).', 'See the map, here and there.'],
    ['![The hall](/hall.jpg){width=600}\n\nInside ![](lu-star) the hall.', 'Inside the hall.'],
    ['[![Logo](/logo.svg)](/)\n\nA **bold *and slanted* line** and ***both***.', 'A bold and slanted line and both.'],
    ['A 5* hotel, 2 * 3 = 6 and a snake_case_name.', 'A 5* hotel, 2 * 3 = 6 and a snake_case_name.'],
    ['\\# Not a heading, \\*not slanted\\*, \\_nor this\\_, \\[nor a link\\](x).', '# Not a heading, *not slanted*, _nor this_, [nor a link](x).'],
    ['One line\\\nand another<br>and\na third.', 'One line and another and a third.'],
    ['Windows line.\r\n\r\n- A list\r\n\r\nThe end.', 'Windows line. The end.'],
    ['- Only\n- a list', ''],
    // A `#` is a heading's only before a space, and a number a list's after a blank line, or when it is 1.
    ['#1 rated clinic in Ottawa.\n\n#OpenScience is why.\n\n#> A label\n\n###### Six\n\n####### Seven', '#1 rated clinic in Ottawa. #OpenScience is why. ####### Seven'],
    ['The mill has run since\n1870. This spring it stopped:\n1. for good\n2. for now', 'The mill has run since 1870. This spring it stopped:'],
    ['1. One\n\n2. Two,\nwrapped\n\n10) Ten\n\n-\tTabbed\n\nThe text.', 'The text.'],
    ['*A [**new** one](/x)* and **[bold *link*](/y)**.', 'A new one and bold link.'],
    ['<!-- For us:\n\nask Mia -->\n\nWe repair mills.\n\nHere <b>and</b> now.', 'We repair mills. Here <b>and</b> now.'],
    ['', ''],
  ])('reads Markdown as the reader does: %j', (markdown, line) => {
    expect(openingOf(markdown)).toBe(line)
    expect(openingOf(markdownToProseMirror(markdown))).toBe(line)
  })

  // The reader keeps a comment inside a sentence as text, which the page then shows. A preview needn't.
  it('leaves an author’s comment out of a sentence too', () => {
    expect(openingOf('We repair<!-- ask Mia --> mills.')).toBe('We repair mills.')
  })

  it('cuts at a word, at 160 characters at most, and never inside a character', () => {
    const cut = openingOf('A sentence of words. '.repeat(20))
    expect(cut).toMatch(/^A sentence of .* \w+\.?…$/)
    expect(cut.length).toBeGreaterThan(145)
    expect(cut.length).toBeLessThanOrEqual(160)
    expect(openingOf('x'.repeat(160))).toBe('x'.repeat(160))
    // Words with no space between them, and characters that take two places
    expect(openingOf('欢迎来到我们的网站。'.repeat(30))).toHaveLength(160)
    expect(openingOf('😀'.repeat(200))).toBe('😀'.repeat(159) + '…')
  })

  it('a formula by its source, and nothing for what is no text', () => {
    expect(openingOf(doc({ type: 'paragraph', content: [{ type: 'text', text: 'With ' }, { type: 'math_inline', attrs: { latex: 'x^2' } }, { type: 'hardBreak' }, { type: 'text', text: 'nodes' }] }))).toBe('With x^2 nodes')
    for (const value of [null, undefined, 12, true, {}, { en: 'Hello' }, { content: 'Hello' }, doc(null, { type: 'paragraph' }), doc({ type: 'paragraph', content: [null] })]) expect(openingOf(value)).toBe('')
  })

  it('takes no longer than its length on a hostile text', () => {
    const start = performance.now()
    for (const mark of ['*', '*a ', '_a ', '[a](', '![', '[a]{', '[[', '((', '```\n', '\\', '- a\n', '\n1. ', '<!--', '    ', '\n', '\n \n', '# ']) openingOf(mark.repeat(1e5))
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

describe('untitledTypes — what the build says to a foundation’s developer', () => {
  const schemas = Object.fromEntries(
    [
      ['@/room', { name: 'room', fields: { number: 'string' } }],
      ['@/course', { name: 'course', preview: { title: 'topic' }, fields: { topic: 'string' } }],
      ['@/post', { name: 'post', fields: { title: 'string' } }],
      ['@/hall', { name: 'hall', preview: { description: 'number' }, fields: { number: 'string' } }],
      ['@/team', { name: 'team', fields: { name: 'string' } }],
      ['@/settings', { name: 'settings', linkable: false, fields: { tone: 'string' } }],
      ['@guild/room', { name: 'room', fields: { number: 'string' } }],
    ].map(([ref, schema]) => [ref, validateAndNormalizeSchema(schema, ref)])
  )
  const one = (schema) => ({ schema, single: true })

  it('names a type a section shows one of, with no title, no name and no title in its preview', () => {
    const components = { Hall: { data: { hall: one('@/hall') } }, Room: { data: { room: one('@/room') } }, RoomCard: { data: { room: one('@/room') } }, Post: { data: { post: one('@/post') } }, Course: { data: { c: one('@/course') } }, Team: { data: { t: one('@/team') } } }
    expect(untitledTypes(components, schemas)).toEqual([{ ref: '@/hall', types: ['Hall'] }, { ref: '@/room', types: ['Room', 'RoomCard'] }])
  })

  // ⛔ In build 1.29.15 it spoke of types the developer can't edit, and of ones that are no page's.
  it('⛔ CONTROL — not another package’s type, nor one marked `linkable: false`', () => {
    expect(untitledTypes({ Room: { data: { room: one('@guild/room'), settings: one('@/settings') } } }, schemas)).toEqual([])
  })

  it('CONTROL — not one that is only listed, nor a schema.json’s own keys', () => {
    expect(untitledTypes({ Rooms: { data: { rooms: '@/room' } }, _self: { data: { room: one('@/room') } } }, schemas)).toEqual([])
  })
})

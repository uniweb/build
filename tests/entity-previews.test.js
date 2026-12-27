/**
 * What stands for an entity where nothing draws it, by its type (`foundation/entity-previews.js`): the
 * function the foundation's build writes into the entry for each data schema that declares a `preview`,
 * which core calls for a page about one and the preview of a link to it, a search result and a line of
 * `llms.txt` (2026-12-26, the title; 2026-12-27, all of it).
 */
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { generateEntryPoint } from '../src/generate-entry.js'
import { schemaPreview, untitledTypes } from '../src/foundation/entity-previews.js'
import { validateAndNormalizeSchema } from '@uniweb/schemas/format'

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

  it('CONTROL — a foundation whose types declare none carries nothing for it', async () => {
    const { source, entry } = await entryOf({ news: '@std/article', papers: '@std/publication', room: '@/room', inline: { a: 'string' } }, { room: 'name: room\nfields:\n  name: string\n' })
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
    const { entry } = await entryOf({ papers: '@std/publication', news: '@std/article' }, { publication: COURSE.replace('course', 'publication') })
    expect(Object.keys(entry.previews)).toEqual(['@/publication', '@std/publication'])
    expect(entry.previews['@std/publication']).toBeNull()
  })

  // ⛔ In build 1.29.15 the entry held `const titles` beside `import titles`, and nothing loaded.
  it('⛔ leaves a layout any name', async () => {
    const layout = 'export default function Previews() { return null }\n'
    const { entry } = await entryOf({ courses: '@/course' }, { course: COURSE }, { 'layouts/previews/index.js': layout, 'layouts/previewOf/index.js': layout })
    expect(Object.keys(entry.capabilities.layouts)).toEqual(['previewOf', 'previews'])
    expect(entry.previews['@/course']({ topic: 'Cells' }).title).toBe('Cells')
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

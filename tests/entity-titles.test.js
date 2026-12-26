/**
 * What an entity is called, by its type (`foundation/entity-titles.js`): the function the foundation's
 * build writes into the entry for each data schema that declares a `title`, which core calls to name a
 * page about one, a search result and a line of `llms.txt` (2026-12-26).
 */
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { generateEntryPoint } from '../src/generate-entry.js'
import { schemaTitle, untitledTypes } from '../src/foundation/entity-titles.js'
import { validateAndNormalizeSchema } from '@uniweb/schemas/format'

const roots = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A foundation with one section type of that `data:`, and its own schemas. Its entry, as text and loaded. */
async function entryOf(data, schemas = {}) {
  const root = mkdtempSync(join(tmpdir(), 'entity-titles-'))
  roots.push(root)
  const src = join(root, 'src')
  mkdirSync(join(src, 'sections', 'Show'), { recursive: true })
  mkdirSync(join(src, 'schemas'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@acme/hub', version: '1.0.0', type: 'module' }))
  writeFileSync(join(src, 'main.js'), "export default { name: '@acme/hub' }\n")
  writeFileSync(join(src, 'sections', 'Show', 'meta.js'), `export default ${JSON.stringify({ title: 'Show', data })}\n`)
  writeFileSync(join(src, 'sections', 'Show', 'index.js'), 'export default function Show() { return null }\n')
  for (const [name, text] of Object.entries(schemas)) writeFileSync(join(src, 'schemas', `${name}.yml`), text)
  const file = join(src, '_entry.generated.mjs')
  await generateEntryPoint(src, file)
  return { source: readFileSync(file, 'utf8'), entry: (await import(pathToFileURL(file).href)).default, src, file }
}

const COURSE = 'name: course\ntitle: [code, topic]\nfields:\n  code: string\n  topic: string\n  seats: number\n'

describe('the titles of a foundation’s types', () => {
  it('⭐ names an entity from the fields its schema says, as a card and whole', async () => {
    const { entry } = await entryOf({ person: { schema: '@academic/profile', single: true }, courses: '@/course' }, { course: COURSE })
    const person = entry.titles['@academic/profile']
    expect(person({ $uuid: 'u', first_name: 'Alice', family_name: 'Tremblay', short_bio: 'Rivers' })).toBe('Alice Tremblay')
    expect(person({ $uuid: 'u', brief: { first_name: 'Alice', family_name: 'Tremblay' }, about: {} })).toBe('Alice Tremblay')
    expect(entry.titles['@/course']({ code: 101, topic: ' Cells ' })).toBe('101 Cells')
  })

  it('skips a field that is empty or holds no text, so a single name stands alone', async () => {
    const { entry } = await entryOf({ person: '@academic/profile' })
    const person = entry.titles['@academic/profile']
    expect(person({ family_name: 'Sukarno' })).toBe('Sukarno')
    expect(person({ first_name: '  ', family_name: 'Sukarno' })).toBe('Sukarno')
    expect(person({ first_name: { en: 'Alice' }, family_name: null })).toBe('')
  })

  it('CONTROL — a foundation whose types declare none carries nothing for it', async () => {
    const { source, entry } = await entryOf({ news: '@std/article', room: '@/room', inline: { a: 'string' } }, { room: 'name: room\nfields:\n  name: string\n' })
    expect(entry).not.toHaveProperty('titles')
    expect(source).not.toContain('titleOf')
    expect(source).toContain('export default { meta, capabilities, layoutMeta }')
  })

  it('leaves out a type it can’t read, which the build’s own schema step stops on', async () => {
    const { entry } = await entryOf({ a: '@/missing', b: '@academic/profile' })
    expect(Object.keys(entry.titles)).toEqual(['@academic/profile'])
  })

  it('reads the foundation’s own schema again at each edit', async () => {
    const { src, file } = await entryOf({ courses: '@/course' }, { course: COURSE })
    writeFileSync(join(src, 'schemas', 'course.yml'), COURSE.replace('[code, topic]', 'topic'))
    expect((await generateEntryPoint(src, file)).written).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('"@/course": titleOf("brief", ["topic"])')
  })

  it('reads the brief by its own name', () => {
    const schema = validateAndNormalizeSchema(
      { name: 'player', title: 'nick', sections: { card: { brief: true, fields: { nick: 'string' } }, stats: { fields: { nick: 'string' } } } },
      '@/player'
    )
    expect(schemaTitle(schema)({ card: { nick: 'Ace' }, stats: { nick: 'no' } })).toBe('Ace')
  })
})

describe('untitledTypes — what the build says to a foundation’s developer', () => {
  const schemas = Object.fromEntries(
    [
      ['@/room', { name: 'room', fields: { number: 'string' } }],
      ['@/course', { name: 'course', title: 'topic', fields: { topic: 'string' } }],
      ['@/post', { name: 'post', fields: { title: 'string' } }],
      ['@/team', { name: 'team', fields: { name: 'string' } }],
    ].map(([ref, schema]) => [ref, validateAndNormalizeSchema(schema, ref)])
  )
  const one = (schema) => ({ schema, single: true })

  it('names a type a section shows one of, with no title, no name and nothing declared', () => {
    const components = { Room: { data: { room: one('@/room') } }, RoomCard: { data: { room: one('@/room') } }, Post: { data: { post: one('@/post') } }, Course: { data: { c: one('@/course') } }, Team: { data: { t: one('@/team') } } }
    expect(untitledTypes(components, schemas)).toEqual([{ ref: '@/room', types: ['Room', 'RoomCard'] }])
  })

  it('CONTROL — not one that is only listed, nor a schema.json’s own keys', () => {
    expect(untitledTypes({ Rooms: { data: { rooms: '@/room' } }, _self: { data: { room: one('@/room') } } }, schemas)).toEqual([])
  })
})

/**
 * ⭐ A RECORD'S FREE-FORM TRANSLATION MIRRORS THE DIRECTORY ITS FILE IS IN, ON EVERY LANE.
 *
 * `records/talk/opening.md` is translated at `locales/freeform/es/records/talk/opening.md`: a build
 * looks there, `uniweb i18n init-freeform es records/talk opening` writes there, and the docs say so.
 *
 * ⛔ Until 2026-12-19 a push and a pull went by the type's full name (`records/acme/talk/`). For a type
 * of the site's own foundation, whose records sit in `records/talk/`, a push sent the record without its
 * translation and said nothing, and a pull wrote the translation where no build reads it.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRecordEntities, buildFolderEntity, recordsToProject, toDataSchemaDeclaration } from '../src/uwx/index.js'
import { processQueries, writeQueryFiles } from '../src/site/query-processor.js'
import { buildLocalizedRecords } from '../src/i18n/records.js'

const BACKEND = 'http://backend.test'
const SCOPE = '@acme'
const TALK = { name: 'talk', fields: { title: { type: 'string' }, body: { type: 'json', format: 'richtext' } } }
const DECLARATION = toDataSchemaDeclaration(TALK, { name: '@acme/talk' })
const resolveDeclaration = (name) => (name === '@acme/talk' ? DECLARATION : null)
const QUERIES = { talks: { schema: '@/talk' } }

// Two paragraphs where the source has one, so it can only be kept as a file of its own.
const SPANISH = 'Primer párrafo.\n\nSegundo párrafo.\n'
const PLACE = 'locales/freeform/es/records/talk/opening.md'
const FULL_NAME_PLACE = 'locales/freeform/es/records/acme/talk/opening.md'

let ROOT
let saved
const w = (rel, body) => {
  const p = join(ROOT, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body))
}
const has = (rel) => existsSync(join(ROOT, rel))
const textOf = (doc) => [...JSON.stringify(doc ?? null).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1])

function seed(site, { records = 'talk', siteYml = '' } = {}) {
  w(`${site}/site.yml`, `name: T\nfoundation: "@acme/base"\nlanguages: [en, es]\n${siteYml}`)
  w(`${site}/queries.yml`, 'talks:\n  schema: "@/talk"\n')
  w(`${site}/package.json`, { name: 'site', dependencies: { '@acme/base': 'file:../fdn' } })
  w(`${site}/sync.json`, { version: 1, backends: { [BACKEND]: { site: { org: 'acme' }, records: { U1: 'U1' } } } })
  if (records) w(`${site}/records/${records}/opening.md`, '---\n$uuid: U1\ntitle: Opening\n---\n\nThe body.\n')
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'uwx-freeform-records-'))
  w('fdn/package.json', { name: '@acme/base', type: 'module', main: './_entry.generated.js' })
  w('fdn/schemas/talk.yml', 'name: talk\nfields:\n  title: string\n  body: richtext\n')
  w('fdn/dist/meta/schema.json', { dataSchemas: { '@/talk': TALK } })
  saved = [console.log, console.warn]
  console.log = () => {}
  console.warn = () => {}
})
afterEach(() => {
  ;[console.log, console.warn] = saved
  rmSync(ROOT, { recursive: true, force: true })
})

const push = async (site) => {
  const col = await buildRecordEntities(join(ROOT, site), { scope: SCOPE, backend: BACKEND })
  const folder = buildFolderEntity({ recordEntities: col.entities, folderNodes: col.folder.nodes, declared: col.sendFolder === true })
  return { col, folder, body: col.entities[0]?.document.brief.body }
}
const pull = (site, { col, folder }) =>
  recordsToProject({
    folderDoc: folder.document,
    recordDocs: structuredClone(col.entities.map((e) => e.document)),
    siteRoot: join(ROOT, site),
    opts: { resolveDeclaration, backend: BACKEND, scope: SCOPE },
  })

describe('a record of the foundation’s own type, in `records/talk/`', () => {
  it('a push sends the translation a build shows', async () => {
    seed('site')
    w(`site/${PLACE}`, SPANISH)
    const { body, col } = await push('site')
    expect(col.refusals).toEqual([])
    expect(textOf(body.en)).toEqual(['The body.'])
    expect(textOf(body.es)).toEqual(['Primer párrafo.', 'Segundo párrafo.'])

    const site = join(ROOT, 'site')
    await writeQueryFiles(site, await processQueries(site, QUERIES, undefined, '/'), QUERIES)
    await buildLocalizedRecords(site, { locales: ['es'], outputDir: join(site, 'dist') })
    const built = JSON.parse(readFileSync(join(site, 'dist/es/data/talks/opening.json'), 'utf8'))
    expect(textOf(built)).toEqual(['Primer párrafo.', 'Segundo párrafo.'])
  })

  it('a pull writes it there, and the next push sends the same document', async () => {
    seed('site')
    w(`site/${PLACE}`, SPANISH)
    const first = await push('site')

    seed('clone', { records: null })
    pull('clone', first)
    expect(has('clone/records/talk/opening.md')).toBe(true)
    expect(readFileSync(join(ROOT, 'clone', PLACE), 'utf8')).toBe(SPANISH)
    expect(has(`clone/${FULL_NAME_PLACE}`)).toBe(false)
    expect((await push('clone')).col.entities.map((e) => e.document)).toEqual(first.col.entities.map((e) => e.document))
  })

  it('a pull into the copy that keeps the file leaves it as the author wrote it, even one that lines up', async () => {
    // One paragraph for one: without the file in view, a pull would read it as translated strings.
    seed('site')
    w(`site/${PLACE}`, 'El cuerpo.\n')
    const first = await push('site')
    expect(textOf(first.body.es)).toEqual(['El cuerpo.'])
    pull('site', first)
    expect(readFileSync(join(ROOT, 'site', PLACE), 'utf8')).toBe('El cuerpo.\n')
    expect(has(`site/${FULL_NAME_PLACE}`)).toBe(false)
    expect(has('site/locales/records/es.json')).toBe(false)
  })
})

describe('a record in a folder named for a data key, `records/crew/` of `crew: \'@/talk\'`', () => {
  it('its translation is under that folder too: a push sends it, and a pull leaves it there', async () => {
    w('fdn/dist/meta/schema.json', { dataSchemas: { '@/talk': TALK }, Crew: { data: { crew: '@/talk' } } })
    seed('site', { records: 'crew' })
    w('site/queries.yml', 'crew: {}\n')
    const place = 'site/locales/freeform/es/records/crew/opening.md'
    w(place, 'El cuerpo.\n')
    const first = await push('site')
    expect(first.col.refusals).toEqual([])
    expect(first.col.entities[0].model).toBe('@acme/talk')
    expect(textOf(first.body.es)).toEqual(['El cuerpo.'])
    pull('site', first)
    expect(readFileSync(join(ROOT, place), 'utf8')).toBe('El cuerpo.\n')
    for (const other of ['talk', 'acme/talk']) expect(has(`site/locales/freeform/es/records/${other}`)).toBe(false)
    expect(has('site/locales/records/es.json')).toBe(false)
  })
})

describe('a translation where an earlier pull wrote it, under the full name', () => {
  it('⛔ stops the push, since it would send the record without it, with the command that moves them all', async () => {
    seed('site')
    w('site/records/talk/closing.md', '---\n$uuid: U2\ntitle: Closing\n---\n\nThe end.\n')
    w(`site/${FULL_NAME_PLACE}`, SPANISH)
    w(`site/${FULL_NAME_PLACE.replace('opening', 'closing')}`, SPANISH)
    const { col } = await push('site')
    expect(col.refusals).toHaveLength(1) // one for the directory, however many files it holds
    expect(col.refusals[0]).toMatch(/^locales\/freeform\/es\/records\/acme\/talk\/\w+\.md \(and 1 more\): /)
    expect(col.refusals[0]).toContain('`uniweb i18n move records/acme/talk records/talk`')
  })

  it('is named in the directory the site keeps its translations in', async () => {
    seed('site', { siteYml: 'i18n: { localesDir: translations }\n' })
    w(`site/${FULL_NAME_PLACE.replace('locales/', 'translations/')}`, SPANISH)
    const { col } = await push('site')
    expect(col.refusals).toEqual([expect.stringMatching(/^translations\/freeform\/es\/records\/acme\/talk\/opening\.md: /)])
  })

  it('is left over, and stops nothing, once the record has its own', async () => {
    seed('site')
    w(`site/${FULL_NAME_PLACE}`, 'Una versión anterior.\n')
    w(`site/${PLACE}`, SPANISH)
    const { col, body } = await push('site')
    expect(col.refusals).toEqual([])
    expect(textOf(body.es)).toEqual(['Primer párrafo.', 'Segundo párrafo.'])
  })

  it('CONTROL — is the translation of a record kept under the full name', async () => {
    seed('site', { records: 'acme/talk' })
    w(`site/${FULL_NAME_PLACE}`, SPANISH)
    const { col, body } = await push('site')
    expect(col.refusals).toEqual([])
    expect(textOf(body.es)).toEqual(['Primer párrafo.', 'Segundo párrafo.'])
  })

  it('CONTROL — is another record’s where one of that name is kept there, and stops nothing', async () => {
    seed('site')
    w('site/records/acme/talk/opening.md', '---\n$uuid: U2\ntitle: Another opening\n---\n\nAnother body.\n')
    w(`site/${FULL_NAME_PLACE}`, SPANISH)
    const { col } = await push('site')
    expect(col.refusals).toEqual([])
    const bodies = Object.fromEntries(col.entities.map((e) => [e.id, textOf(e.document.brief.body.es ?? null)]))
    expect(bodies).toEqual({ 'talk/opening': [], 'acme/talk/opening': ['Primer párrafo.', 'Segundo párrafo.'] })
  })
})

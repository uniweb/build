/**
 * ⭐ WHAT A SITE'S OWNER DOES WITH THEIR RECORDS IN THE APP, A PROJECT'S FILES TAKE, AND A PUSH KEEPS.
 *
 * A record's place and its name are its entry's in the site's folder, and its owner changes both there:
 * another identifier, another sub-folder, a second one. Each case here is a push, the owner's act, a pull
 * and a push again, and the last push has to say what the app holds.
 *
 * ⛔ Until 2026-12-28 a pull took a new record's name and never a changed one, and the next push put the
 * old address back; and a record in two sub-folders lost one, or was written twice in `folder.yml`, which
 * stops a build (measured on a local backend).
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { collectFolderItemUuids, collectHeldEntries, emitSyncPackages, readZip, recordsToProject, toDataSchemaDeclaration } from '../src/uwx/index.js'
import { computeHash } from '../src/i18n/hash.js'
import { computeSourceHash } from '../src/i18n/freeform-manifest.js'
import { markdownToProseMirror } from '@uniweb/content-reader'

const ORIGIN = 'http://backend.test'
const SPEAKER = { name: 'speaker', fields: { name: { type: 'string' } } }
const TALK = { name: 'talk', fields: { title: { type: 'string' }, speaker: { type: 'ref', ref: '@/speaker' }, body: { type: 'json', format: 'richtext' } } }
const DECLARED = {
  '@acme/speaker': toDataSchemaDeclaration(SPEAKER, { name: '@acme/speaker' }),
  '@acme/talk': toDataSchemaDeclaration(TALK, { name: '@acme/talk', resolveRef: (r) => r.replace('@/', '@acme/') }),
}

let ROOT
let SITE
let saved
const w = (rel, body) => {
  const p = join(SITE, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
}
const text = (rel) => readFileSync(join(SITE, rel), 'utf8')
const talks = () => readdirSync(join(SITE, 'records/talk')).sort()
const talk = (uuid, title, rest = '') => `---\n$uuid: ${uuid}\ntitle: ${title}\n${rest}---\n\nThe body.\n`

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'uwx-renamed-'))
  SITE = join(ROOT, 'site')
  const foundation = join(ROOT, 'foundation')
  mkdirSync(join(foundation, 'dist/meta'), { recursive: true })
  writeFileSync(join(foundation, 'package.json'), JSON.stringify({ name: '@acme/base', version: '1.0.0' }))
  writeFileSync(join(foundation, 'dist/meta/schema.json'), JSON.stringify({ dataSchemas: { '@/speaker': SPEAKER, '@/talk': TALK } }))
  w('site.yml', 'name: T\nfoundation: "@acme/base"\nlanguages: [en, es]\n')
  w('package.json', { name: 's', dependencies: { '@acme/base': 'file:../foundation' } })
  w('pages/home/page.yml', 'title: Home\n')
  w('records/speaker/ada.yml', '$uuid: ADA\nname: Ada\n')
  w('records/talk/opening.md', talk('OPENING', 'Opening', 'speaker: ada\n'))
  w('records/talk/closing.md', talk('CLOSING', 'Closing'))
  w('sync.json', { version: 1, backends: { [ORIGIN]: { records: { ADA: 'ADA', OPENING: 'OPENING', CLOSING: 'CLOSING' } } } })
  saved = [console.log, console.warn]
  console.log = console.warn = () => {}
})
afterEach(() => {
  ;[console.log, console.warn] = saved
  rmSync(ROOT, { recursive: true, force: true })
})

// What a push states, whole, and what the backend then holds: the folder, each entry with an identity.
let minted
const push = async (opts = {}) => {
  const pkg = await emitSyncPackages(SITE, { backend: ORIGIN, sendAll: true, ...opts })
  expect(pkg.refusals).toEqual([])
  const docs = [...readZip(pkg.records.buffer)].filter(([n]) => n.startsWith('entities/')).map(([, buf]) => JSON.parse(buf.toString('utf8')))
  const folder = docs.find((d) => d.$schema === '@uniweb/folder')
  return { folder, records: docs.filter((d) => d !== folder), pkg }
}
const store = ({ folder, records }) => {
  minted = 0
  const stamp = (items) => items.forEach((i) => { i.$uuid ??= `E${++minted}`; if (i.$children) stamp(i.$children) })
  stamp(folder.contents)
  return { folder, records }
}
const pull = ({ folder, records }) =>
  recordsToProject({
    folderDoc: folder,
    recordDocs: structuredClone(records),
    siteRoot: SITE,
    opts: { resolveDeclaration: (n) => DECLARED[n] ?? null, backend: ORIGIN, scope: '@acme' },
  })
// The placements the last sync banked: which entry of the folder the files hold each record by.
const bank = (folders) => {
  const file = JSON.parse(text('sync.json'))
  file.backends[ORIGIN].folders = folders
  w('sync.json', file)
}
const entry = ({ folder }, record) => {
  const find = (items) => items.flatMap((i) => (i.entry?.entity === record ? [i] : i.$children ? find(i.$children) : []))
  return find(folder.contents)[0]
}
// The folder as it reads: each record's path in it, in order.
const places = ({ folder }) => {
  const walk = (items, at) => items.flatMap((i) => (i.kind === 'branch' ? walk(i.$children, `${at}${i.name}/`) : [`${at}${i.name}`]))
  return walk(folder.contents, '')
}

describe('a record given another identifier in the app', () => {
  it('⭐ takes it in the files, and the next push sends what the app holds', async () => {
    const held = store(await push())
    entry(held, 'OPENING').name = 'grand-opening'
    const report = pull(held)
    expect(talks()).toEqual(['closing.md', 'grand-opening.md'])
    expect(text('records/talk/grand-opening.md')).toBe(talk('OPENING', 'Opening', 'speaker: ada\n'))
    expect(report.renamed).toEqual([{ from: join(SITE, 'records/talk/opening.md'), to: join(SITE, 'records/talk/grand-opening.md') }])
    expect(report.updated).toEqual([join(SITE, 'records/talk/grand-opening.md')])
    expect(report.warnings).toEqual([])
    const again = await push()
    expect(places(again).sort()).toEqual(places(held).sort())
    expect(entry(again, 'OPENING').name).toBe('grand-opening')
  })

  it('CONTROL — with none changed, a pull touches no file', async () => {
    const report = pull(store(await push()))
    expect(talks()).toEqual(['closing.md', 'opening.md'])
    expect([report.renamed, report.updated, report.placed]).toEqual([[], [], []])
  })

  it('keeps what its file holds of its own, its format and the folder it is in', async () => {
    rmSync(join(SITE, 'records/talk/opening.md'))
    w('records/talk/opening.yml', '# Kept by hand.\n$uuid: OPENING\ntitle: Opening\n')
    const held = store(await push())
    entry(held, 'OPENING').name = 'grand-opening'
    pull(held)
    expect(text('records/talk/grand-opening.yml')).toBe('# Kept by hand.\n$uuid: OPENING\ntitle: Opening\n')
  })

  it('⭐ is referred to by it in every other record, so the reference still names one', async () => {
    const held = store(await push())
    entry(held, 'ADA').name = 'ada-lovelace'
    pull(held)
    expect(text('records/talk/opening.md')).toContain('speaker: ada-lovelace')
    expect(existsSync(join(SITE, 'records/speaker/ada-lovelace.yml'))).toBe(true)
    const sent = (await push()).records.find((d) => d.$uuid === 'OPENING')
    expect(JSON.stringify(sent)).toContain('"speaker":"ADA"')
  })

  it('is placed by it in `folder.yml`', async () => {
    w('records/folder.yml', '- folder: spring\n  records:\n    - talk/opening.md\n')
    const held = store(await push())
    entry(held, 'OPENING').name = 'grand-opening'
    pull(held)
    expect(yaml.load(text('records/folder.yml'))).toEqual([{ folder: 'spring', records: ['talk/grand-opening.md'] }])
    expect(places(await push()).sort()).toEqual(['ada', 'closing', 'spring/grand-opening'])
  })

  it('two that trade names, and one whose name changes only in case', async () => {
    const held = store(await push())
    entry(held, 'OPENING').name = 'closing'
    entry(held, 'CLOSING').name = 'opening'
    entry(held, 'ADA').name = 'Ada'
    const report = pull(held)
    expect(report.warnings).toEqual([])
    expect(text('records/talk/closing.md')).toContain('title: Opening')
    expect(text('records/talk/opening.md')).toContain('title: Closing')
    expect(readdirSync(join(SITE, 'records/speaker'))).toEqual(['Ada.yml'])
    expect(places(await push()).sort()).toEqual(places(held).sort())
  })

  it('⛔ takes no name another file here has, whatever its format, nor one no file can have — and says so', async () => {
    const held = store(await push())
    w('records/talk/mine.yml', 'title: Not pushed yet\n')
    entry(held, 'OPENING').name = 'mine'
    entry(held, 'CLOSING').name = 'the/end'
    const report = pull(held)
    expect(talks()).toEqual(['closing.md', 'mine.yml', 'opening.md'])
    expect(text('records/talk/mine.yml')).toBe('title: Not pushed yet\n')
    expect(report.renamed).toEqual([])
    expect(report.warnings).toHaveLength(2)
    expect(report.warnings.join('\n')).toMatch(/opening\.md: the app calls this record "mine", the name of records\/talk\/mine\.yml/)
    expect(report.warnings.join('\n')).toMatch(/closing\.md: the app calls this record "the\/end", which no file can be called/)
  })

  it('⛔ and a new record with such a name is not taken, rather than written where no build reads it', async () => {
    const held = store(await push())
    held.records.push({ $uuid: 'NEW', $schema: '@acme/speaker', brief: { name: { en: 'New' } } })
    held.folder.contents.push({ kind: 'ref', name: '../elsewhere', entry: { schema: '@acme/speaker', entity: 'NEW' }, $uuid: 'E9' })
    const report = pull(held)
    expect(report.skipped).toEqual([expect.objectContaining({ uuid: 'NEW', slug: '../elsewhere' })])
    expect(existsSync(join(SITE, 'records/elsewhere.yml'))).toBe(false)
  })

  it('⛔ nor is one written over another record’s file, for two the app gave one name', async () => {
    const held = store(await push())
    for (const [uuid, title] of [['ONE', 'First'], ['TWO', 'Second']]) {
      held.records.push({ $uuid: uuid, $schema: '@acme/speaker', brief: { name: { en: title } } })
      held.folder.contents.push({ kind: 'ref', name: 'grace', entry: { schema: '@acme/speaker', entity: uuid }, $uuid: `E-${uuid}` })
    }
    const report = pull(held)
    expect(yaml.load(text('records/speaker/grace.yml'))).toEqual({ $uuid: 'ONE', name: 'First' })
    expect(report.skipped).toEqual([{ uuid: 'TWO', slug: 'grace', reason: expect.stringMatching(/^records\/speaker\/grace\.yml is another record of that name/) }])
  })

  it('CONTROL — a file that lost its `$uuid` line is still the record’s, and gets it back', async () => {
    const held = store(await push())
    w('records/speaker/ada.yml', 'name: Ada\n')
    expect(pull(held).skipped).toEqual([])
    expect(yaml.load(text('records/speaker/ada.yml'))).toEqual({ $uuid: 'ADA', name: 'Ada' })
  })

  it('a link takes it too', async () => {
    w('records/uniweb/link/press.yml', '$uuid: PRESS\nurl: https://example.com/press\n')
    w('sync.json', { version: 1, backends: { [ORIGIN]: { records: { ADA: 'ADA', OPENING: 'OPENING', CLOSING: 'CLOSING', PRESS: 'PRESS' } } } })
    const held = store(await push())
    held.folder.contents.find((i) => i.kind === 'link').name = 'press-kit'
    const report = pull(held)
    expect(readdirSync(join(SITE, 'records/uniweb/link'))).toEqual(['press-kit.yml'])
    expect(report.updated).toEqual([join(SITE, 'records/uniweb/link/press-kit.yml')])
    expect(places(await push())).toContain('press-kit')
  })
})

describe('its translations follow it', () => {
  const BODY = 'Primer párrafo.\n\nSegundo párrafo.\n'
  it('⭐ a text translated in a file of its own, with the source it was made from', async () => {
    const source = { hash: computeSourceHash(markdownToProseMirror('The body.')), recorded: '2026-01-02' }
    w('locales/freeform/es/records/talk/opening.md', BODY)
    w('locales/freeform/es/.manifest.json', { 'pages/home/hero.md': { hash: 'aaaaaaaa', recorded: '2026-01-01' }, 'records/talk/opening.md': source })
    const held = store(await push())
    entry(held, 'OPENING').name = 'grand-opening'
    pull(held)
    expect(readdirSync(join(SITE, 'locales/freeform/es/records/talk'))).toEqual(['grand-opening.md'])
    expect(text('locales/freeform/es/records/talk/grand-opening.md')).toBe(BODY)
    expect(JSON.parse(text('locales/freeform/es/.manifest.json'))).toEqual({
      'pages/home/hero.md': { hash: 'aaaaaaaa', recorded: '2026-01-01' },
      'records/talk/grand-opening.md': source,
    })
    const sent = (await push()).records.find((d) => d.$uuid === 'OPENING')
    expect(JSON.stringify(sent)).toContain('Segundo párrafo.')
  })

  it('⭐ a string translated otherwise in that record than in another', async () => {
    w('records/talk/closing.md', talk('CLOSING', 'Opening')) // the same words, translated in two ways
    const hash = '1e8b6d5a'
    const first = await push()
    w('locales/records/es.json', { [computeHash('Opening')]: { default: 'Apertura', overrides: { 'talk/opening': 'Inauguración' } }, [hash]: 'Otra' })
    const held = store(await push())
    expect(JSON.stringify(held.records)).toContain('Inauguración') // CONTROL — the override is read
    expect(JSON.stringify(first.records)).not.toContain('Inauguración')
    entry(held, 'OPENING').name = 'grand-opening'
    pull(held)
    expect(JSON.parse(text('locales/records/es.json'))).toEqual({
      [computeHash('Opening')]: { default: 'Apertura', overrides: { 'talk/grand-opening': 'Inauguración' } },
      [hash]: 'Otra',
    })
    const titleOf = (records, uuid) => records.find((d) => d.$uuid === uuid).brief.title.es
    const again = await push()
    expect([titleOf(again.records, 'OPENING'), titleOf(again.records, 'CLOSING')]).toEqual(['Inauguración', 'Apertura'])
  })
})

describe('a record the app keeps in several places', () => {
  // In `spring`, where `folder.yml` puts it, and beside it in `summer`; and one at the top and in `summer`.
  const inTwo = async () => {
    w('records/folder.yml', '- folder: spring\n  records:\n    - talk/opening.md\n- folder: summer\n  records:\n    - speaker/ada.yml\n')
    const held = store(await push())
    const summer = held.folder.contents.find((i) => i.name === 'summer')
    summer.$children.unshift({ kind: 'ref', name: 'opening', entry: { schema: '@acme/talk', entity: 'OPENING' }, $uuid: 'TWICE', tags: ['pinned'] })
    return held
  }

  it('⭐ is in one in the files, which build, and a push leaves the other as it is', async () => {
    const held = await inTwo()
    const before = text('records/folder.yml')
    const report = pull(held)
    expect(text('records/folder.yml')).toBe(before)
    expect(report.warnings).toEqual([])
    expect(report.placedAgain).toEqual([{ path: 'talk/opening.md', name: 'opening', at: 'summer' }])

    const opts = { heldEntries: collectHeldEntries(held.folder), folderItemUuids: collectFolderItemUuids(held.folder) }
    const again = await push(opts)
    expect(places(again).sort()).toEqual(['closing', 'spring/opening', 'summer/ada', 'summer/opening'])
    const summer = again.folder.contents.find((i) => i.name === 'summer')
    expect(summer.$children[0]).toEqual({ kind: 'ref', name: 'opening', entry: { schema: '@acme/talk', entity: 'OPENING' }, $uuid: 'TWICE', tags: ['pinned'] })
    // …and each of the two entries keeps its own identity.
    expect(entry(again, 'OPENING').$uuid).toBe(entry(held, 'OPENING').$uuid)
    expect(places(await push()).sort()).toEqual(['closing', 'spring/opening', 'summer/ada']) // CONTROL — without them
  })

  it('one at the top and in a sub-folder is written where the folder gives it first', async () => {
    const held = store(await push())
    held.folder.contents.push({ kind: 'branch', name: 'summer', $uuid: 'S', $children: [{ kind: 'ref', name: 'closing', entry: { schema: '@acme/talk', entity: 'CLOSING' }, $uuid: 'TWICE' }] })
    pull(held)
    expect(yaml.load(text('records/folder.yml'))).toEqual([{ folder: 'summer', records: [] }])
    const again = await push({ heldEntries: collectHeldEntries(held.folder) })
    expect(places(again).sort()).toEqual(['ada', 'closing', 'opening', 'summer/closing'])
  })

  it('⭐ stays where the files have it, under that name, wherever the app shows it first', async () => {
    const held = await inTwo()
    const [spring, summer] = ['spring', 'summer'].map((name) => held.folder.contents.find((i) => i.name === name))
    summer.$children[0].name = 'second-name'
    held.folder.contents = [summer, spring, ...held.folder.contents.filter((i) => i !== spring && i !== summer)]
    bank({ '@OPENING': spring.$children[0].$uuid })
    const report = pull(held)
    expect(talks()).toEqual(['closing.md', 'opening.md'])
    expect(report.placedAgain).toEqual([{ path: 'talk/opening.md', name: 'second-name', at: 'summer' }])
    expect(yaml.load(text('records/folder.yml')).find((f) => f.folder === 'spring').records).toEqual(['talk/opening.md'])
    // CONTROL — in a copy that never had it, where the app shows it first, by whose name a service answers it.
    bank({})
    expect(pull(held).renamed.map(({ to }) => to)).toEqual([join(SITE, 'records/talk/second-name.md')])
  })

  it('and once the app takes it out of there, goes where it still is', async () => {
    const held = await inTwo()
    const spring = held.folder.contents.find((i) => i.name === 'spring')
    bank({ '@OPENING': spring.$children.shift().$uuid })
    expect(pull(held).placedAgain).toEqual([])
    expect(yaml.load(text('records/folder.yml'))).toEqual([{ folder: 'spring', records: [] }, { folder: 'summer', records: ['talk/opening.md', 'speaker/ada.yml'].map((r) => (r === 'talk/opening.md' ? { path: r, tags: ['pinned'] } : r)) }])
  })

  it('the other goes with what the files take out: its record, or its sub-folder', async () => {
    const held = await inTwo()
    const heldEntries = collectHeldEntries(held.folder)
    pull(held)
    w('records/folder.yml', '- folder: spring\n  records:\n    - talk/opening.md\n')
    expect(places(await push({ heldEntries })).sort()).toEqual(['ada', 'closing', 'spring/opening'])
    w('records/folder.yml', '- folder: summer\n  records:\n    - talk/opening.md\n')
    expect(places(await push({ heldEntries })).sort()).toEqual(['ada', 'closing', 'summer/opening']) // never twice in one
    rmSync(join(SITE, 'records/talk/opening.md'))
    w('records/folder.yml', '- folder: summer\n  records:\n    - speaker/ada.yml\n')
    expect(places(await push({ heldEntries })).sort()).toEqual(['closing', 'summer/ada'])
  })
})

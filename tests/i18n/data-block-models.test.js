/**
 * ⭐ A TAGGED DATA BLOCK IS TRANSLATED BY WHAT ITS SECTION TYPE DECLARES IT IS. A key whose shape a
 * `meta.js` declares — an inline field map or a data schema ref — translates the fields its model
 * marks `localized` and no others; a key with no shape keeps the heuristic. One rule for extraction,
 * the build's merge, the push and the pull (`data-models.js`, `data-strings.js::visitDataBlockStrings`).
 *
 * The case that raised it (2026-10-02): a sponsor block's `style: display-black` — a name the
 * component maps to classes — was offered for translation in 23 languages, because the heuristic
 * does not know a field called `style`, and a translated one fell back to the default look.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { dataBlockModels } from '../../src/i18n/data-models.js'
import { visitDataBlockStrings } from '../../src/i18n/data-strings.js'
import { extractTranslatableContent, dataBlocks, blockModels } from '../../src/i18n/extract.js'
import { mergeTranslations, resolveDocForLocale } from '../../src/i18n/merge.js'
import { unwrapLocalizedContent } from '../../src/uwx/locale-sync.js'
import { computeHash } from '../../src/i18n/hash.js'

let ROOT, SITE
const w = (rel, body) => {
  const p = join(ROOT, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body))
}

// A site on a local foundation whose section types declare their data keys every way there is.
beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'uw-data-block-models-'))
  SITE = join(ROOT, 'site')
  w('site/site.yml', 'name: T\nfoundation: fnd\n')
  w('site/package.json', { name: 'site', dependencies: { fnd: 'file:../fdn' } })
  // `main` says where the source is: the flat layout, as a scaffold writes it.
  w('fdn/package.json', { name: 'fnd', type: 'module', main: './_entry.generated.js' })
  w('fdn/main.js', `export default {
  name: '@acme/fnd',
  data: { promo: { headline: 'string', tone: { type: 'string', enum: ['calm', 'loud'] } } },
}\n`)
  const section = (name, meta) => {
    w(`fdn/sections/${name}/meta.js`, `export default ${meta}\n`)
    w(`fdn/sections/${name}/index.jsx`, `export default function ${name}() { return null }\n`)
  }
  // An inline field map: \`style\` is an enum, and \`status\` is text the heuristic would skip by name.
  section('LogoCloud', `{ title: 'Logos', data: { logos: { name: 'string', style: { type: 'string', enum: ['display-black', 'serif-italic'] }, status: 'string' } } }`)
  // A data schema ref.
  section('Team', `{ title: 'Team', data: { team: '@/member' } }`)
  w('fdn/schemas/member.yml', 'name: member\nfields:\n  name: { type: string }\n  role: { type: string, enum: [lead, member] }\n')
  // Keys with no shape — and one the foundation shapes, declared here without one.
  section('Plain', `{ title: 'Plain', data: { things: {}, promo: {} } }`)
  // A list schema's key: the block is the list itself, a form's controls.
  section('Ask', `{ title: 'Ask', data: { form: '@std/form' } }`)
  // A page with words of its own, and an inset with others under the same key.
  section('Article', `{ title: 'Article', data: { labels: { previous: 'string' } } }`)
  section('Finder', `{ title: 'Finder', inset: true, data: { labels: { placeholder: 'string', results: 'string' } } }`)
})
afterEach(() => rmSync(ROOT, { recursive: true, force: true }))

const LOGOS = [
  { name: 'TECHCORP', style: 'display-black', status: 'Founding partner' },
  { name: 'CivicTrust', style: 'serif-italic', status: 'New partner' },
]
const localized = (model) => Object.entries(model.sections.brief.fields).filter(([, f]) => f.localized).map(([n]) => n)

describe('dataBlockModels — the model of each declared key', () => {
  it('an inline field map: its text fields, never its enum', async () => {
    const model = (await dataBlockModels(SITE))('LogoCloud', 'logos')
    expect(localized(model)).toEqual(['name', 'status'])
  })

  it('a data schema ref, resolved as a query\'s records resolve theirs', async () => {
    const model = (await dataBlockModels(SITE))('Team', 'team')
    expect(localized(model)).toEqual(['name'])
  })

  it('the foundation\'s own keys reach every section — unless the section type declares the key itself', async () => {
    const models = await dataBlockModels(SITE)
    expect(localized(models('LogoCloud', 'promo'))).toEqual(['headline'])
    expect(models('Plain', 'promo')).toBeNull()
  })

  it('no shape, no model: an untyped key, an undeclared one, a type the foundation does not have', async () => {
    const models = await dataBlockModels(SITE)
    expect(models('Plain', 'things')).toBeNull()
    expect(models('LogoCloud', 'nothing')).toBeNull()
    expect(models('Extension', 'logos')).toBeNull()
  })

  it('CONTROL — a site with no foundation to ask keeps the heuristic everywhere', async () => {
    w('site/site.yml', 'name: T\n')
    expect((await dataBlockModels(SITE))('LogoCloud', 'logos')).toBeNull()
  })
})

describe('visitDataBlockStrings', () => {
  it('walks what the model marks text; with no model, the heuristic — which offers the enum', async () => {
    const model = (await dataBlockModels(SITE))('LogoCloud', 'logos')
    const seen = (m) => {
      const out = []
      visitDataBlockStrings(structuredClone(LOGOS), (value, path) => void out.push(`${path}=${value}`), m)
      return out
    }
    expect(seen(model)).toEqual(['[0].name=TECHCORP', '[0].status=Founding partner', '[1].name=CivicTrust', '[1].status=New partner'])
    expect(seen(null)).toEqual(['[0].name=TECHCORP', '[0].style=display-black', '[1].name=CivicTrust', '[1].style=serif-italic'])
  })
})

describe('the four walks agree', () => {
  const sectionDoc = () => markdownToProseMirror('# Our partners\n\n```yaml:logos\n' +
    LOGOS.map((l) => `- name: ${l.name}\n  style: ${l.style}\n  status: ${l.status}\n`).join('') + '```\n')
  const site = () => ({ config: { defaultLanguage: 'en' }, pages: [{ route: '/', sections: [{ id: 'logos', type: 'LogoCloud', content: sectionDoc() }] }] })
  const blockOf = (doc) => doc.content.find((n) => n.type === 'dataBlock').attrs.data

  it('extraction offers the names and the statuses, never a style', async () => {
    const units = Object.values(extractTranslatableContent(site(), { dataModel: await dataBlockModels(SITE) }).units).map((u) => u.source)
    expect(units).toEqual(expect.arrayContaining(['TECHCORP', 'Founding partner', 'New partner']))
    expect(units).not.toContain('display-black')
    // CONTROL — without the declaration, the heuristic offers the style and misses the status.
    const heuristic = Object.values(extractTranslatableContent(site()).units).map((u) => u.source)
    expect(heuristic).toContain('display-black')
    expect(heuristic).not.toContain('Founding partner')
  })

  it('the build never applies a translation to a style, even one the locale file holds', async () => {
    const table = { [computeHash('display-black')]: 'noir', [computeHash('Founding partner')]: 'Partenaire fondateur' }
    const block = blockOf(mergeTranslations(site(), table, { dataModel: await dataBlockModels(SITE) }).pages[0].sections[0].content)
    expect(block[0]).toEqual({ name: 'TECHCORP', style: 'display-black', status: 'Partenaire fondateur' })
  })

  it('a push translates the block as the build does, and a pull reads it back — the declared `status` too', async () => {
    const models = await dataBlockModels(SITE)
    const modelFor = (tag) => models('LogoCloud', tag)
    const table = { [computeHash('Founding partner')]: 'Partenaire fondateur', [computeHash('display-black')]: 'noir' }
    const source = sectionDoc()
    const fr = resolveDocForLocale(source, table, { page: '/', section: 'logos' }, modelFor)
    expect(blockOf(fr)[0]).toEqual({ name: 'TECHCORP', style: 'display-black', status: 'Partenaire fondateur' })

    const pulled = []
    const collector = { addStructuralMap: (locale, map) => pulled.push([locale, map]), noteFreeform: (locale) => pulled.push([locale, 'FREE-FORM']) }
    unwrapLocalizedContent({ en: source, fr }, 'en', collector, null, null, null, modelFor)
    expect(pulled).toEqual([['fr', { 'Founding partner': 'Partenaire fondateur' }]])

    // CONTROL — read back by the heuristic, which skips a field called `status`, the faithful
    // translation looks like another shape and is kept as a free-form body.
    const heuristic = []
    unwrapLocalizedContent({ en: source, fr }, 'en', { addStructuralMap: (l, m) => heuristic.push(m), noteFreeform: () => heuristic.push('FREE-FORM') })
    expect(heuristic).toEqual(['FREE-FORM'])
  })
})

// ⭐ A key typed by a list schema holds that list (`rootListSection`, ruled 2026-10-07), so a block
// under it is the list's entries: a form's controls. ⛔ Until 2026-12-06 each control was walked as a
// record of the form, which holds its controls under the section's name, so no label was found.
describe('a list schema\'s block is its entries — a form\'s labels and choices', () => {
  const FORM = '```yaml:form\n' +
    '- name: topic\n  type: string\n  label: What it is about\n  enum:\n' +
    '    - value: invoices\n      label: Invoices and quotes\n    - value: other\n      label: Something else\n' +
    '- name: message\n  type: text\n  label: What happened\n  placeholder: Tell us in a sentence or two\n  required: true\n' +
    '```\n'
  const sectionDoc = () => markdownToProseMirror('# Write to us\n\n' + FORM)
  const site = () => ({ config: { defaultLanguage: 'en' }, pages: [{ route: '/', sections: [{ id: 'ask', type: 'Ask', content: sectionDoc() }] }] })
  const blockOf = (doc) => doc.content.find((n) => n.type === 'dataBlock').attrs.data
  const table = {
    [computeHash('What it is about')]: 'Le sujet',
    [computeHash('Something else')]: 'Autre chose',
    [computeHash('What happened')]: 'Ce qui s’est passé',
    [computeHash('topic')]: 'sujet',
    [computeHash('other')]: 'autre',
  }

  it('the walk visits each control\'s words, never its name, type or values', async () => {
    const model = (await dataBlockModels(SITE))('Ask', 'form')
    const seen = []
    visitDataBlockStrings(blockOf(sectionDoc()), (value, path) => void seen.push(`${path}=${value}`), model)
    expect(seen).toEqual([
      '[0].label=What it is about',
      '[0].enum[0].label=Invoices and quotes',
      '[0].enum[1].label=Something else',
      '[1].label=What happened',
      '[1].placeholder=Tell us in a sentence or two',
    ])
  })

  it('extraction offers them, and the build and a push translate them alike, a pull reading them back', async () => {
    const models = await dataBlockModels(SITE)
    const units = Object.values(extractTranslatableContent(site(), { dataModel: models }).units).map((u) => u.source)
    expect(units).toEqual(expect.arrayContaining(['What it is about', 'Invoices and quotes', 'Something else', 'What happened']))
    expect(units).not.toContain('topic')
    expect(units).not.toContain('other')

    const built = blockOf(mergeTranslations(site(), table, { dataModel: models }).pages[0].sections[0].content)
    expect(built[0]).toMatchObject({ name: 'topic', label: 'Le sujet', enum: [{ value: 'invoices', label: 'Invoices and quotes' }, { value: 'other', label: 'Autre chose' }] })
    expect(built[1]).toMatchObject({ name: 'message', label: 'Ce qui s’est passé' })

    const modelFor = (tag) => models('Ask', tag)
    const source = sectionDoc()
    const fr = resolveDocForLocale(source, table, { page: '/', section: 'ask' }, modelFor)
    expect(blockOf(fr)).toEqual(built)
    const pulled = []
    unwrapLocalizedContent({ en: source, fr }, 'en', { addStructuralMap: (locale, map) => pulled.push([locale, map]), noteFreeform: (locale) => pulled.push([locale, 'FREE-FORM']) }, null, null, null, modelFor)
    expect(pulled).toEqual([['fr', { 'What it is about': 'Le sujet', 'Something else': 'Autre chose', 'What happened': 'Ce qui s’est passé' }]])
  })
})

// ⭐ A container's body is its inset's content (`@uniweb/core/insets`), so a block inside one is what
// the inset declares. ⛔ Until 2026-12-06 it was typed by the section around it: a search box's words
// inside a doc page were read by the page's model of its own words, and none was offered.
describe('a block inside a container inset is the inset\'s', () => {
  const sectionDoc = () => markdownToProseMirror(
    '# Not found\n\n' +
    '````@Finder\n```yaml:labels\nplaceholder: Search the docs\nresults: Results\n```\n````\n\n' +
    '```yaml:labels\nprevious: Previous\n```\n')
  const site = () => ({ config: { defaultLanguage: 'en' }, pages: [{ route: '/', sections: [{ id: 'missing', type: 'Article', content: sectionDoc() }] }] })
  const blocks = (doc) => dataBlocks(doc).map(({ node, inset }) => [inset, node.attrs.data])
  const table = {
    [computeHash('Search the docs')]: 'Rechercher dans la doc',
    [computeHash('Results')]: 'Résultats',
    [computeHash('Previous')]: 'Précédent',
  }

  it('the walk names the inset each block sits in', () => {
    expect(blocks(sectionDoc())).toEqual([
      ['Finder', { placeholder: 'Search the docs', results: 'Results' }],
      [null, { previous: 'Previous' }],
    ])
  })

  it('extraction offers its words by its declaration, the build and a push translate them alike, and a pull reads them back', async () => {
    const models = await dataBlockModels(SITE)
    const units = Object.values(extractTranslatableContent(site(), { dataModel: models }).units).map((u) => u.source)
    expect(units).toEqual(expect.arrayContaining(['Search the docs', 'Results', 'Previous']))
    // CONTROL — typed by the section around it, the inset's block offers nothing.
    const bySection = Object.values(extractTranslatableContent(site(), { dataModel: (type, tag) => models('Article', tag) }).units).map((u) => u.source)
    expect(bySection).not.toContain('Search the docs')

    const built = blocks(mergeTranslations(site(), table, { dataModel: models }).pages[0].sections[0].content)
    expect(built).toEqual([
      ['Finder', { placeholder: 'Rechercher dans la doc', results: 'Résultats' }],
      [null, { previous: 'Précédent' }],
    ])

    const modelFor = blockModels(models, 'Article')
    const source = sectionDoc()
    const fr = resolveDocForLocale(source, table, { page: '/', section: 'missing' }, modelFor)
    expect(blocks(fr)).toEqual(built)
    const pulled = []
    unwrapLocalizedContent({ en: source, fr }, 'en', { addStructuralMap: (locale, map) => pulled.push([locale, map]), noteFreeform: (locale) => pulled.push([locale, 'FREE-FORM']) }, null, null, null, modelFor)
    expect(pulled).toEqual([['fr', { 'Search the docs': 'Rechercher dans la doc', Results: 'Résultats', Previous: 'Précédent' }]])
  })
})

describe('a declared shape the translation step cannot read is said aloud', () => {
  // ⛔ Until 2026-10-16 its blocks fell to the heuristic in silence, and a label named `email` or
  // `time` was never offered for translation.
  const declare = (name, data) => {
    w(`fdn/sections/${name}/meta.js`, `export default { title: '${name}', data: ${data} }\n`)
    w(`fdn/sections/${name}/index.jsx`, `export default function ${name}() { return null }\n`)
  }
  const said = (spy) => spy.mock.calls.map((call) => call.join(' ')).filter((m) => m.includes('the translation step cannot read'))

  it('⭐ a key declared `{ type, values }` — read as a block with fields named `type` and `values`', async () => {
    declare('Contact', "{ labels: { type: 'object', values: { type: 'string' } } }")
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const models = await dataBlockModels(SITE)
    expect(models('Contact', 'labels')).toBeNull()
    expect(said(spy)).toHaveLength(1)
    expect(said(spy)[0]).toMatch(/the Contact section type declares data key "labels"/)
    expect(said(spy)[0]).toMatch(/declares two fields, named "type" and "values"/)
    spy.mockRestore()
  })

  // `values:`, an open map, was retired 2026-11-09: a block that declares one has no model, and
  // the warning carries the refusal, which names what to write instead.
  it('an open map is said aloud with its refusal', async () => {
    declare('Hours', "{ office: { labels: { type: 'object', values: 'string' }, note: 'string' } }")
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const models = await dataBlockModels(SITE)
    expect(models('Hours', 'office')).toBeNull()
    expect(said(spy)).toHaveLength(1)
    expect(said(spy)[0]).toMatch(/declares 'values', which a data schema does not take/)
    spy.mockRestore()
  })

  it('a group of fields is read, each key a field of its own', async () => {
    declare('Hours', "{ office: { labels: { type: 'object', fields: { open: 'string', closed: 'string' } }, note: 'string' } }")
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const models = await dataBlockModels(SITE)
    const model = models('Hours', 'office')
    expect(model).not.toBeNull()
    const labels = Object.values(model.sections).map((s) => s.fields?.labels).find(Boolean)
    expect(labels).toMatchObject({ type: 'section', fields: { open: { localized: true }, closed: { localized: true } } })
    expect(said(spy)).toEqual([])
    spy.mockRestore()
  })

  it('once, however many steps read the declarations', async () => {
    declare('Contact', "{ labels: { type: 'object', values: { type: 'string' } } }")
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await dataBlockModels(SITE)
    await dataBlockModels(SITE)
    expect(said(spy)).toHaveLength(1)
    spy.mockRestore()
  })

  it('a declaration that is no shape at all — a list of field names — is said too', async () => {
    // (A retired `'@x/y/*'` ref never gets here: the foundation's own build refuses it.)
    declare('Roster', "{ labels: ['email', 'time'] }")
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const models = await dataBlockModels(SITE)
    expect(models('Roster', 'labels')).toBeNull()
    expect(said(spy)).toHaveLength(1)
    expect(said(spy)[0]).toMatch(/the Roster section type declares data key "labels".*is not a schema/)
    spy.mockRestore()
  })

  it('`{ type, fields }` is the whole-schema form, read as its fields — its own problem is said, with no hint about `type`', async () => {
    declare('Card', "{ card: { type: 'object', fields: { email: 'string', when: 'bogus' } } }")
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await dataBlockModels(SITE)
    expect(said(spy)).toHaveLength(1)
    expect(said(spy)[0]).not.toMatch(/two fields/)
    spy.mockRestore()
  })

  it('a shape it reads, or a key with none, says nothing', async () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await dataBlockModels(SITE)
    expect(said(spy)).toEqual([])
    spy.mockRestore()
  })
})

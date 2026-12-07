/**
 * A section with a free-form translation shows none of its strings in that language, so they are
 * neither missing there nor translated: the status, the list of what is missing and the audit leave
 * them out, and a translation kept for one is not stale.
 *
 * ⛔ Until 2026-12-07 each was missing. A site whose diagram section is translated whole read
 * "52 strings missing" where 50 were, and `uniweb i18n status --missing --json` listed the other
 * two for a translator, though no page shows them.
 *
 * And a clean keeps the file as written: ⛔ until the same day it rewrote it through an object,
 * which puts every key of digits alone first.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  auditLocale,
  cleanLocale,
  extractTranslatableContent,
  freeformSourceIndex,
  getTranslationStatus
} from '../../src/i18n/index.js'
import { inPlacesReplaced } from '../../src/i18n/freeform.js'
import { placeKey } from '../../src/i18n/extract.js'

const doc = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
const section = (stableId, text, subsections = []) => ({ id: stableId, stableId, content: doc(text), subsections })

// A page with an id, a section nested in another, the 404 page and a layout area: every place
// the renderer reads a free-form translation for.
const siteContent = () => ({
  config: { name: 'T' },
  pages: [
    {
      route: '/about',
      id: 'ae274cc8',
      title: 'About',
      sections: [{ ...section('story', 'Our story'), subsections: [section('detail', 'The detail')] }, section('intro', 'Welcome')],
    },
  ],
  notFound: { route: '/404', title: 'Not found', sections: [section('lost', 'Lost')] },
  layouts: { default: { header: { sections: [section('brand', 'Brand')] } } },
})

describe('the places a free-form translation replaces', () => {
  test('each path the renderer reads names the place its section’s strings are recorded at', () => {
    const { places } = freeformSourceIndex(siteContent())
    expect(places['pages/about/story.md']).toBe('/about:story')
    expect(places['page-ids/ae274cc8/story.md']).toBe('/about:story')
    expect(places['pages/about/detail.md']).toBe('/about:detail')

    // ⭐ The invariant: every place extract records a section's string at is one a free-form
    // translation can name, the 404 page's and a layout area's included.
    const named = new Set(Object.values(places))
    const recorded = Object.values(extractTranslatableContent(siteContent()).units)
      .flatMap((unit) => unit.contexts)
      .filter((context) => context.section !== '_meta')
      .map(placeKey)
    expect(recorded.length).toBeGreaterThan(4)
    for (const place of recorded) expect(named).toContain(place)
  })

  test('a string is replaced only when every place it is shown in is', () => {
    const replaced = new Set(['/about:story'])
    expect(inPlacesReplaced({ contexts: [{ page: '/about', section: 'story' }] }, replaced)).toBe(true)
    expect(inPlacesReplaced({ contexts: [{ page: '/about', section: 'story' }, { page: '/about', section: 'intro' }] }, replaced)).toBe(false)
    // CONTROL — nothing replaced, or a unit with no places
    expect(inPlacesReplaced({ contexts: [{ page: '/about', section: 'story' }] }, new Set())).toBe(false)
    expect(inPlacesReplaced({ contexts: [] }, replaced)).toBe(false)
  })
})

describe('counting what a language shows', () => {
  let root
  const w = (rel, body) => {
    const p = join(root, rel)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body, null, 2))
  }
  const at = (...sections) => sections.map((s) => ({ page: '/about', section: s }))

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'freeform-replaced-'))
    w('locales/manifest.json', {
      version: '1.0',
      units: {
        aaaaaaaa: { source: 'Our story', field: 'p', contexts: at('story') },
        bbbbbbbb: { source: 'Welcome', field: 'p', contexts: at('story', 'intro') },
        cccccccc: { source: 'Hello', field: 'p', contexts: at('intro') },
      },
    })
    // A translation kept for the replaced string, and one for a string no longer in the site.
    w('locales/es.json', { aaaaaaaa: 'Nuestra historia', zzzzzzzz: 'Ya no' })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  test('⭐ the status leaves out what only a replaced section shows', async () => {
    const replaced = { es: new Set(['/about:story']) }
    const { locales } = await getTranslationStatus(root, { locales: ['es'], replaced })
    expect(locales.es).toMatchObject({ translated: 0, missing: 2, replaced: 1, total: 2, coverage: 0 })

    // CONTROL — without the places, all three count, as before
    const before = await getTranslationStatus(root, { locales: ['es'] })
    expect(before.locales.es).toMatchObject({ translated: 1, missing: 2 })
    expect(before.locales.es.replaced).toBeUndefined()
  })

  test('⭐ the audit lists it apart, and its kept translation is not stale', async () => {
    const result = await auditLocale(join(root, 'locales'), 'es', { replaced: new Set(['/about:story']) })
    expect(result.missing.map((m) => m.hash).sort()).toEqual(['bbbbbbbb', 'cccccccc'])
    expect(result.valid).toEqual([])
    expect(result.replaced).toEqual(['aaaaaaaa'])
    expect(result.total).toBe(2)
    // ⛔ What `--clean` deletes: only the entry for a string the site no longer has.
    expect(result.stale.map((s) => s.hash)).toEqual(['zzzzzzzz'])
  })

  test('a clean keeps the file as written, less what it removes', async () => {
    const text = '{\n  "0a1b2c3d": "A",\n  "12345678": "B",\n  "9f8e7d6c": "C",\n  "deadbeef": "D"\n}\n'
    w('locales/es.json', text)
    expect(await cleanLocale(join(root, 'locales'), 'es', ['9f8e7d6c'])).toBe(1)
    expect(readFileSync(join(root, 'locales/es.json'), 'utf8')).toBe('{\n  "0a1b2c3d": "A",\n  "12345678": "B",\n  "deadbeef": "D"\n}\n')
  })
})

import {
  diffSiteUnits, describeSiteDiff, computeUnitHashes, collectSiteUnits,
  collectUnitUuids, stampUnitUuids, walkSiteUnits, siteItemsByKey,
} from '../src/uwx/site-diff.js'

// File-level attribution behind the entity-grained staleness gate.
//
// Two properties are load-bearing and each has a bug behind it:
//  1. The unit is the FILE, not the page. Content is split one section per file, so
//     two people editing different sections of the SAME page have not conflicted.
//     Page granularity called that a conflict, and a false conflict leaves only
//     destructive moves — it pushes people toward --force.
//  2. Each side is judged against a base in its OWN representation. The backend's
//     copy of a unit is not byte-equal to ours, so a single shared base makes
//     untouched units look changed.

const section = (id, body) => ({
  type: 'Section', stable_id: id,
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] },
})
const page = (id, slug, sections, extra = {}) => ({
  mode: 'regular', stable_id: id, slug: { en: slug }, title: { en: slug }, page_sections: sections, ...extra,
})
const doc = (...pages) => ({ $model: '@uniweb/site-content', pages })
// The same document as the backend stores it: fields we never emit, its own uuids.
const asRemote = (d) => JSON.parse(JSON.stringify(d, (k, v) =>
  (v && typeof v === 'object' && v.stable_id && v.type === 'Section')
    ? { ...v, params: { align: 'center' }, theme_override: null, $uuid: `u-${v.stable_id}` }
    : v))

describe('collectSiteUnits — the unit is the file', () => {
  it('yields one unit per projected file: page.yml plus each section', () => {
    const d = doc(page('h', 'home', [section('hero', 'A'), section('cta', 'B')]))
    expect([...collectSiteUnits(d).keys()].sort()).toEqual([
      'pages/home/cta.md', 'pages/home/hero.md', 'pages/home/page.yml',
    ])
  })

  it('walks nested sections and child pages, and names layout sections', () => {
    const d = {
      $model: '@uniweb/site-content',
      pages: [page('h', 'home', [{ ...section('grid', 'G'), $children: [section('card-a', 'A')] }], {
        $children: [page('c', 'child', [section('body', 'X')])],
      })],
      layout_sections: [section('header', 'H')],
    }
    const keys = [...collectSiteUnits(d).keys()].sort()
    expect(keys).toContain('pages/home/card-a.md')     // nested child, flat in the page dir
    expect(keys).toContain('pages/home/child/body.md') // child page's section
    expect(keys).toContain('pages/home/child/page.yml')
    expect(keys).toContain('layout/header.md')
  })

  it('uses folder.yml for a folder page and [param] for a dynamic one', () => {
    const d = {
      $model: '@uniweb/site-content',
      pages: [
        { mode: 'atomic-parent', stable_id: 'f', slug: { en: 'blog' } },
        page('d', 'entry', [section('article', 'X')], { is_dynamic: true, param_name: 'slug' }),
      ],
    }
    const keys = [...collectSiteUnits(d).keys()]
    expect(keys).toContain('pages/blog/folder.yml')
    expect(keys).toContain('pages/[slug]/article.md')
  })

  it('keeps units disjoint — a section edit does not also mark its page changed', () => {
    const before = doc(page('h', 'home', [section('hero', 'A')]))
    const after = doc(page('h', 'home', [section('hero', 'CHANGED')]))
    const b = computeUnitHashes(before), a = computeUnitHashes(after)
    expect(a['pages/home/hero.md']).not.toBe(b['pages/home/hero.md'])
    expect(a['pages/home/page.yml']).toBe(b['pages/home/page.yml'])
  })
})

describe('diffSiteUnits — different sections of one page are not a conflict', () => {
  it('attributes per section when both sides edited the SAME page', () => {
    // The case that motivated this. Page granularity reported `home` as
    // changed-on-both-sides; there is no conflict here at all.
    const base = doc(page('h', 'home', [section('hero', 'H0'), section('cta', 'C0')]))
    const local = doc(page('h', 'home', [section('hero', 'H-mine'), section('cta', 'C0')]))
    const remote = asRemote(doc(page('h', 'home', [section('hero', 'H0'), section('cta', 'C-theirs')])))

    const d = diffSiteUnits(local, remote, {
      local: computeUnitHashes(base), remote: computeUnitHashes(asRemote(base)),
    })
    expect(d.changedLocally).toEqual(['pages/home/hero.md'])
    expect(d.changedUpstream).toEqual(['pages/home/cta.md'])
    expect(d.changedBoth).toEqual([])
    expect(describeSiteDiff(d)).toContain('No unit was changed on both sides — pulling should merge cleanly.')
  })

  it('still reports a genuine conflict when both edited the SAME section', () => {
    const base = doc(page('h', 'home', [section('hero', 'H0')]))
    const local = doc(page('h', 'home', [section('hero', 'H-mine')]))
    const remote = asRemote(doc(page('h', 'home', [section('hero', 'H-theirs')])))
    const d = diffSiteUnits(local, remote, {
      local: computeUnitHashes(base), remote: computeUnitHashes(asRemote(base)),
    })
    expect(d.changedBoth).toEqual(['pages/home/hero.md'])
    expect(describeSiteDiff(d)).not.toContain('No unit was changed on both sides — pulling should merge cleanly.')
  })

  it('does NOT report an untouched unit as changed just because the sides serialize differently', () => {
    const d0 = doc(page('h', 'home', [section('hero', 'H')]))
    const d = diffSiteUnits(d0, asRemote(d0), {
      local: computeUnitHashes(d0), remote: computeUnitHashes(asRemote(d0)),
    })
    expect(d.identical.sort()).toEqual(['pages/home/hero.md', 'pages/home/page.yml'])
    expect(d.changedUpstream).toEqual([])
  })

  it('flags a section added upstream — forcing DELETES it rather than reverting it', () => {
    const base = doc(page('h', 'home', [section('hero', 'H')]))
    const remote = asRemote(doc(page('h', 'home', [section('hero', 'H'), section('news', 'added in the app')])))
    const d = diffSiteUnits(base, remote, {
      local: computeUnitHashes(base), remote: computeUnitHashes(asRemote(base)),
    })
    expect(d.addedUpstream).toEqual(['pages/home/news.md'])
    expect(describeSiteDiff(d)[0]).toMatch(/forcing DELETES these.*pages\/home\/news\.md/)
  })
})

// ⛔ Until 2026-12-28 a unit removed in the app, and still in the files, was listed as "Added by you".
describe('diffSiteUnits — what was removed upstream', () => {
  const base = doc(page('h', 'home', [section('hero', 'H'), section('news', 'N'), section('cta', 'C')]))
  const bases = { local: computeUnitHashes(base), remote: computeUnitHashes(asRemote(base)) }
  const remote = asRemote(doc(page('h', 'home', [section('hero', 'H')])))

  it('names one the files still hold as it was, and apart from it one changed here', () => {
    const local = doc(page('h', 'home', [section('hero', 'H'), section('news', 'N'), section('cta', 'C-mine'), section('mine', 'M')]))
    const d = diffSiteUnits(local, remote, bases)
    expect(d.removedUpstream).toEqual(['pages/home/news.md'])
    expect(d.removedUpstreamChangedHere).toEqual(['pages/home/cta.md'])
    expect(d.addedLocally).toEqual(['pages/home/mine.md'])
    const lines = describeSiteDiff(d)
    expect(lines).toContain('Removed upstream, still in your files: pages/home/news.md')
    expect(lines).toContain('Removed upstream, and changed by you: pages/home/cta.md')
    // One side deleted it and the other changed it, so a pull stops on it.
    expect(lines.join('\n')).not.toMatch(/should merge cleanly/)
  })

  it('a pull merges cleanly where nothing removed there was changed here', () => {
    const lines = describeSiteDiff(diffSiteUnits(base, remote, bases))
    expect(lines).toContain('Removed upstream, still in your files: pages/home/cta.md, pages/home/news.md')
    expect(lines.join('\n')).toMatch(/should merge cleanly/)
  })

  it('CONTROL — with no record of the last sync, one side only is still "added"', () => {
    expect(diffSiteUnits(base, remote).addedLocally).toEqual(['pages/home/cta.md', 'pages/home/news.md'])
  })
})

describe('diffSiteUnits — honest degradation', () => {
  it('names the side it cannot judge instead of guessing', () => {
    const base = doc(page('h', 'home', [section('hero', 'H0')]))
    const d = diffSiteUnits(
      doc(page('h', 'home', [section('hero', 'mine')])),
      asRemote(doc(page('h', 'home', [section('hero', 'theirs')]))),
      { local: computeUnitHashes(base) }
    )
    expect(d.knowsRemote).toBe(false)
    expect(d.changedLocally).toEqual(['pages/home/hero.md'])
    expect(describeSiteDiff(d).join('\n')).toMatch(/No record of the backend's last state/)
  })

  it('still names added units with no bases at all', () => {
    const d = diffSiteUnits(
      doc(page('h', 'home', [section('hero', 'mine')])),
      asRemote(doc(page('h', 'home', [section('hero', 'x'), section('news', 'y')])))
    )
    expect(d.addedUpstream).toEqual(['pages/home/news.md'])
    expect(d.changedUnattributed).toContain('pages/home/hero.md')
  })

  it('treats a unit missing from a base as unknown, not unchanged', () => {
    const d = diffSiteUnits(
      doc(page('h', 'home', [section('hero', 'mine')])),
      asRemote(doc(page('h', 'home', [section('hero', 'theirs')]))),
      { local: { 'other': 'x' }, remote: { 'other': 'y' } }
    )
    expect(d.changedUnattributed).toContain('pages/home/hero.md')
    expect(d.identical).toEqual([])
  })

  it('caps a long list rather than letting it read as complete', () => {
    const many = Array.from({ length: 12 }, (_, i) => section(`s${i}`, 'x'))
    const d = diffSiteUnits(doc(page('h', 'home', [])), asRemote(doc(page('h', 'home', many))))
    expect(describeSiteDiff(d, { limit: 3 })[0]).toMatch(/… and 9 more/)
  })

  it('handles empty and malformed documents without throwing', () => {
    expect(diffSiteUnits(null, null).changedBoth).toEqual([])
    expect(collectSiteUnits({ pages: [{ no: 'slug' }] }).size).toBe(0)
    expect(describeSiteDiff(diffSiteUnits(doc(), doc()))).toEqual([])
  })
})

describe('per-item identity — stamping and harvesting', () => {
  it('harvests $uuid per unit from a backend document, at every nesting level', () => {
    const d = {
      $model: '@uniweb/site-content',
      pages: [{ ...page('h', 'home', [{ ...section('grid', 'G'), $uuid: 'u-grid', $children: [{ ...section('card', 'C'), $uuid: 'u-card' }] }]), $uuid: 'u-home' }],
      layout_sections: [{ ...section('header', 'H'), $uuid: 'u-header' }],
    }
    expect(collectUnitUuids(d)).toEqual({
      'pages/home/page.yml': 'u-home',
      'pages/home/grid.md': 'u-grid',
      'pages/home/card.md': 'u-card',
      'layout/header.md': 'u-header',
    })
  })

  it('stamps known uuids back onto a document we are about to push', () => {
    const d = doc(page('h', 'home', [section('hero', 'H'), section('brand-new', 'N')]))
    const r = stampUnitUuids(d, { 'pages/home/page.yml': 'u-home', 'pages/home/hero.md': 'u-hero' })
    expect(r).toEqual({ stamped: 2, unknown: 1, collisions: [] })
    expect(d.pages[0].$uuid).toBe('u-home')
    expect(d.pages[0].page_sections[0].$uuid).toBe('u-hero')
    // Genuinely new content keeps no uuid — minting is correct on a first push.
    expect(d.pages[0].page_sections[1].$uuid).toBeUndefined()
  })

  it('a page moved between page.yml and folder.yml keeps its identity', () => {
    // One directory, one page. The move pushed a new page under the stored page's slug, and the
    // backend refused the push (409, `unique_field`).
    const toFolder = doc({ ...page('d', 'docs', []), mode: 'atomic-parent' })
    expect(stampUnitUuids(toFolder, { 'pages/docs/page.yml': 'u-docs' }).stamped).toBe(1)
    expect(toFolder.pages[0].$uuid).toBe('u-docs')

    const toPage = doc(page('d', 'docs', []))
    expect(stampUnitUuids(toPage, { 'pages/docs/folder.yml': 'u-docs' }).stamped).toBe(1)
    expect(toPage.pages[0].$uuid).toBe('u-docs')

    // Its own name wins, and the next sync records the page under the name it has now.
    const both = doc({ ...page('d', 'docs', []), mode: 'atomic-parent' })
    stampUnitUuids(both, { 'pages/docs/page.yml': 'u-old', 'pages/docs/folder.yml': 'u-docs' })
    expect(both.pages[0].$uuid).toBe('u-docs')
    expect(collectUnitUuids(both)).toEqual({ 'pages/docs/folder.yml': 'u-docs' })
  })

  it('stamping does NOT change the content hash — adopting it must not re-fire an unchanged lane', () => {
    // entityContentHash strips $-sigils; if that ever stopped being true, every
    // site would re-push wholesale the first time it stamped identity.
    const before = computeUnitHashes(doc(page('h', 'home', [section('hero', 'H')])))
    const d = doc(page('h', 'home', [section('hero', 'H')]))
    stampUnitUuids(d, { 'pages/home/page.yml': 'u-home', 'pages/home/hero.md': 'u-hero' })
    expect(computeUnitHashes(d)).toEqual(before)
  })

  it('round-trips: harvest from a backend doc, stamp onto ours, identity matches', () => {
    const remote = {
      $model: '@uniweb/site-content',
      pages: [{ ...page('h', 'home', [{ ...section('hero', 'H'), $uuid: 'u-hero' }]), $uuid: 'u-home' }],
    }
    const mine = doc(page('h', 'home', [section('hero', 'H-edited')]))
    stampUnitUuids(mine, collectUnitUuids(remote))
    expect(collectUnitUuids(mine)).toEqual(collectUnitUuids(remote))
  })
})

describe('per-item identity — stable-id collisions', () => {
  it('stamps only the first of two units that resolve to the same file, and reports it', () => {
    // `1-welcome.md` and `welcome.md` in one page dir both derive stable id
    // `welcome`. Stamping both with the same uuid produces a package the backend
    // rejects ("a $uuid must be unique within the entity"), so the duplicate
    // pushes as new instead.
    const d = doc(page('h', 'home', [section('welcome', 'first'), section('welcome', 'second')]))
    const r = stampUnitUuids(d, { 'pages/home/welcome.md': 'u-welcome', 'pages/home/page.yml': 'u-home' })
    expect(r.collisions).toEqual(['pages/home/welcome.md'])
    expect(d.pages[0].page_sections[0].$uuid).toBe('u-welcome')
    expect(d.pages[0].page_sections[1].$uuid).toBeUndefined()
    // No uuid appears twice — that is the property the backend enforces.
    const used = []
    walkSiteUnits(d, (_p, rec) => { if (rec.$uuid) used.push(rec.$uuid) })
    expect(new Set(used).size).toBe(used.length)
  })
})

describe('collectSiteUnits — site info is a unit too', () => {
  it('covers info, so a theme/name change is gated and shows in the diff', () => {
    // info carries its own $uuid and its own per-item token. Leaving it out left
    // the site's theme, name and foundation ref ungated and invisible here.
    const d = { ...doc(page('h', 'home', [section('hero', 'H')])), info: { name: 'Acme', theme: { colors: { primary: '#000' } } } }
    expect([...collectSiteUnits(d).keys()]).toContain('site.yml')

    const changed = { ...d, info: { name: 'Acme', theme: { colors: { primary: '#fff' } } } }
    const diff = diffSiteUnits(changed, d, { local: computeUnitHashes(d), remote: computeUnitHashes(d) })
    expect(diff.changedLocally).toEqual(['site.yml'])
  })

  it('harvests and stamps info identity like any other unit', () => {
    const remote = { ...doc(page('h', 'home', [section('hero', 'H')])), info: { name: 'Acme', $uuid: 'u-info' } }
    expect(collectUnitUuids(remote)['site.yml']).toBe('u-info')
    const mine = { ...doc(page('h', 'home', [section('hero', 'H')])), info: { name: 'Acme' } }
    stampUnitUuids(mine, { 'site.yml': 'u-info' })
    expect(mine.info.$uuid).toBe('u-info')
  })
})

describe('diffSiteUnits — an unknown side is only reported when it matters', () => {
  it('stays quiet about units the remote has not moved, even with no local base', () => {
    // The state right after a pull: local base cleared, remote base known. Only the
    // unit the other side actually changed should be named — reporting the rest as
    // "differs, side unknown" buries it, and is untrue besides.
    const base = doc(page('h', 'home', [section('hero', 'H0'), section('cta', 'C0')]))
    const remote = asRemote(doc(page('h', 'home', [section('hero', 'H-theirs'), section('cta', 'C0')])))
    const d = diffSiteUnits(base, remote, { remote: computeUnitHashes(asRemote(base)) })

    expect(d.changedUpstream).toEqual(['pages/home/hero.md'])
    expect(d.changedUnattributed).toEqual([])
    const out = describeSiteDiff(d).join('\n')
    expect(out).not.toMatch(/pages\/home\/cta\.md/)
    // And it must NOT promise a clean merge: without the local base we cannot see
    // our own edits, so the user could pull on that promise and lose one.
    expect(out).not.toMatch(/should merge cleanly/)
  })

  it('still reports genuinely unknown units when NEITHER base is available', () => {
    const d = diffSiteUnits(
      doc(page('h', 'home', [section('hero', 'mine')])),
      asRemote(doc(page('h', 'home', [section('hero', 'theirs')])))
    )
    expect(d.changedUnattributed).toContain('pages/home/hero.md')
  })
})

// Every item of the document, keyed the same way on both sides, so a push can tell
// which items it has seen — and send a version for each, which is what lets it delete.
describe('siteItemsByKey', () => {
  const full = {
    ...doc(page('h', 'home', [section('hero', 'x')])),
    info: { $uuid: 'U-info', name: 'Acme' },
    settings: { $uuid: 'U-settings', placeholders: {} },
    queries: [{ $uuid: 'U-q', name: 'articles' }],
    services: [{ $uuid: 'U-svc', name: 'search' }, { name: 'backend' }],
    extensions: [{ $uuid: 'U-ext', ref: '@acme/extra' }, { url: 'https://cdn/x/entry.js' }],
    secrets: [{ $uuid: 'U-secret', service: 'submit', name: 'key', value: '#ref' }],
    unknown_section: [{ $uuid: 'U-unknown', name: 'x' }],
  }

  it('keys units by path, settings by its Section, and the rest by the field each is matched by', () => {
    const keys = [...siteItemsByKey(full).keys()]
    expect(keys).toEqual(expect.arrayContaining([
      'unit:site.yml', 'unit:pages/home/page.yml', 'unit:pages/home/hero.md',
      'settings', 'queries:articles', 'services:search', 'services:backend',
      'extensions:@acme/extra', 'extensions:https://cdn/x/entry.js',
    ]))
    expect(siteItemsByKey(full).get('services:search').uuid).toBe('U-svc')
    expect(siteItemsByKey(full).get('services:backend').uuid).toBe(null)
  })

  it('leaves out secrets, and any Section it does not know', () => {
    const keys = [...siteItemsByKey(full).keys()]
    expect(keys.some((k) => k.startsWith('secrets'))).toBe(false)
    expect(keys.some((k) => k.includes('unknown'))).toBe(false)
  })

  it("a unit is its OWN content, as collectSiteUnits keys it — a page's sections are not part of it", () => {
    const page = siteItemsByKey(full).get('unit:pages/home/page.yml').record
    expect(page.page_sections).toBeUndefined()
  })
})

describe('describeSiteDiff says a unit as the reader knows it', () => {
  const diff = { addedUpstream: [], changedBoth: [], changedUpstream: ['pages/home/hero.md'], changedLocally: ['pages/home/cta.md'], changedUnattributed: [], addedLocally: [], knowsLocal: true, knowsRemote: true }

  it('with a label, the author\u2019s file; without one, the unit\u2019s path', () => {
    const label = (path) => path.replace('hero.md', '1-hero.md')
    expect(describeSiteDiff(diff, { label })[0]).toBe('Changed upstream — forcing discards these: pages/home/1-hero.md')
    expect(describeSiteDiff(diff)[0]).toBe('Changed upstream — forcing discards these: pages/home/hero.md')
  })

  it('says a pull merges rather than discards: an edit of yours is listed as yours', () => {
    expect(describeSiteDiff(diff)[1]).toBe('Changed by you: pages/home/cta.md')
  })
})

describe('a section made in the app is keyed by the file a pull writes it to', () => {
  it('its type, and the next number beside another of its type', () => {
    const hex = (n) => `01a1787b-cb90-7493-ba88-218ae09a192${n}`
    const units = collectSiteUnits({
      pages: [
        {
          stable_id: 'home',
          mode: 'page',
          slug: { en: 'home' },
          page_sections: [
            { $uuid: hex(1), type: 'FeatureCards', content: null },
            { $uuid: hex(2), type: 'FeatureCards', $children: [{ $uuid: hex(3), type: 'Hero', content: null }] },
          ],
        },
      ],
    })
    expect([...units.keys()].filter((path) => path.endsWith('.md'))).toEqual([
      'pages/home/feature-cards.md',
      'pages/home/feature-cards-2.md',
      'pages/home/hero.md',
    ])
  })
})

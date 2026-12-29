import {
  arrangementOf, movesBetween, pairedPaths, underOurPaths, unitNames, nameMoves, describeMoves,
  describeStalePlaces, diffSiteUnits, describeSiteDiff, computeUnitHashes, collectUnitUuids,
} from '../src/uwx/site-diff.js'

// WHERE A PAGE OR A SECTION SITS, compared apart from what it says. A unit's path says both where it sits
// and what it is called, so a page the app moved is at another path in the backend's document, with
// everything below it: the two documents are paired by `$uuid`, and moves are found between arrangements.

const section = (id, $children) => ({ $uuid: `s-${id}`, type: 'Section', stable_id: id, ...($children ? { $children } : {}) })
const page = (slug, { sections = [], children } = {}) => ({
  $uuid: `p-${slug}`, mode: 'regular', stable_id: slug, slug: { en: slug }, title: { en: slug },
  page_sections: sections, ...(children ? { $children: children } : {}),
})
const doc = (...pages) => ({ $model: '@uniweb/site-content', pages })
const start = () =>
  doc(
    page('home', { sections: [section('hero'), section('cta')] }),
    page('about', { sections: [section('who')], children: [page('team'), page('jobs')] }),
    page('contact', { sections: [section('form')] }),
    page('press'),
  )
/** The document after `change`, which gets each page by its slug and the top-level list. */
const after = (change) => {
  const d = start()
  const bySlug = {}
  const walk = (list) => { for (const p of list || []) { bySlug[p.slug.en] = p; walk(p.$children) } }
  walk(d.pages)
  change({ pages: d.pages, ...bySlug })
  return d
}
const contactUnderAbout = () => after(({ pages, about, contact }) => { pages.splice(2, 1); about.$children.push(contact) })
const pressFirst = () => after(({ pages }) => { pages.unshift(pages.pop()) })
const moves = (was, now) => describeMoves(nameMoves(movesBetween(arrangementOf(was), arrangementOf(now)), unitNames(was, now)))

describe('arrangementOf — where each item sits, and nothing of what it says', () => {
  it('is the document’s shape with each `$uuid` alone, and no empty list', () => {
    expect(arrangementOf({ ...start(), layout_sections: [section('header')], queries: [{ $uuid: 'q', name: 'news' }] })).toEqual({
      pages: [
        { $uuid: 'p-home', page_sections: [{ $uuid: 's-hero' }, { $uuid: 's-cta' }] },
        { $uuid: 'p-about', page_sections: [{ $uuid: 's-who' }], $children: [{ $uuid: 'p-team' }, { $uuid: 'p-jobs' }] },
        { $uuid: 'p-contact', page_sections: [{ $uuid: 's-form' }] },
        { $uuid: 'p-press' },
      ],
      layout_sections: [{ $uuid: 's-header' }],
    })
  })

  it('leaves out an item with no `$uuid`, with what is below it, and copes with no document', () => {
    const fresh = { ...page('faq', { sections: [section('list')] }), $uuid: undefined }
    expect(arrangementOf(doc(page('home'), fresh))).toEqual({ pages: [{ $uuid: 'p-home' }] })
    expect([null, {}, { pages: null }].map(arrangementOf)).toEqual([{}, {}, {}])
  })
})

describe('movesBetween', () => {
  it('nothing, for the same arrangement, whatever the items say', () => {
    expect(moves(start(), after(({ home }) => { home.title.en = 'Welcome' }))).toEqual([])
  })

  it('⭐ a page or a section put in another order; a page put under another, and one taken out', () => {
    expect(moves(start(), pressFirst())).toEqual(['the order of the top-level pages'])
    expect(moves(start(), after(({ home }) => { home.page_sections.reverse() }))).toEqual(['the order of the sections of pages/home'])
    expect(moves(start(), after(({ about }) => { about.$children.reverse() }))).toEqual(['the order of the pages under pages/about'])
    expect(moves(start(), contactUnderAbout())).toEqual(['pages/contact, now under pages/about'])
    expect(moves(start(), after(({ pages, about }) => { pages.push(about.$children.pop()) }))).toEqual(['pages/about/jobs, now at the top level'])
  })

  it('⭐ one that joins a list or leaves it moves nothing else in it', () => {
    expect(moves(start(), after(({ pages }) => { pages.splice(1, 0, page('news')) }))).toEqual([])
    expect(moves(start(), after(({ pages }) => { pages.splice(1, 1) }))).toEqual([])
  })

  it('a child section, and a layout’s sections', () => {
    const grid = (...ids) => doc(page('home', { sections: [section('grid', ids.map((id) => section(id)))] }))
    expect(moves(grid('a', 'b'), grid('b', 'a'))).toEqual(['the order of the sections under pages/home/grid.md'])
    const layout = (...ids) => ({ ...doc(), layout_sections: ids.map((id) => section(id)) })
    expect(moves(layout('header', 'footer'), layout('footer', 'header'))).toEqual(['the order of the layout sections'])
  })
})

describe('pairedPaths — the backend’s units by the paths our files give them', () => {
  it('⭐ a page moved or renamed there is ours, with every section and page below it', () => {
    const theirs = contactUnderAbout()
    theirs.pages[1].slug.en = 'company'
    const paths = pairedPaths(start(), theirs)
    expect(paths.get('pages/company/page.yml')).toBe('pages/about/page.yml')
    expect(paths.get('pages/company/team/page.yml')).toBe('pages/about/team/page.yml')
    expect(paths.get('pages/company/contact/form.md')).toBe('pages/contact/form.md')
    const hashes = underOurPaths(computeUnitHashes(theirs), paths)
    expect(Object.keys(hashes).sort()).toEqual(Object.keys(computeUnitHashes(start())).sort())
  })

  it('⭐ what we sent as new is found under the page it was sent under, wherever that is now', () => {
    const sent = after(({ contact }) => { contact.page_sections.push({ ...section('map'), $uuid: undefined }) })
    const written = contactUnderAbout()
    written.pages[1].$children.at(-1).page_sections.push(section('map'))
    expect(pairedPaths(sent, written).get('pages/about/contact/map.md')).toBe('pages/contact/map.md')
  })

  it('a page put where another one was is not taken for it', () => {
    // The app put `contact` under `about`, and made another page at its old address.
    const theirs = contactUnderAbout()
    theirs.pages.push({ ...page('contact'), $uuid: 'p-other' })
    const paths = pairedPaths(start(), theirs)
    expect(paths.has('pages/contact/page.yml')).toBe(false)
    expect(underOurPaths({ 'pages/contact/page.yml': 'theirs', 'pages/about/contact/page.yml': 'ours' }, paths)).toEqual({ 'pages/contact/page.yml': 'ours' })
  })
})

describe('diffSiteUnits — who moved it', () => {
  const synced = () => ({
    local: computeUnitHashes(start()), remote: computeUnitHashes(start()),
    arrangement: arrangementOf(start()), uuids: collectUnitUuids(start()),
  })
  const said = (ours, theirs, bases = synced()) => describeSiteDiff(diffSiteUnits(ours, theirs, bases))

  it('⭐ a page moved there is moved, by one line: not one removed and another added', () => {
    const diff = diffSiteUnits(start(), contactUnderAbout(), synced())
    expect([diff.addedUpstream, diff.removedUpstream, diff.addedLocally]).toEqual([[], [], []])
    expect(said(start(), contactUnderAbout())).toEqual([
      'Moved upstream — forcing undoes these: pages/contact, now under pages/about',
      'No unit was changed on both sides — pulling should merge cleanly.',
    ])
  })

  it('moved here, and one list put in two orders', () => {
    expect(said(pressFirst(), start())[0]).toBe('Moved by you: the order of the top-level pages')
    const contactFirst = after(({ pages, contact }) => { pages.splice(2, 1); pages.unshift(contact) })
    expect(said(pressFirst(), contactFirst)).toEqual(['Moved on both sides: the order of the top-level pages'])
  })

  it('⭐ a section put under one here and under another there, which keeps its file on both sides', () => {
    // A page the developer moves is a new page to a push; a section is one file of its page wherever it sits.
    const home = (left, right, top = []) => doc(page('home', { sections: [section('left', left), section('right', right), ...top] }))
    const card = section('card')
    const was = home([], [], [card])
    const bases = { local: computeUnitHashes(was), remote: computeUnitHashes(was), arrangement: arrangementOf(was), uuids: collectUnitUuids(was) }
    expect(said(home([card], []), home([], [card]), bases)).toEqual([
      'Moved on both sides: pages/home/card.md, under pages/home/right.md there and under pages/home/left.md here',
    ])
    const moved = [{ why: 'moved', section: 'page_sections', parent: 's-right', items: ['s-card'] }]
    expect(describeStalePlaces(moved, { ours: home([card], []), theirs: home([], [card]) })).toEqual([
      'pages/home/card.md was put in two places: under pages/home/right.md on the site, and under pages/home/left.md in your files.',
    ])
  })

  it('⭐ one our files dropped is our removal, by the name we had it at, wherever it is there', () => {
    const without = after(({ pages }) => { pages.splice(2, 1) })
    expect(said(without, start())[0]).toBe('Removed by you: pages/contact/form.md, pages/contact/page.yml')
    const lines = said(without, contactUnderAbout())
    expect(lines[0]).toBe('Removed by you, and moved upstream: pages/contact, now under pages/about')
    expect(lines.join('\n')).not.toMatch(/Added upstream|merge cleanly/)
    const retitled = after(({ contact }) => { contact.title.en = 'Reach us' })
    expect(said(without, retitled)[0]).toBe('Removed by you, and changed upstream: pages/contact/page.yml')
  })

  it('with no arrangement from the last sync, it says apart and not who', () => {
    const { arrangement, ...bases } = synced()
    const lines = said(start(), pressFirst(), bases)
    expect(lines[0]).toBe('Placed differently, side unknown: the order of the top-level pages')
    expect(lines.join('\n')).not.toMatch(/merge cleanly/)
  })
})

describe('describeStalePlaces — a refusal over where something sits, as a person knows the pages', () => {
  const say = (places, ours = start(), theirs = contactUnderAbout()) =>
    describeStalePlaces(places, { ours, theirs, uuids: collectUnitUuids(start()) }, { label: (path) => path.replace('pages/', '') })

  it('⭐ a list in two orders, whoever rearranged it: the pages, a page’s own, its sections, the layout’s', () => {
    const order = (section, parent) => ({ why: 'order', section, parent, items: [] })
    expect(say([order('pages', null), order('pages', 'p-about'), order('page_sections', 'p-home'), order('layout_sections', null)])).toEqual([
      'The top-level pages are in one order on the site, and in another in your files.',
      'The pages under pages/about are in one order on the site, and in another in your files.',
      'The sections of pages/home are in one order on the site, and in another in your files.',
      'The layout sections are in one order on the site, and in another in your files.',
    ])
  })

  it('⭐ one put elsewhere there that our files dropped', () => {
    const moved = { why: 'moved', section: 'pages', parent: 'p-about', items: ['p-contact'] }
    expect(say([moved], after(({ pages }) => { pages.splice(2, 1) }))).toEqual(['pages/contact is no longer in your files, and someone else has put it under pages/about.'])
  })

  it('two pages each under the other, and a page left under one that is gone', () => {
    expect(say([{ why: 'cycle', section: 'pages', parent: null, items: ['p-press', 'p-contact'] }])).toEqual(['pages/press and pages/contact were each put under the other.'])
    const gone = { why: 'deleted', section: 'pages', parent: 'p-press', items: ['p-contact'] }
    expect(say([gone])).toEqual(['pages/contact sits under pages/press in your files, and someone else has removed pages/press.'])
    expect(say([gone], after(({ pages }) => { pages.pop() }))).toEqual(['pages/contact was put under pages/press on the site, and pages/press is no longer in your files.'])
  })

  it('⭐ what is new on a page that is gone, which has no `$uuid` for the refusal to name it by', () => {
    const gone = { why: 'deleted', section: 'page_sections', parent: 'p-press', items: [] }
    expect(say([gone])).toEqual(['Something new sits under pages/press in your files, and someone else has removed pages/press.'])
  })

  it('says nothing of what it cannot read', () => {
    for (const places of [undefined, null, 'order', [null, {}, { why: 'new-one', items: ['p-home'] }, { why: 'moved' }]]) expect(say(places)).toEqual([])
    expect(say([{ why: 'cycle', section: 'pages', parent: null, items: ['x', 'p-home'] }])).toEqual(['an item and pages/home were each put under the other.'])
  })
})

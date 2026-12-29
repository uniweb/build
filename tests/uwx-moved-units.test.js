/**
 * Which of the site's pages a renamed directory is (`src/uwx/moved-units.js`), told from three things: the
 * document the files give now, the site's, and what this copy last synced. Each case is a site as it was, what
 * its developer did to the files, and what its owner did in the app meanwhile.
 *
 * A wrong "new" costs whoever has the page open in the app their place in it; a wrong "same" gives one page the
 * identity of another. Both are tested.
 */
import { describe, it, expect } from 'vitest'
import { movedUnits } from '../src/uwx/moved-units.js'
import { collectUnitUuids, computeUnitHashes, stampUnitUuids, walkSiteUnits } from '../src/uwx/site-diff.js'

const text = (s) => ({ en: { type: 'doc', content: s.split('\n').map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) } })
const HELLO = 'Write to the harbour office about moorings, or come by before noon'
const HOURS = 'Open every weekday from eight, closed while the tide is out'
const CREW = 'Six people keep the boats afloat, and two of them can cook'
const TICKETS = 'Buy a ticket on the quay, children under five sail for nothing'
const CALL = 'Ready to sail? Book your place today'

/** A page: `{ title, sections: { name: words }, pages: { name: page }, …its other keys }`. */
const page = (slug, { title = null, sections = {}, pages = {}, ...more } = {}) => ({
  slug: { en: slug },
  mode: 'regular',
  ...(title ? { title: { en: title } } : {}),
  ...more,
  page_sections: Object.entries(sections).map(([id, words]) => ({ stable_id: id, type: 'Hero', params: { theme: 'dark', align: 'centre' }, content: text(words) })),
  $children: Object.entries(pages).map(([name, p]) => page(name, p))
})
const document = (pages, layout = {}) => ({
  info: { name: 'Harbour', default_language: 'en' },
  pages: Object.entries(pages).map(([name, p]) => page(name, p)),
  layout_sections: Object.entries(layout).map(([area, words]) => ({ layout_name: 'default', area, stable_id: area, type: 'Footer', content: text(words) }))
})
const CONTACT = { title: 'Contact', sections: { intro: HELLO, hours: HOURS } }
const TEAM = { title: 'The crew', sections: { intro: CREW } }
const HOME = { title: 'Home', sections: { hero: 'Three hundred boats and one harbour master' } }

/**
 * What the files' pages are told to be: `{ 'reach-us': 'contact', 'reach-us/intro': 'contact/intro' }`, and
 * what is said of it. `owner` changes the site's document after this copy synced it.
 */
function told(before, after, { owner = () => {}, added = {} } = {}) {
  const site = Array.isArray(before) ? document(...before) : document(before)
  const short = (path) => path.replace(/^pages\//, '').replace(/\/(page|folder)\.yml$|\.md$/, '')
  walkSiteUnits(site, (path, record) => (record.$uuid = `is ${short(path)}`))
  const items = collectUnitUuids(site)
  const local = computeUnitHashes(site)
  const remote = computeUnitHashes(site)
  owner(site, (path) => {
    let found
    walkSiteUnits(site, (at, record) => short(at) === path && (found = record))
    return found
  })
  const ours = Array.isArray(after) ? document(...after) : document(after)
  stampUnitUuids(ours, items)
  const { uuids, moved } = movedUnits(ours, site, { items: { ...items, ...added }, local, remote })
  return {
    is: Object.fromEntries(Object.entries(uuids).map(([path, uuid]) => [short(path), uuid.replace(/^is /, '')])),
    said: moved.map(({ from, to }) => `${short(from)} → ${short(to)}`)
  }
}
const nothing = { is: {}, said: [] }

describe('a page the developer renamed or moved is the page it was', () => {
  it('renamed, with its sections, and said once', () => {
    expect(told({ home: HOME, contact: CONTACT }, { home: HOME, 'reach-us': CONTACT })).toEqual({
      is: { 'reach-us': 'contact', 'reach-us/intro': 'contact/intro', 'reach-us/hours': 'contact/hours' },
      said: ['contact → reach-us']
    })
  })

  it('put under another page, a new one included', () => {
    expect(told({ home: HOME, contact: CONTACT }, { home: { ...HOME, pages: { contact: CONTACT } } }).said).toEqual(['contact → home/contact'])
    const under = told({ home: HOME, contact: CONTACT }, { home: HOME, office: { title: 'The office', sections: { intro: TICKETS }, pages: { contact: CONTACT } } })
    expect(under.is).toEqual({ 'office/contact': 'contact', 'office/contact/intro': 'contact/intro', 'office/contact/hours': 'contact/hours' })
  })

  it('with the pages under it, one of them renamed as well', () => {
    const was = { home: HOME, about: { ...CONTACT, pages: { team: TEAM, tickets: { title: 'Tickets', sections: { intro: TICKETS } } } } }
    const now = { home: HOME, company: { ...CONTACT, pages: { crew: TEAM, tickets: { title: 'Tickets', sections: { intro: TICKETS } } } } }
    const { is, said } = told(was, now)
    expect(is).toMatchObject({ company: 'about', 'company/crew': 'about/team', 'company/tickets': 'about/tickets', 'company/tickets/intro': 'about/tickets/intro' })
    expect(said.sort()).toEqual(['about → company', 'about/team → company/crew'])
  })

  it('edited in the same push, and its section files renamed', () => {
    const edited = { title: 'Reach us', sections: { hello: `${HELLO} on Fridays`, hours: `${HOURS}, and all of August` } }
    expect(told({ home: HOME, contact: CONTACT }, { home: HOME, 'reach-us': edited }).is).toEqual({
      'reach-us': 'contact', 'reach-us/hello': 'contact/intro', 'reach-us/hours': 'contact/hours'
    })
  })

  it('two at once, each the one it was', () => {
    const { is } = told({ home: HOME, contact: CONTACT, team: TEAM }, { home: HOME, crew: TEAM, 'reach-us': CONTACT })
    expect(is).toMatchObject({ crew: 'team', 'reach-us': 'contact' })
  })

  it('and not the other page made from it in the same push, which is less like it', () => {
    const edited = { ...CONTACT, sections: { hello: `${HELLO} please`, open: `${HOURS} again` } }
    const other = { title: 'Visit', sections: { find: `${HELLO}. Bring a coat, and mind the step`, closed: 'Shut on Sundays' } }
    expect(told({ home: HOME, contact: CONTACT }, { home: HOME, 'how-to-find-us': other, 'reach-us': edited }).is).toMatchObject({ 'reach-us': 'contact' })
  })

  it('by its `id:`, however much was rewritten', () => {
    const was = { home: HOME, contact: { ...CONTACT, stable_id: 'office' } }
    expect(told(was, { home: HOME, 'reach-us': { title: 'Find us', stable_id: 'office', sections: { map: TICKETS } } }).is).toEqual({ 'reach-us': 'contact' })
    // A page in one file is one section too: rewritten whole, it is still that section.
    const file = (name, words) => ({ title: name, mode: 'atomic', stable_id: 'office', sections: { [name]: words } })
    expect(told({ home: HOME, contact: file('contact', HELLO) }, { home: HOME, office: file('office', TICKETS) }).is).toEqual({ office: 'contact', 'office/office': 'contact/contact' })
  })

  it('⭐ with its `id:` renamed too, as people do who name it after the directory', () => {
    const was = { home: HOME, contact: { ...CONTACT, stable_id: 'contact' } }
    expect(told(was, { home: HOME, 'reach-us': { ...CONTACT, stable_id: 'reach-us' } }).is).toMatchObject({ 'reach-us': 'contact' })
  })

  it('one that holds only other pages, with no word of its own', () => {
    const was = { home: HOME, docs: { mode: 'atomic-parent', pages: { team: TEAM, contact: CONTACT } } }
    const now = { home: HOME, guide: { mode: 'atomic-parent', pages: { team: TEAM, contact: CONTACT } } }
    expect(told(was, now)).toMatchObject({ is: { guide: 'docs' }, said: ['docs → guide'] })
  })

  it('a page in one file, whose section takes the file’s name', () => {
    const file = (name, words) => ({ title: 'Guide', mode: 'atomic', sections: { [name]: words } })
    const was = { home: HOME, docs: { mode: 'atomic-parent', pages: { guide: file('guide', HELLO), other: file('other', HOURS) } } }
    const now = { home: HOME, docs: { mode: 'atomic-parent', pages: { start: file('start', HELLO), other: file('other', HOURS) } } }
    expect(told(was, now)).toEqual({ is: { 'docs/start': 'docs/guide', 'docs/start/start': 'docs/guide/guide' }, said: ['docs/guide → docs/start'] })
  })
})

describe('whatever its owner did to it in the app meanwhile', () => {
  const was = { home: HOME, contact: CONTACT }
  const now = { home: HOME, 'reach-us': CONTACT }

  it('⭐ rewrote a section of it, or all of it', () => {
    const one = told(was, now, { owner: (site, at) => (at('contact/intro').content = text('Nobody is in today')) })
    expect(one.is).toEqual({ 'reach-us': 'contact', 'reach-us/intro': 'contact/intro', 'reach-us/hours': 'contact/hours' })
    const all = told(was, now, {
      owner: (site, at) => {
        at('contact').title = { en: 'Elsewhere' }
        at('contact/intro').content = text('Nobody is in today')
        at('contact/hours').content = text('Nor tomorrow')
      }
    })
    expect(all).toEqual(one)
  })

  it('⭐ rewrote the one section the developer edited too: the other says which page it is', () => {
    const edited = { home: HOME, 'reach-us': { title: 'Contact', sections: { intro: 'Come and see us', hours: HOURS } } }
    const { is } = told(was, edited, { owner: (site, at) => (at('contact/intro').content = text('Nobody is in today')) })
    expect(is).toEqual({ 'reach-us': 'contact', 'reach-us/intro': 'contact/intro', 'reach-us/hours': 'contact/hours' })
  })

  it('renamed it, the same way or another', () => {
    const rename = (slug) => ({ owner: (site, at) => (at('contact').slug = { en: slug }) })
    expect(told(was, now, rename('reach-us')).is).toMatchObject({ 'reach-us': 'contact', 'reach-us/intro': 'contact/intro' })
    expect(told(was, now, rename('get-in-touch')).is).toMatchObject({ 'reach-us': 'contact' })
    // Both renamed it so, and rewrote it: the address says which page it is, with nothing else left to.
    const both = told(was, { home: HOME, 'reach-us': { title: 'Tickets', sections: { buy: TICKETS } } }, {
      owner: (site, at) => {
        at('contact/intro').content = text('Nobody is in today')
        at('contact/hours').content = text('Nor tomorrow')
        at('contact').slug = { en: 'reach-us' }
      }
    })
    expect(both.is).toEqual({ 'reach-us': 'contact' })
  })

  it('⭐ deleted it: it is still that page, so a push doesn’t bring it back under a new name', () => {
    const remove = { owner: (site) => site.pages.pop() }
    const all = { 'reach-us': 'contact', 'reach-us/intro': 'contact/intro', 'reach-us/hours': 'contact/hours' }
    expect(told(was, now, remove).is).toEqual(all)
    // One section edited since: the other still says what it said.
    expect(told(was, { home: HOME, 'reach-us': { title: 'Reach us', sections: { intro: 'Come and see us', hours: HOURS } } }, remove).is).toEqual(all)
    // Nothing in it but its title, or a page in one file.
    const bare = { title: 'Tickets', redirect: '/quay' }
    expect(told({ home: HOME, tickets: bare }, { home: HOME, sail: bare }, remove).is).toEqual({ sail: 'tickets' })
    const file = (name) => ({ title: 'Guide', mode: 'atomic', sections: { [name]: HELLO } })
    expect(told({ home: HOME, guide: file('guide') }, { home: HOME, start: file('start') }, remove).is).toEqual({ start: 'guide', 'start/start': 'guide/guide' })
  })

  it('deleted it, and the developer kept a section of it on another page: that section is new there', () => {
    const { is } = told({ home: HOME, contact: CONTACT }, { home: { ...HOME, sections: { ...HOME.sections, hours: HOURS } } }, { owner: (site) => site.pages.pop() })
    expect(is).toEqual({})
  })

  it('put another page of their own at the new address: that one is the owner’s', () => {
    const own = { ...page('reach-us', { title: 'Our own', sections: { intro: TICKETS } }), $uuid: 'is the owner’s' }
    own.page_sections[0].$uuid = 'is the owner’s too'
    const { is } = told(was, now, { owner: (site) => site.pages.push(own) })
    expect(is['reach-us']).toBeUndefined()
    expect(is['reach-us/intro']).toBeUndefined()
  })
})

describe('a section', () => {
  it('renamed in its page, or put on another page that stays', () => {
    const was = { home: HOME, contact: CONTACT }
    expect(told(was, { home: HOME, contact: { title: 'Contact', sections: { hello: `${HELLO} please`, hours: HOURS } } })).toEqual({
      is: { 'contact/hello': 'contact/intro' }, said: ['contact/intro → contact/hello']
    })
    const moved = { home: { ...HOME, sections: { ...HOME.sections, hours: HOURS } }, contact: { title: 'Contact', sections: { intro: HELLO } } }
    expect(told(was, moved)).toEqual({ is: { 'home/hours': 'contact/hours' }, said: ['contact/hours → home/hours'] })
  })

  it('⭐ of a page that leaves a redirect at its old address: the page there stays, its sections go', () => {
    const was = { home: HOME, contact: { title: 'Contact', sections: { intro: HELLO, call: CALL } }, team: { title: 'The crew', sections: { intro: CREW, call: CALL } } }
    const now = { ...was, contact: { title: 'Contact', redirect: '/reach-us' }, 'reach-us': was.contact }
    // The call to action stands on another page as well, and goes with the section beside it.
    expect(told(was, now).is).toEqual({ 'reach-us/intro': 'contact/intro', 'reach-us/call': 'contact/call' })
  })

  it('⛔ that says what others on the site say isn’t one that moved to an unrelated page', () => {
    const was = { home: { ...HOME, sections: { ...HOME.sections, book: CALL } }, contact: { title: 'Contact', sections: { intro: HELLO, call: CALL } } }
    const now = { home: was.home, tickets: { title: 'Tickets', sections: { buy: TICKETS, join: CALL } } }
    expect(told(was, now)).toEqual(nothing)
  })

  it('of the layout, and never one of a page', () => {
    expect(told([{ home: HOME }, { footer: HOURS }], [{ home: HOME }, { bottom: `${HOURS} again` }]).is).toEqual({ 'layout/bottom': 'layout/footer' })
    expect(told([{ home: HOME }, { footer: HOURS }], [{ home: { ...HOME, sections: { ...HOME.sections, footer: HOURS } } }, {}])).toEqual(nothing)
  })
})

describe('anything else is new', () => {
  it('a different page where another was deleted', () => {
    expect(told({ home: HOME, contact: CONTACT }, { home: HOME, tickets: { title: 'Tickets', sections: { intro: TICKETS, prices: CREW } } })).toEqual(nothing)
  })

  it('⛔ alike in options and section types, or in a title, and in nothing they say', () => {
    const one = (title, words) => ({ title, sections: { body: words } })
    const was = { home: HOME, guides: { title: 'Guides', pages: { overview: one('Overview', HELLO) } }, api: { title: 'Reference' } }
    const now = { home: HOME, guides: { title: 'Guides' }, api: { title: 'Reference', pages: { overview: one('Overview', TICKETS) } } }
    expect(told(was, now)).toEqual(nothing)
  })

  it('a copy, even while a page like it goes', () => {
    const was = { home: HOME, contact: CONTACT }
    expect(told(was, { ...was, visit: CONTACT })).toEqual(nothing)
    const boat = (name) => ({ title: `The ${name}`, sections: { intro: `${CREW}. She sails at dawn, whatever the weather, with room for twelve. ${name}`, hours: HOURS } })
    const boats = { home: HOME, heron: boat('heron'), gull: { ...boat('gull'), sections: { ...boat('gull').sections, more: TICKETS } } }
    expect(told(boats, { home: HOME, heron: boats.heron, swift: { ...boats.heron, title: 'The swift' } })).toEqual(nothing)
  })

  it('a new page in the place of one that moved: the page at its path is that page', () => {
    const now = { home: HOME, contact: { title: 'Contact', sections: { form: TICKETS } }, 'reach-us': CONTACT }
    const { is } = told({ home: HOME, contact: CONTACT }, now)
    expect(is).toEqual({ 'reach-us/intro': 'contact/intro', 'reach-us/hours': 'contact/hours' })
  })

  it('two that say the same words: neither can be told from the other', () => {
    const soon = { title: 'Coming soon' }
    expect(told({ home: HOME, one: soon, two: soon }, { home: HOME, three: soon, four: soon })).toEqual(nothing)
  })

  it('⭐ one that reads like a page the owner added in the app, which these files never had', () => {
    const own = { ...page('jobs', { title: 'Jobs', sections: { intro: CREW } }), $uuid: 'is the owner’s' }
    own.page_sections[0].$uuid = 'is the owner’s too'
    const now = { home: HOME, contact: CONTACT, careers: { title: 'Careers', sections: { intro: `${CREW} today` } } }
    // A push names the owner's page in `sync.json` as well, though no file here is it.
    const added = { 'pages/jobs/page.yml': 'is the owner’s', 'pages/jobs/intro.md': 'is the owner’s too' }
    expect(told({ home: HOME, contact: CONTACT }, now, { owner: (site) => site.pages.push(own), added })).toEqual(nothing)
  })

  it('nothing gone, or nothing new', () => {
    expect(told({ home: HOME }, { home: HOME, contact: CONTACT })).toEqual(nothing)
    expect(told({ home: HOME, contact: CONTACT }, { home: HOME })).toEqual(nothing)
  })
})

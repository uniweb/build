/**
 * ⭐ WHAT A SITE'S OWNER DOES TO A PAGE IN THE APP TAKES THE PAGE'S FILES WITH IT, AND NO PICTURE THE SITE
 * SHOWS IS LEFT WITHOUT ITS FILE.
 *
 * A page's directory holds more than a push sends: its pictures, a draft, a readme, the comments and the keys
 * of the author's own in its `page.yml`, the number that orders it. A page renamed in the app, or put under
 * another, is the same page, so its directory goes along as it is, and so do the pages under it.
 *
 * ⛔ Until 2026-12-29, in a repository, a pull wrote such a page as a new one and deleted the directory it was
 * in. The text then named a picture that was gone, and the next push of that text took the picture off the
 * site (measured on a local backend with the app and the released CLI). The same happened to a picture on a
 * page pasted in the app once the first page was deleted, and to one in a directory the developer had renamed,
 * since `sync.json` still listed where it was.
 *
 * The site here is pushed by the producer, its media swapped for the addresses a backend serves them at, and
 * pulled into the same copy as a pull in a repository runs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import yaml from 'js-yaml'
import { computeHash } from '../src/i18n/hash.js'
import { collectUnitUuids, emitSyncPackages, readBackendState, readZip, servedFingerprint, setBackendMap, siteContentDocumentToProject, updateBackendMap } from '../src/uwx/index.js'

const BACKEND = 'http://localhost:8080'
let dir
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'uwx-page-moves-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const put = (files) => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
}
const read = (rel) => readFileSync(join(dir, rel), 'utf8')
const has = (rel) => existsSync(join(dir, rel))
const config = (rel) => yaml.load(read(rel))
const all = (at) => (existsSync(at) ? readdirSync(at).sort().flatMap((n) => (statSync(join(at, n)).isDirectory() ? all(join(at, n)) : [join(at, n)])) : [])
const filesIn = (rel) => all(join(dir, rel)).map((f) => relative(dir, f))
const text = (heading, more = '') => `---\ntype: Section\n---\n\n# ${heading}\n\nWords of ${heading}.\n${more}`
const svg = (what) => `<svg><title>${what}</title></svg>`

const SITE = {
  'site.yml': "name: S\nfoundation: '@acme/base@1.0.0'\nindex: home\n",
  'package.json': '{"name":"s"}',
  'pages/home/page.yml': 'title: Home\n',
  'pages/home/1-hero.md': text('Hero'),
  'pages/2-about/page.yml': '# Ask Ana before changing the title.\ntitle: About\nowner_team: brand\n',
  'pages/2-about/1-intro.md': '---\n# short, please\ntype: Section\n---\n\n# Intro\n\nWords.\n',
  'pages/2-about/2-more.md': text('More', '\n![Our team](./team.svg)\n'),
  'pages/2-about/team.svg': svg('team'),
  'pages/2-about/_draft.md': 'Not ready.\n',
  'pages/2-about/README.md': 'How this page is kept.\n',
  'pages/2-about/1-jobs/page.yml': '# open ones only\ntitle: Jobs\n',
  'pages/2-about/1-jobs/1-list.md': text('List', '\n![A desk](./_media/desk.svg)\n'),
  'pages/2-about/1-jobs/_media/desk.svg': svg('desk'),
  'pages/3-contact/page.yml': 'title: Contact\n',
  'pages/3-contact/1-form.md': text('Form'),
  'pages/guide/folder.yml': 'title: Guide\n',
  'pages/guide/1-install.md': '# Install\n\nRun it.\n\n![A screen](./screen.svg)\n',
  'pages/guide/2-start.md': '---\n# the first steps\nlabel: Start\n---\n\n# Start\n\nBegin here.\n',
  'pages/guide/screen.svg': svg('screen'),
  'pages/guide/_notes.md': 'Notes.\n',
}

// ─── the site as a backend holds it, and what its owner does there ───────────

const slugOf = (r) => r.slug?.en ?? r.slug
let minted = 0
const uuid = () => `0192f00a-0000-7000-8000-${(++minted).toString(16).padStart(12, '0')}`
/** Push these files: the document as the backend stores it, `$uuid`s and all. `known`, the document it had. */
async function push(known = null) {
  const emit = (more) => emitSyncPackages(dir, { resolveModel: async () => null, sendAll: true, ...more })
  const { localFiles } = await emit()
  const uploaded = Object.fromEntries(localFiles.map(({ ref, path }) => [ref, { id: createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12), ext: 'svg' }]))
  updateBackendMap(dir, BACKEND, 'assets', uploaded)
  const assets = readBackendState(dir, BACKEND).assets || {}
  const pkg = await emit({ assetIds: assets, assetRewrite: Object.fromEntries(Object.entries(assets).map(([ref, a]) => [ref, `https://cdn.test/${a.id}.${a.ext}`])) })
  const doc = JSON.parse(readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8'))
  const were = known ? collectUnitUuids(known) : {}
  return stamp(doc, were)
}
function stamp(doc, were = {}) {
  const walk = (records, at) => {
    for (const r of records || []) {
      const here = `${at}/${slugOf(r)}`
      r.$uuid ??= were[`${here}/page.yml`] ?? were[`${here}/folder.yml`] ?? uuid()
      const sections = (list) => {
        for (const s of list || []) {
          s.$uuid ??= were[`${here}/${s.stable_id}.md`] ?? uuid()
          sections(s.$children)
        }
      }
      sections(r.page_sections)
      walk(r.$children, here)
    }
  }
  walk(doc.pages, 'pages')
  return doc
}
const at = (doc, route) => {
  let list = doc.pages
  let page = null
  for (const seg of route.split('/')) {
    page = list.find((r) => slugOf(r) === seg)
    if (page) list = page.$children || []
  }
  return page
}
const listOf = (doc, page) => {
  const find = (list) => (list.includes(page) ? list : list.map((r) => find(r.$children || [])).find(Boolean))
  return find(doc.pages)
}
const remove = (doc, page) => {
  const list = listOf(doc, page)
  list.splice(list.indexOf(page), 1)
  return page
}
const under = (parent, page) => (parent.$children ??= []).push(page)
/** What the app's Paste makes of a page: a new one, its sections with no name of their own. */
const pasted = (page, slug) => {
  const copy = JSON.parse(JSON.stringify(page), (key, value) => (['$uuid', '$id', 'stable_id'].includes(key) ? undefined : value))
  return { ...copy, slug: { en: slug } }
}
/** The pull, as it runs in a repository: `before` is what this copy last synced. */
const pull = (doc, before, more = {}) =>
  siteContentDocumentToProject({ document: structuredClone(stamp(doc)), siteRoot: dir, backend: BACKEND, prune: true, priorItems: collectUnitUuids(before), ...more })
/** Push the site, let its owner act on it, and pull. */
async function whenTheOwner(act, files = {}, more = {}) {
  put({ ...SITE, ...files })
  const doc = await push()
  const before = structuredClone(doc)
  act(doc)
  return { doc, report: pull(doc, before, more) }
}

/** Each picture the files show, and whether its file is there. */
const pictures = () =>
  Object.fromEntries(
    [...filesIn('pages'), ...filesIn('layout')].filter((f) => f.endsWith('.md')).flatMap((f) =>
      [...read(f).matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map(([, ref]) => [
        `${f} ${ref}`,
        existsSync(ref.startsWith('/') ? join(dir, 'public', ref) : resolve(dir, dirname(f), ref)),
      ])
    )
  )
const everyPictureIsThere = () => {
  const shown = pictures()
  expect(Object.values(shown).length).toBeGreaterThan(0)
  expect(Object.entries(shown).filter(([, there]) => !there)).toEqual([])
  return Object.keys(shown)
}
/** And the site after the next push: what it shows is what it showed. */
const served = (doc) => [...new Set([...JSON.stringify(doc).matchAll(/https:\/\/cdn\.test\/[a-f0-9]+\.svg/g)].map(([url]) => url))].sort()
async function andThePushAfterIt(doc) {
  const next = await push(doc)
  expect(served(next)).toEqual(served(doc))
  return next
}

describe('⭐ a page renamed or moved in the app takes its directory with it', () => {
  it('renamed: everything kept in it is there, and nothing else changed', async () => {
    const { doc, report } = await whenTheOwner((doc) => {
      at(doc, 'about').slug = { en: 'company' }
    })
    expect(filesIn('pages/2-company')).toEqual(
      Object.keys(SITE).filter((f) => f.startsWith('pages/2-about/')).map((f) => f.replace('2-about', '2-company')).sort()
    )
    for (const rel of filesIn('pages/2-company')) expect(read(rel), rel).toBe(SITE[rel.replace('2-company', '2-about')])
    expect(has('pages/2-about')).toBe(false)
    expect(read('site.yml')).toBe(SITE['site.yml'])
    expect(report.renamed).toEqual([{ from: join(dir, 'pages/2-about'), to: join(dir, 'pages/2-company') }])
    everyPictureIsThere()
    await andThePushAfterIt(doc)
  })

  it('renamed, with a title: the author’s comment and key stay beside the new one', async () => {
    await whenTheOwner((doc) => {
      Object.assign(at(doc, 'about'), { slug: { en: 'company' }, title: { en: 'Company' } })
    })
    expect(read('pages/2-company/page.yml')).toBe('# Ask Ana before changing the title.\ntitle: Company\nowner_team: brand\n')
  })

  it('put under another page: its number, which orders it among pages it is no longer with, goes', async () => {
    const { doc } = await whenTheOwner((doc) => under(at(doc, 'contact'), remove(doc, at(doc, 'about'))))
    expect(has('pages/2-about')).toBe(false)
    expect(filesIn('pages/3-contact/about')).toHaveLength(9)
    expect(read('pages/3-contact/about/2-more.md')).toBe(SITE['pages/2-about/2-more.md'])
    everyPictureIsThere()
    await andThePushAfterIt(doc)
  })

  it('a page under it taken out as it is renamed: each goes where it is now', async () => {
    const { doc } = await whenTheOwner((doc) => {
      const about = at(doc, 'about')
      about.slug = { en: 'company' }
      doc.pages.push(remove(doc, at(doc, 'company/jobs')))
    })
    expect(filesIn('pages/jobs')).toEqual(['pages/jobs/1-list.md', 'pages/jobs/_media/desk.svg', 'pages/jobs/page.yml'])
    expect(has('pages/2-company/1-jobs')).toBe(false)
    expect(read('pages/jobs/page.yml')).toMatch(/^# open ones only\n/)
    everyPictureIsThere()
    await andThePushAfterIt(doc)
  })

  it('put under a page that is new, and one put under what was below it', async () => {
    const { doc } = await whenTheOwner((doc) => {
      const [about, jobs] = [at(doc, 'about'), at(doc, 'about/jobs')]
      remove(doc, jobs)
      remove(doc, about)
      under(jobs, about)
      doc.pages.push({ slug: { en: 'firm' }, title: { en: 'Firm' }, mode: 'regular', $children: [jobs] })
    })
    expect(read('pages/firm/page.yml')).toBe('title: Firm\n')
    expect(read('pages/firm/jobs/about/2-more.md')).toBe(SITE['pages/2-about/2-more.md'])
    expect(has('pages/firm/jobs/about/_draft.md')).toBe(true)
    expect(has('pages/firm/jobs/_media/desk.svg')).toBe(true)
    expect(filesIn('pages').filter((f) => /2-about|1-jobs/.test(f))).toEqual([])
    everyPictureIsThere()
    await andThePushAfterIt(doc)
  })

  it('two pages that trade names trade directories', async () => {
    await whenTheOwner((doc) => {
      const [about, contact] = [at(doc, 'about'), at(doc, 'contact')]
      about.slug = { en: 'contact' }
      contact.slug = { en: 'about' }
    })
    expect(read('pages/2-contact/2-more.md')).toBe(SITE['pages/2-about/2-more.md'])
    expect(has('pages/2-contact/_draft.md')).toBe(true)
    expect(read('pages/3-about/1-form.md')).toBe(SITE['pages/3-contact/1-form.md'])
    expect(readdirSync(join(dir, 'pages')).sort()).toEqual(['2-contact', '3-about', 'guide', 'home'])
    everyPictureIsThere()
  })

  for (const first of [true, false]) {
    it(`a new page at the address it leaves, ${first ? 'before' : 'after'} it in the list, is a new page`, async () => {
      const { doc } = await whenTheOwner((doc) => {
        at(doc, 'about').slug = { en: 'company' }
        const page = { slug: { en: 'about' }, title: { en: 'About, again' }, mode: 'regular', page_sections: [] }
        doc.pages.splice(first ? 1 : 2, 0, page)
      })
      expect(filesIn('pages/about')).toEqual(['pages/about/page.yml'])
      expect(read('pages/about/page.yml')).toMatch(/title: About, again/)
      expect(filesIn('pages/2-company')).toHaveLength(9)
      await andThePushAfterIt(doc)
    })
  }

  it('one that takes the address of a page the owner deleted: that one’s files go, and its own are there', async () => {
    const { doc, report } = await whenTheOwner((doc) => {
      remove(doc, at(doc, 'contact'))
      at(doc, 'about').slug = { en: 'contact' }
    })
    expect(report.pagesRemoved).toEqual([join(dir, 'pages/3-contact')])
    expect(has('pages/3-contact')).toBe(false)
    expect(read('pages/2-contact/2-more.md')).toBe(SITE['pages/2-about/2-more.md'])
    expect(has('pages/2-contact/1-form.md')).toBe(false)
    everyPictureIsThere()
    await andThePushAfterIt(doc)
  })

  it('a page of one file, in folder mode: its file takes the name, with its number and its comment', async () => {
    const { doc, report } = await whenTheOwner((doc) => {
      at(doc, 'guide/start').slug = { en: 'first-steps' }
    })
    expect(report.held).toEqual([])
    expect(filesIn('pages/guide')).toEqual(['1-install.md', '2-first-steps.md', '_notes.md', 'folder.yml', 'screen.svg'].map((f) => `pages/guide/${f}`))
    expect(read('pages/guide/2-first-steps.md')).toMatch(/^---\n# the first steps\nlabel: Start\n/)
    await andThePushAfterIt(doc)
  })

  it('a whole guide moved under another page stays one, its notes and its picture with it', async () => {
    const { doc } = await whenTheOwner((doc) => under(at(doc, 'contact'), remove(doc, at(doc, 'guide'))))
    expect(filesIn('pages/3-contact/guide')).toHaveLength(5)
    expect(read('pages/3-contact/guide/1-install.md')).toBe(SITE['pages/guide/1-install.md'])
    everyPictureIsThere()
    await andThePushAfterIt(doc)
  })

  it('…and a directory in folder mode only because of where it was says so where it lands', async () => {
    const files = { 'pages/guide/topics/routes.md': '# Routes\n\nHere.\n', 'pages/guide/topics/map.svg': svg('map') }
    const { doc } = await whenTheOwner((doc) => doc.pages.push(remove(doc, at(doc, 'guide/topics'))), files)
    expect(has('pages/topics/folder.yml')).toBe(true)
    expect(read('pages/topics/routes.md')).toBe(files['pages/guide/topics/routes.md'])
    expect(has('pages/topics/map.svg')).toBe(true)
    expect(has('pages/topics/page.yml')).toBe(false)
    await andThePushAfterIt(doc)
  })

  it('one whose address something else has here keeps its directory out of the way: it is written there as any page is', async () => {
    const own = { 'pages/manual/page.yml': 'title: Ours\n', 'pages/manual/1-ours.md': text('Ours') }
    put({ ...SITE, ...own })
    const doc = await push()
    const before = structuredClone(doc)
    remove(doc, at(doc, 'manual')) // a page of the developer's own, which the backend never had
    const known = collectUnitUuids(doc)
    at(doc, 'contact').slug = { en: 'manual' }
    const report = pull(doc, before, { priorItems: known })
    expect(report.renamed.map(({ from }) => relative(dir, from))).toEqual(['pages/3-contact/1-form.md']) // its section alone
    expect(config('pages/manual/page.yml').title).toBe('Contact')
    expect(has('pages/3-contact')).toBe(false)
  })

  it('…nor stops on a directory whose name differs only in case, where the disk makes them one', async () => {
    const { doc } = await whenTheOwner((doc) => {
      at(doc, 'home').slug = { en: 'welcome' }
      const about = at(doc, 'about')
      about.$children = []
    }, { 'pages/Welcome/notes.txt': 'Not a page of the site.\n', 'pages/home/1-hero.md': text('Hero', '\n![Us](./us.svg)\n'), 'pages/home/us.svg': svg('us') })
    everyPictureIsThere()
    expect(doc).toBeTruthy()
  })

  it.skipIf(process.getuid?.() === 0)('one the system won’t move leaves every file where it was, and says so', async () => {
    put(SITE)
    const doc = await push()
    const before = structuredClone(doc)
    const files = filesIn('pages')
    under(at(doc, 'contact'), remove(doc, at(doc, 'about')))
    chmodSync(join(dir, 'pages/3-contact'), 0o555)
    try {
      expect(() => pull(doc, before)).toThrow(/Could not move a page's files .*They are where they were/)
    } finally {
      chmodSync(join(dir, 'pages/3-contact'), 0o755)
    }
    expect(filesIn('pages')).toEqual(files)
    expect(readdirSync(join(dir, 'pages')).sort()).toEqual(['2-about', '3-contact', 'guide', 'home'])
    pull(doc, before)
    expect(filesIn('pages/3-contact/about')).toHaveLength(9)
  })

  it('CONTROL — a page deleted, or that changes form, is said to be gone from its directory; one that moves is not', async () => {
    const { report } = await whenTheOwner((doc) => {
      remove(doc, at(doc, 'contact'))
      at(doc, 'about').slug = { en: 'company' }
      const jobs = remove(doc, at(doc, 'company/jobs'))
      jobs.mode = 'atomic'
      under(at(doc, 'guide'), jobs)
    })
    expect(report.held).toEqual([])
    expect(has('pages/guide/jobs.md')).toBe(true)
    expect(report.pagesRemoved.map((p) => relative(dir, p)).sort()).toEqual(['pages/2-company/1-jobs', 'pages/3-contact'])
  })

  it('CONTROL — with nothing done in the app, no file changes', async () => {
    const { report } = await whenTheOwner(() => {})
    for (const [rel, body] of Object.entries(SITE)) expect(read(rel), rel).toBe(body)
    expect(report.renamed).toEqual([])
    expect(filesIn('pages')).toHaveLength(Object.keys(SITE).filter((f) => f.startsWith('pages/')).length)
  })

  it('CONTROL — without a word of where each page was, a pull writes the page where it is now', async () => {
    put(SITE)
    const doc = await push()
    at(doc, 'about').slug = { en: 'company' }
    siteContentDocumentToProject({ document: structuredClone(doc), siteRoot: dir, backend: BACKEND, prune: true, priorItems: {} })
    expect(has('pages/company/intro.md')).toBe(true)
  })
})

describe('⭐ what names the page follows it', () => {
  const LISTED = (list) => ({ 'site.yml': SITE['site.yml'] + `# the menu\npages: ${list}\n` })
  const listed = () => config('site.yml').pages

  it('its level’s list, whether it names every page or leaves room for the rest', async () => {
    for (const [list, now] of [['[home, about, contact]', ['home', 'company', 'contact']], ['[home, about, ...]', ['home', 'company', '...']]]) {
      await whenTheOwner((doc) => {
        at(doc, 'about').slug = { en: 'company' }
      }, LISTED(list))
      expect(listed()).toEqual(now)
      expect(read('site.yml')).toContain('# the menu\n')
      expect(config('pages/2-company/page.yml').hideIn).toBeUndefined()
      rmSync(join(dir, 'pages'), { recursive: true })
      rmSync(join(dir, 'sync.json'))
    }
  })

  it('and the list of the page it is under', async () => {
    await whenTheOwner((doc) => {
      at(doc, 'about/jobs').slug = { en: 'careers' }
    }, { 'pages/2-about/page.yml': 'title: About\npages: [jobs, ...]\n' })
    expect(config('pages/2-about/page.yml').pages).toEqual(['careers', '...'])
  })

  it('a page deleted or put elsewhere is no longer named, and one put there by its owner shows', async () => {
    await whenTheOwner((doc) => {
      remove(doc, at(doc, 'contact'))
      doc.pages.push(remove(doc, at(doc, 'about/jobs')))
    }, { ...LISTED('[home, about, contact, guide]'), 'pages/2-about/page.yml': 'title: About\npages: [jobs, ...]\n' })
    expect(listed()).toEqual(['home', 'about', 'guide', 'jobs'])
    expect(config('pages/jobs/page.yml').hideIn).toBeUndefined()
    expect(config('pages/2-about/page.yml').pages).toEqual(['...'])
  })

  it('one that takes a deleted page’s name is named once', async () => {
    await whenTheOwner((doc) => {
      remove(doc, at(doc, 'contact'))
      at(doc, 'about').slug = { en: 'contact' }
    }, LISTED('[home, about, contact, guide]'))
    expect(listed()).toEqual(['home', 'contact', 'guide'])
  })

  it('one that comes in a deleted page’s place has its place in the list', async () => {
    await whenTheOwner((doc) => {
      const page = { slug: { en: 'contact' }, title: { en: 'Write to us' }, mode: 'regular', page_sections: [] }
      doc.pages.splice(doc.pages.indexOf(remove(doc, at(doc, 'contact'))) + 2, 0, page)
    }, LISTED('[home, contact, about, guide]'))
    expect(listed()).toEqual(['home', 'contact', 'about', 'guide'])
  })

  it('a mount renamed in the app is named in the list by its new name', async () => {
    const files = { 'site.yml': `${SITE['site.yml']}pages: [home, docs, about, contact, guide]\npaths:\n  pages/docs: manual\n`, 'manual/1-use.md': '# Use\n\nLike this.\n' }
    await whenTheOwner((doc) => {
      at(doc, 'docs').slug = { en: 'help' }
    }, files, { writableMounts: ['docs'] })
    expect(config('site.yml')).toMatchObject({ pages: ['home', 'help', 'about', 'contact', 'guide'], paths: { 'pages/help': 'manual' } })
  })

  it('its address in each language, and a branch the site doesn’t translate, in `site.yml`', async () => {
    const I18N = { 'site.yml': `${SITE['site.yml']}languages: [en, fr]\ni18n:\n  exclude: [about/jobs, /contact]\n  # ours\n  routeTranslations:\n    fr:\n      /about: /a-propos\n      /about/jobs: /a-propos/emplois\n      /contact: /ecrire\n` }
    await whenTheOwner((doc) => {
      at(doc, 'about').slug.en = 'company'
      remove(doc, at(doc, 'contact'))
    }, I18N)
    expect(config('site.yml').i18n).toEqual({ exclude: ['company/jobs'], routeTranslations: { fr: { '/company': '/a-propos', '/company/jobs': '/a-propos/emplois' } } })
    expect(read('site.yml')).toContain('  # ours\n')
  })

  it('…and what named only pages that are gone goes, the rest of the file as it was', async () => {
    const I18N = (more) => ({ 'site.yml': `# the site\n${SITE['site.yml']}languages: [en, fr] # both\ni18n:\n${more}` })
    await whenTheOwner((doc) => remove(doc, at(doc, 'contact')), I18N('  exclude: [/contact]\n  routeTranslations:\n    fr:\n      /contact: /ecrire\n  localesDir: words\n'))
    expect(read('site.yml')).toBe(I18N('  localesDir: words\n')['site.yml'])
    rmSync(join(dir, 'pages'), { recursive: true })
    rmSync(join(dir, 'sync.json'))
    await whenTheOwner((doc) => remove(doc, at(doc, 'contact')), I18N('  exclude: [/contact]\n'))
    expect(read('site.yml')).toBe(I18N('')['site.yml'].replace('i18n:\n', ''))
    rmSync(join(dir, 'pages'), { recursive: true })
    rmSync(join(dir, 'sync.json'))
    const empty = I18N('  exclude: []\n  routeTranslations: { fr: {} }\n')
    await whenTheOwner((doc) => remove(doc, at(doc, 'contact')), empty)
    expect(read('site.yml')).toBe(empty['site.yml'])
  })

  it('⭐ a branch the site keeps from agents, which would be open to them under its new address', async () => {
    const AGENTS = (more) => ({ 'site.yml': `${SITE['site.yml']}agents:\n${more}` })
    await whenTheOwner((doc) => {
      at(doc, 'about').slug.en = 'company'
      remove(doc, at(doc, 'contact'))
    }, AGENTS('  # not for them\n  exclude: [/about/jobs, contact, /guide]\n  knowledge: true\n'))
    expect(config('site.yml').agents).toEqual({ exclude: ['/company/jobs', '/guide'], knowledge: true })
    expect(read('site.yml')).toContain('  # not for them\n')
    // CONTROL: one that says yes or no names no page, and one whose pages stay is left as it is written.
    for (const said of ['agents: false\n', 'agents: { exclude: [ /contact ] }\n']) {
      rmSync(join(dir, 'pages'), { recursive: true })
      rmSync(join(dir, 'sync.json'))
      await whenTheOwner((doc) => { at(doc, 'about').slug.en = 'company' }, { 'site.yml': SITE['site.yml'] + said })
      expect(read('site.yml')).toContain(said)
    }
  })

  it('a mount’s, too', async () => {
    const files = {
      'site.yml': `${SITE['site.yml']}languages: [en, fr]\ni18n:\n  exclude: [/docs/api]\npaths:\n  pages/docs: manual\n`,
      'manual/1-use.md': '# Use\n\nLike this.\n',
      'manual/api/1-calls.md': '# Calls\n\nThese.\n',
      'locales/freeform/fr/pages/docs/use/use.md': '# Emploi\n\nComme ceci.\n\nPuis cela.\n',
    }
    await whenTheOwner((doc) => {
      at(doc, 'docs').slug = { en: 'help' }
    }, files, { writableMounts: ['docs'] })
    expect(config('site.yml').i18n).toEqual({ exclude: ['/help/api'] })
    expect(filesIn('locales/freeform/fr').filter((f) => f.endsWith('.md'))).toEqual(['locales/freeform/fr/pages/help/use/use.md'])
  })

  it('its translations, when its files change form too', async () => {
    const files = { 'site.yml': SITE['site.yml'] + 'languages: [en, fr]\n', 'locales/freeform/fr/pages/guide/start/start.md': '# Départ\n\nIci.\n\nPuis là.\n' }
    await whenTheOwner((doc) => {
      const page = remove(doc, at(doc, 'guide/start'))
      page.mode = 'regular'
      doc.pages.push(page)
    }, files)
    expect(has('pages/start/page.yml')).toBe(true)
    expect(filesIn('locales/freeform/fr').filter((f) => f.endsWith('.md'))).toEqual(['locales/freeform/fr/pages/start/start.md'])
  })

  it('its translations: a section translated whole, and an override for that page alone', async () => {
    const files = {
      'site.yml': SITE['site.yml'] + 'languages: [en, fr]\n',
      'locales/freeform/fr/pages/about/more.md': '# Plus\n\nD’autres mots, et un paragraphe à nous.\n\nEncore un.\n\n![Notre équipe](./team.svg)\n',
      'locales/freeform/fr/pages/about/jobs/list.md': '# Liste\n\nUn.\n\nDeux.\n\nTrois.\n',
      'locales/fr.json': `${JSON.stringify({ [computeHash('Intro')]: { default: 'Introduction', overrides: { '/about:intro': 'Présentation' } } }, null, 2)}\n`,
    }
    await whenTheOwner((doc) => {
      at(doc, 'about').slug = { en: 'company', fr: 'entreprise' }
    }, files)
    expect(filesIn('locales/freeform/fr').filter((f) => f.endsWith('.md'))).toEqual(['company/jobs/list.md', 'company/more.md'].map((f) => `locales/freeform/fr/pages/${f}`))
    expect(read('locales/freeform/fr/pages/company/more.md')).toBe(files['locales/freeform/fr/pages/about/more.md'])
    expect(JSON.parse(read('locales/fr.json'))[computeHash('Intro')].overrides).toEqual({ '/company:intro': 'Présentation' })
  })
})

describe('⭐ a picture the site shows keeps its file', () => {
  it('one another page shows from the directory that moved', async () => {
    const { doc } = await whenTheOwner((doc) => {
      at(doc, 'about').slug = { en: 'company' }
    }, { 'pages/home/1-hero.md': text('Hero', '\n![Our team](../2-about/team.svg)\n') })
    expect(everyPictureIsThere()).toContain('pages/home/1-hero.md ../2-company/team.svg')
    await andThePushAfterIt(doc)
  })

  it('one on a page pasted in the app, once the first page is deleted: it goes beside the text that shows it', async () => {
    const { doc } = await whenTheOwner((doc) => {
      const about = at(doc, 'about')
      const copy = pasted(about, 'about-copy')
      copy.$children = []
      doc.pages.push(copy)
      remove(doc, about)
    })
    expect(has('pages/2-about')).toBe(false)
    expect(filesIn('pages/about-copy').filter((f) => f.endsWith('.svg'))).toEqual(['pages/about-copy/team.svg'])
    expect(everyPictureIsThere()).toContain('pages/about-copy/section-2.md ./team.svg')
    expect(filesIn('pages').some((f) => f.endsWith('desk.svg'))).toBe(false)
    await andThePushAfterIt(doc)
  })

  it('…and renamed to the first one’s address', async () => {
    const { doc } = await whenTheOwner((doc) => {
      const about = at(doc, 'about')
      const copy = pasted(about, 'about')
      copy.$children = []
      doc.pages.push(copy)
      remove(doc, about)
    })
    everyPictureIsThere()
    await andThePushAfterIt(doc)
  })

  it('one in a section pasted on Home, beside a file of that name which is another picture', async () => {
    const { doc } = await whenTheOwner((doc) => {
      const [about, home] = [at(doc, 'about'), at(doc, 'home')]
      home.page_sections.push(pasted(about.page_sections[1]))
      remove(doc, about)
    }, { 'pages/home/team.svg': svg('the team of 1999'), 'pages/home/1-hero.md': text('Hero', '\n![Then](./team.svg)\n') })
    expect(read('pages/home/team.svg')).toBe(svg('the team of 1999'))
    expect(everyPictureIsThere()).toContain('pages/home/section.md ./team-2.svg')
    await andThePushAfterIt(doc)
  })

  it('…and words that spell a path, on a page about files, stay the words they are', async () => {
    const { doc } = await whenTheOwner((doc) => {
      const [about, home] = [at(doc, 'about'), at(doc, 'home')]
      home.page_sections.push(pasted(about.page_sections[1]))
      remove(doc, about)
    }, { 'pages/home/1-hero.md': '---\ntype: Section\n---\n\n# Hero\n\n`pages/2-about/team.svg`\n' })
    expect(read('pages/home/1-hero.md')).toContain('`pages/2-about/team.svg`')
    await andThePushAfterIt(doc)
  })

  it('one the layout alone shows now', async () => {
    const { doc } = await whenTheOwner((doc) => {
      const about = at(doc, 'about')
      doc.layout_sections[0].content = about.page_sections[1].content
      remove(doc, about)
    }, { 'layout/header.md': '---\ntype: Header\n---\n\n# S\n' })
    expect(everyPictureIsThere()).toHaveLength(2)
    await andThePushAfterIt(doc)
  })

  it('one in a directory the developer renamed and pushed, when its text is edited in the app', async () => {
    put(SITE)
    const first = await push()
    renameSync(join(dir, 'pages/2-about'), join(dir, 'pages/2-company'))
    const doc = await push()
    const before = structuredClone(doc)
    const content = at(doc, 'company').page_sections[1].content
    ;(content.en ?? content).content.splice(1, 0, { type: 'paragraph', content: [{ type: 'text', text: 'Written in the app.' }] })
    pull(doc, before)
    expect(read('pages/2-company/2-more.md')).toBe(SITE['pages/2-about/2-more.md'].replace('# More\n', '# More\n\nWritten in the app.\n'))
    everyPictureIsThere()
    expect(Object.keys(readBackendState(dir, BACKEND).assets).filter((ref) => ref.includes('2-about'))).toEqual([])
    await andThePushAfterIt(doc)
    expect(first).toBeTruthy()
  })

  it('one a section’s option names, once the developer has renamed the directory: the push told its address for the old path alone', async () => {
    const banner = '---\ntype: Section\nthumbnail: ./team.svg\n---\n\n# Banner\n\nWords.\n'
    put({ ...SITE, 'pages/2-about/3-banner.md': banner })
    await push()
    const { id } = readBackendState(dir, BACKEND).assets['pages/2-about/team.svg']
    updateBackendMap(dir, BACKEND, 'assets', { 'pages/2-about/team.svg': { id, ext: 'svg', served: servedFingerprint(`https://cdn.test/${id}.svg`) } })
    renameSync(join(dir, 'pages/2-about'), join(dir, 'pages/2-company'))
    const doc = await push()
    const before = structuredClone(doc)
    const section = at(doc, 'company').page_sections[2]
    expect(JSON.stringify(section)).toContain(`https://cdn.test/${id}.svg`)
    section.content.en.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Written in the app.' }] })
    pull(doc, before)
    expect(read('pages/2-company/3-banner.md')).toBe(banner + '\nWritten in the app.\n')
  })

  it('one an earlier pull lost comes back beside the text that shows it', async () => {
    put(SITE)
    const doc = await push()
    const before = structuredClone(doc)
    at(doc, 'about').slug = { en: 'company' }
    // What a pull before 2026-12-29 left: the page written anew, its directory gone, and this in `sync.json`…
    const synced = structuredClone(doc)
    pull(doc, before)
    rmSync(join(dir, 'pages/2-company/team.svg'))
    writeFileSync(join(dir, 'pages/2-company/2-more.md'), SITE['pages/2-about/2-more.md'].replace('./team', '../2-about/team'))
    const { 'pages/2-company/team.svg': team, ...rest } = readBackendState(dir, BACKEND).assets
    setBackendMap(dir, BACKEND, 'assets', { ...rest, 'pages/2-about/team.svg': team })
    // …which is where a pull puts a picture the copy lacks.
    put({ 'pages/2-about/team.svg': SITE['pages/2-about/team.svg'] })
    pull(doc, synced)
    expect(has('pages/2-about')).toBe(false)
    expect(everyPictureIsThere()).toContain('pages/2-company/2-more.md ./team.svg')
    expect(readBackendState(dir, BACKEND).assets).toEqual({ ...rest, 'pages/2-company/team.svg': team })
  })

  it('CONTROL — one this copy has nowhere, or in a mounted folder a pull doesn’t write into, is listed as it was', async () => {
    put({ ...SITE, 'site.yml': `${SITE['site.yml']}paths:\n  pages/docs: manual\n`, 'manual/1-use.md': '# Use\n\nLike this.\n' })
    const doc = await push()
    const assets = { ...readBackendState(dir, BACKEND).assets, '/images/logo.svg': { id: 'L', ext: 'svg' }, 'pages/docs/_media/logo.svg': { id: 'L', ext: 'svg' }, '/images/only-there.svg': { id: 'O', ext: 'svg' } }
    setBackendMap(dir, BACKEND, 'assets', assets)
    put({ 'public/images/logo.svg': svg('logo') })
    pull(doc, doc)
    expect(readBackendState(dir, BACKEND).assets).toEqual(assets)
  })

  it('CONTROL — one the site no longer shows goes with its page', async () => {
    await whenTheOwner((doc) => remove(doc, at(doc, 'about')))
    expect(filesIn('pages').filter((f) => /team|desk/.test(f))).toEqual([])
    expect(Object.keys(readBackendState(dir, BACKEND).assets).sort()).toEqual(['pages/guide/screen.svg'])
  })
})

describe('a page the files hold in two folders', () => {
  // ⛔ Until 2026-12-29 a pull of such a project stopped on a TypeError, whatever the app had changed.
  const again = { 'pages/5-about/page.yml': 'title: About too\n', 'pages/5-about/1-more.md': text('More, too') }
  for (const [what, act] of [
    ['is edited there', (doc) => { at(doc, 'about').title = { en: 'Us' } }],
    ['is renamed there', (doc) => { at(doc, 'about').slug = { en: 'company' } }],
    ['is deleted there', (doc) => remove(doc, at(doc, 'about'))],
    ['is deleted, and another given its address', (doc) => { remove(doc, at(doc, 'about')); at(doc, 'contact').slug = { en: 'about' } }],
  ]) {
    it(`stays as it is in both when it ${what}, and the pull goes on to the rest`, async () => {
      put(SITE)
      const doc = await push()
      const before = structuredClone(doc)
      put(again)
      act(doc)
      at(doc, 'guide').title = { en: 'The guide' }
      const { leftAlone } = pull(doc, before)
      for (const rel of ['pages/2-about/page.yml', 'pages/2-about/2-more.md', 'pages/2-about/team.svg', 'pages/2-about/_draft.md']) expect(read(rel), rel).toBe(SITE[rel])
      // The words of a page under it are in one place: there, or at the new address, written with the page.
      expect(filesIn('pages').filter((f) => /\/(1-)?list\.md$/.test(f))).toHaveLength(1)
      everyPictureIsThere()
      for (const rel of Object.keys(again)) expect(read(rel), rel).toBe(again[rel])
      expect(config('pages/guide/folder.yml').title).toBe('The guide')
      if (at(doc, 'about')) expect(leftAlone).toContain('about')
    })
  }
})

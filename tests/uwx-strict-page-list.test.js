/**
 * ⭐ A STRICT `pages:` LIST KEEPS WHAT IT LEAVES OUT OUT OF THE MENUS ON EVERY LANE, AND A PULL LEAVES
 * IT THAT JOB.
 *
 * A list without `...` orders the pages it names and keeps the level's other pages routed and out of
 * every menu. Measured 2026-12-06 on published sites: the push sent the order alone, so a published
 * site showed those pages in its menus (a privacy page beside the ones the list named), and a pull that
 * rewrote the list after an order changed in the app named every page in it.
 *
 * Each pull here is checked the one way that matters: the files it leaves build the pages the app has,
 * in its order, each in or out of the menus as the app has it.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import yaml from 'js-yaml'
import { siteProjectToDocument, siteContentDocumentToProject } from '../src/uwx/index.js'
import { collectSiteContent } from '../src/site/content-collector.js'
import { parseFrontmatter } from '../src/utils/frontmatter.js'
import { updateBackendState } from '../src/uwx/sync-store.js'

let ROOT
const w = (rel, body) => {
  const p = join(ROOT, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
}
const yml = (rel) => yaml.load(readFileSync(join(ROOT, rel), 'utf8')) || {}
beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'uwx-strict-list-'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(ROOT, { recursive: true, force: true })
})

// A strict list at the root, on a page's child pages, and on a folder in folder mode.
const site = ({ root = '[home, about]', blog = '[first, third]', docs = '[intro, guides]' } = {}) => {
  w('site.yml', `name: t\nfoundation: "@acme/base@1.0.0"\npages: ${root}\n`)
  for (const n of ['home', 'about', 'contact', '2-team', 'blog']) w(`pages/${n}/hero.md`, `---\ntype: Hero\n---\n# ${n}\n`)
  w('pages/contact/page.yml', 'hideIn: [footer]\n')
  w('pages/blog/page.yml', `pages: ${blog}\n`)
  for (const n of ['first', 'second', 'third']) w(`pages/blog/${n}/hero.md`, `---\ntype: Hero\n---\n# ${n}\n`)
  w('pages/docs/folder.yml', `pages: ${docs}\n`)
  w('pages/docs/intro.md', '# Intro\n')
  w('pages/docs/setup.md', '# Setup\n')
  w('pages/docs/guides/a.md', '# A\n')
  w('pages/docs/extra/b.md', '# B\n')
}

// Each page by where it sits, in the order of the pages, `(out)` when it is out of every menu: as the
// build makes it from the files, and as a document has it.
const fromBuild = async () =>
  (await collectSiteContent(ROOT, {})).pages.map((p) => `${(p.sourcePath || p.route).slice(1)}${p.hideIn?.includes('*') ? ' (out)' : ''}`)
const fromDocument = (doc) => {
  const out = []
  const walk = (records, parent) => {
    for (const r of records || []) {
      const path = parent ? `${parent}/${r.slug.en}` : r.slug.en
      out.push(`${path}${r.hide_in?.includes('*') ? ' (out)' : ''}`)
      walk(r.$children, path)
    }
  }
  walk(doc.pages, '')
  return out
}

// Every file of the site, with its bytes.
const snapshot = () => {
  const files = {}
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (name === '.uniweb') continue
      if (statSync(p).isDirectory()) walk(p)
      else files[relative(ROOT, p)] = readFileSync(p, 'utf8')
    }
  }
  walk(ROOT)
  return files
}

const level = (doc, ...slugs) => slugs.reduce((records, slug) => records.find((r) => r.slug.en === slug).$children, doc.pages)
const record = (doc, path) => {
  const slugs = path.split('/')
  return (slugs.length > 1 ? level(doc, ...slugs.slice(0, -1)) : doc.pages).find((r) => r.slug.en === slugs.at(-1))
}
const move = (records, slug, to) => {
  const at = records.findIndex((r) => r.slug.en === slug)
  records.splice(to, 0, ...records.splice(at, 1))
}
const pull = (doc) => siteContentDocumentToProject({ document: doc, siteRoot: ROOT, prune: true })
const frontmatter = (rel) => parseFrontmatter(readFileSync(join(ROOT, rel), 'utf8')).data ?? {}

describe('the push sends what a strict list keeps out of the menus', () => {
  it('⭐ each page a strict list leaves out goes out of every menu, as the build has it — at the root, on a page and in folder mode', async () => {
    site()
    const doc = await siteProjectToDocument(ROOT)
    expect(fromDocument(doc)).toEqual(await fromBuild())
    expect(record(doc, 'team').hide_in).toEqual(['*'])
    expect(record(doc, 'contact').hide_in).toEqual(['footer', '*'])
    expect(record(doc, 'blog/second').hide_in).toEqual(['*'])
    expect(record(doc, 'docs/setup').hide_in).toEqual(['*'])
    expect(record(doc, 'docs/extra').hide_in).toEqual(['*'])
    for (const listed of ['home', 'about', 'blog/first', 'blog/third', 'docs/intro', 'docs/guides']) {
      expect(record(doc, listed).hide_in, listed).toBeUndefined()
    }
  })

  it('a page that keeps itself out of every menu is sent so once', async () => {
    site()
    w('pages/2-team/page.yml', 'hideIn: ["*"]\n')
    expect(record(await siteProjectToDocument(ROOT), 'team').hide_in).toEqual(['*'])
  })

  it('CONTROL — a list that leaves room for the rest keeps nothing out', async () => {
    site({ root: '[home, about, ...]', blog: '[first, ...]', docs: '[intro, ...]' })
    const doc = await siteProjectToDocument(ROOT)
    expect(fromDocument(doc).filter((p) => p.endsWith('(out)'))).toEqual([])
    expect(record(doc, 'contact').hide_in).toEqual(['footer'])
  })
})

describe('a pull leaves that hiding to the list', () => {
  it('⭐ a pull of what was pushed changes no file', async () => {
    site()
    const before = snapshot()
    pull(await siteProjectToDocument(ROOT))
    expect(snapshot()).toEqual(before)
  })

  it('⭐ a page the app shows again joins the list, and the pages left out after it stay the list’s to hide', async () => {
    site({ blog: '[first]' })
    const doc = await siteProjectToDocument(ROOT)
    record(doc, 'blog/second').hide_in = undefined
    pull(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('pages/blog/page.yml').pages).toEqual(['first', 'second'])
    expect(existsSync(join(ROOT, 'pages/blog/third/page.yml'))).toBe(false)
  })

  it('a page shown again after pages the list leaves out names them too, each saying its own hiding, so the order stays the app’s', async () => {
    site()
    const doc = await siteProjectToDocument(ROOT)
    // `contact` comes after `team` and `blog` (`2-team` by its number, then by name), and a strict list
    // puts every page it leaves out after the pages it names.
    record(doc, 'contact').hide_in = ['footer']
    pull(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('site.yml').pages).toEqual(['home', 'about', 'team', 'blog', 'contact'])
    expect(yml('pages/contact/page.yml').hideIn).toEqual(['footer'])
    expect(yml('pages/2-team/page.yml').hideIn).toEqual(['*'])
    expect(yml('pages/blog/page.yml').hideIn).toEqual(['*'])
  })

  it('a page the app keeps out of the menus that the list names stays named, and says it itself', async () => {
    site()
    const doc = await siteProjectToDocument(ROOT)
    record(doc, 'about').hide_in = ['*']
    pull(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('site.yml').pages).toEqual(['home', 'about'])
    expect(yml('pages/about/page.yml').hideIn).toEqual(['*'])
  })

  it('⭐ an order changed in the app is written into the list, which still names no page it leaves out', async () => {
    site()
    const doc = await siteProjectToDocument(ROOT)
    move(level(doc, 'blog'), 'third', 0)
    pull(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('pages/blog/page.yml').pages).toEqual(['third', 'first'])
    expect(existsSync(join(ROOT, 'pages/blog/second/page.yml'))).toBe(false)
  })

  it('a page the app keeps out of the menus but puts among the named ones is named, and says its own hiding', async () => {
    site()
    const doc = await siteProjectToDocument(ROOT)
    move(level(doc, 'blog'), 'second', 1)
    pull(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('pages/blog/page.yml').pages).toEqual(['first', 'second', 'third'])
    expect(yml('pages/blog/second/page.yml').hideIn).toEqual(['*'])
  })

  it('a page made in the app joins the list', async () => {
    site()
    const doc = await siteProjectToDocument(ROOT)
    const made = { ...structuredClone(record(doc, 'blog/first')), $id: 'news', stable_id: 'news', slug: { en: 'news' }, title: { en: 'News' } }
    made.page_sections = [{ ...made.page_sections[0], $id: 'news-hero', stable_id: 'news-hero' }]
    level(doc, 'blog').splice(2, 0, made)
    pull(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('pages/blog/page.yml').pages).toEqual(['first', 'third', 'news'])
  })

  it('in folder mode, an `.md` page the app shows again joins the folder’s list, and its file says no hiding', async () => {
    site()
    const doc = await siteProjectToDocument(ROOT)
    record(doc, 'docs/setup').hide_in = undefined
    move(level(doc, 'docs'), 'setup', 2)
    pull(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('pages/docs/folder.yml').pages).toEqual(['intro', 'guides', 'setup'])
    expect(frontmatter('pages/docs/setup.md').hideIn).toBeUndefined()
  })

  it('⭐ at the root, a homepage the app puts after another page: the list opens with `...`, and each page says its own hiding', async () => {
    site()
    const doc = await siteProjectToDocument(ROOT)
    move(doc.pages, 'about', 0)
    pull(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('site.yml').pages).toEqual(['...', 'about', 'home', 'team', 'blog', 'contact', 'docs'])
    expect(yml('site.yml').index).toBe('home')
    expect(yml('pages/2-team/page.yml').hideIn).toEqual(['*'])
    expect(yml('pages/contact/page.yml').hideIn).toEqual(['footer', '*'])
  })
})

describe('a site pushed before its pushes sent the list’s hiding', () => {
  const BACKEND = 'http://localhost:8080'
  // What a backend holds of a site pushed without it: every page a strict list leaves out, shown.
  const storedBefore = async () => {
    const doc = await siteProjectToDocument(ROOT)
    const walk = (records) => {
      for (const r of records || []) {
        if (r.hide_in) r.hide_in = r.hide_in.filter((area) => area !== '*')
        if (r.hide_in?.length === 0) delete r.hide_in
        walk(r.$children)
      }
    }
    walk(doc.pages)
    return doc
  }
  const pullFrom = (doc) => siteContentDocumentToProject({ document: doc, siteRoot: ROOT, backend: BACKEND, prune: true })

  it('⭐ a copy whose pushes never sent it keeps its lists as written: the pages the site shows are theirs to hide', async () => {
    site()
    updateBackendState(ROOT, BACKEND, { site: { uuid: 'site-1' } })
    const before = snapshot()
    pullFrom(await storedBefore())
    expect(snapshot()).toEqual(before)
  })

  it('a page made in the app still joins the list there', async () => {
    site()
    updateBackendState(ROOT, BACKEND, { site: { uuid: 'site-1' } })
    const doc = await storedBefore()
    const made = { ...structuredClone(record(doc, 'blog/first')), $id: 'news', stable_id: 'news', slug: { en: 'news' }, title: { en: 'News' } }
    made.page_sections = [{ ...made.page_sections[0], $id: 'news-hero', stable_id: 'news-hero' }]
    level(doc, 'blog').splice(2, 0, made)
    pullFrom(doc)
    expect(yml('pages/blog/page.yml').pages).toEqual(['first', 'third', 'news'])
  })

  it('⭐ once its pushes send it, a page the site shows is one the app showed', async () => {
    site({ blog: '[first]' })
    updateBackendState(ROOT, BACKEND, { site: { uuid: 'site-1' }, strictListsHide: true })
    const doc = await siteProjectToDocument(ROOT)
    record(doc, 'blog/second').hide_in = undefined
    pullFrom(doc)
    expect(await fromBuild()).toEqual(fromDocument(doc))
    expect(yml('pages/blog/page.yml').pages).toEqual(['first', 'second'])
  })
})

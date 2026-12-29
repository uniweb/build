/**
 * ⭐ WHEREVER THE APP PUTS A PAGE OR A SECTION, A PULL CAN SAY IT IN THE FILES.
 *
 * A push that would undo somebody's move is refused, and its developer told to pull first. That is a way out
 * only if the pull takes the move: where the files can't say it, they are told so again after every pull.
 *
 * So for each way a project orders its pages, the owner rearranges the site at random (the same at every run)
 * by what the app offers: another order, a page put under another or taken out, a section put elsewhere on its
 * page. A pull writes the document into the files, and what they say then is what the app has.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  siteProjectToDocument, siteContentDocumentToProject, collectUnitUuids, stampUnitUuids,
  arrangementOf, movesBetween, nameMoves, unitNames, describeMoves,
} from '../src/uwx/index.js'

const ORIGIN = 'https://backend.test'
const PAGES = ['home', 'about', 'about/team', 'about/jobs', 'contact', 'press']
const DOCS = { 'folder.yml': 'title: Docs\n', '1-start.md': '# Start\n', '2-install.md': '# Install\n', 'use.md': '# Use\n', 'more/folder.yml': 'title: More\n', 'more/a.md': '# A\n', 'more/b.md': '# B\n' }
const under = (dir, files) => Object.fromEntries(Object.entries(files).map(([rel, body]) => [`${dir}/${rel}`, body]))
const MOUNT = { files: under('docs-elsewhere', DOCS), paths: 'paths:\n  pages/docs: ./docs-elsewhere\n' }
const LISTED = 'sections: [intro, more, end]\n'

// Each way a project says an order: `site`, its `site.yml`; `page`, what a page's `page.yml` adds.
const PROJECTS = {
  'a strict list': { site: 'pages: [home, about, contact, press]\n', page: LISTED },
  'a list with a rest': { site: 'index: home\npages: [home, about, ...]\n', page: LISTED },
  'numbers, and no list': { site: 'index: home\n', pages: ['1-home', '2-about', '2-about/1-team', '2-about/2-jobs', '3-contact', 'press'], page: '' },
  'an `order:` in some pages': { site: 'index: home\n', page: (i) => LISTED + (i % 2 ? `order: ${i}\n` : '') },
  'names alone': { site: 'index: home\n', page: '' },
  'sections in sections': { site: 'index: home\n', page: 'sections:\n  - intro\n  - more:\n      - end\n      - last\n', sections: ['intro', 'more', 'end', 'last'] },
  'a folder of `.md` pages': { site: 'index: home\n', page: LISTED, files: under('pages/docs', DOCS) },
  'a folder it cannot write into': { site: `index: home\n${MOUNT.paths}`, page: LISTED, files: MOUNT.files, readOnly: 'docs' },
  'one, in a strict list': { site: `pages: [home, docs, about, contact, press]\n${MOUNT.paths}`, page: LISTED, files: MOUNT.files, readOnly: 'docs' },
}

let root
const w = (rel, body) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), body)
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'uwx-arrangement-')))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

/** The project, its document with a `$uuid` on every item, and the copy's record of them. */
async function synced({ site, pages = PAGES, page, sections = ['intro', 'more', 'end'], files = {} }) {
  w('package.json', '{"name":"s"}')
  w('site.yml', `name: S\nfoundation: "@acme/base@1.0.0"\n${site}`)
  pages.forEach((at, i) => {
    w(`pages/${at}/page.yml`, `title: ${at}\n${typeof page === 'function' ? page(i) : page}`)
    sections.forEach((id, n) => w(`pages/${at}/${page ? '' : `${n + 1}-`}${id}.md`, `---\ntype: Section\n---\n\n# ${id}\n`))
  })
  for (const [rel, body] of Object.entries(files)) w(rel, body)
  const doc = await siteProjectToDocument(root)
  let n = 0
  const stamp = (list) => {
    for (const item of list || []) {
      item.$uuid = `U${++n}`
      stamp(item.page_sections)
      stamp(item.$children)
    }
  }
  stamp(doc.pages)
  const items = collectUnitUuids(doc)
  w('sync.json', JSON.stringify({ version: 1, backends: { [ORIGIN]: { site: { uuid: 'SITE' }, items } } }))
  return { doc, items }
}

// The same numbers at every run.
function numbers(seed) {
  let x = seed * 7919 + 13
  const below = (n) => {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    return Math.floor((x / 0x80000000) * n)
  }
  return { below, pick: (list) => list[below(list.length)] }
}
const slugOf = (page) => page.slug?.en ?? page.slug
const everyPage = (list, parent = null) => (list || []).flatMap((page) => [{ page, list, parent }, ...everyPage(page.$children, page)])

/** One to three moves, as the app makes them. A folder of `.md` pages holds no other page, and gives none up. */
function rearrange(doc, { below, pick }, { readOnly }) {
  const isFolder = (page) => page?.mode === 'atomic-parent'
  const shuffle = (list) => {
    const [item] = list.splice(below(list.length), 1)
    list.splice(below(list.length + 1), 0, item)
  }
  for (let left = 1 + below(3); left > 0; left--) {
    const pages = everyPage(doc.pages).filter(({ page, parent }) => !(readOnly && (isFolder(parent) || (isFolder(page) && slugOf(page) !== readOnly))))
    const act = pick(['order', 'sections', 'nested', 'under', 'out'])
    if (act === 'order') shuffle(pick(pages).list)
    if (act === 'sections') shuffle(pick(pages.filter(({ page }) => page.page_sections?.length > 1)).page.page_sections)
    if (act === 'nested') {
      const groups = pages.flatMap(({ page }) => page.page_sections || []).filter((s) => s.$children?.length > 1)
      if (groups.length) shuffle(pick(groups).$children)
    }
    if (act === 'under' || act === 'out') {
      const { page, list } = pick(pages.filter(({ page, parent }) => !isFolder(parent) && slugOf(page) !== 'home' && slugOf(page) !== readOnly))
      const within = new Set(everyPage([page]).map((e) => e.page))
      const to = act === 'out' ? doc : pick(pages.filter((e) => !within.has(e.page) && !isFolder(e.page) && !isFolder(e.parent))).page
      const target = act === 'out' ? doc.pages : (to.$children ??= [])
      if (target.some((other) => other !== page && slugOf(other) === slugOf(page))) continue
      list.splice(list.indexOf(page), 1)
      target.splice(below(target.length + 1), 0, page)
    }
  }
}

// A backend leaves a list with nothing in it out.
const asPulled = (v) =>
  Array.isArray(v)
    ? v.map(asPulled)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(['page_sections', '$children'].includes(k) && x?.length === 0)).map(([k, x]) => [k, asPulled(x)]))
      : v

describe('a pull takes the app’s arrangement, however the project says its own', () => {
  it.each(Object.entries(PROJECTS))('%s', async (_, project) => {
    let moved = 0
    for (let seed = 1; seed <= 12; seed++) {
      rmSync(root, { recursive: true, force: true })
      mkdirSync(root)
      const { doc, items } = await synced(project)
      const was = arrangementOf(doc)
      rearrange(doc, numbers(seed), project)
      const app = arrangementOf(doc)
      if (movesBetween(was, app).length) moved++

      siteContentDocumentToProject({ document: asPulled(doc), siteRoot: root, backend: ORIGIN, prune: true, priorItems: items })
      const files = await siteProjectToDocument(root)
      stampUnitUuids(files, collectUnitUuids(doc))
      const apart = movesBetween(app, arrangementOf(files))
      expect(describeMoves(nameMoves(apart, unitNames(files, doc))), `seed ${seed}`).toEqual([])
      // Nothing is missing either: what only one side holds is no move.
      expect(Object.keys(collectUnitUuids(files)).sort(), `seed ${seed}`).toEqual(Object.keys(collectUnitUuids(doc)).sort())
    }
    expect(moved).toBeGreaterThan(6)
  })
})

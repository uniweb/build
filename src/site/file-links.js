/**
 * ⭐ A LINK WRITTEN AS A FILE MEANS THE PAGE THAT FILE BECAME.
 *
 * Docs kept in a repo link to each other by file, `./deploying.md#setup`, because that is what
 * works on GitHub and in an editor. Mounted into a site those files become pages, and a browser
 * took the link as written, to `/docs/deploying.md` and a "Page not found". Nothing said so: a
 * build, doctor and a link checker all read a path and saw a path.
 *
 * So each is rewritten here to the address an author would write by hand, at build and at push,
 * since this is the one place that knows which file became which page. It costs a site nothing at
 * render. A file link that leads to no page stays as written and is named, which is the only moment
 * anyone can be told about it.
 *
 * The anchor is translated too. A link written for GitHub names GitHub's anchor for a heading, and a
 * page's heading has its own (`headingId`, `@uniweb/kit`): "it doesn't — matter" is
 * `it-doesnt--matter` on one and `it-doesn-t-matter` on the other. So is the anchor of a link to a
 * heading of the same file, `#it-doesnt--matter`. ⛔ Until 2026-12-26 only a link naming a file was
 * read, so 47 of the 230 same-page links in the framework's own docs went nowhere once published.
 *
 * ⭐ AND A PULL PUTS EACH ONE BACK AS THE FILE WROTE IT (`fileLinksIn`). ⛔ Until 2026-11-04 a pull wrote
 * the backend's page link into the file in its place, so every file of a docs folder linking another
 * by file read as changed and came back with `/docs/...` links, which lead nowhere on GitHub: 68 of the
 * framework's own docs, measured that day, the first time a pull wrote into a mounted docs folder.
 */
import { realpathSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'

const FILES = new WeakMap()

/** Keeps the file a section was read from, off the section: it must not reach a payload. */
export function noteSectionFile(section, file) {
  FILES.set(section, file)
}

/** The same file for a record made from a section, on the push's lane. */
export function carrySectionFile(from, to) {
  if (FILES.has(from)) FILES.set(to, FILES.get(from))
}

/** The file a section — or a record the push made from one — was read from, or null. */
export function sectionFileOf(section) {
  return FILES.get(section) ?? null
}

// A relative path to a markdown file: no scheme, no leading `/`, `#` or `?`.
const FILE_LINK = /^(?![a-z][a-z0-9+.-]*:|[/#?])([^#?]+\.md)(?:#(.*))?$/i

const decode = (text) => {
  try {
    return decodeURI(text)
  } catch {
    return text
  }
}

// One name for a file, however it was reached: a mount is walked by its real path, a site's own
// pages by theirs, and a symlink between them is ordinary.
const real = (file) => {
  try {
    return realpathSync(file)
  } catch {
    return file
  }
}

const textOf = (node) =>
  typeof node?.text === 'string' ? node.text : (node?.content || []).map(textOf).join('')

/** What `headingId` in `@uniweb/kit` gives a heading. `_contracts/` holds the two together. */
export function siteAnchor(text) {
  return String(text).normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
}

/** What GitHub gives a heading: punctuation gone, each space a hyphen, so `a — b` is `a--b`. */
export function githubAnchor(text) {
  return String(text).normalize('NFC').toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s/g, '-')
}

/**
 * Anchors for headings in order, each its own: an author's id as written, and one made from a heading's
 * text by `slug`, numbered when an earlier heading has it (`example`, `example-1`) and never one another
 * heading holds. With `siteAnchor` it is what `numberAnchors` in `@uniweb/kit` gives a page's headings,
 * and with `githubAnchor` what GitHub gives a file's. `_contracts/` holds the first to kit's.
 */
export function numberAnchors(headings, slug = siteAnchor) {
  const taken = new Set(headings.map((heading) => heading.authored).filter(Boolean))
  const counts = new Map()
  return headings.map(({ authored, text }) => {
    if (authored) return authored
    const base = slug(text)
    if (!base) return base
    let n = counts.get(base) ?? 0
    let anchor = n ? `${base}-${n}` : base
    while (taken.has(anchor)) {
      n += 1
      anchor = `${base}-${n}`
    }
    counts.set(base, n)
    taken.add(anchor)
    return anchor
  })
}

/**
 * The headings a page numbers: each top-level heading of its files, in order, but a `#>` label line,
 * which the page draws as a paragraph. What kit numbers on the page (`headingAnchor`): its body
 * sections' parsed headings.
 */
const numberedIn = (doc) => (doc?.content || []).filter((node) => node?.type === 'heading' && node.attrs?.role !== 'pretitle')

/**
 * Each anchor a link might name for a file's headings, and the id it has on the page: the page's own,
 * numbered across the page's files; GitHub's, numbered within the file, as a link written for the file
 * there names it; and the text's own, for the first heading of that text in the file. A heading inside
 * another block (a quote, a list, an inset's body) has the anchor its text gives, unnumbered, as kit
 * gives it.
 *
 * @param {object} doc - the file's document
 * @param {string[]} onPage - the page's anchors for this file's numbered headings, in order
 */
function anchorsOf(doc, onPage) {
  const anchors = new Map()
  const headings = numberedIn(doc)
  const texts = headings.map(textOf)
  const github = numberAnchors(texts.map((text) => ({ authored: null, text })), githubAnchor)
  headings.forEach((node, i) => {
    const id = onPage[i]
    anchors.set(id, id)
    if (node.attrs?.id) anchors.set(node.attrs.id, id)
    anchors.set(github[i], id)
    if (!anchors.has(siteAnchor(texts[i]))) anchors.set(siteAnchor(texts[i]), id)
  })
  const nested = (node) => {
    for (const child of node?.content || []) {
      if (child?.type === 'heading' && !headings.includes(child)) {
        const text = textOf(child)
        const id = child.attrs?.id || siteAnchor(text)
        for (const name of [id, siteAnchor(text), githubAnchor(text)]) if (!anchors.has(name)) anchors.set(name, id)
      }
      if (child?.content) nested(child)
    }
  }
  nested(doc)
  return anchors
}

function eachSection(sections, visit) {
  for (const section of sections || []) {
    if (!section || typeof section !== 'object') continue
    visit(section)
    eachSection(section.subsections, visit)
    eachSection(section.$children, visit)
  }
}

function rewriteDoc(node, rewrite) {
  if (!node || typeof node !== 'object') return
  if (typeof node.attrs?.href === 'string') node.attrs.href = rewrite(node.attrs.href)
  for (const mark of node.marks || []) {
    if (typeof mark?.attrs?.href === 'string') mark.attrs.href = rewrite(mark.attrs.href)
  }
  if (Array.isArray(node.content)) for (const child of node.content) rewriteDoc(child, rewrite)
}

/**
 * The pages a site's files became, for the links written as files: each file by its real path, with
 * its page's route, its section's id where the page is of several files, and its headings' anchors.
 *
 * @param {Array<{ route: string, files: Array<{ file: string, id: string|null, content: object, top?: boolean }> }>} pages
 *   — `top: false` for a child section's file, which the page doesn't number
 * @returns {Map<string, { route: string, section: string|null, anchors: Map<string, string>, ids: Set<string> }>}
 *   — `ids`, every heading's id on the page, whichever of its files holds it
 */
export function fileLinkTargets(pages) {
  const files = new Map()
  for (const { route, files: held } of pages) {
    // The page numbers its headings across its own sections' files, in order, as the page draws them.
    // A child section's file (`@`-prefixed, nested) is drawn by its parent's type, so its headings
    // have the anchors their text gives, as kit gives them.
    const numbered = held.map(({ content, top }) => (top === false ? [] : numberedIn(content)))
    const onPage = numberAnchors(numbered.flat().map((node) => ({ authored: node.attrs?.id || null, text: textOf(node) })))
    const ids = new Set()
    let at = 0
    held.forEach(({ file, id, content, top }, i) => {
      const mine =
        top === false
          ? numberedIn(content).map((node) => node.attrs?.id || siteAnchor(textOf(node)))
          : onPage.slice(at, (at += numbered[i].length))
      const anchors = anchorsOf(content, mine)
      for (const own of anchors.values()) ids.add(own)
      // A page of several files: this file is a section of it, with an anchor of its own.
      files.set(real(file), { route, section: held.length > 1 ? id || null : null, anchors, ids })
    })
  }
  return files
}

/**
 * The page link a push writes for `href`, written in the file `from` — `{ href, missing }`, `missing`
 * naming what it leads to that is not there (`'file'`, `'anchor'`) — or null for a link no file's.
 *
 * @param {string} href
 * @param {string} from
 * @param {Map} files - `fileLinkTargets`
 * @returns {{ href: string, missing: 'file'|'anchor'|null }|null}
 */
export function pageLinkFor(href, from, files) {
  if (href.startsWith('#')) return ownHeadingLink(href, files.get(real(from)))
  const link = FILE_LINK.exec(href)
  if (!link) return null
  const target = files.get(real(resolve(dirname(from), decode(link[1]))))
  if (!target) return { href, missing: 'file' }
  if (!link[2]) return { href: target.section ? `${target.route}#section-${target.section}` : target.route, missing: null }
  const anchor = target.anchors.get(decode(link[2]))
  return { href: `${target.route}#${anchor ?? link[2]}`, missing: anchor ? null : 'anchor' }
}

/**
 * A link to a heading of the file it is written in, where the heading's id on the page is not the one
 * written. A site's author writes `#setup` too, for any element of the page, so one that is a heading's
 * id as written stays, and so does one that is no heading's of this file, which nothing here can judge.
 */
function ownHeadingLink(href, here) {
  const name = decode(href.slice(1))
  if (!here || here.ids.has(name)) return null
  const id = here.anchors.get(name)
  return id ? { href: `#${id}`, missing: null } : null
}

/**
 * Rewrites every link written as a file, in the sections of a site's pages, and each to a heading of its
 * own file that names GitHub's anchor for it. Mutates the sections.
 *
 * @param {Array<{ route: string, sections: Array<object> }>} pages - each page's route and sections,
 *   a section holding its document at `content`, with `stableId` or `$id`
 * @param {{ siteRoot: string, warn: (message: string) => void }} options
 */
export function rewriteFileLinks(pages, { siteRoot, warn }) {
  const files = fileLinkTargets(
    pages.map(({ route, sections }) => {
      const held = []
      const add = (top) => (section) => {
        if (FILES.has(section)) held.push({ file: FILES.get(section), id: section.stableId || section.$id || null, content: section.content, top })
      }
      for (const section of sections || []) {
        if (!section || typeof section !== 'object') continue
        add(true)(section)
        eachSection(section.subsections, add(false))
        eachSection(section.$children, add(false))
      }
      return { route, files: held }
    })
  )
  for (const { sections } of pages) {
    eachSection(sections, (section) => {
      const from = FILES.get(section)
      if (!from) return
      rewriteDoc(section.content, (href) => {
        const page = pageLinkFor(href, from, files)
        if (page?.missing === 'file') warn(`${relative(siteRoot, from)}: the link to ${href} names a file that is no page of this site, so it leads nowhere`)
        if (page?.missing === 'anchor') warn(`${relative(siteRoot, from)}: the link to ${href}: that page has no such heading`)
        return page ? page.href : href
      })
    })
  }
}

/**
 * ⭐ A FILE'S LINKS AS A PUSH READS THEM, AND BACK, for a pull writing the backend's document into the
 * file a section was read from (`uwx/project-writer.js`). `resolve` gives a node of the file the page
 * links a push sends for its file links, so it compares with the backend's; `restore` writes each page
 * link the file wrote as a file back in the file's own spelling — `../guide/deploying.md`, which works
 * on GitHub and in an editor, never `/docs/guide/deploying`. A link the app added stays the app's.
 *
 * @param {string} from - the file
 * @param {Map} files - `fileLinkTargets`
 * @param {object|null} authored - the file's own document, as it reads
 * @returns {{ resolve: (node: object) => object, restore: (node: object) => object }}
 */
export function fileLinksIn(from, files, authored) {
  const back = new Map()
  if (authored) {
    rewriteDoc(structuredClone(authored), (href) => {
      const page = pageLinkFor(href, from, files)
      if (page && page.href !== href && !back.has(page.href)) back.set(page.href, href)
      return href
    })
  }
  const mapped = (node, rewrite) => {
    const copy = structuredClone(node)
    rewriteDoc(copy, rewrite)
    return copy
  }
  return {
    resolve: (node) => mapped(node, (href) => pageLinkFor(href, from, files)?.href ?? href),
    restore: (node) => (back.size ? mapped(node, (href) => back.get(href) ?? href) : node),
  }
}

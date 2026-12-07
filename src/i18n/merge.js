/**
 * Merge translations into site content
 *
 * Takes site-content.json and locale translations,
 * produces translated site-content for each locale.
 *
 * Supports two translation modes:
 * 1. Hash-based (granular): Translate individual strings by hash lookup
 * 2. Free-form: Complete content replacement from markdown files
 *
 * Free-form translations are checked first, falling back to hash-based
 * when no free-form translation exists.
 */

import { computeHash } from './hash.js'
import { loadFreeformTranslation } from './freeform.js'
import { elementText, blockElements, translationContext, pageMetaContext, SITE_META_CONTEXT, imageNodes, TRANSLATED_IMAGE_ATTRS, dataBlocks, blockModels } from './extract.js'
import { visitDataBlockStrings } from './data-strings.js'
import { inlineMarkdownToProseMirror } from '@uniweb/content-reader'

/**
 * Merge translations into site content for a specific locale
 *
 * @param {Object} siteContent - Original site-content.json
 * @param {Object} translations - Locale translations (hash -> translation)
 * @param {Object} options - Merge options
 * @param {boolean} [options.fallbackToSource=true] - Return source if no translation
 * @param {string} [options.locale] - Locale code for free-form lookups
 * @param {string} [options.localesDir] - Path to locales directory
 * @param {boolean} [options.freeformEnabled=false] - Enable free-form translation lookup
 * @param {(type: string, tag: string) => Object|null} [options.dataModel] - what each section type
 *   declares its data blocks are (`data-models.js::dataBlockModels`), so a block translates the
 *   fields extraction offered; without it, every block is walked by the heuristic
 * @returns {Object|Promise<Object>} Translated site content (async if freeformEnabled)
 */
export function mergeTranslations(siteContent, translations, options = {}) {
  const {
    fallbackToSource = true,
    locale = null,
    localesDir = null,
    freeformEnabled = false,
    dataModel = null
  } = options

  // If free-form is enabled, use async version
  if (freeformEnabled && locale && localesDir) {
    return mergeTranslationsAsync(siteContent, translations, {
      fallbackToSource,
      locale,
      localesDir,
      dataModel
    })
  }

  // Sync version (original behavior)
  return mergeTranslationsSync(siteContent, translations, fallbackToSource, dataModel)
}

/**
 * Synchronous merge (original behavior, no free-form)
 */
function mergeTranslationsSync(siteContent, translations, fallbackToSource, dataModel = null) {
  // Deep clone to avoid mutating original
  const translated = JSON.parse(JSON.stringify(siteContent))
  translateSiteMeta(translated.config, translations, fallbackToSource)
  // A page the site doesn't translate takes only a translation written for its place (`translationContext`).
  const exclude = siteContent.config?.i18n?.exclude

  for (const page of translated.pages || []) {
    const pageRoute = page.route || '/'

    // Translate page metadata
    translatePageMeta(page, pageRoute, translations, fallbackToSource, exclude)

    // Translate section content
    for (const section of page.sections || []) {
      translateSectionSync(section, pageRoute, translations, fallbackToSource, dataModel, exclude)
    }
  }

  // Translate 404 page (stored as top-level notFound)
  if (translated.notFound) {
    const pageRoute = translated.notFound.route || '/404'
    translatePageMeta(translated.notFound, pageRoute, translations, fallbackToSource, exclude)
    for (const section of translated.notFound.sections || []) {
      translateSectionSync(section, pageRoute, translations, fallbackToSource, dataModel, exclude)
    }
  }

  // Translate layout sections (header, footer, sidebars)
  // Layouts are nested under translated.layouts: { default: { header, footer, ... }, marketing: { ... } }
  if (translated.layouts) {
    for (const [layoutName, areas] of Object.entries(translated.layouts)) {
      if (!areas || typeof areas !== 'object') continue
      for (const [areaKey, layoutPage] of Object.entries(areas)) {
        if (layoutPage?.sections) {
          const pageRoute = layoutPage.route || `/layout/${layoutName === 'default' ? '' : layoutName + '/'}${areaKey}`
          for (const section of layoutPage.sections) {
            translateSectionSync(section, pageRoute, translations, fallbackToSource, dataModel)
          }
        }
      }
    }
  }

  return translated
}

/**
 * Asynchronous merge with free-form support
 */
async function mergeTranslationsAsync(siteContent, translations, options) {
  const { fallbackToSource, locale, localesDir, dataModel } = options

  // Deep clone to avoid mutating original
  const translated = JSON.parse(JSON.stringify(siteContent))
  translateSiteMeta(translated.config, translations, fallbackToSource)
  // A page the site doesn't translate takes only a translation written for its place (`translationContext`).
  const exclude = siteContent.config?.i18n?.exclude

  for (const page of translated.pages || []) {
    const pageRoute = page.route || '/'

    // Translate page metadata (always hash-based)
    translatePageMeta(page, pageRoute, translations, fallbackToSource, exclude)

    // Translate section content (with free-form check)
    for (const section of page.sections || []) {
      await translateSectionAsync(section, page, translations, {
        fallbackToSource,
        locale,
        localesDir,
        dataModel,
        exclude
      })
    }
  }

  // Translate 404 page (stored as top-level notFound)
  if (translated.notFound) {
    const pageRoute = translated.notFound.route || '/404'
    translatePageMeta(translated.notFound, pageRoute, translations, fallbackToSource, exclude)
    for (const section of translated.notFound.sections || []) {
      await translateSectionAsync(section, translated.notFound, translations, {
        fallbackToSource,
        locale,
        localesDir,
        dataModel,
        exclude
      })
    }
  }

  // Translate layout sections (header, footer, sidebars)
  // Layouts are nested under translated.layouts: { default: { header, footer, ... }, marketing: { ... } }
  if (translated.layouts) {
    for (const [layoutName, areas] of Object.entries(translated.layouts)) {
      if (!areas || typeof areas !== 'object') continue
      for (const [areaKey, layoutPage] of Object.entries(areas)) {
        if (layoutPage?.sections) {
          if (!layoutPage.route) layoutPage.route = `/layout/${layoutName === 'default' ? '' : layoutName + '/'}${areaKey}`
          for (const section of layoutPage.sections) {
            await translateSectionAsync(section, layoutPage, translations, {
              fallbackToSource,
              locale,
              localesDir,
              dataModel
            })
          }
        }
      }
    }
  }

  return translated
}

/**
 * ⭐ A TRANSLATION VALUE IS INLINE MARKDOWN, AND A PLAIN-TEXT SLOT RENDERS ITS TEXT.
 *
 * Units are deduplicated by normalized plain text, so ONE id carries every role
 * that text plays on the site — and on a documentation site the two roles
 * collide by design, because the house style is to link to a page by its title:
 * "See [Roles and permissions](page:…)" makes that page's own title and the link
 * to it the same string, hence the same unit.
 *
 * ⛔ That collision used to be unresolvable for the translator. A body occurrence
 * needs the markdown (or the link is lost); a title occurrence was assigned the
 * value RAW, so the same markdown landed verbatim in `<title>` — brackets,
 * `page:` protocol and all — in the tab, the nav and every search result.
 * Measured 2026-09-18: 32 of one site's 41 link texts were also page titles, so
 * neither "markdown everywhere" nor "markdown nowhere" was shippable.
 *
 * ⭐ The resolution is on the CONSUMER, not the key. A body element parses the
 * value into a fragment; a title takes its TEXT. One value serves both, and a
 * page's title stays in lockstep with the links pointing at it — which is the
 * property a cross-linked site wants and a role-keyed hash would destroy (the
 * same word translated once per role, free to drift).
 *
 * ⛔ Do not add the field or the role to the hash. Genuine wording divergence by
 * context is what `overrides` is for (`lookupTranslation`); representation
 * divergence is this function's job.
 *
 * ⭐ One rule for both lanes: a push sends a plain-text slot's translations through it too
 * (`uwx/locale-sync.js::plainTextTargets`). ⛔ Until 2026-10-16 only the build did, so a host
 * was handed `[Sign in](/sign-in)` as a page's French title.
 */
export function toPlainText(value) {
  if (typeof value !== 'string' || !value.includes('[') && !value.includes('*') && !value.includes('`') && !value.includes('_')) {
    return value
  }
  try {
    // Each paragraph's words, read as inline markdown and never as blocks, so `1. *Introduction*`
    // keeps its number; paragraphs are apart. ⛔ Until 2026-10-16 every level joined with nothing,
    // so a value of two paragraphs read as one word at the seam ("…17hFermé…"). ⛔ Until 2026-10-24
    // the value was read as a document, and one that began like a block lost its marker: an ordered
    // list's number, a bullet, a `#`.
    const inline = (nodes) =>
      (nodes || []).map((n) => (n.type === 'text' ? n.text || '' : n.type === 'hardBreak' ? ' ' : inline(n.content))).join('')
    const text = value
      .split(/\n[ \t]*\n/)
      .map((paragraph) => inline(inlineMarkdownToProseMirror(paragraph.trim())))
      .filter((t) => t.trim())
      .join(' ')
      .trim()
    return text || value
  } catch {
    return value
  }
}

/**
 * Translate page metadata (title, description, keywords, etc.)
 *
 * Every field here is a PLAIN-TEXT slot — `<title>`, a nav label, a meta
 * description — so each value is flattened. See `toPlainText`.
 */
// The site's own Open Graph title and description (`config.seo`), in the site's context — as a page's
// are in its own (`translatePageMeta`).
function translateSiteMeta(config, translations, fallbackToSource) {
  const seo = config?.seo
  if (!seo || typeof seo !== 'object') return
  for (const key of ['ogTitle', 'ogDescription']) {
    if (typeof seo[key] === 'string' && seo[key]) {
      // A plain-text slot, as a page's are (`translatePageMeta`). ⛔ Not flattened until 2026-10-16.
      seo[key] = toPlainText(lookupTranslation(seo[key], SITE_META_CONTEXT, translations, fallbackToSource))
    }
  }
}

function translatePageMeta(page, pageRoute, translations, fallbackToSource, exclude = null) {
  const context = pageMetaContext(pageRoute, exclude)
  const translate = (value) =>
    toPlainText(lookupTranslation(value, context, translations, fallbackToSource))

  // Translate title
  if (page.title && typeof page.title === 'string') {
    page.title = translate(page.title)
  }

  // Translate label (short navigation label)
  if (page.label && typeof page.label === 'string') {
    page.label = translate(page.label)
  }

  // Translate description
  if (page.description && typeof page.description === 'string') {
    page.description = translate(page.description)
  }

  // Translate SEO fields
  if (page.seo) {
    if (page.seo.ogTitle && typeof page.seo.ogTitle === 'string') {
      page.seo.ogTitle = translate(page.seo.ogTitle)
    }
    if (page.seo.ogDescription && typeof page.seo.ogDescription === 'string') {
      page.seo.ogDescription = translate(page.seo.ogDescription)
    }
  }

  // Translate keywords
  if (page.keywords) {
    if (Array.isArray(page.keywords)) {
      page.keywords = page.keywords.map(keyword =>
        keyword && typeof keyword === 'string' ? translate(keyword) : keyword
      )
    } else if (typeof page.keywords === 'string') {
      page.keywords = translate(page.keywords)
    }
  }
}

/**
 * Translate a section's content (synchronous, hash-based only)
 */
function translateSectionSync(section, pageRoute, translations, fallbackToSource, dataModel = null, exclude = null) {
  const context = translationContext(section, pageRoute, exclude)

  if (section.content?.type === 'doc') {
    translateProseMirrorDoc(section.content, context, translations, fallbackToSource)
    translateDataBlocks(section.content, context, translations, fallbackToSource, blockModels(dataModel, section.type))
    translateImages(section.content, context, translations, fallbackToSource)
  }

  // Recursively translate subsections
  for (const subsection of section.subsections || []) {
    translateSectionSync(subsection, pageRoute, translations, fallbackToSource, dataModel, exclude)
  }
}

/**
 * Translate a section's content (async, with free-form check)
 *
 * Resolution order:
 * 1. Check for free-form translation (complete replacement)
 * 2. Fall back to hash-based translation (element-by-element)
 */
async function translateSectionAsync(section, page, translations, options) {
  const { fallbackToSource, locale, localesDir, dataModel, exclude = null } = options
  const pageRoute = page.route || '/'
  const context = translationContext(section, pageRoute, exclude)

  // Check for free-form translation first
  const freeform = await loadFreeformTranslation(section, page, locale, localesDir)

  if (freeform) {
    // Complete content replacement
    section.content = freeform.content
    // Note: We could also merge frontmatter into params here if needed
  } else {
    // Fall back to hash-based translation
    if (section.content?.type === 'doc') {
      translateProseMirrorDoc(section.content, context, translations, fallbackToSource)
      translateDataBlocks(section.content, context, translations, fallbackToSource, blockModels(dataModel, section.type))
      translateImages(section.content, context, translations, fallbackToSource)
    }
  }

  // Recursively translate subsections
  for (const subsection of section.subsections || []) {
    await translateSectionAsync(subsection, page, translations, options)
  }
}

/**
 * Resolve a ProseMirror content doc for a target locale: replace each block
 * element's inline content with its translation, looked up by the WHOLE-ELEMENT
 * key (shared with extract.js via elementText, so the two never drift). A
 * missing translation leaves the source element untouched (graceful per-element
 * fallback). The translation VALUE is inline markdown — it carries marks, inline
 * links (with their own, possibly re-targeted, href) and inline atoms — so this
 * is lossless for emphasis/links, unlike the former plain-string substitution.
 */
function translateProseMirrorDoc(doc, context, translations, fallbackToSource) {
  let changed = false
  for (const el of blockElements(doc)) {
    if (applyElementTranslation(el, context, translations, fallbackToSource)) changed = true
  }
  return changed
}

// Replace one block element's inline content with what its translation gives it
// (`translatedInline`). `lookupTranslation` with the already-trimmed key adds no
// surrounding whitespace and returns the source on a miss, so `value === key`
// means "no translation" → leave the element as-is. Returns true if it replaced.
function applyElementTranslation(node, context, translations, fallbackToSource) {
  const key = elementText(node)
  if (!key) return false
  const value = lookupTranslation(key, context, translations, fallbackToSource)
  if (value === key) return false
  const fragment = translatedInline(node.content, value)
  if (fragment && fragment.length) {
    node.content = fragment
    return true
  }
  return false
}

/**
 * ⭐ WHAT A TRANSLATION GIVES AN ELEMENT: its value, parsed as inline markdown — with one
 * exception. A value that names no link, given to an element made only of links, is their
 * LABELS: a button's translation is its label (`Créer un groupe`), and buttons on consecutive
 * lines take one label per line. Each keeps its source link — its target and its attributes
 * (`{role=primary icon=…}`), which are structure, not words.
 *
 * ⛔ Until 2026-10-01 the value replaced the element whole, so a label translated on its own lost
 * its link: the button became a plain paragraph, or vanished from a section that renders only
 * links. Locale files keyed before whole-element keying hold exactly such labels.
 *
 * A value that writes a link is taken as written, re-targeted or not — and so where the source
 * has none: an author may add a link in one language in the app, and a push carries back what a
 * pull wrote. So is a plain value for an element that mixes words and links, since which words
 * were linked cannot be known; `uniweb i18n status` reports that loss (`translationKeepsMarkup`).
 *
 * ⭐ One text is one unit wherever it appears (`hash.js`), so a heading that says `Faculty of
 * Science` and a link that says it share a value. Its places disagreeing on markup is the seed's to
 * handle, not this function's: extraction marks such a unit (`markupVaries`, `extract.js`), and
 * `uniweb i18n init` starts it with its plain words — which the heading takes as they are and the
 * link takes as its label. ⛔ @uniweb/build 1.3.6 (2026-10-16) instead dropped a value's link from
 * any element whose source had none: it fixed the seeded heading, and lost a link an author had
 * added on the next push. Reverted the same day.
 *
 * @param {Array} source - the element's source inline content
 * @param {string} value - the translation, inline markdown
 * @returns {Array|null} the translated inline content; null for an empty value
 */
export function translatedInline(source, value) {
  const fragment = inlineMarkdownToFragment(value)
  if (!fragment) return null
  // ⭐ A value that is only an image, for an element whose source holds none, reads as its words —
  // its alt text. An image's unit is its alt text (`extract.js::extractFromImages`), which a
  // heading or a paragraph of the same words shares, and the file such a value names is the image's.
  const image = loneImage(fragment)
  if (image && !(source || []).some((node) => node?.type === 'image')) {
    const alt = typeof image.attrs?.alt === 'string' ? image.attrs.alt.trim() : ''
    return alt ? [{ type: 'text', text: alt }] : null
  }
  return asLinkLabels(source, fragment, value) || fragment
}

// The one image an inline fragment is, around any spaces — or null.
function loneImage(fragment) {
  const nodes = (fragment || []).filter((node) => !(node?.type === 'text' && !node.text?.trim()))
  return nodes.length === 1 && nodes[0].type === 'image' ? nodes[0] : null
}

/**
 * The translations in a locale's table that hold HTML, by key. HTML is not content, so what the
 * merge makes of such a value shows the tag on the page; the words are the merge's own, read the
 * way it reads them (`@uniweb/content-reader`), and saying so is the caller's job.
 *
 * @param {Object} [translations] - a locale's table: `{ key: value }`, a value a string or
 *   `{ default, overrides }`
 * @returns {string[]} the keys
 */
export function translationsHoldingHtml(translations) {
  const holdsHtml = (value) => {
    if (typeof value !== 'string') return false
    let found = false
    inlineMarkdownToProseMirror(value.trim(), { onWarning: () => (found = true) })
    return found
  }
  return Object.entries(translations || {})
    .filter(([, entry]) =>
      typeof entry === 'string'
        ? holdsHtml(entry)
        : holdsHtml(entry?.default) || Object.values(entry?.overrides || {}).some(holdsHtml)
    )
    .map(([key]) => key)
}

/**
 * Does a translation keep the inline markup of its source element? The merge's own answer —
 * what `translatedInline` makes of the value — so the audit can neither report a loss the merge
 * does not make nor miss one it does.
 *
 * @param {string} markup - the source element's inline markdown (a manifest unit's `markup`)
 * @param {string} value - the translation
 * @returns {boolean}
 */
export function translationKeepsMarkup(markup, value) {
  const source = inlineMarkdownToFragment(markup) || []
  // An image keeps its image whatever its translation says: words are its alt text (`translateImages`).
  if (loneImage(source)) return true
  const result = translatedInline(source, value) || []
  return result.some((node) => node.type !== 'text' || (node.marks && node.marks.length > 0))
}

// The source's links with the fragment as their labels — the whole fragment for one link, a line
// of the value each for several — or null: the fragment names a link of its own, the source is not
// only links, or the lines do not match the links one to one.
function asLinkLabels(source, fragment, value) {
  if (fragment.some((node) => linkMarkOf(node))) return null
  const links = linkRuns(source)
  if (!links) return null
  const labels = links.length === 1 ? [trimInline(fragment)] : valueLines(value)
  if (labels.length !== links.length || labels.some((label) => !label.length)) return null
  const out = []
  links.forEach((link, i) => {
    if (i > 0) out.push(...link.before)
    for (const node of labels[i]) out.push(withMarks(node, link.marks))
  })
  return out
}

// An element made only of links, as its runs: each link's marks (those all its text shares) and
// the line breaks or spaces before it. Null when anything else is in it — words outside a link,
// an icon, an image.
function linkRuns(source) {
  const runs = []
  let gap = []
  for (const node of source || []) {
    if (!node) continue
    const link = linkMarkOf(node)
    if (link) {
      const last = runs[runs.length - 1]
      if (last && !gap.length && sameMark(last.link, link)) {
        last.marks = last.marks.filter((mark) => node.marks.some((own) => sameMark(own, mark)))
      } else {
        runs.push({ link, marks: [...node.marks], before: gap })
      }
      gap = []
    } else if (isGap(node)) {
      gap.push(node)
    } else {
      return null
    }
  }
  return runs.length ? runs : null
}

// What may sit between two links of an element made only of links: a line break, or spaces.
function isGap(node) {
  return node.type === 'hardBreak' || (node.type === 'text' && !node.marks?.length && !node.text?.trim())
}

/**
 * The labels of a translated element made only of links — `asLinkLabels` the other way, for a
 * pull: one run of the target's own nodes per link of the source's, each without the marks its
 * link carries. Null when the source is not only links, or the target's links are not the source's
 * own, one to one and in order.
 *
 * ⚠️ It does not ask whether the merge reads the labels back to the target — a caller does
 * (`uwx/locale-sync.js`), since only then are they the same translation.
 *
 * @param {Array} source - the element's source inline content
 * @param {Array} target - the element's translated inline content
 * @returns {Array<Array>|null} each link's label, as inline nodes
 */
export function linkLabels(source, target) {
  const links = linkRuns(source)
  if (!links) return null
  const labels = []
  let current = null
  for (const node of target || []) {
    if (!node) continue
    const link = linkMarkOf(node)
    if (link) {
      if (!current || !sameMark(current, link)) {
        const next = links[labels.length]
        if (!next || !sameMark(next.link, link)) return null
        labels.push([])
        current = link
      }
      labels[labels.length - 1].push(withoutMarks(node, links[labels.length - 1].marks))
    } else if (isGap(node)) {
      current = null
    } else {
      return null
    }
  }
  return labels.length === links.length ? labels : null
}

// A link's mark — `link`, or `button`, which is a link drawn as a button (`[Go](/x){button}`).
// ⛔ Until 2026-10-16 only `link`: a `{button}` translated by its label alone lost the button.
function linkMarkOf(node) {
  return node?.type === 'text' ? node.marks?.find((mark) => mark.type === 'link' || mark.type === 'button') || null : null
}

function sameMark(a, b) {
  return Boolean(a && b) && a.type === b.type && JSON.stringify(a.attrs || {}) === JSON.stringify(b.attrs || {})
}

// A value's lines as the translator wrote them, each read as inline markdown and split again at a
// line break written in it (`<br>`), each trimmed; blank lines dropped. ⭐ Split BEFORE it is read:
// a plain newline inside a paragraph reads as a space (2026-10-16), so the value, read whole, has no
// lines left. ⛔ Until then the read value was split, at the newlines it kept.
function valueLines(value) {
  return String(value ?? '')
    .split('\n')
    .flatMap((line) => inlineLines(inlineMarkdownToFragment(line) || []))
}

// A fragment's lines, split at line breaks, each trimmed; blank lines dropped.
function inlineLines(fragment) {
  const lines = [[]]
  for (const node of fragment) {
    if (node.type === 'hardBreak') {
      lines.push([])
    } else if (node.type === 'text' && node.text.includes('\n')) {
      node.text.split('\n').forEach((part, i) => {
        if (i > 0) lines.push([])
        if (part) lines[lines.length - 1].push({ ...node, text: part })
      })
    } else {
      lines[lines.length - 1].push(node)
    }
  }
  return lines.map(trimInline).filter((line) => line.length)
}

// Leading and trailing whitespace off a run of inline nodes.
function trimInline(nodes) {
  const out = nodes.map((node) => ({ ...node }))
  if (out[0]?.type === 'text') out[0].text = out[0].text.replace(/^\s+/, '')
  const last = out[out.length - 1]
  if (last?.type === 'text') last.text = last.text.replace(/\s+$/, '')
  return out.filter((node) => node.type !== 'text' || node.text)
}

// A label node with its link's marks; a mark of its own of another type stays.
function withMarks(node, marks) {
  const own = (node.marks || []).filter((mark) => !marks.some((linkMark) => linkMark.type === mark.type))
  return { ...node, marks: [...marks, ...own] }
}

// A label node without its link's marks — `withMarks` the other way.
function withoutMarks(node, marks) {
  const own = (node.marks || []).filter((mark) => !marks.some((linkMark) => linkMark.type === mark.type))
  const { marks: _linkMarks, ...rest } = node
  return own.length ? { ...rest, marks: own } : rest
}

/**
 * Translate the human-readable strings inside a section's TAGGED DATA BLOCKS,
 * in place. The other half of the fix in `extract.js` — a manifest entry nobody
 * applies is worse than no entry, because a translator has already done the work.
 *
 * Called from the build's two section walks and from `resolveDocForLocale`, the
 * push's. ⛔ The push was left out deliberately until 2026-09-26, because the
 * pull could not read a translated data block back and would have dropped it
 * silently; it now does (`uwx/locale-sync.js::deriveStructuralMap`), so the two
 * halves travel together.
 *
 * ⭐ A block whose key its section type declares the shape of translates the fields that shape says
 * are text, and only those (`data-strings.js::visitDataBlockStrings`) — the fields extraction
 * offered, so a translation of an enum's value that happens to share its words with prose elsewhere
 * is never applied to it. A block inside a container inset is the inset's (`extract.js::dataBlocks`,
 * the walk extraction takes, so the two reach the same blocks).
 *
 * @param {(tag: string, inset: string|null) => Object|null} [modelFor] - the model of a block's key,
 *   by its tag and the container inset it sits in (`extract.js::blockModels`)
 * @returns {boolean} whether any value was translated
 */
function translateDataBlocks(doc, context, translations, fallbackToSource, modelFor = () => null) {
  let changed = false
  for (const { node, inset } of dataBlocks(doc)) {
    const data = node.attrs?.data
    if (!data || typeof data !== 'object') continue
    visitDataBlockStrings(data, (value) => {
      const translated = lookupTranslation(value, context, translations, fallbackToSource)
      if (translated !== value) changed = true
      return translated
    }, modelFor(node.attrs?.tag, inset))
  }
  return changed
}

/**
 * Translate a section's IMAGES in place — the other half of `extract.js::extractFromImages`. Each
 * image whose alt text has a translation takes what it gives (`translatedImage`): words, its alt
 * text; an image, its alt text and the files and caption it names. A file is the value's address as
 * written, so it serves where the source's would: a `/` path is a file in `public/`.
 *
 * Called from the build's two section walks and from `resolveDocForLocale`, the push's, so a site
 * a static host serves and one published with Uniweb show the same image in each language.
 *
 * @returns {boolean} whether an image changed
 */
function translateImages(doc, context, translations, fallbackToSource) {
  let changed = false
  for (const node of imageNodes(doc)) {
    const key = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : ''
    if (!key) continue
    const value = lookupTranslation(key, context, translations, fallbackToSource)
    if (value === key) continue
    for (const [attr, given] of Object.entries(translatedImage(value) || {})) {
      if (node.attrs[attr] !== given) {
        node.attrs[attr] = given
        changed = true
      }
    }
  }
  return changed
}

/**
 * What a translation gives an image. A value that is an image (`![alt](file "caption"){poster=…}`):
 * its alt text, and the file, caption, poster or preview it names — what it leaves out stays the
 * source's. Any other value: its words, as the alt text. Null for an empty value.
 *
 * @param {string} value - the translation, inline markdown
 * @returns {Object|null} the attributes to give the image
 */
export function translatedImage(value) {
  const fragment = inlineMarkdownToFragment(value)
  if (!fragment) return null
  const image = loneImage(fragment)
  if (image) {
    const given = {}
    for (const attr of TRANSLATED_IMAGE_ATTRS) {
      const v = image.attrs?.[attr]
      if (v != null && v !== '') given[attr] = v
    }
    return given
  }
  const words = toPlainText(value).trim()
  return words ? { alt: words } : null
}

/**
 * Resolve ONE ProseMirror content doc for a single target locale: a deep clone of
 * the source doc with each whole-element translated (inline content replaced from
 * the table's inline-markdown value). `table` is `{ hash: value }` for that locale.
 * Returns the resolved doc, or null when the table translated nothing in this doc
 * (so the caller can omit an untranslated locale — it falls back to the source
 * locale). Lets the sync producer emit a self-contained per-locale DOC instead of a
 * source-keyed map (which a consumer would otherwise resolve against the source).
 *
 * `modelFor` is the section's data-block models — `extract.js::blockModels(dataModel, section.type)`,
 * which types a block inside a container inset by the inset — so a push translates a block as the
 * build does; without it, blocks are walked by the heuristic.
 */
export function resolveDocForLocale(sourceDoc, table, context = { page: '', section: '' }, modelFor = () => null) {
  if (!sourceDoc || sourceDoc.type !== 'doc' || !table) return null
  const doc = JSON.parse(JSON.stringify(sourceDoc))
  const elements = translateProseMirrorDoc(doc, context, table, true)
  const data = translateDataBlocks(doc, context, table, true, modelFor)
  const images = translateImages(doc, context, table, true)
  return elements || data || images ? doc : null
}

// Parse an inline-markdown translation value into a ProseMirror inline fragment: one element's
// words, read as inline markdown and never as blocks (`inlineMarkdownToProseMirror`).
// ⛔ Until 2026-10-24 it was read as a document and each block's content taken, so a value that
// began like a block — `1. Informations que nous collectons`, the French of a numbered heading —
// was an ordered list, and the heading was handed its list item. It rendered empty, and a pull
// refused the site, since no file can say a heading holds a list item.
function inlineMarkdownToFragment(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const inline = inlineMarkdownToProseMirror(value.trim())
  return inline.length ? inline : [{ type: 'text', text: value.trim() }]
}

/**
 * Look up translation for a piece of text
 * @param {string} source - Source text
 * @param {Object} context - Current context (page, section)
 * @param {Object} translations - Translation map
 * @param {boolean} fallbackToSource - Return source if no translation
 * @returns {string} Translated text or source
 */
function lookupTranslation(source, context, translations, fallbackToSource) {
  const trimmed = source.trim()
  if (!trimmed) return source

  const hash = computeHash(trimmed)
  const translation = translations[hash]

  if (!translation) {
    return fallbackToSource ? source : source
  }

  // ⭐ On a page the site doesn't translate, only an override naming this place (`translationContext`).
  if (context?.placeOnly) {
    const own = typeof translation === 'object' ? translation.overrides?.[context.key ?? `${context.page}:${context.section}`] : undefined
    return own || source
  }

  // Handle simple string translation
  if (typeof translation === 'string') {
    // Preserve leading/trailing whitespace from original
    const leadingSpace = source.match(/^\s*/)[0]
    const trailingSpace = source.match(/\s*$/)[0]
    return leadingSpace + translation + trailingSpace
  }

  // Handle translation with overrides
  if (typeof translation === 'object') {
    // A record's context is its identity (`context.key`, `records.js`); a section's, its page and id.
    const contextKey = context?.key ?? `${context.page}:${context.section}`

    // Check for context-specific override
    if (translation.overrides?.[contextKey]) {
      return translation.overrides[contextKey]
    }

    // Fall back to default
    if (translation.default) {
      return translation.default
    }
  }

  return fallbackToSource ? source : source
}

/**
 * Generate translated site content for all configured locales
 * @param {Object} siteContent - Original site-content.json
 * @param {Object} localeFiles - Map of locale code to translations
 * @param {Object} options - Merge options
 * @returns {Object} Map of locale code to translated content
 */
export function generateAllLocales(siteContent, localeFiles, options = {}) {
  const results = {}

  for (const [locale, translations] of Object.entries(localeFiles)) {
    results[locale] = mergeTranslations(siteContent, translations, options)
  }

  return results
}

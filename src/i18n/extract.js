/**
 * Extract translatable content from site-content.json
 *
 * Walks through all pages and sections, extracting translatable
 * strings and building a manifest of translation units.
 */

import { resolveDefaultLocale } from '@uniweb/core'
import { computeHash, stripInlineTags } from './hash.js'
import { visitDataBlockStrings } from './data-strings.js'
import { serializeInlineContent } from '@uniweb/content-writer'
import { isInExcludedBranch } from '@uniweb/projections'

/**
 * Extract all translatable units from site content
 * @param {Object} siteContent - Parsed site-content.json
 * @param {Object} [options]
 * @param {(type: string, tag: string) => Object|null} [options.dataModel] - what each section type
 *   declares its data blocks are (`data-models.js::dataBlockModels`); without it, every block is
 *   walked by the heuristic
 * @returns {Object} Manifest with translation units
 */
export function extractTranslatableContent(siteContent, { dataModel = null } = {}) {
  const units = {}

  // ⭐ `i18n.exclude` — branches the site doesn't translate, such as a mounted repo's docs it shows in
  // their own language: their pages give no strings, so `init`, `status` and the rest, which read the
  // manifest, leave them alone. Routes as `agents.exclude` takes them (`isInExcludedBranch`). Their
  // pages show the source in every language: only a translation written for one of their places
  // applies there (`translationContext`).
  const exclude = siteContent.config?.i18n?.exclude

  // The site's own Open Graph title and description (`site.yml` `seo:`), in the site's context.
  extractFromSiteMeta(siteContent.config, units)

  for (const page of siteContent.pages || []) {
    const pageRoute = page.route || '/'
    if (isInExcludedBranch(pageRoute, exclude)) continue

    // Extract page metadata (title, description, keywords from page.yml)
    extractFromPageMeta(page, pageRoute, units)

    // Extract section content
    for (const section of page.sections || []) {
      extractFromSection(section, pageRoute, units, dataModel)
    }
  }

  // Extract from 404 page (stored as top-level notFound)
  if (siteContent.notFound && !isInExcludedBranch(siteContent.notFound.route || '/404', exclude)) {
    const notFoundPage = siteContent.notFound
    const pageRoute = notFoundPage.route || '/404'
    extractFromPageMeta(notFoundPage, pageRoute, units)
    for (const section of notFoundPage.sections || []) {
      extractFromSection(section, pageRoute, units, dataModel)
    }
  }

  // Extract from layout areas (header, footer, left, right panels)
  // Layouts are nested under siteContent.layouts: { default: { header, footer, ... }, marketing: { ... } }
  if (siteContent.layouts) {
    for (const [layoutName, areas] of Object.entries(siteContent.layouts)) {
      if (!areas || typeof areas !== 'object') continue
      for (const [areaKey, layoutPage] of Object.entries(areas)) {
        if (layoutPage?.sections) {
          const pageRoute = layoutPage.route || `/layout/${layoutName === 'default' ? '' : layoutName + '/'}${areaKey}`
          for (const section of layoutPage.sections) {
            extractFromSection(section, pageRoute, units, dataModel)
          }
        }
      }
    }
  }

  return {
    version: '1.0',
    defaultLocale: resolveDefaultLocale(siteContent.config),
    extracted: new Date().toISOString(),
    units
  }
}

/**
 * Extract translatable page metadata
 * @param {Object} page - Page data
 * @param {string} pageRoute - Page route
 * @param {Object} units - Units accumulator
 */
/**
 * The context of the site's own metadata — its Open Graph title and description (`site.yml` `seo:`),
 * which a push sends per language as `settings.og_title` / `og_description` (`uwx/open-graph.js`).
 * A page's is `<route>:_meta`; the site's is this one.
 */
export const SITE_META_CONTEXT = Object.freeze({ page: '/', section: '_site' })

function extractFromSiteMeta(config, units) {
  const seo = config?.seo
  if (!seo || typeof seo !== 'object') return
  if (typeof seo.ogTitle === 'string' && seo.ogTitle) addUnit(units, seo.ogTitle, 'site.seo.ogTitle', SITE_META_CONTEXT)
  if (typeof seo.ogDescription === 'string' && seo.ogDescription) {
    addUnit(units, seo.ogDescription, 'site.seo.ogDescription', SITE_META_CONTEXT)
  }
}

function extractFromPageMeta(page, pageRoute, units) {
  // Use special section identifier for page-level metadata
  const context = { page: pageRoute, section: '_meta' }

  // Page title
  if (page.title && typeof page.title === 'string') {
    addUnit(units, page.title, 'page.title', context)
  }

  // Page label (short navigation label, distinct from title)
  if (page.label && typeof page.label === 'string') {
    addUnit(units, page.label, 'page.label', context)
  }

  // Page description
  if (page.description && typeof page.description === 'string') {
    addUnit(units, page.description, 'page.description', context)
  }

  // SEO-specific fields (if present)
  if (page.seo) {
    // og:title, og:description might be different from page title/description
    if (page.seo.ogTitle && typeof page.seo.ogTitle === 'string') {
      addUnit(units, page.seo.ogTitle, 'page.seo.ogTitle', context)
    }
    if (page.seo.ogDescription && typeof page.seo.ogDescription === 'string') {
      addUnit(units, page.seo.ogDescription, 'page.seo.ogDescription', context)
    }
  }

  // Keywords (if array, join for translation context)
  if (page.keywords) {
    if (Array.isArray(page.keywords)) {
      // Each keyword as separate unit for flexibility
      page.keywords.forEach((keyword, index) => {
        if (keyword && typeof keyword === 'string') {
          addUnit(units, keyword, `page.keyword.${index}`, context)
        }
      })
    } else if (typeof page.keywords === 'string') {
      addUnit(units, page.keywords, 'page.keywords', context)
    }
  }
}

/**
 * Where a translation applies — `{ page, section }`, the key a context-specific override is written
 * under (`"<page>:<section>"`): the page's route and the section's STABLE id. One rule for the
 * extractor, the build (`merge.js`), the push and the pull.
 *
 * ⛔ The section was its build `id` until 2026-09-26 — a numbered file's number (`/about:1` for
 * `1-hero.md`) — so an override moved to another section when files were renumbered, and a clone,
 * whose files are not numbered, could not key it at all.
 *
 * ⭐ A PAGE IN A BRANCH THE SITE DOESN'T TRANSLATE (`i18n.exclude`, given as `exclude`) TAKES ONLY A
 * TRANSLATION WRITTEN FOR ITS PLACE, and its context says so (`placeOnly`): an override naming the
 * place, which is how a pull writes what an author translated there in the app, or a free-form file
 * for it. A translation of the text wherever it appears, a plain entry or an entry's `default`, is
 * not one. The build (`merge.js::lookupTranslation`), the push (`locale-sync.js::translationFor`) and
 * the pull (`reconcileTranslation`) read it. ⛔ Until 2026-11-11 such a page took the site's
 * translation of any string it shared with the site's own pages, so a mounted repo's docs, shown in
 * English, read a sentence in Spanish where the site's home page had the same one.
 *
 * @param {Object} section - a section with `stableId` (and the build `id` as a fallback)
 * @param {string} pageRoute - the route of the page (or layout area) it is on
 * @param {string[]} [exclude] - the site's `i18n.exclude`; none for a layout area, which is the site's own
 * @returns {{ page: string, section: string, placeOnly?: true }}
 */
export function translationContext(section, pageRoute, exclude = null) {
  const context = { page: pageRoute, section: section?.stableId || section?.id || 'unknown' }
  return isInExcludedBranch(pageRoute, exclude) ? { ...context, placeOnly: true } : context
}

/**
 * A place a string is shown in, as a key: `<route>:<section>`. One per entry of a unit's
 * `contexts`, and how a section translated whole is matched to them (`freeform.js::freeformSourceIndex`).
 *
 * @param {{ page: string, section: string }} context
 */
export function placeKey(context) {
  return `${context.page}:${context.section}`
}

/**
 * Where a page's own words are translated — its title, label, description and keywords:
 * `<route>:_meta`, the place an override for them names (`translationContext`).
 *
 * @param {string} pageRoute
 * @param {string[]} [exclude] - the site's `i18n.exclude`
 */
export function pageMetaContext(pageRoute, exclude = null) {
  return translationContext({ stableId: '_meta' }, pageRoute, exclude)
}

/**
 * Extract translatable content from a section
 * @param {Object} section - Section data
 * @param {string} pageRoute - Parent page route
 * @param {Object} units - Units accumulator
 */
function extractFromSection(section, pageRoute, units, dataModel = null) {
  const context = translationContext(section, pageRoute)

  // Extract from parsed semantic content if available
  // The section.content is ProseMirror doc, but we need parsed content
  // For now, we'll extract from the raw ProseMirror structure
  // In practice, this should use semantic-parser output

  if (section.content?.type === 'doc') {
    extractFromProseMirrorDoc(section.content, context, units)
    extractFromDataBlocks(section.content, context, units, blockModels(dataModel, section.type))
    extractFromImages(section.content, context, units)
  }

  // Recursively process subsections
  for (const subsection of section.subsections || []) {
    extractFromSection(subsection, pageRoute, units, dataModel)
  }
}

/**
 * Extract the human-readable strings inside a section's TAGGED DATA BLOCKS.
 *
 * A ```yaml:nav block's link labels, a ```yaml:pricing block's plan names — the
 * strings an author most expects to see translated, and which stayed in the
 * source language on every multilingual site until 2026-07-30 because nothing
 * in this file mentioned `dataBlock`.
 *
 * Which strings count is not this file's judgement to make: it is the same
 * question collections answer for a record's fields, so the same detection runs
 * here (`data-strings.js`).
 *
 * DELIBERATELY SEPARATE from `extractFromProseMirrorDoc`, and not folded into
 * it. That function is also `extractUnitsFromDoc`, which publishes the
 * structural-keying contract pinned by tests/i18n/structural-keying-vectors.json
 * — units keyed by a BLOCK ELEMENT's text. A data string is not a block
 * element's text and has no place in that map. The consequence is real rather
 * than tidy: `deriveStructuralMap` recovers a pulled translation by walking
 * block elements, so a data string translated on the sync wire would be
 * invisible to it — neither captured in the map nor counted as divergence — and
 * would be silently lost on the next pull. ⭐ Since 2026-09-26 both halves exist:
 * the push translates data blocks (`merge.js::resolveDocForLocale`) and the pull
 * reads their strings back pairwise (`uwx/locale-sync.js::deriveStructuralMap`),
 * as the same per-string entries this lane writes — the block-element keying
 * contract is untouched.
 */
function extractFromDataBlocks(doc, context, units, modelFor = () => null) {
  for (const { node, inset } of dataBlocks(doc)) {
    const { tag, data } = node.attrs || {}
    if (!tag || !data || typeof data !== 'object') continue

    visitDataBlockStrings(data, (value, fieldPath) => {
      addUnit(units, value, `data.${tag}.${fieldPath}`, context)
    }, modelFor(tag, inset))
  }
}

/**
 * Every tagged data block in a doc, including any nested inside a container, each with the
 * component of the container inset it sits in (`inset`), or `null` when it is the doc's own.
 *
 * ⭐ A block inside a ` ```@Name ` container is that component's: the container's body is the
 * inset's content (`@uniweb/core/insets`), so its blocks are what the inset's `meta.js` declares,
 * never what the section's does. The nearest container wins. ⛔ Until 2026-12-06 every block was
 * typed by the section, so a search box's words inside a doc page were read by the page's model of
 * its own words, and none was offered for translation.
 *
 * The one walk for extraction, the build's merge, the push and the pull, so what one offers the
 * others translate and read back.
 *
 * @returns {Array<{ node: object, inset: string|null }>}
 */
export function dataBlocks(doc) {
  const out = []
  const walk = (nodes, inset) => {
    for (const node of nodes || []) {
      if (!node) continue
      if (node.type === 'dataBlock') out.push({ node, inset })
      else if (node.type === 'inset_block') walk(node.content, node.attrs?.component || inset)
      else if (CONTAINER_BLOCKS.has(node.type)) walk(node.content, inset)
      else if (node.type === 'bulletList' || node.type === 'orderedList') {
        for (const listItem of node.content || []) walk(listItem.content, inset)
      }
    }
  }
  walk(doc?.content, null)
  return out
}

/**
 * The models of a section's data blocks, as each walk asks for them: `(tag, inset) => model|null`.
 * A block of the section's own is typed by the section's `type`; one inside a container inset, by
 * the inset's component (`dataBlocks`). `dataModel` is the site's lookup (`data-models.js`).
 *
 * @param {((type: string, tag: string) => object|null)|null} dataModel
 * @param {string} type - the section's (or a record's) type
 */
export function blockModels(dataModel, type) {
  return (tag, inset = null) => dataModel?.(inset || type, tag) ?? null
}

/**
 * A section's IMAGES, one unit each, keyed by its alt text (2026-10-28). The translation of one is
 * words — its alt text in that language — or an image, which also names that language's files:
 * `![La vue d'ensemble](/docs-media/fr/overview.png)` (`merge.js::translateImages`).
 *
 * Keyed by the alt text alone, as every unit is keyed by its words (`hash.js`): the file is not in
 * the key because the build, the dev server and a push each hold a different address for it by the
 * time they translate. So two images with the same alt text share a translation, and one in another
 * section that needs another takes an override, which names a page and a section: two in one section,
 * such as a picture's light and dark versions, need alt texts of their own.
 *
 * ⭐ Separate from `extractFromProseMirrorDoc` for the reason `extractFromDataBlocks` is: that is
 * the block-element keying the editor shares, pinned by tests/i18n/structural-keying-vectors.json,
 * and an image is not a block element's text. A pull reads an image's translation back pairwise
 * (`uwx/locale-sync.js`). ⛔ Until 2026-10-28 no image was offered for translation: a translated
 * page kept its source alt text, and could not name a screenshot of its own.
 */
function extractFromImages(doc, context, units) {
  imageNodes(doc).forEach((node, index) => {
    const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : ''
    if (!alt) return
    addUnit(units, alt, index === 0 ? 'image' : `image.${index}`, context, imageMarkup(node))
  })
}

/**
 * Every block image in a doc, in document order — inside a container or a list item too — but not
 * an icon, which is a name rather than a file. An image in a paragraph is that paragraph's: its
 * unit's markup carries it.
 */
export function imageNodes(doc) {
  const out = []
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (!node) continue
      if (node.type === 'image') {
        if (node.attrs?.role !== 'icon') out.push(node)
      } else if (CONTAINER_BLOCKS.has(node.type)) {
        walk(node.content)
      } else if (node.type === 'bulletList' || node.type === 'orderedList') {
        for (const listItem of node.content || []) walk(listItem.content)
      }
    }
  }
  walk(doc?.content)
  return out
}

/** What a translation may give an image: its words, and the files it shows. */
export const TRANSLATED_IMAGE_ATTRS = ['alt', 'caption', 'src', 'poster', 'preview']

/**
 * An image as a translator is shown it and a pull writes one back: inline markdown of its role and
 * of what a translation may give it — never the identity a push stamps beside a URL.
 *
 * @param {Object} node - an image node
 * @returns {string|null}
 */
export function imageMarkup(node) {
  const attrs = node?.attrs || {}
  const shown = { role: attrs.role }
  for (const key of TRANSLATED_IMAGE_ATTRS) {
    if (attrs[key] != null && attrs[key] !== '') shown[key] = attrs[key]
  }
  try {
    return serializeInlineContent([{ type: 'image', attrs: shown }]).trim() || null
  } catch {
    return null
  }
}

/**
 * Extract translatable strings from ProseMirror document
 * @param {Object} doc - ProseMirror document
 * @param {Object} context - Current context (page, section)
 * @param {Object} units - Units accumulator
 */
/**
 * Extract the translatable units from a SINGLE ProseMirror content doc, keyed by
 * the same 8-char hash the site-wide extractor uses. Reused by the sync producer
 * to build a section's per-locale structural translation map (so there is one
 * extraction implementation, not a second copy).
 *
 * @param {Object} doc - a ProseMirror document (`{ type: 'doc', content: [...] }`)
 * @returns {Object} `{ [hash]: { source, field, contexts } }`
 */
export function extractUnitsFromDoc(doc) {
  const units = {}
  if (doc && doc.content) extractFromProseMirrorDoc(doc, { page: '', section: '' }, units)
  return units
}

function extractFromProseMirrorDoc(doc, context, units) {
  if (!doc.content) return

  let headingIndex = { h1: 0, h2: 0, h3: 0, h4: 0 }
  let paragraphIndex = 0

  visitTranslatableBlocks(doc.content, (node, listIndex) => {
    if (node.type === 'heading') {
      const text = elementText(node)
      if (!text) return

      const level = node.attrs?.level || 1
      const field = getHeadingField(level, headingIndex)
      headingIndex[`h${level}`]++

      addUnit(units, text, field, context, elementMarkup(node))
      return
    }

    // Whole-element keying: ONE unit per paragraph, with link text kept INLINE
    // (not split into a separate link.label unit). The conformance gate is
    // tests/i18n/structural-keying-vectors.json.
    const text = elementText(node)
    if (!text) return

    if (listIndex !== null) {
      addUnit(units, text, `list.${listIndex}`, context, elementMarkup(node))
      return
    }

    const field = paragraphIndex === 0 ? 'paragraph' : `paragraph.${paragraphIndex}`
    addUnit(units, text, field, context, elementMarkup(node))
    paragraphIndex++
  })
}

/**
 * Block node types whose children carry translatable prose, so the walk has to
 * descend into them.
 *
 * WHY THIS EXISTS. The walk used to handle four node types and recurse into
 * nothing, so a string inside ANY container was invisible to translation: a
 * callout's body, a table cell, a blockquote. On a multilingual site those
 * silently stayed in the source language, and nothing reported it. That
 * predates concept blocks — adding one more prose container without fixing the
 * walk would have inherited the hole in the place it hurts most, since a
 * concept block is prose, which is the thing translation exists for.
 *
 * An explicit set rather than "recurse into anything with content", because the
 * denylist version is the dangerous one: `codeBlock` also has content, and
 * extracting source code as translatable prose would be worse than missing it.
 *
 * KEEP IN SYNC with the editor's own container list. It maintains a second
 * implementation of this walk over the same documents and already recursed
 * containers when this one did not, so the two disagreed — the shared vectors
 * in tests/i18n/structural-keying-vectors.json are the only thing pinning them
 * together, and they are kept in step by hand.
 */
export const CONTAINER_BLOCKS = new Set([
  'concept_block', // ```md:<tag> — a concept's body is authored prose
  'inset_block', // ```@Component{params} — a callout's body is authored prose
  'blockquote',
  'table',
  'tableRow',
  'tableCell',
])

/**
 * Walk a content array and hand every translatable BLOCK element to `visit`, in
 * document order, descending into containers.
 *
 * ONE walker with two consumers, deliberately. Extraction (into the manifest)
 * and resolution (applying a translation) used to be two separate walks over
 * the same four node types. Two copies of one rule is the shape that fails
 * halfway: teach only the extractor about a container and its strings reach the
 * manifest but are never applied; teach only the resolver and there is nothing
 * to apply. Neither half fails loudly. They cannot drift now because there is
 * only one of them.
 *
 * @param {Array} nodes - a content array
 * @param {(node: Object, listIndex: number|null) => void} visit
 */
function visitTranslatableBlocks(nodes, visit) {
  for (const node of nodes || []) {
    if (!node) continue

    if (node.type === 'heading' || node.type === 'paragraph') {
      visit(node, null)
    } else if (node.type === 'bulletList' || node.type === 'orderedList') {
      // A list item's index is part of its unit's field name, so lists keep
      // their own branch rather than folding into the container recursion.
      ;(node.content || []).forEach((listItem, index) => {
        if (listItem.type !== 'listItem') return
        for (const child of listItem.content || []) {
          if (child.type === 'paragraph') {
            visit(child, index)
          } else if (CONTAINER_BLOCKS.has(child.type)) {
            visitTranslatableBlocks([child], visit)
          }
        }
      })
    } else if (CONTAINER_BLOCKS.has(node.type)) {
      visitTranslatableBlocks(node.content, visit)
    }
  }
}

/**
 * Determine field name for heading based on level and index
 */
function getHeadingField(level, index) {
  // First H1 is title, first H2 is subtitle. A pretitle is a `#>` label line
  // (or, in older content, a smaller heading above the title).
  // This is simplified - semantic-parser does this more intelligently
  if (level === 1) return index.h1 === 0 ? 'title' : `heading.${index.h1}`
  if (level === 2) return index.h2 === 0 ? 'subtitle' : `heading.h2.${index.h2}`
  if (level === 3) return `heading.h3.${index.h3}`
  return `heading.h${level}.${index[`h${level}`]}`
}

/**
 * A block element's cleaned source text — the WHOLE-ELEMENT translation key.
 * ALL inline marks (bold, italic, link, span, …) flatten into the text: link
 * text stays INLINE (not split out), spans contribute their plain text (no
 * `<N>` tags in the key). Inline atom nodes (image/icon/emoji/math/hardBreak)
 * are skipped. Leading/trailing whitespace is trimmed; internal whitespace is
 * preserved (the hash collapses it for matching — see hash.js normalizeText).
 */
export function elementText(node) {
  return collectInlineText(node).trim()
}

/**
 * A block element's INLINE MARKDOWN — the translator-facing half of a unit.
 *
 * ⛔ NOT a second key. `elementText` above stays the key and the hash input,
 * deliberately: bolding a word or re-targeting a link must not move a hash and
 * orphan an existing translation.
 *
 * WHY THIS EXISTS. `merge.js` parses a translation VALUE as inline markdown, so
 * the value channel carries links, marks and inline atoms losslessly. The SOURCE
 * channel did not: a unit stored only the flattened text, `uniweb i18n generate`
 * seeded locale files from it, and a translator was therefore shown a paragraph
 * with its links already gone. They cannot restore what they were never shown —
 * so a fully translated, 100%-covered site rendered with zero inline links, and
 * no instrument reported anything (coverage counts keys, not fidelity).
 * Measured 2026-09-18 on a documentation site with 266 internal links.
 *
 * Returns null when the serializer adds nothing over the plain text, so `markup`
 * appears on a unit only when it actually carries more.
 */
export function elementMarkup(node) {
  if (!node?.content) return null
  try {
    const markup = serializeInlineContent(node.content)
    if (typeof markup !== 'string') return null
    const trimmed = markup.trim()
    return trimmed && trimmed !== elementText(node) ? trimmed : null
  } catch {
    return null
  }
}

function collectInlineText(node) {
  if (!node || !node.content) return ''
  let out = ''
  for (const child of node.content) {
    if (child.type === 'text') {
      out += child.text || ''
    } else if (child.type === 'hardBreak') {
      // A break must contribute a separator or the words either side fuse
      // ("line oneline two"), silently changing the unit key. "\n" is the
      // pinned separator — see vector I. computeHash normalizes whitespace, so
      // it hashes identically to " "; only the raw structural-map key differs.
      out += '\n'
    } else if (child.content) {
      // recurse through inline wrappers into their text
      out += collectInlineText(child)
    }
    // else: other inline atom (image/icon/emoji/math) → contributes no text
  }
  return out
}

/**
 * The translatable block elements of a content doc, in document order, with the
 * SAME coverage as extraction above — because it is the same walk. Shared by the
 * merge resolver (push) and the pull-side structural-map derivation so all paths
 * walk identically and keys never drift. Returns the element nodes themselves —
 * callers read `.type`/`.content` and key them via elementText.
 */
export function blockElements(doc) {
  const out = []
  visitTranslatableBlocks(doc?.content, (node) => out.push(node))
  return out
}

/**
 * Add a translation unit to the accumulator
 */
function addUnit(units, source, field, context, markup = null) {
  if (!source || source.length === 0) return

  // Hash on plain text (strip inline tags) so keys stay stable
  const hash = computeHash(stripInlineTags(source))

  if (units[hash]) {
    // Unit exists - add context if not already present.
    // Two elements can share a key and differ in markup ("Learn more" plain in one
    // place, linked in another). The first occurrence wins the field and the order,
    // but a later one may be the only carrier of markup, so fill it rather than drop it.
    // ⭐ And say that the places disagree (`markupVaries`): one value serves them all, so
    // `uniweb i18n init` starts such a unit with its plain words, which a plain place takes as
    // they are and a link takes as its label (`merge.js::translatedInline`). ⛔ Until 2026-10-16
    // nothing said so, and init seeded the markup everywhere — a header's heading became a link.
    if ((markup || null) !== (units[hash].markup || null)) units[hash].markupVaries = true
    if (markup && !units[hash].markup) units[hash].markup = markup
    const existingContexts = units[hash].contexts
    const contextKey = placeKey(context)
    const exists = existingContexts.some(c => placeKey(c) === contextKey)
    if (!exists) {
      existingContexts.push({ ...context })
    }
  } else {
    // New unit. `markup` is omitted unless the element carries inline markdown —
    // most units are plain prose and gain nothing from a duplicate string.
    units[hash] = {
      source,
      ...(markup ? { markup } : {}),
      field,
      contexts: [{ ...context }]
    }
  }
}

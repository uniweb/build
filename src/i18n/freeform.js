/**
 * Free-form Translation Support
 *
 * Enables complete content replacement for locales using markdown files,
 * as an alternative to hash-based string merging. Free-form translations
 * allow translators to completely reword sections rather than translating
 * element-by-element.
 *
 * Directory structure:
 *   locales/freeform/{locale}/
 *     pages/{pageRoute}/{stableId}.md      - By route
 *     page-ids/{pageId}/{stableId}.md      - By page ID (stable)
 *     records/{schema dirs}/{slug}.md      - Records
 *
 * Resolution order for sections:
 *   1. page-ids/{pageId}/{stableId}.md (if page has id:)
 *   2. pages/{pageRoute}/{stableId}.md
 *   3. Return null (fall back to granular translation)
 */

import { readFile, readdir, stat } from 'fs/promises'
import { existsSync } from 'node:fs'
import { join, relative, dirname, sep } from 'node:path'
import yaml from 'js-yaml'
import { poolDirsForSchema, schemaForPoolDirs, RECORDS_DIR } from '../site/entity-pool.js'
import { parseFrontmatter, OPENS_WITH_DIVIDER } from '../utils/frontmatter.js'
import { computeSourceHash } from './freeform-manifest.js'
import { RECORD_LOCALES_DIR } from './locales.js'
import { layoutAreaRoute } from '../site/layout-folder.js'
import { parseNumericPrefix } from '../utils/numeric-prefix.js'
import { warnOutsideVocabulary } from '../site/vocabulary-warnings.js'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { placeKey, translationContext } from './extract.js'

/** A path as the person running the command sees it. */
const shown = (path) => relative(process.cwd(), path)

/** Report what a translation's markdown could not honour, naming the file. */
function warnFor(filePath) {
  return (message) => console.warn(`[i18n] ${shown(filePath)}: ${message}`)
}

// The frontmatter already reported, by file: a build reads a record's file once for each query over it.
const reported = new Set()

/**
 * A free-form translation's markdown: the file whole, since it is a BODY and nothing else, on every
 * lane. So a `---` over a blank line at its top is a divider, whatever follows it.
 *
 * Frontmatter written in one is left out, and said: a section's settings are its own file's, and a
 * record's other text is translated in `locales/records/<language>.json`, where the app's edits to it
 * come back.
 *
 * ⛔ Until 2026-12-19 the first two `---` were frontmatter's whatever they held, so a translation that
 * opens with a divider, as a pull writes one whose section does, lost its first card in a build and a
 * push alike. And a static build merged a record's frontmatter into the record, where a push sent the
 * body without it.
 *
 * @param {string} text - the file's text
 * @param {string} filePath
 * @param {(keys: string[]) => void} [onFrontmatter] - told the keys of frontmatter that was left out
 * @returns {string}
 * @throws {Error} when frontmatter is opened and does not parse as YAML
 */
export function freeformBody(text, filePath, onFrontmatter = null) {
  const read = text.replace(/\r\n/g, '\n')
  if (OPENS_WITH_DIVIDER.test(read)) return read
  const { frontmatter, body } = parseFrontmatter(read, filePath)
  const keys = Object.keys(frontmatter)
  if (keys.length) onFrontmatter?.(keys)
  return body
}

/** Say once that a translation's frontmatter is not read, and where what it says belongs. */
function reportFrontmatter(filePath, instead) {
  return (keys) => {
    const said = `${filePath}\n${keys.join()}`
    if (reported.has(said)) return
    reported.add(said)
    warnFor(filePath)(`its frontmatter (${keys.join(', ')}) is not read. A free-form translation is the body alone: ${instead}`)
  }
}

/**
 * A route segment that is a parameter, as `@uniweb/core/route-match` reads one: `:` starts it,
 * and a final `*` makes it the catch-all. A `:` anywhere else is text (`/Note:-a-thing`).
 */
const PARAM_SEGMENT = /^:([A-Za-z0-9_-]+)(\*)?$/

/** A parameter segment written as a page directory names it: `[slug]`, or `[...path]` for `:path*`. */
function asDirectoryName(segment) {
  const param = PARAM_SEGMENT.exec(segment)
  if (!param) return null
  return param[2] ? `[...${param[1]}]` : `[${param[1]}]`
}

/**
 * A page's route as a path under `pages/`, each parameter written as its page directory is
 * named (`site/content-collector.js`): `/blog/:slug` is `blog/[slug]`, `/docs/:path*` is
 * `docs/[...path]`. So a parametric page's translations sit where its own files do.
 * ⛔ Until 2026-12-09 the route was written as it is, so they went under a directory named
 * `:slug`, which no page directory is and Windows cannot create (`movedFreeformPath`).
 *
 * @param {string} route - Page route (e.g., '/about/team')
 * @returns {string} Normalized path (e.g., 'about/team')
 */
function normalizeRouteForPath(route) {
  if (route === '/') return ''
  return route
    .replace(/^\//, '')
    .split('/')
    .map((segment) => asDirectoryName(segment) ?? segment)
    .join('/')
}

/**
 * Where a free-form translation at a retired path now belongs, or null: a parametric page's
 * was under its route's parameter (`pages/blog/:slug/article.md`) until 2026-12-09, and is
 * under its directory's name (`pages/blog/[slug]/article.md`, `normalizeRouteForPath`).
 * Nothing reads the old one, so it is named with where to move it, and never judged orphaned:
 * `prune --freeform` deletes what it is told is.
 *
 * @param {string} path - relative to the locale's free-form directory
 * @returns {string|null}
 */
export function movedFreeformPath(path) {
  if (typeof path !== 'string' || !path.startsWith('pages/')) return null
  const segments = path.split('/')
  let moved = false
  for (let i = 1; i < segments.length - 1; i++) {
    const name = asDirectoryName(segments[i])
    if (name) [segments[i], moved] = [name, true]
  }
  return moved ? segments.join('/') : null
}

/**
 * Load free-form translation for a section — its body (`freeformBody`)
 *
 * Resolution order:
 *   1. page-ids/{pageId}/{stableId}.md (if page has id:)
 *   2. pages/{pageRoute}/{stableId}.md
 *   3. Return null (fall back to granular)
 *
 * @param {Object} section - Section object with stableId
 * @param {Object} page - Page object with route and optional id
 * @param {string} locale - Locale code (e.g., 'es', 'fr')
 * @param {string} localesDir - Path to locales directory
 * @returns {Promise<Object|null>} Parsed translation { content } or null
 */
export async function loadFreeformTranslation(section, page, locale, localesDir) {
  const freeformDir = join(localesDir, 'freeform', locale)
  if (!existsSync(freeformDir)) return null

  // Try each candidate in order
  for (const filePath of freeformPathsFor(section, page).map((rel) => join(freeformDir, rel))) {
    if (!existsSync(filePath)) continue

    try {
      const body = freeformBody(
        await readFile(filePath, 'utf-8'),
        filePath,
        reportFrontmatter(filePath, `the section's settings are its own file's.`)
      )

      // Convert markdown body to ProseMirror — HTML in it shows as written,
      // except `<br>`, and the translator is told which file.
      const proseMirrorContent = markdownToProseMirror(body, { onWarning: warnFor(filePath) })
      warnOutsideVocabulary(proseMirrorContent, warnFor(filePath))

      return {
        content: proseMirrorContent,
        filePath,
        relativePath: relative(join(localesDir, 'freeform', locale), filePath)
      }
    } catch (err) {
      console.warn(`[i18n] Failed to load free-form translation ${filePath}: ${err.message}`)
      return null
    }
  }

  return null
}

/**
 * Load a free-form translation for one RECORD.
 *
 * Path: records/{schema dirs}/{slug}.md — mirroring the records directory exactly.
 *
 * ⛔ KEYED BY THE RECORD, NOT BY A QUERY. It used to be
 * `collections/{queryName}/{slug}.md`, which was fine only while a
 * collection was also a directory of files. With `records/{schema}/` holding records,
 * TWO queries can cover one schema — so a query-keyed path would make an author
 * write the same translation once per query, and finding neither from the other.
 * ⚠️ And a query is renameable where a record's model is not: keying on the query
 * orphaned every translation the moment someone renamed one.
 *
 * @param {Object} item - entity with a slug
 * @param {string} schema - the entity's model ref (`@/name` or `@org/name`)
 * @param {string} locale - Locale code
 * @param {string} localesDir - Path to locales directory
 * @returns {Promise<Object|null>} Parsed translation { content, markdown } or null — the body as a
 *   document, and as its markdown source, which is what a `markdown` body field holds
 */
export async function loadFreeformRecord(item, schema, locale, localesDir) {
  const slug = item.slug
  if (!slug) return null

  const rel = buildFreeformRecordPath(schema, slug)
  if (!rel) return null

  const freeformDir = join(localesDir, 'freeform', locale)
  if (!existsSync(freeformDir)) return null

  const filePath = join(freeformDir, rel)
  if (!existsSync(filePath)) return null

  try {
    const body = freeformBody(
      await readFile(filePath, 'utf-8'),
      filePath,
      reportFrontmatter(filePath, `the record's other text is translated in ${shown(join(localesDir, RECORD_LOCALES_DIR, `${locale}.json`))}.`)
    )

    // Convert markdown body to ProseMirror (if body exists)
    const proseMirrorContent = body.trim() ? markdownToProseMirror(body, { onWarning: warnFor(filePath) }) : null
    if (proseMirrorContent) warnOutsideVocabulary(proseMirrorContent, warnFor(filePath))

    return {
      content: proseMirrorContent,
      markdown: proseMirrorContent ? body : null,
      filePath,
      relativePath: relative(join(localesDir, 'freeform', locale), filePath)
    }
  } catch (err) {
    console.warn(`[i18n] Failed to load free-form record ${filePath}: ${err.message}`)
    return null
  }
}

/**
 * Recursively discover all markdown files in a directory
 * @param {string} dir - Directory to scan
 * @param {string} baseDir - Base directory for relative paths
 * @returns {Promise<string[]>} Array of relative paths
 */
async function discoverMarkdownFiles(dir, baseDir) {
  const files = []

  if (!existsSync(dir)) return files

  const entries = await readdir(dir, { withFileTypes: true })

  for (const entry of entries) {
    const fullPath = join(dir, entry.name)

    if (entry.isDirectory()) {
      const subFiles = await discoverMarkdownFiles(fullPath, baseDir)
      files.push(...subFiles)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(relative(baseDir, fullPath).split(sep).join('/'))
    }
  }

  return files
}

/**
 * Discover all free-form translation files for a locale
 *
 * Used by status commands to show what translations exist, and by the build to
 * register a translation that has no manifest entry yet.
 *
 * ⭐ Each path is relative to the locale's free-form directory — `pages/about/story.md`,
 * `page-ids/<id>/intro.md`, `records/article/hello.md` — the form the manifest keys a
 * translation by and `freeformPathsFor` derives. ⛔ Until 2026-09-14 each was relative
 * to its own subdirectory (`about/story.md`), so none matched a manifest key: the build
 * registered no new file, and a status counted every stale or orphaned file as up to date.
 *
 * @param {string} locale - Locale code
 * @param {string} localesDir - Path to locales directory
 * @returns {Promise<{ pages: string[], pageIds: string[], records: string[] }>}
 */
export async function discoverFreeformTranslations(locale, localesDir) {
  const freeformDir = join(localesDir, 'freeform', locale)

  const result = {
    pages: [],
    pageIds: [],
    records: []
  }

  if (!existsSync(freeformDir)) return result

  // Discover pages translations
  const pagesDir = join(freeformDir, 'pages')
  if (existsSync(pagesDir)) {
    result.pages = (await discoverMarkdownFiles(pagesDir, freeformDir)).sort()
  }

  // Discover page-ids translations
  const pageIdsDir = join(freeformDir, 'page-ids')
  if (existsSync(pageIdsDir)) {
    result.pageIds = (await discoverMarkdownFiles(pageIdsDir, freeformDir)).sort()
  }

  // Discover record translations
  const recordsDir = join(freeformDir, RECORDS_DIR)
  if (existsSync(recordsDir)) {
    result.records = (await discoverMarkdownFiles(recordsDir, freeformDir)).sort()
  }

  return result
}

/**
 * Get metadata for a free-form translation file
 *
 * @param {string} filePath - Full path to translation file
 * @returns {Promise<Object>} { mtime, size }
 */
export async function getFreeformFileMeta(filePath) {
  if (!existsSync(filePath)) return null

  const stats = await stat(filePath)
  return {
    mtime: stats.mtime.toISOString(),
    size: stats.size
  }
}

/**
 * Parse a free-form translation file path to extract metadata
 *
 * @param {string} relativePath - Path relative to locale's freeform dir
 * @returns {Object} { type, pageRoute?, pageId?, schema?, stableId, slug? }
 */
export function parseFreeformPath(relativePath) {
  const parts = relativePath.split('/')

  if (parts[0] === 'pages') {
    // pages/about/hero.md → { type: 'page', pageRoute: '/about', stableId: 'hero' }
    const stableId = parts[parts.length - 1].replace('.md', '')
    const routeParts = parts.slice(1, -1)
    const pageRoute = routeParts.length > 0 ? '/' + routeParts.join('/') : '/'
    return { type: 'page', pageRoute, stableId }
  }

  if (parts[0] === 'page-ids') {
    // page-ids/installation/intro.md → { type: 'pageId', pageId: 'installation', stableId: 'intro' }
    const stableId = parts[parts.length - 1].replace('.md', '')
    const pageId = parts.slice(1, -1).join('/')
    return { type: 'pageId', pageId, stableId }
  }

  if (parts[0] === RECORDS_DIR) {
    // records/std/person/ada.md → { type: 'record', schema: '@std/person', slug: 'ada' }
    // ⛔ This returned `queryName: parts[1]` until 2026-09-21 — the first schema
    // segment (`std` above), and never a query's name. Nothing read it.
    const slug = parts[parts.length - 1].replace('.md', '')
    return { type: 'record', schema: schemaForPoolDirs(parts.slice(1, -1)), slug }
  }

  return { type: 'unknown', relativePath }
}

/**
 * Every path a section's free-form translation is read from, in the order the renderer
 * tries them (`loadFreeformTranslation`): `page-ids/<page id>/<section>.md` when the page
 * has an `id`, then `pages/<route>/<section>.md` (`pages/<section>.md` for the root page),
 * a parameter written as its directory names it (`normalizeRouteForPath`).
 *
 * ⭐ ONE LIST, for the loader and for whatever judges a translation file against the
 * site. ⛔ Until 2026-09-14 the orphan and stale check derived the first path alone
 * (`buildFreeformPath`), so on a page with an `id` a route-addressed file the page
 * rendered was reported orphaned and never checked for staleness.
 *
 * @param {Object} section - Section with stableId
 * @param {Object} page - Page with route and optional id
 * @returns {string[]} Paths relative to the locale's free-form directory; none when the
 *   section has no stable id
 */
export function freeformPathsFor(section, page) {
  const stableId = section?.stableId
  if (!stableId) return []
  const paths = []
  if (page?.id) paths.push(`page-ids/${page.id}/${stableId}.md`)
  const routePath = normalizeRouteForPath(page?.route || '/')
  paths.push(routePath ? `pages/${routePath}/${stableId}.md` : `pages/${stableId}.md`)
  return paths
}

/**
 * Every section whose free-form translation the renderer looks up, with the page it
 * looks it up for — the traversal `merge.js::mergeTranslationsAsync` makes: each page's
 * sections, the 404 page's, and each layout area's (whose route it defaults to
 * `/layout/[<name>/]<area>`), subsections included. Keep the two the same.
 *
 * @param {Object} siteContent
 * @returns {Array<{ section: Object, page: Object }>}
 */
function freeformSections(siteContent) {
  const out = []
  const visit = (sections, page) => {
    for (const section of sections || []) {
      out.push({ section, page })
      visit(section.subsections, page)
    }
  }
  for (const page of siteContent?.pages || []) visit(page.sections, page)
  if (siteContent?.notFound) visit(siteContent.notFound.sections, siteContent.notFound)
  for (const [layoutName, areas] of Object.entries(siteContent?.layouts || {})) {
    if (!areas || typeof areas !== 'object') continue
    for (const [areaKey, layoutPage] of Object.entries(areas)) {
      if (!layoutPage?.sections) continue
      const route = layoutPage.route || layoutAreaRoute(layoutName, areaKey)
      visit(layoutPage.sections, { ...layoutPage, route })
    }
  }
  return out
}

/**
 * What a site's content says about its free-form translations — the ONE index for the
 * build's stale and orphan check and for the CLI's `status --freeform`, `init-freeform`,
 * `update-hash` and `prune --freeform`, so no two of them judge a file by different rules.
 *
 *   - `validPaths` — every path the renderer reads a section's translation from
 *     (`freeformPathsFor`), for every section it translates;
 *   - `sourceHashes` — the hash of the source a translation at each of those paths
 *     translates, which a recorded hash is compared with;
 *   - `places` — the place each of those paths translates, as a string's `contexts` name it
 *     (`extract.js::placeKey`): a section translated whole shows none of its strings in that
 *     language, so they are neither missing there nor translated (`inPlacesReplaced`);
 *   - `canJudge(path)` — whether this content can say a translation at `path` is
 *     orphaned. ⛔ Only a page section's (`pages/…`, `page-ids/…`), and not one for a page
 *     whose sections the content does not carry — as a prerendered site's split
 *     `site-content.json` does not. A record's (`records/…`) is read from records this
 *     content does not hold. A check that cannot see the source must never call its
 *     translation orphaned: `prune --freeform` deletes what it is told is. Nor one `readAt`
 *     places, which is a translation kept in the wrong place;
 *   - `readAt(path)` — where a page reads the translation a file at `path` holds, when `path`
 *     names that page by its directory rather than by its route, or null. Two directory names
 *     are never a route's: the homepage's, whose route is `/`, so its sections' translations
 *     are directly under `pages/` (`pages/home/hero.md` is read at `pages/hero.md`), and a
 *     number that orders a directory or a section (`pages/2-about/1-story.md` at
 *     `pages/about/story.md`, `parseNumericPrefix`). Nothing reads such a file, and nothing
 *     said so: ⛔ until 2026-12-20 `status --freeform` listed one as having no source to
 *     compare with, and a build passed it by without a word.
 *
 * ⚠️ The rules are one; the content is the caller's. The CLI's commands pass the site's
 * SOURCE, collected as `uniweb i18n extract` collects it, `hidden:` pages and sections
 * included (`cli/src/commands/i18n.js::collectSourceContent`) — ⛔ until 2026-10-17 they read
 * `dist/site-content.json`, split or not. The build passes what it publishes, before its
 * prerender splits it: no `hidden:` page or section, so it warns of their translations as
 * orphaned (a warning only — it deletes nothing).
 *
 * @param {Object} siteContent - collected site content
 * @returns {{ validPaths: Set<string>, sourceHashes: Object<string, string>, places: Object<string, string>,
 *   canJudge: (path: string) => boolean, readAt: (path: string) => string|null }}
 */
export function freeformSourceIndex(siteContent) {
  const validPaths = new Set()
  const sourceHashes = {}
  const places = {}
  for (const { section, page } of freeformSections(siteContent)) {
    for (const path of freeformPathsFor(section, page)) {
      validPaths.add(path)
      places[path] = placeKey(translationContext(section, page?.route || '/'))
      if (section.content) sourceHashes[path] = computeSourceHash(section.content)
    }
  }

  // The directories a translation for a page with no `sections` would sit in.
  const unseen = new Set()
  for (const page of siteContent?.pages || []) {
    if (Array.isArray(page?.sections)) continue
    for (const path of freeformPathsFor({ stableId: '_' }, page)) unseen.add(dirname(path))
  }

  // The homepage's directory: where it was found, under the route it would otherwise have had.
  const homeDirectory = siteContent?.pages?.find((page) => page?.route === '/' && page?.sourcePath)?.sourcePath
  const homePrefix = homeDirectory ? `pages/${normalizeRouteForPath(homeDirectory)}/` : null

  const readAt = (path) => {
    if (typeof path !== 'string' || !path.startsWith('pages/') || validPaths.has(path)) return null
    let at = (movedFreeformPath(path) ?? path)
      .split('/')
      .map((segment, i, all) => {
        if (i === 0) return segment
        if (i < all.length - 1) return parseNumericPrefix(segment).name
        return `${parseNumericPrefix(segment.replace(/\.md$/, '')).name}.md`
      })
      .join('/')
    if (homePrefix && at.startsWith(homePrefix)) at = `pages/${at.slice(homePrefix.length)}`
    return at !== path && validPaths.has(at) ? at : null
  }

  const canJudge = (path) =>
    typeof path === 'string' &&
    (path.startsWith('pages/') || path.startsWith('page-ids/')) &&
    !unseen.has(dirname(path)) &&
    !movedFreeformPath(path) &&
    !readAt(path)

  return { validPaths, sourceHashes, places, canJudge, readAt }
}

/**
 * Whether a string is shown only in places a language translates whole: every place in its
 * `contexts` is one of `replaced` (`<route>:<section>` keys, as `freeformSourceIndex`'s `places`
 * name them). Such a string is never shown in that language, translated or not.
 *
 * @param {{ contexts?: Array<{ page: string, section: string }> }} unit - a manifest unit
 * @param {Set<string>} [replaced]
 */
export function inPlacesReplaced(unit, replaced) {
  if (!replaced?.size || !unit?.contexts?.length) return false
  return unit.contexts.every((context) => replaced.has(placeKey(context)))
}

/**
 * Build the expected free-form translation path for a section
 *
 * @param {Object} section - Section with stableId
 * @param {Object} page - Page with route and optional id
 * @param {boolean} preferPageId - Whether to prefer page-ids/ over pages/
 * @returns {string} Relative path (e.g., 'pages/about/hero.md')
 */
export function buildFreeformPath(section, page, preferPageId = true) {
  const stableId = section.stableId
  if (!stableId) return null

  // Prefer page-ids if page has stable id
  if (preferPageId && page.id) {
    return `page-ids/${page.id}/${stableId}.md`
  }

  // Fall back to route-based path
  const routePath = normalizeRouteForPath(page.route)
  if (routePath) {
    return `pages/${routePath}/${stableId}.md`
  }

  // Root page
  return `pages/${stableId}.md`
}

/**
 * The free-form translation path for one entity — the pool's own layout, under
 * `locales/freeform/{locale}/`.
 *
 * ⛔ ONE DERIVATION, shared by the producer (which looks a translation up) and the
 * projector (which writes one). `poolDirsForSchema` is the same inverse the pull
 * side places records with, so a translation cannot land beside a record it is not
 * for.
 *
 * @param {string} schema - the entity's model ref (`@/name` or `@org/name`)
 * @param {string} slug - the entity's slug
 * @returns {string|null} e.g. `records/article/getting-started.md`, or null for a
 *   ref this layout cannot express
 */
export function buildFreeformRecordPath(schema, slug) {
  const dirs = poolDirsForSchema(schema)
  return dirs ? `${RECORDS_DIR}/${dirs.join('/')}/${slug}.md` : null
}

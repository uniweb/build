/**
 * Query Processor
 *
 * Materializes each named QUERY over the site's records into JSON data.
 * Queries are declared in `queries.yml` (or `site.yml::queries`) and compiled
 * at build time.
 *
 * ⛔ A RECORD `.md` IS NOT A PAGE-SECTION `.md`. Same extension, unrelated
 * meanings, and the sync-side reader states this too
 * (`build/src/uwx/entity-source.js`) because getting it backwards produces
 * confident nonsense:
 *
 *   - record — frontmatter is structured DATA whose shape is the record's
 *     data schema; the body is the value of ONE declared field (the Model's
 *     content body field). Not "metadata".
 *   - page section — frontmatter is foundation/runtime CONFIG (`type:`, params,
 *     `theme:`); the body is authored content with no schema behind it.
 *
 * ⭐ And `.md` is the HYBRID case, not the general one. It exists for records
 * that are part data and part prose — a blog article. YAML and JSON records are
 * data only, have no body, and express nesting and arrays natively; they are the
 * plain case rather than the exception. Reasoning about records from the
 * markdown shape alone imports a body and a content field that most records
 * do not have.
 *
 * Features:
 * - Discovers markdown (.md), data (.yml/.yaml), JSON (.json), and BibTeX (.bib)
 *   record files
 * - Parses frontmatter for record data (markdown), full YAML or JSON (data items),
 *   or BibTeX → CSL-JSON (bibliography items)
 * - A YAML or JSON file holds one record, a mapping named by the file
 *   (`record-file.js` refuses a list or a `slug:`); a BibTeX file holds its
 *   entries, each named by its cite key. Multiple files in the same folder
 *   merge — the loader flattens one level after collecting them.
 * - Converts markdown body to ProseMirror JSON
 * - Applies the query's fixed `where` and orders by its `sort`; its `limit` is
 *   left to the runtime, which makes each page's set, so every record the query's
 *   fixed `where` selects compiles
 * - Auto-generates excerpts and extracts first images (markdown items only)
 *
 * @module @uniweb/build/site/query-processor
 *
 * @example
 * // queries.yml
 * articles:
 *   schema: '@/article'
 *   sort: date desc
 *
 * // Usage
 * const byQuery = await processQueries(siteDir, config.queries)
 * await writeQueryFiles(siteDir, byQuery)
 */

import { readFile, readdir, writeFile, mkdir, copyFile, rm } from 'node:fs/promises'
import { join, basename, extname, dirname, relative, resolve, sep, isAbsolute } from 'node:path'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { parseBibtex } from '@citestyle/bibtex'
import { DATA_DIR, withoutRouteVariables, mapQueryPaths, BRANCH_KEY } from '@uniweb/core'
import { applyWhere, applySort, refuseUnder, refuseOutsideLanguage, refuseQueryRoute, refuseLimit, refuseFilter } from './data-fetcher.js'
import { resolveAssetPath, walkContentAssets, isLocalAssetPath } from './assets.js'
import { schemaPreview } from '../foundation/entity-previews.js'
import { readEntityPool, groupPoolBySchema, poolDirsForSchema } from './entity-pool.js'
import { readRecordsConfig, resolveFolder, folderTreeOrder } from './records-config.js'
import { isDraftRecord } from './record-draft.js'
import { refuseNotOneRecord } from './record-file.js'
import { resolveRecordSchemas, resolveQueriesConfig, dataKeyTyping } from './queries-config.js'
import { keyOfDefaultRef } from '../uwx/data-key-types.js'
import { readEntityFile } from '../uwx/entity-source.js'
import { standardTypeFor } from './standard-type-for.js'
import { isBackendModel, backendRecordsRefusal, backendQueryNote } from '../backend-models.js'
import { parseFrontmatter } from '../utils/frontmatter.js'
import { toDeliveredRecord, toStoredRecord, storedPath, briefFieldMap, contentBodyField, misplacedFields, undeclaredFields, withoutUndeclared, mapReferences, recordLayout } from '@uniweb/schemas/conform'
import { ownsType, undeclaredAdvice, listOf } from './undeclared-fields.js'
import { siteSelfScope } from '../uwx/self-scope.js'
import { collectNestedRefs } from '@uniweb/schemas/format'
import { labelIn } from './entry-label.js'
import { fileRecordValue, makeFilePreview } from './file-records.js'
import { warnOutsideVocabulary } from './vocabulary-warnings.js'
import { inStandardScope } from '../standard-scopes.js'
import { markdownToProseMirror } from '@uniweb/content-reader'

/**
 * Parse collection config from site.yml
 *
 * @param {string} name - Collection name
 * @param {string|Object} config - Simple path string or full config object
 * @returns {Object} Normalized config
 *
 * @example
 * // Simple form
 * parseQueryConfig('articles', '@/article')
 *
 * // Extended form
 * parseQueryConfig('articles', {
 *   schema: '@/article',
 *   sort: 'date desc',
 *   where: { featured: true },
 *   limit: 100
 * })
 */
function parseQueryConfig(name, config) {
  // ⚠️ `queries.yml`'s TERSEST form is a bare key — `articles:` — which YAML
  // parses as NULL. The resolver normalizes that away, so the build path never
  // sees it; a caller reading raw config (as this function's own docstring
  // shows) would have crashed on the shortest thing an author can write.
  if (config === null || config === undefined) config = {}
  if (typeof config === 'string') {
    // The string shorthand names the SCHEMA — `records/{schema}/` supplies the
    // records, so there is no directory for a query to name.
    return {
      name,
      schema: config,
      url: null,
      scope: null,
      sort: null,
      where: null,
      limit: 0,
      excerpt: { maxLength: 160 },
    }
  }

  refuseUnder(config.where, `queries.${name}`)
  refuseOutsideLanguage(config.where, `queries.${name}`)
  refuseQueryRoute(config, `queries.${name}`)
  refuseLimit(config.limit, `queries.${name}`)
  refuseFilter(config, `queries.${name}`)
  return {
    name,
    // The query's schema selects its records — `records/{schema}/` declares the
    // model, so the site's records of a schema are the query's records.
    schema: config.schema || null,
    url: config.url || null,
    // The folder branch the query reads (`folder.yml` placement). ⛔ Not read
    // here until 2026-09-11: a named query's `scope` was ignored on this lane.
    scope: typeof config.scope === 'string' ? config.scope : null,
    sort: config.sort || null,
    // The predicate. ⛔ `filter:`, the string DSL it replaced, is refused above.
    where: config.where || null,
    limit: config.limit || 0,
    excerpt: {
      maxLength: config.excerpt?.maxLength || 160,
      field: config.excerpt?.field || null
    },
    // `queryable:` declares the queryable surface — which fields a
    // foundation can offer for filtering UI, with their type and
    // type-specific metadata (enum options, range bounds). Foundations
    // read this metadata via the kit's useQueryable hook to
    // render filter controls and compose where-objects from user
    // interactions. The framework doesn't validate the shape here —
    // foundations get whatever the author wrote; documentation defines
    // the conventional types (enum/boolean/range/text).
    queryable: (config.queryable && typeof config.queryable === 'object') ? config.queryable : null,
  }
}


/**
 * Extract plain text from ProseMirror content
 *
 * @param {Object} node - ProseMirror node
 * @returns {string} Plain text
 */
function extractPlainText(node) {
  if (!node) return ''

  if (node.type === 'text') {
    return node.text || ''
  }
  if (node.type === 'hardBreak' || node.type === 'hard_break') return ' '

  if (Array.isArray(node.content)) {
    // A textblock's inline children join as written; blocks are separated by a space. ⛔ Until
    // 2026-09-26 blocks joined with nothing too, so an excerpt ran one paragraph into the next
    // ("…in 1816.The river…").
    const inline = node.content.every((child) => child?.type === 'text' || INLINE_NODES.has(child?.type))
    return node.content.map(extractPlainText).join(inline ? '' : ' ')
  }

  return ''
}

// The inline nodes a textblock holds beside text.
const INLINE_NODES = new Set(['hardBreak', 'hard_break', 'image', 'inset_ref', 'inset_placeholder', 'icon'])

/**
 * Extract excerpt from content
 *
 * Exported for the localized build (`i18n/records.js`), which derives each locale's
 * excerpt from that locale's body by this same rule.
 *
 * @param {Object} frontmatter - Parsed frontmatter
 * @param {Object} content - ProseMirror content
 * @param {Object} excerptConfig - Excerpt configuration
 * @returns {string} Excerpt text
 */
export function extractExcerpt(frontmatter, content, excerptConfig) {
  const { maxLength = 160, field = null } = excerptConfig || {}

  // Check for explicit excerpt in frontmatter
  if (frontmatter.excerpt) {
    return frontmatter.excerpt.slice(0, maxLength)
  }

  // Check for alternative field (e.g., 'description')
  if (field && frontmatter[field]) {
    return frontmatter[field].slice(0, maxLength)
  }

  // Auto-extract from content
  const text = extractPlainText(content)
  if (!text) return ''

  // Clean and truncate
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxLength) return cleaned

  // Truncate at word boundary
  const truncated = cleaned.slice(0, maxLength)
  const lastSpace = truncated.lastIndexOf(' ')
  return lastSpace > maxLength * 0.7
    ? truncated.slice(0, lastSpace) + '...'
    : truncated + '...'
}

/**
 * Extract first image from ProseMirror content
 *
 * @param {Object} node - ProseMirror node
 * @returns {string|null} Image URL or null
 */
function extractFirstImage(node) {
  if (!node) return null

  if (node.type === 'image' && node.attrs?.src) {
    return node.attrs.src
  }

  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      const img = extractFirstImage(child)
      if (img) return img
    }
  }

  return null
}

/**
 * Check if a path is external (http/https/data URL)
 */
function isExternalUrl(src) {
  return /^(https?:)?\/\//.test(src) || src.startsWith('data:')
}

/**
 * Where a record's co-located asset is published — its path below `public/records/`.
 *
 * ⭐ THE RECORD'S OWN HOME, keyed by where the file sits in the pool. It was
 * `public/collections/<queryName>/`, which meant the SAME image was copied once per
 * query that returned the record, under two URLs. Third instance of the same
 * conflation (after the freeform locale tree and the translation manifest): an asset
 * belongs to a record, and which query selects it is not a fact about it.
 *
 * ⭐ ITS PATH UNDER THE RECORDS ROOT, whole. ⛔ Until 2026-09-14 it was the record's
 * schema folder plus the asset's BASENAME, so `./a/pic.png` and `./b/pic.png` under
 * one schema folder were copied to one file — the last one won — and a record showed
 * another record's picture. Now a file beside its record keeps the URL it always had
 * (`article/pic.png`), a file in a subfolder keeps its subfolder (`article/img/pic.png`),
 * and one elsewhere under the root keeps its own path (`../shared/logo.svg` from
 * `records/article/` → `shared/logo.svg`).
 *
 * A file OUTSIDE the records root has no such path, so it is named for where it is:
 * `_external/<hash>-<name>`, the hash being the first 8 hex digits of the sha-256 of
 * its path relative to the records root — the same on every machine with the same
 * layout, and different for two files that share a name.
 *
 * @param {string} resolved - the asset's absolute path
 * @param {string} recordsRoot - the site's records root, absolute
 * @returns {string} a `/`-separated path below `records/`
 */
function recordAssetPath(resolved, recordsRoot) {
  const rel = relative(recordsRoot, resolved)
  const posix = rel.split(sep).join('/')
  const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  if (inside) return posix
  const hash = createHash('sha256').update(posix).digest('hex').slice(0, 8)
  return `_external/${hash}-${basename(resolved)}`
}

/**
 * Copy one of a record's assets to its home under `public/records/` (`recordAssetPath`).
 *
 * @returns {Promise<{ url: string, copied: string }>} its URL under `basePath`, and the copy
 */
async function publishRecordAsset(resolved, siteRoot, recordsRoot, basePath) {
  const path = recordAssetPath(resolved, recordsRoot)
  const copied = join(siteRoot, 'public', 'records', ...path.split('/'))
  await mkdir(dirname(copied), { recursive: true })
  await copyFile(resolved, copied)
  return { url: `${basePath}records/${path}`, copied }
}

/**
 * Process assets in collection content
 * - Resolves relative paths to site-root-relative paths
 * - Copies co-located assets to public/records/, by their path under the records
 *   root (`recordAssetPath`)
 * - Updates paths in the content in place
 *
 * @param {Object} content - ProseMirror document
 * @param {string} itemPath - Path to the markdown file
 * @param {string} siteRoot - Site root directory
 * @param {string} recordsRoot - The site's records directory, absolute
 * @param {string} basePath - Site base path (e.g., '/' or '/docs/')
 * @returns {Promise<Object>} Asset manifest for this item
 */
async function processRecordAssets(content, itemPath, siteRoot, recordsRoot, basePath) {
  const assets = {}
  const publicDir = join(siteRoot, 'public')

  // Walk content and collect asset paths
  const assetNodes = []
  walkContentAssets(content, (node, path, attrName) => {
    assetNodes.push({ node, attrName })
  })

  for (const { node, attrName } of assetNodes) {
    const src = node.attrs.src
    if (!src || isExternalUrl(src)) continue

    // Resolve the path
    const result = resolveAssetPath(src, itemPath, siteRoot)
    if (result.external || !result.resolved) continue

    let finalPath = src

    // Handle relative paths (co-located assets)
    if (src.startsWith('./') || src.startsWith('../')) {
      // Check if file exists at resolved location
      if (existsSync(result.resolved)) {
        // Copy to public/records/, and point the content at the copy
        const { url, copied } = await publishRecordAsset(result.resolved, siteRoot, recordsRoot, basePath)
        finalPath = url

        assets[src] = {
          original: src,
          resolved: result.resolved,
          copied,
          publicPath: finalPath
        }
      }
    }
    // Handle absolute site paths - just validate they exist
    else if (src.startsWith('/')) {
      const publicPath = join(publicDir, src)
      if (existsSync(publicPath)) {
        assets[src] = {
          original: src,
          resolved: publicPath,
          publicPath: src
        }
      }
    }

    // Update the node's src attribute if path changed
    if (finalPath !== src) {
      node.attrs.src = finalPath
    }

    // Also handle poster/preview attributes
    if (node.attrs.poster && !isExternalUrl(node.attrs.poster)) {
      const posterResult = resolveAssetPath(node.attrs.poster, itemPath, siteRoot)
      if (posterResult.resolved && existsSync(posterResult.resolved)) {
        node.attrs.poster = (await publishRecordAsset(posterResult.resolved, siteRoot, recordsRoot, basePath)).url
      }
    }

    if (node.attrs.preview && !isExternalUrl(node.attrs.preview)) {
      const previewResult = resolveAssetPath(node.attrs.preview, itemPath, siteRoot)
      if (previewResult.resolved && existsSync(previewResult.resolved)) {
        node.attrs.preview = (await publishRecordAsset(previewResult.resolved, siteRoot, recordsRoot, basePath)).url
      }
    }
  }

  return assets
}

/**
 * Process assets in a record's data — a YAML/JSON record, or a markdown record's
 * frontmatter
 * - Recursively walks the data object looking for local asset paths
 * - Copies co-located assets to public/records/, by their path under the records
 *   root (`recordAssetPath`)
 * - Rewrites paths to absolute URLs (with base path)
 *
 * @param {Object} data - Parsed data object (mutated in place)
 * @param {string} itemPath - Path to the record's file
 * @param {string} siteRoot - Site root directory
 * @param {string} recordsRoot - The site's records directory, absolute
 * @param {string} basePath - Site base path (e.g., '/' or '/docs/')
 */
async function processDataItemAssets(data, itemPath, siteRoot, recordsRoot, basePath) {
  async function walk(parent, key) {
    const val = parent[key]
    if (typeof val === 'string' && isLocalAssetPath(val)) {
      if (val.startsWith('./') || val.startsWith('../')) {
        const resolved = resolve(dirname(itemPath), val)
        if (existsSync(resolved)) {
          parent[key] = (await publishRecordAsset(resolved, siteRoot, recordsRoot, basePath)).url
        }
      } else if (val.startsWith('/')) {
        // Absolute site path — just prepend base
        parent[key] = `${basePath}${val.slice(1)}`
      }
      return
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) await walk(val, i)
      return
    }
    if (val && typeof val === 'object') {
      for (const k of Object.keys(val)) await walk(val, k)
    }
  }

  for (const key of Object.keys(data)) {
    if (key === 'slug') continue
    await walk(data, key)
  }
}

// Filter and sort utilities are imported from data-fetcher.js

/**
 * Process a single data item from a YAML file
 *
 * YAML items are pure data — no ProseMirror conversion, no body, no excerpt,
 * no image extraction, no lastModified.
 *
 * A YAML file holds ONE record, named by the file (`record-file.js` refuses a list
 * or a `slug:`). Mirrors `processJsonItem` for parity across pure-data formats.
 *
 * @param {string} dir - Collection directory path
 * @param {string} filename - YAML filename (.yml or .yaml)
 * @param {Object} config - the parsed query (`includeDrafts`, `dataSchema`)
 * @returns {Promise<Object|null>} The processed record, or null for a draft this run withholds
 */
async function processDataItem(dir, filename, siteRoot, recordsRoot, basePath, config) {
  const filepath = join(dir, filename)
  const where = relative(siteRoot, filepath)
  const raw = await readFile(filepath, 'utf-8')
  const data = yaml.load(raw, YAML_OPTIONS) || {}
  return processDataRecords(data, basename(filename, extname(filename)), filepath, where, siteRoot, recordsRoot, basePath, config)
}

/**
 * The record a YAML or JSON file holds, delivered (`deliverRecord`) and named by the file.
 */
async function processDataRecords(data, fileSlug, filepath, where, siteRoot, recordsRoot, basePath, config) {
  // ONE record per file, named by the file (`record-file.js`).
  refuseNotOneRecord(data, where, fileSlug)
  if (withheld(data, where, config)) return null
  const item = { slug: fileSlug, ...data }
  await processDataItemAssets(item, filepath, siteRoot, recordsRoot, basePath)
  return deliverRecord(item, config, where)
}

/**
 * Process a single data item from a JSON file
 *
 * JSON items are pure data — like YAML items, no ProseMirror conversion.
 * A JSON file holds ONE record, named by the file (`record-file.js`).
 *
 * @param {string} dir - Collection directory path
 * @param {string} filename - JSON filename
 * @param {Object} config - the parsed query (`includeDrafts`, `dataSchema`)
 * @returns {Promise<Object|null>} The processed record, or null for a draft this run withholds
 */
async function processJsonItem(dir, filename, siteRoot, recordsRoot, basePath, config) {
  const filepath = join(dir, filename)
  const where = relative(siteRoot, filepath)
  const raw = await readFile(filepath, 'utf-8')
  const data = JSON.parse(raw)
  return processDataRecords(data, basename(filename, '.json'), filepath, where, siteRoot, recordsRoot, basePath, config)
}

/**
 * Process a single BibTeX file into an array of CSL-JSON bibliography items.
 *
 * Each `@entry{key, ...}` becomes one item. The BibTeX cite key is preserved
 * as `id` (CSL-JSON convention) and names the record — its `$name` — as a file's
 * name does for other formats.
 *
 * No asset processing — bibliography records reference URLs and DOIs, not
 * local files.
 *
 * @param {string} dir - Collection directory path
 * @param {string} filename - BibTeX filename (.bib)
 * @param {string} siteRoot - Site root, for messages
 * @param {{ includeDrafts?: boolean, drafts?: Set<string> }} [config] - this run's (`withheld`)
 * @returns {Promise<Array<Object>>} Array of CSL-JSON items, each with `$name`
 */
async function processBibtexItem(dir, filename, siteRoot, config = {}) {
  const filepath = join(dir, filename)
  const where = relative(siteRoot, filepath)
  const raw = await readFile(filepath, 'utf-8')
  const entries = parseBibtex(raw)
  return entries
    .filter(entry => entry && entry.id && !withheld(entry, `${where} @${entry.id}`, config))
    .map(entry => ({ ...entry, $name: String(entry.id) }))
}

/**
 * Is this record left out of this run? A draft is, unless the run previews drafts.
 * `isDraftRecord` also refuses the retired `published: false` — on every run.
 *
 * Each draft is noted in `config.drafts` when the caller passes a Set, kept or not, so a dev
 * server can say what it leaves out (`processQueries`' `drafts`, `./dev-hidden.js`).
 *
 * @param {Object} data - the record's data
 * @param {string} where - the record's file, for messages
 * @param {{ includeDrafts?: boolean, drafts?: Set<string> }} config - this run's
 */
function withheld(data, where, config) {
  if (!isDraftRecord(data, where)) return false
  config?.drafts?.add(where)
  return !config?.includeDrafts
}

/**
 * Process a single content item from a markdown file
 *
 * @param {string} dir - Collection directory path
 * @param {string} filename - Markdown filename
 * @param {Object} config - Collection configuration
 * @param {string} siteRoot - Site root directory for asset resolution
 * @param {string} basePath - Site base path (e.g., '/' or '/docs/')
 * @param {string} recordsRoot - The site's records directory, absolute
 * @returns {Promise<Object|null>} Processed item, or null for a draft this run withholds
 */
async function processContentItem(dir, filename, config, siteRoot, basePath, recordsRoot) {
  const filepath = join(dir, filename)
  const raw = await readFile(filepath, 'utf-8')
  const slug = basename(filename, extname(filename))

  // Parse frontmatter and body
  const { frontmatter, body } = parseFrontmatter(raw, filepath)
  refuseNotOneRecord(frontmatter, relative(siteRoot, filepath), slug)

  // A draft is left out — before its assets are copied, so nothing of it ships.
  if (withheld(frontmatter, relative(siteRoot, filepath), config)) {
    return null
  }

  // ⭐ THE FRONTMATTER IS THE RECORD'S DATA, so a co-located path in it is published
  // exactly as a YAML or JSON record's field is. ⛔ Until 2026-09-14 it was neither
  // copied nor rewritten: `image: ./cover.jpg` reached the compiled record as written,
  // a path relative to a file no visitor can reach, while the same line in a `.yml`
  // record was published.
  await processDataItemAssets(frontmatter, filepath, siteRoot, recordsRoot, basePath)

  // Parse markdown body to ProseMirror — HTML in it shows as written, except
  // `<br>`, and the author is told which file.
  const warnHere = (message) => console.warn(`[records] ${relative(siteRoot, filepath)}: ${message}`)
  const content = markdownToProseMirror(body, { onWarning: warnHere })
  warnOutsideVocabulary(content, warnHere)

  // Process assets (resolve paths, copy co-located files)
  // This modifies content in place, updating paths to site-root-relative
  await processRecordAssets(content, filepath, siteRoot, recordsRoot, basePath)

  return deliverRecord({ slug, ...frontmatter }, config, relative(siteRoot, filepath), { doc: content, markdown: body })
}

/**
 * ⭐ WHAT A QUERY'S FILES HOLD, beside the merged view this module evaluates a query over (ruled
 * 2026-09-27 [Diego]): each record's BRIEF, which its list holds — the brief's fields at the top —
 * and the record WHOLE, as stored, which its own file holds — a key per section, the brief's
 * included. Carried on each compiled item under these keys, which `JSON.stringify` never writes.
 */
export const BRIEF_RECORD = Symbol.for('uniweb.query.brief')
export const WHOLE_RECORD = Symbol.for('uniweb.query.whole')

/**
 * One record as its file holds it → the record a component receives.
 *
 * ⭐ THE SHAPE A HOST'S RECORDS SERVICE ANSWERS — measured 2026-09-24 on a local
 * backend: the brief's fields at the top and every other section under its own name
 * (`@uniweb/schemas/conform`'s `toDeliveredRecord`), with a markdown body in the
 * schema's content body field — the ProseMirror document for a `format: richtext`
 * field (`body.content`, for `@std/article`), the markdown source for a markup
 * `text` one. A component is written against one shape, so both lanes deliver the same
 * one — ruled 2026-09-24 [Diego] as a requirement that the shape be one AND a good one,
 * not as an instruction to adopt the host's. ⚠️ It was built by adopting the host's as it
 * was (read until 2026-09-26 as "the same as hosted"), and that shape puts two namespaces
 * in one object (`@uniweb/schemas/conform`, above `toDeliveredRecord`). ⛔ Until 2026-09-24
 * a record reached a component as its file held it, its body in `content` at the top.
 *
 * `$name` is the record's handle, taken BEFORE the lift: a brief may declare a `slug`
 * field of its own (`@std/article`'s does), and the lift puts that one over the file's.
 *
 * A record whose data schema this build cannot read (`resolveRecordSchemas`: a foundation that
 * is not local, a schema registered under another scope) is delivered as its file holds it, a
 * markdown body as `content`. One whose schema the build can read and finds nothing for stops the
 * build (`processQueries`).
 *
 * ⭐ ONE SHAPE ON BOTH LANES [Diego, 2026-11-11: "drop it, one shape on both lanes"]: what a
 * record's schema has no place for is left out, as a host never holds it, since a push refuses it —
 * a key no field declares (`withoutUndeclared`), and a markdown body with no field to hold it. The
 * build says so (`noteUnsendable`). ⛔ Until 2026-11-11 both were delivered, the body as `content`,
 * and a component reading one worked on a static site only. A markdown record
 * also gets `excerpt` and `image` where it states none, derived from its body: the
 * static lane's own, and not what a host adds.
 *
 * Its references are delivered hydrated, as a host delivers them (`referenceHydrator`).
 *
 * ⛔ A record written in the retired flat form (`misplacedFields`) STOPS THE BUILD, as it
 * stops a push: which section a key belongs in is not a guess to make.
 *
 * @param {*} record - the record as its file holds it, with `slug`: the file's name, added by its reader
 * @param {Object} config - the parsed query (`dataSchema`, `excerpt`)
 * @param {string} where - the file, for a message
 * @param {{ doc: Object, markdown: string }|null} [body] - a markdown record's body
 * @returns {*} the delivered record (anything but a record, as it came)
 */
function deliverRecord(file, config, where, body = null) {
  if (!file || typeof file !== 'object' || Array.isArray(file)) return file
  // ⭐ The record's NAME rides as `$name`, and nowhere else. `slug` is how its reader hands the
  // file's name to here — the file's stem — and never a key of what a component
  // receives: a records service serves no `slug`, and a field of that name has no meaning to
  // the framework [Diego, 2026-09-27]. ⛔ Until then the delivered record carried `slug` too.
  const { slug: handle, ...record } = file
  const schema = config.dataSchema || null
  let out
  if (!schema) {
    out = body
      ? {
          ...record,
          excerpt: extractExcerpt(record, body.doc, config.excerpt),
          // paths in the record and the body have already been rewritten
          image: record.image || extractFirstImage(body.doc),
          content: body.doc,
        }
      : { ...record }
  } else {
    const misplaced = misplacedFields(schema, record)
    if (misplaced.length) throw new Error(flatFormRefusal(where, config.schema, schema, misplaced))
    noteUnsendable(config, where, schema, record, body)
    const declared = withoutUndeclared(schema, record)
    out = { ...toDeliveredRecord(schema, declared) }
    if (body) {
      placeBody(out, schema, body)
      out.excerpt = extractExcerpt(out, body.doc, config.excerpt)
      out.image = out.image || extractFirstImage(body.doc)
    }
    if (config.references) out = config.references.deliver(schema, out, where)
    out[WHOLE_RECORD] = storedRecord(declared, schema, config, where, body, out)
  }
  if (handle !== undefined && handle !== null && handle !== '') {
    out.$name = String(handle)
    if (out[WHOLE_RECORD]) {
      const { $uuid, ...rest } = out[WHOLE_RECORD]
      out[WHOLE_RECORD] = { ...($uuid !== undefined ? { $uuid } : {}), $name: out.$name, ...rest }
    }
  }
  return out
}

/**
 * Keep, for the note a build ends with, what a record holds that a push cannot carry: a key its
 * data schema has no place for (`@uniweb/schemas/conform`'s `undeclaredFields`), and a markdown body
 * with no field to hold it. The record is delivered without them, as a host delivers it
 * (`deliverRecord`). ⭐ A note, never a stop: a static site is not held back by its schemas (`uniweb deploy` warns and ships), and
 * `uniweb validate`, which the push and the publish run first, reports the same records. ⛔ Until
 * 2026-11-11 nothing before the push said so.
 */
function noteUnsendable(config, where, schema, record, body) {
  const notes = config.unsendable
  if (!notes || notes.has(where)) return
  const undeclared = undeclaredFields(schema, record)
  const strandedBody = !!body && typeof body.markdown === 'string' && body.markdown.trim() !== '' && !contentBodyField(schema)
  if (undeclared.length || strandedBody) notes.set(where, { ref: config.schema, undeclared, strandedBody })
}

/**
 * The note for each record a push cannot carry (`noteUnsendable`), one line per file.
 *
 * @param {Map<string, { ref: string, undeclared: Array<{ path: string, declared: string[] }>, strandedBody: boolean }>} notes
 * @param {string} siteDir - to read the foundation's scope, which says whose types it defines
 */
async function warnUnsendable(notes, siteDir) {
  if (notes.size === 0) return
  let scope
  for (const [where, { ref, undeclared, strandedBody }] of notes) {
    if (scope === undefined && !ownsType(ref, null) && !inStandardScope(ref)) scope = (await siteSelfScope(siteDir).catch(() => null)) ?? null
    const owned = ownsType(ref, scope ?? null)
    const parts = []
    if (undeclared.length) {
      const one = undeclared.length === 1
      const paths = undeclared.map((u) => u.path)
      const top = paths.every((p) => !/[.[]/.test(p))
      parts.push(
        `${listOf(paths.map((p) => `"${p}"`))} ${one ? 'is not a field' : 'are not fields'} of ${ref}, so the site ` +
          `leaves ${one ? 'it' : 'them'} out, as a host does, and a push refuses ${one ? 'it' : 'them'}. ` +
          undeclaredAdvice({ type: ref, owned, declared: top ? undeclared[0].declared : [], count: undeclared.length })
      )
    }
    if (strandedBody) {
      parts.push(
        `its markdown body has no field in ${ref} to hold it (a \`markdown\` or \`richtext\` field), so the site leaves it ` +
          'out, as a host does, and a push refuses it.'
      )
    }
    console.warn(`[records] ${where}: ${parts.join(' And ')}`)
  }
}

/**
 * The record WHOLE, as stored — what its own file serves and a whole question answers: its file's
 * fields under their sections (`toStoredRecord`), its markdown body in the content body field's
 * section, its references hydrated as a host hydrates them. An excerpt and an image the build
 * derives go in its brief only where the brief declares them.
 */
function storedRecord(record, schema, config, where, body, merged) {
  let file = { ...record }
  if (body) placeBodyInFile(file, schema, body)
  if (config.references) file = config.references.deliver(schema, file, where, { file: true })
  const stored = toStoredRecord(schema, file)
  const layout = recordLayout(schema)
  const briefName = schema.fields ? 'brief' : (layout?.flat ? layout.sections[0][0] : layout?.brief)
  const declared = schema.fields ?? (layout?.sections.find(([n]) => n === briefName)?.[1]?.fields || {})
  if (briefName && stored[briefName] && typeof stored[briefName] === 'object') {
    for (const key of ['excerpt', 'image']) {
      if (declared[key] && stored[briefName][key] == null && merged[key] != null) {
        stored[briefName] = { ...stored[briefName], [key]: merged[key] }
      }
    }
  }
  return stored
}

/** A markdown body placed where the record's FILE holds its content body field (`fileSection`). */
function placeBodyInFile(file, schema, body) {
  const blank = !body.markdown || !body.markdown.trim()
  const target = contentBodyField(schema)
  if (!target || blank) return
  const value = target.field?.type === 'text' ? body.markdown : body.doc
  if (!target.fileSection) {
    if (file[target.key] == null) file[target.key] = value
    return
  }
  const held = file[target.fileSection]
  if (held != null && (typeof held !== 'object' || Array.isArray(held))) return
  if (held?.[target.key] != null) return
  file[target.fileSection] = { ...(held || {}), [target.key]: value }
}

/**
 * Put a markdown body where the delivered record carries its schema's content body
 * field (`contentBodyField`) — unless the record already states that field, or the body
 * is empty. With no such field the body is left out, as a host has no place for it either
 * (`deliverRecord`); ⛔ until 2026-11-11 it was delivered as `content`, at the top.
 */
function placeBody(out, schema, body) {
  const blank = !body.markdown || !body.markdown.trim()
  const target = contentBodyField(schema)
  if (!target) return
  if (blank) return
  const value = target.field?.type === 'text' ? body.markdown : body.doc
  if (!target.section) {
    if (out[target.key] == null) out[target.key] = value
    return
  }
  const held = out[target.section]
  // A section that is not a record is the file's to fix — `uniweb validate` names it.
  if (held != null && (typeof held !== 'object' || Array.isArray(held))) return
  if (held?.[target.key] != null) return
  out[target.section] = { ...(held || {}), [target.key]: value }
}

/**
 * The message a record written in the retired flat form stops the build with — each
 * misplaced key (`misplacedFields`) moved under the section that declares it.
 *
 * @param {string} where - the file, for the message
 * @param {string|null} ref - the schema's ref, as the query names it
 * @param {Object} schema - the normalized schema
 * @param {Array<{ key: string, sections: string[] }>} misplaced
 * @returns {string}
 */
export function flatFormRefusal(where, ref, schema, misplaced) {
  const under = new Map()
  const either = []
  for (const { key, sections } of misplaced) {
    if (sections.length === 1) {
      if (!under.has(sections[0])) under.set(sections[0], [])
      under.get(sections[0]).push(key)
    } else {
      either.push(`"${key}" under ${sections.map((n) => `"${n}:"`).join(' or ')}`)
    }
  }
  const moves = [
    ...[...under].map(([section, keys]) => `${keys.map((k) => `"${k}"`).join(', ')} under "${section}:"`),
    ...either,
  ]
  const names = Object.keys(schema.sections || {}).map((n) => `"${n}"`).join(', ')
  return (
    `[uniweb] ${where}: ${ref || schema.name} records are written by section, each section ` +
    `under its own name (${names}) — move ${moves.join('; ')}.`
  )
}

/**
 * Every source file in a collection, as paths relative to the collection root —
 * `hello.md`, `2024/spring.md`, `2024/q1/notes.yml`.
 *
 * Nesting is how an author organizes the files; the folder branch a record sits in, which a
 * query's `scope:` reads, is `records/folder.yml`'s to say (`records-config.js`). Before this walk the
 * scan was a flat `readdir`, so a record in a subdirectory was not ignored with
 * a warning — it was invisible, and the site simply rendered without it.
 *
 * `_`-prefixed and dot-prefixed names are skipped at every level, files and
 * directories alike: `_drafts/` stays out of the build the same way `_draft.md`
 * always has. That is also the escape hatch for a subdirectory that holds
 * something other than records.
 */
async function collectSourceFiles(dir, rel = '') {
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue
    const relPath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      out.push(...(await collectSourceFiles(join(dir, entry.name), relPath)))
    } else if (/\.(md|ya?ml|json|bib)$/i.test(entry.name)) {
      out.push(relPath)
    }
  }
  return out
}

/**
 * A slug identifies one record within its collection — it is what a `[slug]`
 * route matches and what a per-record file is named. Two files in different
 * branches can now share a stem (`2024/notes.md`, `2025/notes.md`), which makes
 * a previously theoretical collision reachable in ordinary authoring.
 *
 * The build does not rename or drop either record: the cascade keeps both, and
 * whichever sorts last wins the route and the per-record file. That is a real
 * ambiguity only the author can resolve, so it is reported rather than repaired.
 */
function warnDuplicateSlugs(items, queryName) {
  const seen = new Map()
  for (const item of items) {
    if (!item || item.$name === undefined) continue
    const name = String(item.$name)
    const where = item[BRANCH_KEY] ? `${item[BRANCH_KEY]}/` : ''
    if (seen.has(name)) {
      console.warn(
        `[query-processor] Query "${queryName}" has more than one record named ` +
          `"${name}" (${seen.get(name)}${name}, ${where}${name}). Its detail route and ` +
          `per-record file resolve to only one of them — give them distinct names.`
      )
      continue
    }
    seen.set(name, where)
  }
}

/**
 * Read a set of pooled record files, each by its format (markdown → content items,
 * YAML/JSON → data items, BibTeX → CSL-JSON), delivering each as `config` says. A
 * record's co-located assets are copied by their path under the records directory
 * (`recordAssetPath`).
 *
 * @returns {Promise<Array>} one result per file — a record, a list of them, or null
 */
function readPooledRecords(pooled, config, siteDir, recordsRoot, basePath) {
  return Promise.all(
    pooled.map((e) => {
      // ⭐ The file itself is the record (`file-records.js`) — nothing in it is read.
      if (e.fileRecord) return processFileRecord(e, config, siteDir, recordsRoot, basePath)
      // Where the pool found the file: under the records root, or in a mounted directory, another
      // site's (`entity-pool.js::resolveRecordMounts`). An asset beside a mounted record is outside
      // the root, so it publishes as `_external/…` (`recordAssetPath`).
      const dir = dirname(e.absPath)
      const file = `${e.slug}${e.ext}`
      if (e.ext === '.bib') {
        return processBibtexItem(dir, file, siteDir, config)
      }
      if (e.ext === '.json') {
        return processJsonItem(dir, file, siteDir, recordsRoot, basePath, config)
      }
      if (e.ext === '.yml' || e.ext === '.yaml') {
        return processDataItem(dir, file, siteDir, recordsRoot, basePath, config)
      }
      return processContentItem(dir, file, config, siteDir, basePath, recordsRoot)
    })
  )
}

/**
 * A file record — `@uniweb/file` (`file-records.js`): the file published under `public/records/`
 * as a record's co-located asset is (`publishRecordAsset`), a PDF's placeholder preview beside it,
 * and the record delivered as `{ file: { url, name, mime, size, preview? } }`.
 */
async function processFileRecord(e, config, siteDir, recordsRoot, basePath) {
  const { url, copied } = await publishRecordAsset(e.absPath, siteDir, recordsRoot, basePath)
  const preview = (await makeFilePreview(e.absPath, `${copied}.preview.webp`)) ? `${url}.preview.webp` : undefined
  const record = { slug: e.slug, file: fileRecordValue({ absPath: e.absPath, name: e.file, url, preview }) }
  return deliverRecord(record, config, e.relPath)
}

/**
 * References, delivered as a host's records service delivers them — measured 2026-09-24
 * on a local backend: `{ entity, brief }`, the record a reference names reduced to its
 * brief's fields, `entity` being its id (here, the one its file carries, if any). So a
 * component reads `talk.speaker.brief.name` on a static site and a hosted one alike.
 * ⚠️ A host also sends `model`, the Model's id on that backend; nothing a static build
 * holds corresponds to it, and whether it stays is backend's to say.
 *
 * The records a reference names are read here, once per data schema, whether or not a
 * query selects them — and without their own references delivered, as a host delivers
 * one level.
 *
 * A reference names its record by its handle, or by the id its file carries. One that names no
 * record of its schema is delivered as written, with a warning; `uniweb validate` reports it too.
 *
 * ⭐ A REFERENCE TO A DRAFT IS LEFT OUT WHEREVER THE DRAFT IS [Diego, 2026-12-19]: the field is
 * absent and a list loses the element, as a host leaves out a reference to a record kept off the
 * site. So too inside a card, whose own references stay names: a host names them by id, and a
 * draft's file name can say what it is. ⛔ Until then a component received the draft's name where it
 * reads a card, and the build warned that no record is called that.
 */
function referenceHydrator({ poolBySchema, dataSchemas, siteDir, recordsRoot, basePath, includeDrafts, drafts = null, unsendable = null }) {
  const targets = new Map() // schema ref → Map(name or own id → the delivered reference)
  const leftOut = new Map() // schema ref → the names and own ids of the drafts this run leaves out
  const warned = new Set()

  const noteDrafts = async (refs) => {
    for (const ref of refs) {
      if (!leftOut.has(ref)) leftOut.set(ref, includeDrafts ? new Set() : await draftNames(poolBySchema.get(ref) || []))
    }
  }
  const namesDraft = (ref, value) => typeof value === 'string' && leftOut.get(ref)?.has(value) === true

  // What a card does with its own references: it keeps each name, less a draft's.
  const named = {
    deliver: (schema, record, where, { file = false } = {}) =>
      mapReferences(schema, record, (value, { ref }) => (namesDraft(ref, value) ? undefined : value), { delivered: !file }),
  }

  const load = async (ref) => {
    const schema = dataSchemas[ref] || null
    const pooled = poolBySchema.get(ref) || []
    const byName = new Map()
    if (!schema || pooled.length === 0) return byName
    await noteDrafts(collectNestedRefs(schema))
    const config = { schema: ref, dataSchema: schema, includeDrafts, drafts, excerpt: { maxLength: 160 }, references: named, unsendable }
    const keys = briefKeysOf(schema)
    for (const result of await readPooledRecords(pooled, config, siteDir, recordsRoot, basePath)) {
      for (const record of [result].flat()) {
        if (!record || typeof record !== 'object') continue
        const delivered = {
          ...(typeof record.$uuid === 'string' ? { entity: record.$uuid } : {}),
          brief: pickBrief(record, keys),
        }
        if (record.$name !== undefined) byName.set(String(record.$name), delivered)
        if (typeof record.$uuid === 'string') byName.set(record.$uuid, delivered)
      }
    }
    return byName
  }

  return {
    async prepare(refs = []) {
      await noteDrafts(refs)
      for (const ref of refs) {
        if (!targets.has(ref)) targets.set(ref, await load(ref))
      }
    },
    deliver(schema, record, where, { file = false } = {}) {
      return mapReferences(
        schema,
        record,
        (value, { path, ref }) => {
          const hit = typeof value === 'string' ? targets.get(ref)?.get(value) : undefined
          if (hit) return hit
          if (namesDraft(ref, value)) return undefined
          const key = `${where} ${path}`
          if (typeof value === 'string' && !warned.has(key)) {
            warned.add(key)
            console.warn(`[query-processor] ${where}: "${path}" names "${value}", and no record of ${ref} is called that.`)
          }
          return value
        },
        { delivered: !file }
      )
    },
  }
}

// What a reference may name each draft among these records by: its handle, and the id its file
// carries. A name a delivered record has as well is that record's. Read from the files' data alone,
// since a draft this run leaves out is not processed (`withheld`); a file that cannot be read is no
// draft here, and what reads it as a record says what is wrong with it.
async function draftNames(pooled) {
  const drafts = new Set()
  const delivered = new Set()
  await Promise.all(
    pooled.map(async (e) => {
      try {
        // A file record is its file, and nothing in it is read (`file-records.js`).
        for (const { slug, data } of e.fileRecord ? [{ slug: e.slug }] : await readEntityFile(e.absPath)) {
          const names = isDraftRecord(data, e.relPath) ? drafts : delivered
          names.add(String(slug))
          if (typeof data?.$uuid === 'string') names.add(data.$uuid)
        }
      } catch {}
    })
  )
  for (const name of delivered) drafts.delete(name)
  return drafts
}

// The keys of a record's brief — the fields of the section a reference hydrates to: the
// one section of a flat schema, else the brief. Null when there is none (a list at the
// root), and the whole record stands in for it, as a host answers such a Model.
function briefKeysOf(schema) {
  const layout = recordLayout(schema)
  if (!layout) return null
  if (schema.fields) return Object.keys(schema.fields)
  const def = layout.flat ? layout.sections[0][1] : layout.sections.find(([name]) => name === layout.brief)?.[1]
  return def ? [...Object.keys(def.fields || {}), ...Object.keys(def.sections || {})] : null
}

// A delivered record's brief: its brief's fields that it has, or — with no brief — every
// field but the record's own keys.
function pickBrief(record, keys) {
  const out = {}
  if (keys) {
    for (const key of keys) if (record[key] !== undefined) out[key] = record[key]
    return out
  }
  for (const [key, value] of Object.entries(record)) {
    if (!key.startsWith('$') && !['slug', 'excerpt', 'image', 'draft'].includes(key)) out[key] = value
  }
  return out
}

// What a record's folder entry says about it, as the keys a record is answered with — `$tags`
// (in the order written) and `$label` — or null when it says nothing. A label given per language
// answers in the language compiled (`entry-label.js::labelIn`); the site's other languages get
// theirs where their files are written (`i18n/records.js`).
function entryKeys(placed, locale = null) {
  if (!placed) return null
  const out = {}
  if (Array.isArray(placed.tags) && placed.tags.length) out.$tags = [...placed.tags]
  const label = labelIn(placed.label, locale, locale)
  if (label) out.$label = label
  return Object.keys(out).length ? out : null
}

// A query's records in folder-tree order (`folderTreeOrder`), before anything reads them — so
// `where`, `sort` (stable) and `limit` start from the order a records service answers in.
function inFolderOrder(pooled, rank) {
  if (!rank || pooled.length < 2) return pooled
  const at = (e) => rank.get(e.id) ?? Number.POSITIVE_INFINITY
  return [...pooled].sort((a, b) => at(a) - at(b))
}

/**
 * Collect and process all of a query's records
 *
 * @param {string} siteDir - Site root directory
 * @param {Object} config - Parsed query config, carrying its `poolEntities`
 * @param {string} recordsRoot - The site's records directory, absolute
 * @returns {Promise<Array>} Array of processed items
 */
async function collectItems(siteDir, config, recordsRoot, basePath, locale = null) {
  // ⭐ THE QUERY NAMES A SCHEMA AND THE RECORDS FOLLOW — the same resolution the
  // sync lane makes, from the same reader, so the two lanes cannot disagree
  // about which files are a query's records. They used to: this one recursed
  // into a collection directory and sync did not.
  const pooled = inFolderOrder(config.poolEntities || [], config.folderRank)
  if (pooled.length === 0) return []

  // The records this query's references name, read before its own — delivering one
  // is synchronous (`deliverRecord`).
  if (config.dataSchema && config.references) {
    await config.references.prepare(collectNestedRefs(config.dataSchema))
  }

  // Process every record file (markdown → content items, YAML/JSON → data items,
  // BibTeX → CSL-JSON bibliography items).
  let items = await readPooledRecords(pooled, config, siteDir, recordsRoot, basePath)

  // ⭐ `$branch` IS THE FOLDER `folder.yml` PLACED THE RECORD IN — `''` at the top —
  // and it is the whole reason folders exist: `scope: archive` is how a query asks
  // for a slice. Structure is query scope, not navigation.
  //
  // ⛔ THE COMPILED FILE'S OWN KEY, NOT THE RECORD'S (ruled 2026-09-27 [Diego]): the
  // browser evaluates `scope` over this file, so the file holds each record's branch, and
  // no answer carries it — `@uniweb/core`'s `evaluateQuery` reads it and drops it, as a
  // records service answers no branch. ⛔ Until then it was `path`: it reached every
  // component, wrote over an authored field named `path`, and made a `[...path]` record's
  // link `<branch>/<name>`.
  //
  // ⛔ THIS WAS HARDCODED TO `''` FOR A WHILE, AND THE COMMENT SAID "until the
  // folder producer lands". It landed, and this was not revisited — so every
  // folder slice matched NOTHING on the delivery lane, silently, which is the one
  // failure mode the whole design is built to prevent. Measured before the fix: a
  // two-record site with an `archive` folder returned `[]` for its own slice.
  //
  // ⚠️ It stays a SCALAR. `@uniweb/core`'s `withinScope` matches strings only, so
  // an array would match nothing — one placement per record is the ruling.
  //
  // ⭐ AND WHAT THE FOLDER SAYS ABOUT THE RECORD — its entry's `tags` and `label` — rides
  // beside it as `$tags` and `$label`, in its list and in its own file, as a records service
  // answers them (ruled 2026-09-27 [Diego]). Absent when the entry says none.
  items = items.map((result, i) => {
    const placed = pooled[i] ? config.placements?.get(pooled[i].id) : null
    const said = entryKeys(placed, locale)
    const at = (item) => {
      if (!item) return item
      const out = { ...item, ...said, [BRANCH_KEY]: placed?.path ?? '' }
      if (said && out[WHOLE_RECORD]) out[WHOLE_RECORD] = { ...out[WHOLE_RECORD], ...said }
      return out
    }
    return Array.isArray(result) ? result.map(at) : at(result)
  })

  // Flatten one level: a .bib file contributes its entries individually. Every other
  // record file is one record (`record-file.js`).
  items = items.flat()

  // Filter out nulls (drafts this run withholds)
  items = items.filter(Boolean)

  // ⭐ `$name` IS THE RECORD HANDLE ON EVERY SITE (ruled 2026-09-11 [Diego]) — the
  // field a `[slug]` or `[...path]` page matches, and the one the records service
  // serves: the name its file gives it — the file's stem, or a BibTeX entry's cite key
  // (a file's own `slug:` renamed it, and a list file held several, until 2026-09-27;
  // both are refused now, `record-file.js`) — exactly what our sync
  // sends as the entry's name (`uwx/entity-source.js`). `deliverRecord` and
  // `processBibtexItem` set it. ⛔ Until 2026-09-27 the delivered record carried `slug`
  // beside it, and this filled `$name` from it; no record carries `slug` now.
  warnDuplicateSlugs(items, config.name)

  // ⛔ ORDER MATCHES `data-fetcher.js::applyPostProcessing` — where, then sort. Two
  // lanes evaluate the same declaration (this one materializes a query to
  // `/data/<name>.json`; that one runs a page-level `fetch:`), so a difference in
  // order is a difference in RESULT.
  //
  // ⚠️ `where` was missing here entirely until 2026-08-29: `parseQueryConfig`
  // read `filter` and never `where`, so the CANONICAL predicate was parsed, put on
  // the sync wire, stored — and never applied, while the DEPRECATED one it replaced
  // worked. An author following current guidance got silence and shipped unfiltered
  // data. Pinned by `tests/collection-query-terms.test.js`.
  // ⭐ ONLY THE `where` FIXED FOR EVERY PAGE. A clause bound to the route —
  // `where: { tag: :dir }` — cannot be applied to a file written once for every
  // page; the runtime binds it per page (`@uniweb/core/fetch-config`,
  // `resolveQuerySource`). ⛔ Until 2026-09-11 it was applied here to the literal
  // `':dir'`, and the query compiled to no records (measured).
  //
  // ⛔ `scope` is NEVER baked, fixed or routed — the runtime applies it, as the
  // records service does, so a routed `scope: :dir` binds per page.
  //
  // ⭐ A PATH READS THE RECORD AS STORED, as the records service reads it (ruled 2026-09-27
  // [Diego]): `details` is the brief's field and `details.pages` the
  // section's, even where the two share a name — which the merged view the records are carried in
  // cannot hold apart. A record with no data schema is read as it is.
  const fixed = withoutRouteVariables({ where: config.where })
  const asked = config.dataSchema
    ? mapQueryPaths({ where: fixed.where, sort: config.sort }, (path) => storedPath(config.dataSchema, path))
    : { where: fixed.where, sort: config.sort }
  const read = (item) => (item && item[WHOLE_RECORD]) || item
  if (asked.where) {
    const kept = new Set(applyWhere(items.map(read), asked.where))
    items = items.filter((item) => kept.has(read(item)))
  }

  // The query's `sort` orders the file; the runtime applies whichever sort wins —
  // a binding's own, else this one — so the order here only spares it the work.
  // Texts collate in the site's default language; each page re-sorts in its own.
  if (asked.sort) {
    const itemOf = new Map(items.map((item) => [read(item), item]))
    items = applySort([...itemOf.keys()], asked.sort, { locale }).map((held) => itemOf.get(held))
  }

  // ⛔ `limit` IS NEVER BAKED. A query's `limit` is part of its set (ruled 2026-09-14
  // [Diego]), but the set is made per page: `scope` and the route-bound clauses the
  // runtime applies first differ from page to page, and the `limit` cuts what they
  // leave — so a file cut here would cut before them. Every record the query's fixed
  // `where` selects compiles, in its `sort`; the runtime makes each page's set and then
  // applies the fetch's `narrow` (`@uniweb/core`'s `evaluateQuery`), and a parametric
  // page is expanded over the set (`prerender.js`). ⛔ Until 2026-09-13 this sliced the
  // file — before a page's `scope` or routed clauses, which the runtime has applied
  // since 2026-09-11, could select anything from it.

  // ⭐ EACH RECORD'S BRIEF — what its list holds: the brief's fields at the top, beside the record's
  // own keys, what the build derives (`excerpt`, `image`), and the branch the list holds for `scope`
  // (`$branch`, which no answer carries). A record of a schema with no
  // brief, or of one with a single section, is its brief as it is.
  const briefOf = briefBuilder(config.dataSchema)
  if (briefOf) {
    items = items.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item) ? { ...item, [BRIEF_RECORD]: briefOf(item) } : item
    )
  }

  return items
}

/**
 * A record's BRIEF, built from the record AS STORED — its brief section's fields — beside the keys of
 * the merged view that are neither a section nor a brief field. ⛔ Not the merged view less the other
 * sections: sections are namespaces (ruled 2026-09-26 [Diego]), so a brief field may share a
 * section's name, and the merged view holds only one of the two. Null when a list is the record as
 * it is.
 */
function briefBuilder(schema) {
  const layout = schema ? recordLayout(schema) : null
  if (!layout || schema.fields || layout.flat || !layout.brief) return null
  const sections = new Set(layout.sections.map(([name]) => name))
  const fields = new Set(Object.keys(briefFieldMap(schema) || {}))
  return (item) => {
    const stored = item[WHOLE_RECORD]
    const held = stored?.[layout.brief]
    const brief = held && typeof held === 'object' && !Array.isArray(held) ? held : null
    const out = {}
    for (const [key, value] of Object.entries(item)) {
      if (!sections.has(key) && !(brief && fields.has(key))) out[key] = value
    }
    return brief ? { ...out, ...brief } : out
  }
}

/**
 * Compile every query over the site's records
 *
 * @param {string} siteDir - Site root directory
 * @param {Object} queriesConfig - the resolved QUERY declarations
 * @param {string} [recordsDir] - the records directory (`site.yml::paths.records`),
 *   site-root-relative or absolute; resolved from `site.yml` when absent
 * @param {string} [basePath='/']
 * @param {Object} [options]
 * @param {string|null} [options.locale] - the site's default language, which a query's `sort`
 *   collates texts in when it orders the compiled file
 * @param {boolean} [options.includeDrafts=false] - keep `draft: true` records: a preview
 *   (`uniweb dev --hidden`) or a check (`uniweb validate`). Off for anything a site DELIVERS — a
 *   draft is a record that is not delivered while the site is published.
 * @param {Object} [options.dataSchemas] - normalized data schemas by ref, to deliver the
 *   records in; resolved from the site's foundation when absent (`resolveRecordSchemas`)
 * @param {Object} [options.previews] - filled, by query name, with the function that previews each of
 *   its records, where their data schema says how (`schemaPreview`)
 * @param {boolean} [options.noteUnsendable=true] - end with a note for each record a push cannot
 *   carry (`noteUnsendable`). Off for `uniweb validate`, which reports them itself
 * @returns {Promise<Object>} Map of query name to items array
 *
 * @example
 * const byQuery = await processQueries('/path/to/site', {
 *   articles: { schema: '@/article', sort: 'date desc' },
 * })
 * // { articles: [...] }
 */
export async function processQueries(siteDir, queriesConfigIn, recordsDir, basePath = '/', options = {}) {
  // `drafts`: a Set this run adds each draft record's file to, kept or left out (`withheld`).
  const { locale = null, includeDrafts = false, drafts = null, previews = null, noteUnsendable: noting = true } = options
  // ⭐ A SITE WITH NO QUERIES STILL HAS ITS RECORDS CHECKED. Every file in the records directory is
  // a record a push sends, read by a query or not, so a folder whose data schema resolves to nothing
  // stops this as it stops the push (`refuseRecordsWithoutSchema`), and nothing is compiled. ⛔ Until
  // 2026-11-11 this returned at once with no queries, and so did `uniweb validate`, which compiles
  // through it: a site whose records no query read built, and conformed, and its push refused them.
  const queriesConfig = queriesConfigIn && typeof queriesConfigIn === 'object' ? queriesConfigIn : {}
  const hasQueries = Object.keys(queriesConfig).length > 0

  // ⭐ ONE WALK FOR EVERY QUERY. Two queries over the same schema read one set of
  // files; a query reads none of another schema's.
  const pool = await readEntityPool(siteDir, recordsDir ? { dir: recordsDir } : {})
  if (pool.errors.length) {
    for (const e of pool.errors) console.warn(`[query-processor] ${e}`)
  }
  if (!hasQueries && pool.entities.length === 0) return {}

  // ⭐ EVERY FILE IN `records/` IS A RECORD (ruled 2026-09-21 [Diego]), so every one
  // is compiled; `records/folder.yml` only says which folder each sits in (`$branch`),
  // which is what a query's `scope` reads. ⛔ Until 2026-09-21 `records.yml`, at the
  // site root, listed the records, and an unlisted file was left out of
  // `/data/<name>.json` here.
  //
  // ⛔ A MALFORMED FILE STILL STOPS THE BUILD. It read as absent here until
  // 2026-09-14 while the sync lane refused the same file (`uwx/records.js`); what an
  // author meant to organize cannot be guessed.
  const recordsCfg = await readRecordsConfig(siteDir, { dir: pool.dir })
  if (recordsCfg.error) {
    throw new Error(
      `[uniweb] ${recordsCfg.error}\n` +
        `  ${recordsCfg.file} says which folder each record sits in, and a query's \`scope:\` reads that — fix it to build.`
    )
  }
  const folder = resolveFolder(recordsCfg.entries, pool.entities, { dir: pool.dir })
  for (const e of folder.errors) console.error(`[query-processor] ${e}`)
  for (const w of folder.warnings) console.warn(`[query-processor] ${w}`)
  // ⭐ A QUESTION WITH NO `sort` ANSWERS IN FOLDER-TREE ORDER (ruled 2026-09-27 [Diego]) — the
  // order a backend's records service answers in, over the tree a push places there. ⛔ Until then
  // this lane answered in the order the directory walk found the files.
  const folderRank = new Map(folderTreeOrder(folder.nodes).map((id, i) => [id, i]))

  const poolBySchema = groupPoolBySchema(pool.entities)
  const recordsRoot = resolve(siteDir, pool.dir)

  // ⭐ A FOLDER NAMED FOR A DATA KEY HOLDS RECORDS OF THE KEY'S TYPE (ruled 2026-09-25 [Diego];
  // `dataKeyTyping`): `records/articles/`, when no data schema has the name and the foundation types
  // `articles` as `@/post`, holds `@/post` records — so they join that type's records, as a push
  // sends them, and any query of `@/post` reads them, as a host answers one. ⛔ Until 2026-10-08 they
  // stayed under `@/articles`: only a query named `articles` read them, and it carried `@/articles`
  // on the payload where a push named `@/post`.
  const typing = await recordTyping(siteDir, queriesConfig, poolBySchema)
  for (const [ref, type] of typing) {
    const held = poolBySchema.get(ref)
    if (!held) continue
    poolBySchema.delete(ref)
    poolBySchema.set(type, [...(poolBySchema.get(type) || []), ...held])
  }
  // Once typed, so a folder named for a key typed `@uniweb/catalog` is refused with the catalog's own.
  refuseBackendRecords(poolBySchema, pool.dir)

  // ⭐ THE DATA SCHEMA EACH QUERY'S RECORDS ARE DELIVERED IN (`deliverRecord`) — resolved
  // from the foundation's source once for every query and every folder of records.
  //
  // ⭐ EVERY RECORD HAS A DATA SCHEMA [Diego, 2026-11-11]: a folder or a query whose schema the
  // build can check and finds nothing for stops it (`refuseRecordsWithoutSchema`), as a push
  // refuses it (`uwx/records.js`). One the build cannot check — a foundation that is not local,
  // a schema registered under another scope — compiles its records as their files hold them,
  // and the push checks it against the backend. ⛔ Until 2026-11-11 a folder with no schema was
  // "schema-less": compiled as files, which a publish uploaded in one language.
  let dataSchemas = options.dataSchemas
  if (!dataSchemas) {
    const resolved = await querySchemas(siteDir, queriesConfig, typing, poolBySchema)
    refuseRecordsWithoutSchema(resolved.missing, { dir: pool.dir, poolBySchema, queriesConfig })
    dataSchemas = resolved.schemas
  }
  // What a push cannot carry, by file, said once when every query has compiled (`noteUnsendable`).
  const unsendable = noting ? new Map() : null
  const references = referenceHydrator({ poolBySchema, dataSchemas, siteDir, recordsRoot, basePath, includeDrafts, drafts, unsendable })

  const results = {}
  // The queries no record file answers, said together after the loop.
  const unfiled = []

  for (const [name, config] of Object.entries(queriesConfig)) {
    // ⭐ AN EXTERNAL QUERY COMPILES NOTHING — its records are its address's, fetched
    // where the page renders (`@uniweb/core/fetch-config`). A file written here would
    // be an empty `/data/<name>.json` standing in for a live source.
    if (config && typeof config === 'object' && config.url !== undefined) continue
    const parsed = parseQueryConfig(name, config)
    // A query that still names its folder (`@/articles`) is a query of the folder's type.
    const folderRef = parsed.schema
    if (parsed.schema && typing.has(parsed.schema)) parsed.schema = typing.get(parsed.schema)
    parsed.poolEntities = parsed.schema ? poolBySchema.get(parsed.schema) || [] : []
    parsed.placements = folder.placements
    parsed.folderRank = folderRank
    parsed.includeDrafts = includeDrafts
    parsed.drafts = drafts
    parsed.dataSchema = (parsed.schema && dataSchemas[parsed.schema]) || null
    const preview = previews && schemaPreview(parsed.dataSchema)
    if (preview) previews[name] = preview
    parsed.references = references
    parsed.unsendable = unsendable
    if (parsed.poolEntities.length === 0 && isBackendModel(parsed.schema)) {
      // ⭐ Records only a site backend holds (`@uniweb/catalog`): none here, ever, so `[]` is the
      // answer, and the published site's records service answers it with what the owner made public.
      console.log(`[query-processor] ${backendQueryNote(name, parsed.schema)}`)
    } else if (parsed.poolEntities.length === 0) {
      const dirs = folderRef ? poolDirsForSchema(folderRef) : null
      unfiled.push({ name, where: dirs ? `${pool.dir}/${dirs.join('/')}/` : null, schema: parsed.schema })
    }
    const items = await collectItems(siteDir, parsed, recordsRoot, basePath, locale)
    results[name] = items
    if (unfiled.at(-1)?.name !== name) console.log(`[query-processor] Processed ${name}: ${items.length} items`)
  }
  if (unfiled.length === 1) {
    const [{ name, where, schema }] = unfiled
    console.warn(
      `[query-processor] Query "${name}" matches no records — ` +
        (where ? `${where} holds none for ${schema}.` : `it declares no schema whose records live in ${pool.dir}/.`)
    )
  } else if (unfiled.length) {
    console.warn(
      `[query-processor] ${unfiled.length} queries match no records — ` +
        `${unfiled.map(({ name, where }) => (where ? `${name} (${where})` : `${name} (no schema of records in ${pool.dir}/)`)).join(', ')}.`
    )
  }
  if (unsendable) await warnUnsendable(unsendable, siteDir)

  return results
}

/**
 * The data schemas of the site's record queries and of its folders of records, by ref
 * (`resolveRecordSchemas`), and the refs it checked and found nothing for (`missing`). A ref of
 * another scope found nowhere on disk is left to the push, which may find it registered; one
 * that fails to load is warned about. Either way its records are compiled as their files hold
 * them, which is not the shape a component receives from a host.
 */
async function querySchemas(siteDir, queriesConfig, typing = new Map(), poolBySchema = new Map()) {
  const refs = [...typing.values()]
  for (const config of Object.values(queriesConfig)) {
    if (config && typeof config === 'object' && config.url !== undefined) continue
    const ref = typeof config === 'string' ? config : config?.schema
    if (typeof ref === 'string' && !typing.has(ref)) refs.push(ref)
  }
  // A folder no query reads is checked too, for a schema it names relative to the foundation —
  // the only kind this build can find missing; a scoped one is resolved where a query reads it.
  for (const ref of poolBySchema.keys()) if (ref.startsWith('@/')) refs.push(ref)
  const { schemas, failures, missing } = await resolveRecordSchemas(siteDir, refs)
  for (const { ref, message } of failures) {
    console.warn(
      `[query-processor] Data schema ${ref} did not resolve, so its records are compiled as ` +
        `their files hold them rather than as a component receives them: ${message}`
    )
  }
  return { schemas, missing }
}

/**
 * Stop the build for files kept as records of a Model only a site backend holds — `records/uniweb/catalog/`
 * (`../backend-models.js`): its records are written in the app, on the site's backend, so a site reads
 * them with a query and holds none. A push refuses the same files.
 *
 * @param {Map<string, Array>} poolBySchema - the records, by the ref their folder names
 * @param {string} dir - the records directory, as the site names it
 */
export function refuseBackendRecords(poolBySchema, dir) {
  const lines = []
  for (const [ref, held] of poolBySchema) {
    if (isBackendModel(ref) && held?.length) lines.push(backendRecordsRefusal(`${dir}/${held[0].dirs.join('/')}/`, ref))
  }
  if (lines.length) throw new Error(`[uniweb] ${lines.join('\n')}`)
}

/**
 * Stop the build for records whose data schema resolves to nothing, naming each folder and
 * query and what to write: every record has a data schema [Diego, 2026-11-11]. `missing` holds
 * only what the build could check (`resolveRecordSchemas`).
 *
 * @param {string[]} missing - foundation-relative refs no schema answers
 * @param {{ dir: string, poolBySchema: Map<string, Array>, queriesConfig: Object }} ctx
 */
export function refuseRecordsWithoutSchema(missing, { dir, poolBySchema, queriesConfig }) {
  if (!missing?.length) return
  const lines = missing.map((ref) => {
    const readers = Object.entries(queriesConfig || {})
      .filter(([, c]) => (typeof c === 'string' ? c : c?.schema) === ref)
      .map(([name]) => `query "${name}"`)
    const held = poolBySchema.get(ref)
    const where = held?.length ? `${dir}/${held[0].dirs.join('/')}/` : readers.shift()
    const std = standardTypeFor(ref.replace(/^@\//, ''))
    return (
      `  ${where} — ${ref}${readers.length ? `, read by ${readers.join(', ')}` : ''}` +
      (std ? ` — a standard type fits: @std/${std}, kept in ${dir}/std/${std}/` : '')
    )
  })
  const name = missing[0].replace(/^@\//, '')
  throw new Error(
    `[uniweb] Every record needs a data schema, and nothing defines ${missing.length === 1 ? 'this one' : 'these'}:\n` +
      `${lines.join('\n')}\n` +
      `  A folder's name is its records' data schema. Use a standard type where one fits: records/std/<name>/ ` +
      'holds @std/<name>, which the app edits with its own form (`uniweb guide data` lists them). Keep records ' +
      'of a type registered under another scope in records/<scope>/<name>/. Else define your own in the ' +
      `foundation, as schemas/${name}.yml.`
  )
}

/**
 * ⭐ WHICH FOLDERS HOLD RECORDS OF A DATA KEY'S TYPE (ruled 2026-09-25 [Diego]): `@/articles` →
 * `@/post` — `dataKeyTyping`, the rule a push applies, asked only when the site has a folder or a
 * query it could apply to: a name-defaulted ref, `@/<name>`. ⛔ Until 2026-10-08 this lane typed a
 * query's RECORDS by aliasing its `@/<name>` to the type's schema, while its query and its folder
 * kept the name.
 *
 * @param {string} siteDir
 * @param {Object} queriesConfig - what the build compiles (`config.queries`)
 * @param {Map<string, Array>} poolBySchema - the records, by the ref their folder names
 * @returns {Promise<Map<string, string>>} name-defaulted ref → the type
 */
async function recordTyping(siteDir, queriesConfig, poolBySchema) {
  const candidate = (ref) => typeof ref === 'string' && keyOfDefaultRef(ref) !== null
  const queried = Object.values(queriesConfig).map((c) => (typeof c === 'string' ? c : c?.schema))
  if (![...poolBySchema.keys(), ...queried].some(candidate)) return new Map()
  // `config.queries` carries no trace of whether its author wrote the schema; the declarations do.
  let declarations = {}
  try {
    declarations = (await resolveQueriesConfig(siteDir)).declarations || {}
  } catch {
    // a declaration the build refuses is reported where the build reads it
  }
  try {
    return await dataKeyTyping(siteDir, declarations)
  } catch {
    return new Map() // a foundation that does not read is reported by the build that reads it
  }
}

/**
 * Reconcile a query's per-record directory with the records it should hold this
 * run — delete the `<$name>.json` files that are no longer backed by a record.
 *
 * Why this is not optional. `public/data/` is in the source tree, so anything
 * written there survives until something removes it, and a static build copies
 * it into `dist/`. (A scaffolded site ignores it in git; an older one may commit
 * it.) Without this, making a record a draft (`draft: true`, which the build
 * honours automatically) or deleting its source file drops it from the query's
 * list — it vanishes from the site — while its per-record file stays on disk
 * with the full body and gets deployed. The author has every reason to believe
 * the content is gone. It is still fetchable at a URL that was public a moment
 * ago.
 *
 * `public/data/` is the build's output directory and nothing else — authors
 * provide structured data through `records/`, which is the only supported
 * way. So `<name>/` is entirely ours and the reconciliation is total: anything
 * in it that this run did not write is stale by definition.
 *
 * A query removed from the site entirely is `retireRemovedQueries`', below: by
 * the names the build itself wrote, never by a name match alone.
 *
 * @param {string} dataDir - `public/data/`, the containing output directory
 * @param {string} name - the declared query's name
 * @param {Set<string>} expected - filenames this run wrote, e.g. `hello.json`
 * @returns {Promise<string[]>} the entry names removed
 */
async function pruneOrphanedRecords(dataDir, name, expected) {
  const recordsDir = join(dataDir, name)

  // This routine deletes, and `name` reaches it from site.yml. A name that
  // resolves outside the output directory would make the traversal somebody
  // else's files, so refuse rather than trust the caller.
  const contained = resolve(recordsDir)
  if (contained !== resolve(dataDir, name) || !contained.startsWith(resolve(dataDir) + sep)) {
    console.warn(
      `[query-processor] Refusing to prune "${name}" — it does not resolve ` +
      `inside ${dataDir}`
    )
    return []
  }
  if (!existsSync(recordsDir)) return []

  const removed = []
  for (const entry of await readdir(recordsDir, { withFileTypes: true })) {
    if (expected.has(entry.name)) continue
    await rm(join(recordsDir, entry.name), { recursive: true, force: true })
    removed.push(entry.isDirectory() ? `${entry.name}/` : entry.name)
  }
  return removed
}

/** Where a build notes the queries it compiled into `public/data/`: under the site's `.uniweb/`, never shipped or committed. */
export const COMPILED_QUERIES = join('.uniweb', 'compiled-queries.json')

/**
 * Remove the files of a query the site no longer declares: its list, `<name>.json`, and its records,
 * `<name>/`. A static build copies `public/data/` into `dist/`, so without this a query taken out of
 * `site.yml` stays published, every record in it, on every host the site is deployed to.
 *
 * Only by what a build wrote: the names the last run compiled, kept in `COMPILED_QUERIES`. A file
 * no build wrote, or a name that resolves outside `public/data/`, is never touched. Files left by
 * a query removed before the build kept that note are named, for the author to delete
 * (`unclaimedQueries`).
 *
 * @param {string} siteDir - the site's root
 * @param {string} dataDir - its `public/data/`
 * @param {string[]} names - the queries this run compiled
 * @returns {Promise<string[]>} the names whose files were removed
 */
async function retireRemovedQueries(siteDir, dataDir, names) {
  const notePath = join(siteDir, COMPILED_QUERIES)
  let before = []
  try {
    const noted = JSON.parse(await readFile(notePath, 'utf8'))?.queries
    if (Array.isArray(noted)) before = noted.filter((name) => typeof name === 'string' && name)
  } catch {
    // no note yet: a first build, or one from before the build kept it
  }
  const now = new Set(names)
  const root = resolve(dataDir)
  const removed = []
  for (const name of before) {
    if (now.has(name)) continue
    const dir = resolve(dataDir, name)
    if (!dir.startsWith(root + sep)) continue
    let gone = false
    for (const path of [`${dir}.json`, dir]) {
      if (!existsSync(path)) continue
      await rm(path, { recursive: true, force: true })
      gone = true
    }
    if (gone) removed.push(name)
  }
  if (names.length || before.length) {
    await mkdir(dirname(notePath), { recursive: true })
    await writeFile(notePath, `${JSON.stringify({ queries: [...names].sort() }, null, 2)}\n`)
  }
  if (removed.length) {
    // A deletion is always worth naming: these files were public a moment ago.
    console.log(
      `[query-processor] Removed the compiled files of ${removed.length === 1 ? 'a query' : `${removed.length} queries`} ` +
        `the site no longer declares, from ${dataDir}: ${removed.map((name) => `${name}.json, ${name}/`).join('; ')}`
    )
  }
  return removed
}

/**
 * The compiled queries in `public/data/` that no build of this site claims: a list and its records'
 * directory, `<name>.json` beside `<name>/`, for a name the site doesn't declare and no build noted.
 * They are left from a query removed before the build kept its note, and a static build ships them.
 *
 * @param {string} dataDir - the site's `public/data/`
 * @param {Set<string>} claimed - the names this run compiled
 * @returns {Promise<string[]>}
 */
async function unclaimedQueries(dataDir, claimed) {
  if (!existsSync(dataDir)) return []
  const entries = await readdir(dataDir, { withFileTypes: true })
  const dirs = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name))
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name.slice(0, -'.json'.length))
    .filter((name) => dirs.has(name) && !claimed.has(name))
    .sort()
}

/**
 * What a query's compiled records deliver (`processQueries`): the list, each record's brief, and
 * each record whole, as stored, by its `$name`. `writeQueryFiles` writes them as files, and a
 * command that reads the records with no build, as `uniweb i18n extract` does, takes them from here,
 * so the two can't differ.
 *
 * @param {Array} items - one query's records, as `processQueries` returns them
 * @returns {{ list: Array, wholes: Map<string, Object> }}
 */
export function queryPayloads(items) {
  const list = []
  const wholes = new Map()
  for (const item of items || []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      list.push(item)
      continue
    }
    list.push({ ...(item[BRIEF_RECORD] ?? item) })
    const handle = item.$name
    if (handle === undefined || handle === null || handle === '') continue
    // The record's own file answers it whole, so it holds no branch (the list does, for `scope`).
    const { [BRANCH_KEY]: _branch, ...own } = item
    wholes.set(String(handle), item[WHOLE_RECORD] ?? own)
  }
  return { list, wholes }
}

/**
 * Write each query's records to JSON files in public/data/, and remove those of a query the site
 * no longer declares (`retireRemovedQueries`).
 *
 * @param {string} siteDir - Site root directory
 * @param {Object} byQuery - Map of query name to its records
 * @returns {Promise<void>}
 *
 * @example
 * await writeQueryFiles('/path/to/site', {
 *   articles: [{ slug: 'hello', title: 'Hello World', ... }]
 * })
 * // Creates public/data/articles.json
 */
export async function writeQueryFiles(siteDir, byQuery, queriesConfig = null) {
  const dataDir = join(siteDir, 'public', DATA_DIR)
  const names = Object.keys(byQuery || {})
  if (names.length) await mkdir(dataDir, { recursive: true })

  for (const [name, items] of Object.entries(byQuery || {})) {
    const rawConfig = queriesConfig?.[name]
    const parsed = rawConfig ? parseQueryConfig(name, rawConfig) : null

    // ⭐ TWO PAYLOADS FOR EVERY QUERY (ruled 2026-09-27 [Diego]):
    //   1. Each record WHOLE, as stored, at /data/<name>/<$name>.json — a key per section, the
    //      brief's included — what a whole question answers: a record for a component that
    //      declares its key `whole: true`, and kit's `useWholeRecord`.
    //   2. The list at /data/<name>.json — each record's BRIEF, the brief's fields at the top —
    //      what `query: <name>` delivers everywhere else. ⛔ `deferred:`, which left fields of the
    //      brief out of it, was retired the same day [Diego].
    // ⛔ Until then only a `deferred:` query had per-record files, and they held the merged view:
    // the brief's fields at the top beside the other sections' names.
    const recordsDir = join(dataDir, name)
    await mkdir(recordsDir, { recursive: true })
    const { list, wholes } = queryPayloads(items)
    const written = new Set()
    for (const [handle, whole] of wholes) {
      const filename = `${handle}.json`
      await writeFile(join(recordsDir, filename), JSON.stringify(whole, null, 2))
      written.add(filename)
    }
    const pruned = await pruneOrphanedRecords(dataDir, name, written)

    const cascadePath = join(dataDir, `${name}.json`)
    await writeFile(cascadePath, JSON.stringify(list, null, 2))
    // An empty one is written, for a page that reads it, and was already said to be empty.
    if (items.length) {
      console.log(
        `[query-processor] Generated ${cascadePath} (${items.length} items) + ${written.size} per-record files`
      )
    }
    if (pruned.length > 0) {
      // A deletion is always worth naming. These files were public a moment
      // ago, so "which ones went" is the question an author will have.
      console.log(
        `[query-processor] Removed ${pruned.length} stale per-record ` +
        `file(s) from ${recordsDir}: ${pruned.join(', ')}`
      )
    }
  }

  await retireRemovedQueries(siteDir, dataDir, names)
  const unclaimed = await unclaimedQueries(dataDir, new Set(names))
  if (unclaimed.length) {
    console.warn(
      `[query-processor] ${dataDir} holds the compiled files of ${unclaimed.map((name) => `"${name}"`).join(', ')}, ` +
        `which this site doesn't declare, and a static build ships them. They are left from a query ` +
        `removed earlier: delete ${unclaimed.map((name) => `${name}.json and ${name}/`).join(', ')}.`
    )
  }
}

// Records projection — write a pulled folder and its records back to the site's
// `records/**` files and the folder's organization, `records/folder.yml`. The
// inverse of the producer (`records.js` + `folder.js`): the producer reads the
// records directory and emits the `@uniweb/folder` entity + one section-keyed
// `$`-document per record; this takes those documents back and renders them to files.
//
// Identity & placement:
//   - a record's slug comes from the FOLDER document — each ref leaf is
//     `{ entry: { schema, entity: <uuid> }, name: <slug> }`, at the top of the folder
//     or inside a branch (its `$children`) whose `name` names the sub-folder. The
//     folder is the authoritative organization on a read (the record document's own
//     `$id` envelope is not guaranteed to be echoed back), with the record
//     document's `$id` (its position in the directory) as a fallback when present.
//   - the record's directory comes from its data schema (`$schema`, read by
//     `documentSchema`) — `records/{schema}/` is where
//     a record of that model lives (`site.yml::paths.records` moves it). Not from any
//     query: a query has no directory, and which query selects a record is not a
//     fact about it.
//   - an existing local file carrying the same `$uuid` is edited in place, what the pull
//     did not change left as its author wrote it (`writeRecordFile`), under the name the
//     folder gives its record (`./record-names.js`);
//     otherwise a new single-record file is placed at `<slug>.<ext>`, its format
//     matched to the schema folder's existing files, else markdown when the schema
//     has a content body field, else YAML.
//
// What a record says is read off the entity by `entityToRecord` (`./backfill.js`), in its
// schema's layout — flat, or by section — with localized unwrap, date
// handling and content-body→body inverted. Asset paths
// are restored before it runs (`restoreAssetRefs`), as the content lane does.
//
// Deferred: array-form & BibTeX multi-record files (a pulled record is placed as
// its own single-record file; merging into an existing array file is a later
// nicety). The folder itself carries no `$uuid` — the backend owns it, keyed by the
// site-content uuid. Nothing is silently dropped: an unplaceable or unresolvable
// record is reported.

import { readBackendState, updateBackendMap, setBackendMap } from './sync-store.js'
import { restoreAssetRefs } from './asset-map.js'
import { documentSchema } from './entity-document.js'
import { readFileSync, readdirSync, existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, relative, dirname, extname, basename, sep } from 'node:path'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { parseFrontmatter } from './entity-source.js'
import { writeRecordFile, writeQueriesConfig, writeRecordsConfig } from './project-writer.js'
import { foundationDataSchemas, foundationSchemaJson, QUERIES_YML_RELPATH } from './queries-config.js'
import { foundationSections } from '../site/queries-config.js'
import { dataKeyTypes } from './data-key-types.js'
import { poolDirsForSchema, schemaForPoolDirs, resolveRecordsDir, readEntityPoolSync, resolveRecordMounts } from '../site/entity-pool.js'
import { folderYmlPath, resolveFolder } from '../site/records-config.js'
import { canonicalJson } from './same-content.js'
import { contentBodyTarget } from './record-layout.js'
import { qualifyRef } from '@uniweb/schemas/refs'
import { unresolveSelfScope, ownSchemaNames, refuseOrgOption } from './self-scope.js'
import { parseCatalogRef } from '../site/foundation-ref.js'
import { labelForFile } from '../site/entry-label.js'
import { LINK_MODEL, writeLinkRecords } from './link-records.js'
import { followRecordNames, isRecordFileName, recordFilesNamed } from './record-names.js'
import { collectHeldEntries, entryInFiles } from './folder.js'
import { FILE_MODEL, filesToPull } from './file-records.js'
import { parseBibtex } from '@citestyle/bibtex'
import { createTranslationCollector, writeLocaleTranslations, writeFreeformTranslations, writeKept } from './locale-sync.js'
import { siteSourceLocale } from './source-locale.js'
import { buildFreeformRecordPath } from '../i18n/freeform.js'

// Single-record source extensions we scan + place (BibTeX is multi-record → out).
const EXT_FOR_FORMAT = { md: '.md', yaml: '.yml', json: '.json' }

function formatForExt(ext) {
  if (ext === '.md') return 'md'
  if (ext === '.yml' || ext === '.yaml') return 'yaml'
  if (ext === '.json') return 'json'
  return null
}

// Read the `$uuid` declared in a single-record source file, or null (array-form,
// unreadable, or no `$uuid`). Used to find an existing local file for a record.
function readFileUuid(filePath, format) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
  try {
    if (format === 'md') return parseFrontmatter(raw, filePath).frontmatter?.$uuid ?? null
    const parsed = format === 'json' ? JSON.parse(raw) : yaml.load(raw, YAML_OPTIONS)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed.$uuid ?? null
  } catch {
    return null
  }
}

/**
 * Find the single-record file in `poolDir` whose `$uuid` matches, or null.
 * @returns {{ path: string, format: 'md'|'yaml'|'json' }|null}
 */
export function findRecordFileByUuid(poolDir, uuid) {
  if (!uuid || !existsSync(poolDir)) return null
  for (const entry of readdirSync(poolDir)) {
    if (entry.startsWith('_')) continue
    const format = formatForExt(extname(entry).toLowerCase())
    if (!format) continue
    const path = join(poolDir, entry)
    if (readFileUuid(path, format) === uuid) return { path, format }
  }
  return null
}

/**
 * Every single-record file under the records directory, by the own id it holds — a mounted type's
 * folder left out, since its files are another site's. A list file (BibTeX) is no single record.
 *
 * @returns {Map<string, string>} own id → path
 */
function recordFilesByOwnId(recordsRoot, mountedDirs) {
  const byOwnId = new Map()
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('_') || e.name.startsWith('.')) continue
      const path = join(dir, e.name)
      if (e.isDirectory()) {
        if (!mountedDirs.has(resolve(path))) walk(path)
        continue
      }
      const format = formatForExt(extname(e.name).toLowerCase())
      const own = format ? readFileUuid(path, format) : null
      if (typeof own === 'string' && own && !byOwnId.has(own)) byOwnId.set(own, path)
    }
  }
  walk(recordsRoot)
  return byOwnId
}

// ⭐ A RECORD KEPT IN A BIBTEX FILE — several entries in one — is found by its entry's `$uuid`, so
// a pull does not write it again as a file of its own beside the list. ⛔ Until 2026-09-27 a JSON or
// YAML array was such a list too; a file holds one record now (`site/record-file.js`).
export function findListEntryByUuid(poolDir, uuid) {
  if (!uuid || !existsSync(poolDir)) return null
  for (const name of readdirSync(poolDir)) {
    if (name.startsWith('_')) continue
    const ext = extname(name).toLowerCase()
    if (ext !== '.bib') continue
    const format = 'bib'
    const path = join(poolDir, name)
    let entries
    try {
      entries = parseBibtex(readFileSync(path, 'utf8'))
    } catch {
      continue
    }
    if (!Array.isArray(entries)) continue
    const index = entries.findIndex((e) => e && typeof e === 'object' && e.$uuid === uuid)
    if (index >= 0) return { path, format, index, list: true }
  }
  return null
}

// The format to give a NEW record file in a collection: match the collection's
// existing single-record files, else markdown when the schema has a content body field
// (so the body has a home), else YAML.
function defaultFormat(poolDir, declaration) {
  if (existsSync(poolDir)) {
    for (const entry of readdirSync(poolDir)) {
      if (entry.startsWith('_')) continue
      const format = formatForExt(extname(entry).toLowerCase())
      if (format) return format
    }
  }
  // ⛔ This asked the brief alone until 2026-09-24, so a pulled `@std/article` — its
  // body in `article_body` — was placed as YAML, the body a field.
  return contentBodyTarget(declaration).target ? 'md' : 'yaml'
}

// Build `uuid → { collection, slug }` from the folder document's ref leaves. The
// folder is a self-nesting tree under `contents`, nesting via `$children` (the
// site-content invariant — folder.js). A leaf sits in a branch whose `name` is
// the collection; the leaf's `name` is the slug (the handle) and its `entry` is
// the entity_ref open form `{ schema, entity: <uuid> }`. ⛔ `path_segment` is not
// read: the store renamed it on 2026-09-04 and a pull emits the new shape only —
// a reader that kept the old key would index every record as
// `{ folderPath: null, slug: undefined }` and rewrite records.yml with
// `folder: undefined` branches (measured on this reader, 2026-09-04). Nested branches
// are walked; the collection is the NEAREST enclosing branch segment (correct for
// the default one-branch-per-collection org; a deeply nested virtual org may
// differ — see the module header).
// ⭐ A record the app keeps in several places is read at the one the files hold (`folder.js::entryInFiles`,
// `banked` being the placements the last sync banked), else at the first, by whose name a records service
// answers it (measured 2026-12-28). Until then the last place read here won.
export function indexFolder(folderDoc, banked = {}) {
  const byUuid = new Map()
  const inFiles = entryInFiles(folderDoc, banked)
  const walk = (nodes, folderPath) => {
    for (const node of nodes || []) {
      if (node?.kind === 'branch') {
        walk(node.$children, node.name ?? folderPath)
      } else if (node?.kind === 'ref' && node.entry) {
        // `entry` is `{ schema, entity: <uuid> }`; tolerate a bare uuid defensively.
        const uuid = typeof node.entry === 'object' ? node.entry.entity : node.entry
        const schema = typeof node.entry === 'object' ? node.entry.schema : undefined
        if (uuid && (inFiles.get(uuid) ?? node) === node) byUuid.set(uuid, { folderPath, slug: node.name, schema })
      } else if (node?.kind === 'link' && typeof node.$uuid === 'string' && node.$uuid) {
        // ⭐ A link entry is a record of `@uniweb/link`, its identity the item's own
        // (`./link-records.js`).
        byUuid.set(node.$uuid, { folderPath, slug: node.name, schema: LINK_MODEL })
      } else if (node?.kind === 'file' && typeof node.$uuid === 'string' && node.$uuid) {
        // …and a file entry one of `@uniweb/file` (`./file-records.js`).
        byUuid.set(node.$uuid, { folderPath, slug: node.name, schema: FILE_MODEL })
      }
    }
  }
  walk(folderDoc?.contents, null)
  return byUuid
}

// Where a pulled record is written: the pool folder its MODEL names.
//
// ⛔ NOT THE QUERY'S DIRECTORY — a query has none. A record's home is decided by
// what it IS, and `records/{schema}/` is the one place a record of that model
// lives. That is also why the placement survives a query being renamed, added or
// deleted, none of which is a fact about the record.
//
// ⚠️ Derived by `poolDirsForSchema`, the exact inverse of the reader's
// `schemaForPoolDirs`, and deliberately not a second rule: if the two disagreed,
// a pulled record would land somewhere the next build reads as a different
// schema — silently, because both paths are well-formed.
function recordDirFor(recordsRoot, model, scope, own) {
  const dirs = poolDirsForSchema(unresolveSelfScope(model, scope, own))
  return dirs ? join(recordsRoot, ...dirs) : null
}

// ⭐ A PULLED RECORD GOES BACK INTO THE FILE THAT HOLDS IT — wherever under the records
// directory that is, so long as its folder reads as the same Model. Two folders can:
// under a foundation in `@std`, `records/person/` (`@/person`, qualified into `@std`) and
// `records/std/person/` both read as `@std/person`. ⛔ Looked for in the one folder the
// pull derived, as until 2026-09-25, a record the author kept in the other was written
// again beside it — two files, one record — and the next push was refused.
//
// ⭐ And a folder named for a data key the foundation types, when no data schema has that name,
// reads as that type — `records/team/` as `@std/member` for `data: { team: '@/member' }`
// (`data-key-types.js`), the same rule a push reads it by.
function recordDirsReadingAs(recordsRoot, model, scope, { own = null, keyTypes = null } = {}) {
  const dirs = []
  if (!existsSync(recordsRoot)) return dirs
  const visible = (dir) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
      .map((e) => e.name)
  for (const first of visible(recordsRoot)) {
    const at = [first]
    const keyType = !own?.has(first) ? keyTypes?.get(first) : null
    if (
      qualifyRef(schemaForPoolDirs(at), scope) === model ||
      (keyType && qualifyRef(keyType, scope) === model)
    ) {
      dirs.push(join(recordsRoot, first))
    }
    for (const second of visible(join(recordsRoot, first))) {
      if (qualifyRef(schemaForPoolDirs([first, second]), scope) === model) {
        dirs.push(join(recordsRoot, first, second))
      }
    }
  }
  return dirs
}

/**
 * What the site's foundation declares, read as the build reads it (`foundationSections`): from its
 * SOURCE when it is local, else from the registered version a clone keeps. Its own data-schema names
 * (`ownSchemaNames`) and the types of its data keys (`dataKeyTypes`); both null when neither is there,
 * or before a clone's `site.yml` exists. A pull reads it once and hands it to `recordsToProject`
 * (`opts.foundation`) and `siteContentDocumentToProject` (`foundation`).
 *
 * ⛔ Until 2026-11-11 the pull read only a built `dist/meta/schema.json`, so in a copy whose local
 * foundation had not been built — every fresh clone — it knew no data key's type: a record kept in
 * a folder named for a typed key (`records/articles/` for `articles: '@/blog-post'`) was written
 * again in its type's folder (`records/blog-post/`), two files for one record, and `queries.yml`
 * gained a `schema:` the author had not written.
 *
 * @param {string} siteRoot
 * @returns {Promise<{ own: Set<string>|null, keyTypes: Map<string, string>|null }>}
 */
export async function readSiteFoundationDeclarations(siteRoot) {
  let siteYml = null
  try {
    siteYml = yaml.load(readFileSync(join(siteRoot, 'site.yml'), 'utf8'), YAML_OPTIONS) || null
  } catch {
    return { own: null, keyTypes: null }
  }
  let schema = null
  try {
    schema = siteYml ? await foundationSections(siteRoot, siteYml) : null
  } catch {
    schema = null // a foundation that does not read is reported by the build that builds it
  }
  // ⛔ Own names only from a schema that carries its data schemas — see `siteFoundationDeclarations`.
  return schema ? { own: ownSchemaNames(schema.dataSchemas), keyTypes: dataKeyTypes(schema) } : { own: null, keyTypes: null }
}

// What the site's foundation declares, from its BUILT or registered `schema.json` — what a projection
// reads when its caller hands it nothing (`readSiteFoundationDeclarations`): its own data-schema names
// (`ownSchemaNames`) and the types of its data keys (`dataKeyTypes`). Both null otherwise — a clone's
// foundation is not in the project.
function siteFoundationDeclarations(siteRoot) {
  let siteYml = null
  try {
    siteYml = yaml.load(readFileSync(join(siteRoot, 'site.yml'), 'utf8'), YAML_OPTIONS) || null
  } catch {
    return { own: null, keyTypes: null }
  }
  const schema = siteYml ? foundationSchemaJson(siteRoot, siteYml) : null
  // ⛔ Own names only from a schema that carries its data schemas. The registered version a clone
  // keeps carries none (they travel as Models), and read as an empty set it said "owns nothing", so a
  // clone placed a foundation's own `@std/exhibit` in `records/std/exhibit/`; unknown (null), the
  // standard-schema rule decides (`unresolveSelfScope`), as it did before the kept version existed.
  return schema
    ? { own: ownSchemaNames(schema.dataSchemas), keyTypes: dataKeyTypes(schema) }
    : { own: null, keyTypes: null }
}

// ⚠️ Undoing the producer's self-scope resolution (`unresolveSelfScope`) lives in
// `./self-scope.js`, beside the forward rule it inverts. It did not show before
// records were placed by their model: every record went to
// `collections/<collection>/` regardless, so the resolution had nowhere to leak.

// Resolve a record's (collection, slug): the folder index first (authoritative on
// a read), the record document's `$id` (`<collection>/<slug>`) as a fallback.
function locate(document, folderIndex) {
  const fromFolder = document.$uuid ? folderIndex.get(document.$uuid) : null
  if (fromFolder?.slug) return fromFolder
  if (typeof document.$id === 'string' && document.$id.includes('/')) {
    const parts = document.$id.split('/')
    return { folderPath: parts.slice(0, -1).join('/'), slug: parts[parts.length - 1] }
  }
  return fromFolder || null
}

// Skip undefined when copying optional fields into a projected declaration.
function setIf(obj, key, value) {
  if (value !== undefined) obj[key] = value
}

// Invert one wire declaration (`queriesNested` output) back to its file-side
// shape. Returns `{ name, decl }`.
//
//  - `path:` is written VERBATIM, and omitted entirely when it equals the default
//    (the query's own name under the pool).
//  - `url:` (remote source) and a bare `source:` object are carried as-is.
//  - `schema:` is written as the site holds it — the query-name default included —
//    except a query typed by a data key, kept short where its type can be read again.
//
// ⛔ THE `collections/`-PREFIX STRIP AND THE site.yml ROUTING ARE BOTH GONE, and
// they went together. They existed because `collections.yml` sat INSIDE
// `collections/` and so could not express a path outside it: a path elsewhere had
// to be sent back to `site.yml` to survive the round trip. `queries.yml` is at the
// site root and its `path:` is site-root-relative, so there is one home and no
// path it cannot state. ⚠️ Leaving the strip in place would have written
// `path: items` for a source path `collections/items`, which the reader then
// resolves as `items` — a round trip that silently relocates a query's pool.
// Wire keys `declToFileShape` consumes explicitly — mapped, renamed, or folded into
// the file-side `path`/`url`. `$id`/`$uuid`/`name` are identity, not content.
// ⛔ `detail_url` and `detail` are consumed and never written back: both are retired on a
// query and the build refuses them, so a pull that restored a stored one would hand the
// author a file that does not build. (`detail:` was pushed as an unmodelled field until
// 2026-09-14, so a store can hold it.)
const DECL_WIRE_CONSUMED = new Set([
  'name',
  '$id',
  '$uuid',
  'source',
  'schema',
  'sort',
  'where',
  'limit',
  'excerpt',
  'deferred',
  'detail_url',
  'detail',
  'queryable',
  // Says the query names no schema of its own — how the file is written, never a key in it.
  'typed_by_data_key',
])

function declToFileShape(wire, scope = null, own = null, keyTypes = null, authored = null, markedOnly = false) {
  // ⛔ UNDO THE PRODUCER'S QUALIFICATION FIRST, before anything compares against
  // `schema`. The push qualifies a foundation-relative `@/x` to `@scope/x`
  // (`site.js::queriesNested`), and both checks below are keyed by the author's
  // `@/x`: against `@scope/x` the query-name default would never match — writing an
  // explicit schema the author never had.
  const d = scope && typeof wire.schema === 'string'
    ? { ...wire, schema: unresolveSelfScope(wire.schema, scope, own) }
    : wire
  const name = d.name || d.$id
  const decl = {}

  const source = d.source || {}
  if (typeof source.url === 'string') {
    // ⭐ An external query's source, whole — the inverse of `site.js::externalSource`.
    decl.url = source.url
    setIf(decl, 'method', source.method)
    setIf(decl, 'body', source.body)
    setIf(decl, 'transform', source.transform)
    setIf(decl, 'record', source.record)
  } else if (typeof source.path === 'string') {
    // ⛔ A FILE-BASED QUERY HAS NO PATH TO WRITE BACK. `records/{schema}/` holds its
    // records and `schema:` addresses them, so a `path` arriving on the wire is either
    // stale storage or something only a remote source could have meant. Dropping
    // it keeps the author's file saying what the build actually reads.
    decl.path = source.path
  } else if (source && typeof source === 'object' && Object.keys(source).length > 0) {
    decl.source = source
  }

  // ⭐ THE SCHEMA THE SITE HOLDS IS WRITTEN — one spelling per meaning [Diego, 2026-10-08]. A
  // query left to its name's default (`series` → `@/series`) comes back with that schema stated:
  // `series: {}` and `series: { schema: '@/series' }` read the same records, and a clone, with no
  // file of the author's to look at, could not tell which was written. ⛔ Until 2026-10-08 a schema
  // equal to the default stayed unwritten unless the local file stated it, so a clone turned an
  // author's `series: { schema: '@/series' }` into `series: {}`.
  //
  // ⛔ EXCEPT A QUERY TYPED BY A DATA KEY, which is not a second spelling of anything: `team:` reads
  // its own folder, `records/team/`, as the type the foundation's data key declares
  // (`data-key-types.js`), where `team: { schema: '@/member' }` would read `records/member/`. It
  // stays as written — short — but only where this project can read it as that type again: the
  // foundation's types (its own, or the registered version a clone keeps) give its name the schema
  // the site holds. Then the push's mark says so (`typed_by_data_key`), or the author's file
  // declares it short, or — the foundation in this project — the file does not declare it. An
  // author's stated schema is never taken for one. ⛔ With no types to read, short would mean
  // `@/team`: the schema is written, and the records go to its folder, so the copy still pushes it.
  const written = name ? authored?.get(name) : undefined
  const keyType = name && !own?.has(name) ? keyTypes?.get(name) : null
  // In the author's form: the registered version names the type qualified (`@acme/member`).
  const keyDefault = keyType ? unresolveSelfScope(keyType, scope, own) : null
  const typedByKey =
    keyDefault !== null &&
    d.schema === keyDefault &&
    (wire.typed_by_data_key === true || written === null || (written === undefined && !markedOnly))
  if (d.schema && !typedByKey) decl.schema = d.schema
  setIf(decl, 'sort', d.sort)
  setIf(decl, 'where', d.where)
  setIf(decl, 'limit', d.limit)
  setIf(decl, 'excerpt', d.excerpt)
  // ⛔ A stored `deferred` is not written back: `deferred:` is retired (2026-09-27) and the build
  // refuses it — a list carries each record's brief. A store may still hold one from an older push.
  // ⛔ A stored `detail_url` is not written back: `detailUrl:` is retired (2026-09-13)
  // and the build refuses it — its case is `record.url` on an external query.
  setIf(decl, 'queryable', d.queryable)

  // ⛔ PRESERVE WHAT WE DO NOT MODEL — the pull half of the same rule the emitter
  // follows (`site.js::queriesNested`). A wire field this function has not been
  // taught is dropped here and then absent on the next push, where the backend's
  // wholesale `data` replace destroys it. Two allowlists facing each other make the
  // round trip lossy in BOTH directions with nothing reporting it.
  //
  // An unknown WIRE key is safe to keep verbatim: unlike the push direction there is
  // no framework-local vocabulary to filter out, because everything here came off the
  // backend's Model.
  for (const [key, value] of Object.entries(d)) {
    if (value === undefined || DECL_WIRE_CONSUMED.has(key)) continue
    decl[key] = value
  }

  return { name, decl }
}

/**
 * Project the QUERY declarations carried in a site-content document
 * (`document.queries`, the inverse of site.js `queriesNested`) back to
 * `queries.yml` — the one home. Untouched queries are preserved via the
 * shallow-merge writer. The record FILES are written elsewhere
 * (recordsToProject); this is only the declaration config.
 *
 * Idempotent, and a query the document doesn't carry stays as its author wrote it, unless
 * this copy had synced it (`synced`).
 *
 * @param {object} params
 * @param {object} params.document - a site-content `$`-document (`{ queries }`)
 * @param {string} params.siteRoot
 * @param {Object<string,string>|null} [params.synced] - the queries the site held when this copy last
 *        synced (name → `$uuid`): one the document no longer has was removed in the app, and leaves the
 *        file that declares it. ⛔ Until 2026-12-28 a pull left it there, and the next push sent it again.
 * @param {string|null} [params.scope] - the scope the push qualified a `schema` from
 *        `@/x` with — the site's foundation's — so it is written back as `@/x`.
 *        Defaults to the scope of the foundation ref the pulled document carries
 *        (`info.foundation`, the pinned `@org/name@version`), which is that scope.
 * @returns {{ collections?: 'updated'|'unchanged' }}
 */
// The `schema:` each query's author wrote, by query name — `queries.yml` over `site.yml::queries`,
// the precedence the build reads them in. A query written without one is absent.
function authoredQuerySchemas(siteRoot, siteYml) {
  let file = null
  try {
    file = yaml.load(readFileSync(join(siteRoot, QUERIES_YML_RELPATH), 'utf8'), YAML_OPTIONS)
  } catch {
    file = null
  }
  // name → the schema the author's file states for it, or null for a query it declares with none.
  // ⛔ The string shorthand (`team: '@/member'`) is a schema too: until 2026-09-26 it read as none,
  // so a pull could write the author's `team: '@/member'` back as `team: {}`.
  const out = new Map()
  for (const decls of [siteYml?.queries, file]) {
    if (!decls || typeof decls !== 'object') continue
    for (const [name, decl] of Object.entries(decls)) {
      const schema = typeof decl === 'string' ? decl : typeof decl?.schema === 'string' ? decl.schema : null
      out.set(name, schema)
    }
  }
  return out
}

// ⭐ WHERE A NEW RECORD OF A KEY'S TYPE GOES: the folder of a query the site declares with no schema
// of its own, whose name is a data key typed as that Model — `records/team/` for `team:` typed
// `@acme/member` — which is where a push reads it from (`uwx/data-key-types.js`). model → folder.
function typedQueryFolders(siteRoot, recordsRoot, scope, own, keyTypes) {
  const out = new Map()
  if (!keyTypes?.size) return out
  let siteYml = null
  try {
    siteYml = yaml.load(readFileSync(join(siteRoot, 'site.yml'), 'utf8'), YAML_OPTIONS) || null
  } catch {
    siteYml = null
  }
  for (const [name, schema] of authoredQuerySchemas(siteRoot, siteYml)) {
    if (schema !== null || own?.has(name)) continue
    const type = keyTypes.get(name)
    const model = type ? qualifyRef(type, scope) : null
    if (model && !out.has(model)) out.set(model, join(recordsRoot, name))
  }
  return out
}

export function declarationsToQueriesYml({ document, siteRoot, scope, foundation = null, synced = null, ...rest }) {
  refuseOrgOption(rest, 'declarationsToQueriesYml')
  const decls = Array.isArray(document?.queries) ? document.queries : []
  const report = {}
  const held = new Set(decls.map((d) => d?.name))
  const gone = Object.keys(synced ?? {}).filter((name) => !held.has(name))
  if (decls.length === 0 && gone.length === 0) return report

  // The foundation's data schemas and section types, loaded ONCE for the whole projection — which
  // of the scope's schemas are its own, and the types of its data keys.
  let siteYml = null
  try {
    siteYml = yaml.load(readFileSync(join(siteRoot, 'site.yml'), 'utf8'), YAML_OPTIONS) || null
  } catch {
    siteYml = null
  }
  const selfScope =
    scope !== undefined ? scope : (parseCatalogRef(document?.info?.foundation)?.scope ?? null)
  // Which of the scope's schemas are the foundation's own — the rest keep their scope
  // (`unresolveSelfScope`) — and the types of its data keys: as the caller read them, from the
  // foundation's source where it is local (`readSiteFoundationDeclarations`), else its built schema.
  const own = foundation?.own ?? ownSchemaNames(siteYml ? foundationDataSchemas(siteRoot, siteYml) : null)
  const keyTypes = foundation?.keyTypes ?? (siteYml ? dataKeyTypes(foundationSchemaJson(siteRoot, siteYml)) : null)
  const authored = authoredQuerySchemas(siteRoot, siteYml)
  // The key types a catalog-ref foundation has come from the registered version the project keeps.
  const markedOnly = Boolean(parseCatalogRef(siteYml?.foundation))

  const queries = {}
  for (const d of decls) {
    const { name, decl } = declToFileShape(d, selfScope, own, keyTypes, authored, markedOnly)
    if (!name) continue
    queries[name] = decl
  }

  if (Object.keys(queries).length > 0 || gone.length > 0) {
    report.queries = writeQueriesConfig(siteRoot, queries, { gone })
  }
  return report
}

/**
 * Project a pulled `@uniweb/folder` document back to `folder.yml` in the records
 * directory (`records/folder.yml`, or under `site.yml::paths.records`).
 *
 * ⭐ A FILE THAT SAYS WHAT THE PULLED FOLDER SAYS IS LEFT AS WRITTEN — its patterns
 * (`member/*.md`), its comments, its order (`organizesAlike`). Otherwise the folder
 * is written as the paths the backend's folder places, which is what it says.
 * ⛔ *This read "the folder round-trips trivially: `folder.yml` holds concrete paths
 * on both sides, so there is nothing to invert" until 2026-10-17 — read as "the file
 * holds no patterns", which it does — and every pull with a folder wrote its paths
 * over the developer's patterns: a record added afterwards fell outside them.* The
 * old shape put QUERY MACROS in the folder — a virtual `folders:` tree naming
 * collections — and inverting a macro is not possible in general. Taking queries
 * out of the folder is what dissolved that.
 *
 * ⭐ ONLY THE SUB-FOLDERS ARE WRITTEN (ruled 2026-09-21 [Diego]). A record at the
 * top of the folder needs no line — being in the records directory is what puts it
 * there — so `folder.yml` carries the branches and the records placed in them, and
 * a folder with no branches is a site with no `folder.yml`: a local one is REMOVED
 * (it could only describe sub-folders the backend's folder no longer has). No state
 * of the file removes a record, so this cannot empty anything. ⭐ The one exception,
 * since 2026-09-27: a record whose entry has `tags` or a `label` is written wherever it
 * sits, as `{ path, tags?, label? }`, since only `folder.yml` can say them.
 *
 * ⛔ A PULL THAT CARRIED NO FOLDER, or one with a placed record that was not written
 * locally, leaves the file alone: it has nothing true to write.
 *
 * ⭐ A RECORD IS WRITTEN IN ONE PLACE, since `folder.yml` holds no other (`site/records-config.js`): the
 * one the files had it in, while the folder still does (`folder.js::entryInFiles`). The rest are the app's,
 * returned in `placedAgain` and left as they are by a push (`folder.js::collectHeldEntries`).
 *
 * @param {object} params
 * @param {object} params.folderDoc - the stored `@uniweb/folder` document
 * @param {string} params.siteRoot
 * @param {Map<string,string>} params.poolPathByUuid - record `$uuid` → the path
 *        under `records/` of the file just written for it. Supplied by
 *        `recordsToProject`, which is the only thing that knows the extension
 *        each record landed with.
 * @param {Record<string,string>} [params.banked] - the placements the last sync banked (`sync.json`'s
 *        `folders`), which say where the files keep a record the app shows in several places
 * @returns {{ status: 'updated'|'unchanged'|'removed'|'skipped', entries: Array, warnings: string[], file: string, placedAgain: Array<{ path: string|null, name: string, at: string }> }}
 *   `file` is where the organization lives, as the author would write it
 */
export function folderToFolderYml({ folderDoc, siteRoot, poolPathByUuid, sourceLocale = siteSourceLocale(siteRoot), banked = {} }) {
  const warnings = []
  const { abs, rel: file } = folderYmlPath(siteRoot)
  if (!folderDoc) return { status: 'skipped', entries: [], warnings, file, placedAgain: [] }
  let unplaceable = false
  const heldEntries = collectHeldEntries(folderDoc, banked)
  const held = new Set(heldEntries.map(({ entry }) => entry))
  const placedAgain = heldEntries.map(({ at, entry }) => ({ path: poolPathByUuid.get(entry.entry?.entity ?? entry.entry) ?? null, name: entry.name, at }))

  const walk = (nodes, inBranch) => {
    const out = []
    for (const node of nodes || []) {
      if (!node || typeof node !== 'object' || held.has(node)) continue
      if (node.kind === 'branch') {
        const entry = { folder: node.name }
        // A folder's label, as a record entry's below: on the wire a map of languages;
        // in folder.yml the source language's text alone, or every language the label
        // holds when it holds another (`entry-label.js`, 2026-09-28). ⛔ This kept the
        // source language's text only until then, and said only a branch takes a label —
        // a record's entry has taken one since 2026-09-27.
        const folderLabel = labelForFile(node.label, sourceLocale)
        if (folderLabel !== null) entry.label = folderLabel
        if (Array.isArray(node.tags) && node.tags.length) entry.tags = node.tags.map(String)
        entry.records = walk(node.$children, true)
        out.push(entry)
        continue
      }
      // A link or file entry is its own record — its identity is the item's (`./link-records.js`,
      // `./file-records.js`).
      const uuid = node.kind === 'link' || node.kind === 'file' ? node.$uuid : node.entry?.entity ?? node.entry
      const rel = typeof uuid === 'string' ? poolPathByUuid.get(uuid) : null
      // ⭐ What the folder says about the record — its entry's `tags` and `label` — comes
      // back as the entry `{ path, tags?, label? }` (ruled 2026-09-27 [Diego]).
      const said = {}
      if (Array.isArray(node.tags) && node.tags.length) said.tags = node.tags.map(String)
      // Every language the label holds (`entry-label.js`, 2026-09-28) — ⛔ the source
      // language's alone until then, so a translated label lost the rest on a round trip.
      const label = labelForFile(node.label, sourceLocale)
      if (label !== null) said.label = label
      const says = Object.keys(said).length > 0
      // A record at the top of the folder needs no line unless the folder says something
      // about it — but one that did not land is still said: the next push sends the folder
      // the directory holds, which would not have it.
      if (!inBranch) {
        if (!rel) {
          warnings.push(
            `the folder holds a record ("${node.name ?? '?'}") that was not written locally — ` +
              `a push from here would remove it from the folder.`
          )
          continue
        }
        if (says && !out.some((e) => e?.path === rel)) out.push({ path: rel, ...said })
        continue
      }
      if (!rel) {
        // ⚠️ Reported, never dropped in silence. A placed record that did not land
        // means the folder and the directory disagree, and writing the file without
        // it would move that record to the top of the folder on the next push.
        warnings.push(
          `${file}: the folder places a record ("${node.name ?? '?'}") that was not ` +
            `written locally — the file was left unchanged rather than dropping it.`
        )
        unplaceable = true
        continue
      }
      // A list file holds several records and is one path — listed once.
      if (out.some((e) => e === rel || e?.path === rel)) continue
      out.push(says ? { path: rel, ...said } : rel)
    }
    return out
  }

  const entries = walk(folderDoc.contents, false)
  if (unplaceable) return { status: 'skipped', entries: [], warnings, file, placedAgain }
  if (existsSync(abs) && organizesAlike({ abs, entries, siteRoot, poolPathByUuid })) {
    return { status: 'unchanged', entries, warnings, file, placedAgain }
  }
  // Said when it replaces a developer's pattern: a record they add from here is placed by nothing.
  if (existsSync(abs) && holdsPattern(abs)) {
    warnings.push(
      `${file}: the folder no longer places its records as its patterns say, so it was written as their ` +
        `paths. A record you add from here sits at the top of the folder until ${file} places it.`
    )
  }
  if (entries.length === 0) {
    if (!existsSync(abs)) return { status: 'unchanged', entries, warnings, file, placedAgain }
    unlinkSync(abs)
    return { status: 'removed', entries, warnings, file, placedAgain }
  }
  return { status: writeRecordsConfig(siteRoot, entries), entries, warnings, file, placedAgain }
}

/**
 * Does the `folder.yml` on disk say what the pulled folder says — read by the rule a push reads it
 * by (`resolveFolder`), over the records directory as this pull left it?
 *
 * ⭐ About the records the backend's folder holds, every word: the folders, by name, label and tags,
 * in order; and each record's folder, its tags and label, and its place among the others. Records
 * the backend does not hold yet — a file the developer added and has not pushed — are theirs, so a
 * pattern placing one is not a difference; nor is a folder holding only those. So `member/*.md` is
 * kept while it places exactly the members the backend's folder has there, and goes on placing the
 * next one the developer adds.
 *
 * @returns {boolean}
 */
function organizesAlike({ abs, entries, siteRoot, poolPathByUuid }) {
  let authored
  try {
    authored = yaml.load(readFileSync(abs, 'utf8'), YAML_OPTIONS)
  } catch {
    return false
  }
  if (!Array.isArray(authored)) return false
  const pool = readEntityPoolSync(siteRoot).entities
  const pulled = new Set(poolPathByUuid.values())
  const held = new Set(pool.filter((e) => pulled.has(e.poolPath)).map((e) => e.id))
  const mine = resolveFolder(authored, pool)
  const theirs = resolveFolder(entries, pool)
  if (mine.errors.length || theirs.errors.length) return false
  const theirFolders = new Set()
  const said = (n) => ({ ...(n.label != null ? { label: n.label } : {}), ...(n.tags ? { tags: n.tags } : {}) })
  // A tree as it reads for the held records. `keep(path, holds)` decides whether a folder stays.
  const shape = (nodes, at, keep) =>
    (nodes || []).flatMap((n) => {
      if (n.kind === 'ref') return held.has(n.$entityId) ? [{ record: n.$entityId, ...said(n) }] : []
      if (n.kind !== 'branch') return []
      const path = [...at, n.name]
      const records = shape(n.$children, path, keep)
      return keep(path.join('/'), records.length > 0) ? [{ folder: n.name, ...said(n), records }] : []
    })
  // Every folder the backend has stays, empty or not; one of the file's stays when it holds a held
  // record or the backend has it too — else it is the developer's, not pushed yet.
  const theirShape = shape(theirs.nodes, [], (path) => (theirFolders.add(path), true))
  const myShape = shape(mine.nodes, [], (path, holds) => holds || theirFolders.has(path))
  return canonicalJson(myShape) === canonicalJson(theirShape)
}

// Does the `folder.yml` on disk place records by a pattern (`member/*.md`) anywhere?
function holdsPattern(abs) {
  let authored
  try {
    authored = yaml.load(readFileSync(abs, 'utf8'), YAML_OPTIONS)
  } catch {
    return false
  }
  const has = (entries) =>
    (Array.isArray(entries) ? entries : []).some((entry) => {
      const path = typeof entry === 'string' ? entry : entry?.path
      return (typeof path === 'string' && /[*?]/.test(path)) || has(entry?.records)
    })
  return has(authored)
}

/**
 * Project a pulled folder + its record entities to `records/**` files.
 *
 * @param {object} params
 * @param {object} params.folderDoc   - the `@uniweb/folder` document `{ contents }` (no `$uuid`)
 * @param {object[]} params.recordDocs - record `$`-documents `{ $uuid?, $id?, $schema, <brief> }`
 * @param {string} params.siteRoot
 * @param {object} params.opts
 * @param {(modelName: string) => object|null|undefined} params.opts.resolveDeclaration
 *        - resolve a data schema's declaration by its scoped name (`documentSchema`).
 * @param {string|null} [params.opts.scope] - the scope the push qualified a record's
 *        `@/x` Model with — the site's foundation's — so a `@scope/x` model is placed
 *        back where the author wrote it. The caller resolves it up front, as it does
 *        Models (`siteSelfScope`); absent, a model is placed under its own scope.
 * @param {string} [params.opts.backend] - whose record map to read and extend
 * @param {{ own: Set<string>|null, keyTypes: Map<string, string>|null }} [params.opts.foundation] - what the
 *        site's foundation declares, as `readSiteFoundationDeclarations` reads it; absent, its built schema
 * @param {string} [params.opts.sourceLocale]
 * @param {boolean} [params.opts.prune] - remove the file of a record this backend held and no longer
 *        holds, and its mapping: a record removed in the app (`removed`)
 * @returns {{ updated: string[], placed: string[], unchanged: string[], removed: string[], renamed: Array<{ from: string, to: string }>, skipped: object[], warnings: string[], locales: object }}
 */
export function recordsToProject({ folderDoc, recordDocs = [], siteRoot, opts = {} }) {
  // The site's language, as its `site.yml` says it — written by the pull of the site's content, which
  // runs first (`./source-locale.js`).
  const { resolveDeclaration, sourceLocale = siteSourceLocale(siteRoot) } = opts
  refuseOrgOption(opts, 'recordsToProject')
  // The scope the push qualified `@/x` with — the site's foundation's — so a
  // `@scope/x` model is placed back where the author wrote it. ⛔ It was the site
  // owner's org, read from `sync.json`, until 2026-09-22 (`self-scope.js`).
  const selfScope = opts.scope ?? null
  // Which of that scope's Models are the foundation's own — the rest keep their scope, so
  // a standard `@std/person` under a foundation in `@std` is placed in `records/std/person/`
  // (`unresolveSelfScope`).
  // …as the caller read them, from the foundation's source where it is local
  // (`readSiteFoundationDeclarations`); else from its built or registered schema.
  const declared = opts.foundation?.keyTypes || opts.foundation?.own ? opts.foundation : siteFoundationDeclarations(siteRoot)
  const { own, keyTypes } = declared
  if (typeof resolveDeclaration !== 'function') {
    throw new Error('uwx/records-project: opts.resolveDeclaration(modelName) is required')
  }

  const backendState = opts.backend ? readBackendState(siteRoot, opts.backend) : {}
  // Where the files keep each record, for one the app keeps in several places (`entryInFiles`).
  const banked = backendState.folders || {}
  const folderIndex = indexFolder(folderDoc, banked)
  // ⭐ A REFERENCE IS WRITTEN AS THE NAME OF THE RECORD IT POINTS AT — `speaker: ada` —
  // which is what a push resolves back to this backend's uuid. The folder names every
  // record of the site; a reference to a record it does not hold (or holds under another
  // Model) is written as the uuid.
  const refName = (model, uuid) => {
    const hit = folderIndex.get(uuid)
    return hit?.slug && (!hit.schema || hit.schema === model) ? hit.slug : null
  }
  // Where records land — `site.yml::paths.records`, else `records/`: the one resolver
  // the build and the push read too, so a pulled record lands where the next build
  // looks. ⛔ This wrote into the default directory until 2026-09-21, whatever the
  // site had moved its records to.
  const recordsRoot = resolveRecordsDir(siteRoot).abs
  // Captures target-locale translations of localized record fields: SCALARs →
  // locales/records/{locale}.json (structural maps too), and a prosemirror
  // BODY's free-form per-locale override → locales/freeform/{locale}/records/.
  const collector = createTranslationCollector(sourceLocale, { siteRoot })
  const updated = []
  const placed = []
  const unchanged = []
  const skipped = []
  const warnings = []
  // ⛔ PUT THE AUTHOR'S ASSET PATHS BACK BEFORE ANYTHING IS RENDERED — the step the
  // content lane takes (`site-project.js`), for the same reason. A pushed record goes
  // up with the serve URL the push put where its author wrote `/images/x.png`, and it
  // comes back that way; rendered as is, a pull rewrites the author's file to a
  // backend route. Asset ids and fingerprints are per backend, so a projection tied
  // to none restores nothing. Missing here until 2026-09-23.
  // ⭐ A record names a file of the site's by its place in `public/`, so one this copy has beside a page alone
  // keeps the address the site serves it at, as one it doesn't have does. ⛔ Until 2026-12-29 the record's file
  // was given the page's path, `pages/about/team.svg`, which names nothing from there: a static build showed no
  // picture, and once the page no longer showed it, neither did the site after the next push of the record.
  restoreAssetRefs(recordDocs, backendState.assets || {}, { usable: (ref) => ref.startsWith('/') })
  // This backend's record map, inverted: its uuid → the record's own id.
  const recordMap = backendState.records || {}
  const ownIdByTheirs = new Map(Object.entries(recordMap).map(([ownId, theirs]) => [theirs, ownId]))
  // own id → their uuid, for every record this pull wrote. Recorded at the end.
  const learned = {}
  // uuid → the path under `records/` the record landed at. Only this loop knows
  // the extension each one got, so `folder.yml` is written from it rather than
  // re-derived (a second rule could pick a different extension and the folder
  // would name a file that is not there).
  const poolPathByUuid = new Map()
  // The file holding a record already, by its own id: the derived folder first, then any
  // other that reads as the same Model (`recordDirsReadingAs`).
  const readingAs = (model) => recordDirsReadingAs(recordsRoot, model, selfScope, { own, keyTypes })
  const keyFolders = typedQueryFolders(siteRoot, recordsRoot, selfScope, own, keyTypes)
  const findRecordFile = (poolDir, model, ownId) => {
    const dirs = [poolDir, ...readingAs(model).filter((dir) => dir !== poolDir)]
    // Single-record files first, as before; then an entry of a list file.
    for (const find of [findRecordFileByUuid, findListEntryByUuid]) {
      for (const dir of dirs) {
        const hit = find(dir, ownId)
        if (hit) return hit
      }
    }
    return null
  }
  // BibTeX files holding a pulled record — never rewritten by a pull, and said once each.
  const keptBib = new Set()
  // ⭐ ANOTHER SITE'S RECORDS, MOUNTED (`site/entity-pool.js::resolveRecordMounts`): their files are
  // the owner's, so a pull writes nothing there. It finds each one's file by the owner's id for it
  // (the owner's `sync.json`), so the folder is written with the record where it is.
  const mounts = resolveRecordMounts(siteRoot).map((m) => {
    const ownerMap = opts.backend && m.owner ? readBackendState(m.owner, opts.backend).records || {} : {}
    return { ...m, at: resolve(recordsRoot, ...m.dirs), ownerOwnId: new Map(Object.entries(ownerMap).map(([o, t]) => [t, o])) }
  })
  const leftToOwner = []

  // ⭐ A RECORD THE APP GAVE ANOTHER IDENTIFIER TAKES IT HERE, before anything is read or written by
  // its name (`./record-names.js`): its file and its translations first, then every reference to it.
  const filesByOwnId = recordFilesByOwnId(recordsRoot, new Set(mounts.map((m) => m.at)))
  const named = followRecordNames({
    siteRoot,
    recordsRoot,
    wanted: [...folderIndex].flatMap(([theirs, { slug, schema }]) => {
      const path = schema === FILE_MODEL ? null : filesByOwnId.get(ownIdByTheirs.get(theirs) || theirs)
      return path && slug ? [{ path, name: slug }] : []
    }),
  })
  const movedHere = new Set(named.renamed.map(({ to }) => to))
  for (const { path, name, by } of named.left) {
    warnings.push(
      `${relative(siteRoot, path)}: the app calls this record "${name}", ` +
        (by ? `the name of ${relative(siteRoot, by)}, so its file keeps the name it had` : 'which no file can be called, so its file keeps the name it had') +
        ' — and a push from here gives the record that name back. Give it another identifier in the app, then pull again.'
    )
  }

  for (const document of recordDocs) {
    const where = locate(document, folderIndex)
    if (!where?.slug) {
      skipped.push({ uuid: document.$uuid, reason: 'no slug (not in the folder, no $id)' })
      continue
    }
    const schema = documentSchema(document)
    const declaration = schema ? resolveDeclaration(schema) : null
    if (!declaration) {
      skipped.push({ uuid: document.$uuid, slug: where.slug, reason: `unresolved model ${schema || '(none)'}` })
      continue
    }

    const poolDir = recordDirFor(recordsRoot, schema, selfScope, own)
    if (!poolDir) {
      skipped.push({
        uuid: document.$uuid,
        slug: where.slug,
        reason: `model ${schema} names no pool folder (expected @/name or @org/name)`,
      })
      continue
    }
    const mount = mounts.find((m) => m.at === resolve(poolDir))
    if (mount) {
      const theirs = document.$uuid || null
      const hit = theirs ? findRecordFileByUuid(mount.abs, mount.ownerOwnId.get(theirs) || theirs) : null
      if (!hit) {
        skipped.push({
          uuid: theirs,
          slug: where.slug,
          reason: `a record of a type mounted from ${mount.abs} (site.yml \`paths.${mount.key}\`), which holds no file for it`,
        })
        continue
      }
      poolPathByUuid.set(theirs, [...mount.dirs, basename(hit.path)].join('/'))
      leftToOwner.push(hit.path)
      continue
    }
    // ⭐ The incoming `$uuid` is the BACKEND's. The file holds the record's OWN id, so
    // reverse this backend's map to find it. With no mapping the two are the same —
    // the first backend a record reaches minted the id it keeps — so the backend's
    // uuid is the own id, exactly as before identity was keyed by backend.
    const theirs = document.$uuid || null
    const ownId = theirs ? ownIdByTheirs.get(theirs) || theirs : null
    const existing = ownId ? findRecordFile(poolDir, schema, ownId) : null

    let filePath
    let format
    let isNew
    if (existing) {
      filePath = existing.path
      format = existing.format
      isNew = false
    } else {
      // A new record goes where the project already keeps records of its Model — its derived
      // folder, else another that reads as the Model (`records/team/` for `@std/member`), else the
      // folder of a query typed by its data key as the Model (`typedQueryFolders`) — a clone's.
      const home = existsSync(poolDir) ? poolDir : readingAs(schema)[0] || keyFolders.get(schema) || poolDir
      format = defaultFormat(home, declaration)
      if (!isRecordFileName(where.slug)) {
        skipped.push({ uuid: document.$uuid, slug: where.slug, reason: 'no file can have its identifier for a name. Give it another in the app' })
        continue
      }
      // ⛔ NEVER OVER ANOTHER RECORD'S FILE. The app lets two records have one name, and a file here can
      // be only one of them. One with no `$uuid` is taken for this record, whose line was lost: writing it
      // back is what a pull is for (`sync-package.js`, "is gone from its file"). Until 2026-12-28 the second
      // of two was written over the first, which the next push then took off the site.
      const taken = recordFilesNamed(join(home, where.slug)).find((p) => ![undefined, null, ownId].includes(readFileUuid(p, formatForExt(extname(p).toLowerCase()))))
      if (taken) {
        skipped.push({ uuid: document.$uuid, slug: where.slug, reason: `${relative(siteRoot, taken)} is another record of that name. Give one of them another identifier in the app` })
        continue
      }
      filePath = join(home, where.slug + EXT_FOR_FORMAT[format])
      isNew = true
    }

    // ⛔ The file gets the record's OWN id, never this backend's — a pull from a second
    // backend must not overwrite the identity the record already has.
    const toWrite = ownId && ownId !== theirs ? { ...document, $uuid: ownId } : document
    // The record's identity as the build keys its translations — the folder its file is in,
    // under `records/`, and its handle — so a translation that differs from one record to
    // another comes back as the author's `{ default, overrides }`.
    const dirs = relative(recordsRoot, dirname(existing?.path ?? filePath)).split(sep)
    const context = { key: [...dirs, where.slug].filter(Boolean).join('/') }
    // The free-form home for this record's content body (locale-independent): a target-locale
    // full-doc body is written under locales/freeform/{locale}/ here, by the directory the record's
    // file is in, where a build and a push read it. ⛔ Until 2026-12-19 it was under the type's full
    // name (`records/acme/talk/` for a record in `records/talk/`), where no build looks.
    const freeformRelPath = buildFreeformRecordPath(schemaForPoolDirs(dirs), where.slug)
    let status
    try {
      if (existing?.list) {
        // Kept as the author has it: a pull does not re-render BibTeX (said once per file, below).
        keptBib.add(existing.path)
        status = 'unchanged'
      } else {
        status = writeRecordFile({ filePath, document: toWrite, declaration, format, sourceLocale, collector, freeformRelPath, refName, context })
      }
    } catch (err) {
      // ⛔ A record that could not be written was not placed, so it is a SKIP, not a
      // warning: a caller that counts what it placed (the CLI's pull) must see it.
      // Until 2026-09-24 it was a warning, and a pull over records with no Sections —
      // what a partly applied push left — reported every one of them as taken.
      skipped.push({ uuid: document.$uuid, slug: where.slug, reason: err.message })
      continue
    }
    if (status === 'unchanged' && !movedHere.has(filePath)) unchanged.push(filePath)
    else if (isNew) placed.push(filePath)
    else updated.push(filePath)
    // Keyed by THEIR uuid: the folder document references records in the backend's
    // terms, so that is what `folderToFolderYml` will look them up by.
    if (theirs) {
      poolPathByUuid.set(theirs, relative(recordsRoot, filePath).split(sep).join('/'))
      if (ownId) learned[ownId] = theirs
    }
  }

  // ⭐ THE FOLDER ITSELF, written back as `folder.yml`. Steps that only touched the
  // READ path would leave every pull authoring the old shape — the site would build
  // from the new layout and be projected back into the one it replaced.
  //
  // The folder ENTITY still carries no `$uuid` we persist: the backend owns the
  // site's folder, keyed by the site-content uuid.
  // ⭐ THE FOLDER'S LINK ENTRIES, written as their record files (`./link-records.js`) — before the
  // folder, which places them by the files they land in. ⛔ Until 2026-09-28 a pull could not write
  // one, and warned that a push from here would remove it.
  const linked = writeLinkRecords({ folderDoc, recordsRoot, ownIdByTheirs })
  for (const [theirs, rel] of linked.pathByUuid) poolPathByUuid.set(theirs, rel)
  Object.assign(learned, linked.learned)
  placed.push(...linked.placed)
  updated.push(...linked.updated, ...linked.unchanged.filter((p) => movedHere.has(p)))
  unchanged.push(...linked.unchanged.filter((p) => !movedHere.has(p)))
  warnings.push(...linked.warnings)
  // ⭐ AND ITS FILE ENTRIES (`./file-records.js`): where each file lands in `records/uniweb/file/`,
  // placed like any record — the bytes are the CLI's to fetch (`fileDownloads`), as it fetches media.
  const pulledFiles = filesToPull({
    folderDoc,
    recordsRoot,
    fileMap: backendState.files || {},
    assetMap: backendState.assets || {},
  })
  for (const [theirs, rel] of pulledFiles.pathByUuid) poolPathByUuid.set(theirs, rel)
  warnings.push(...pulledFiles.warnings)

  // ⭐ A RECORD REMOVED IN THE APP IS REMOVED HERE (`opts.prune`), as a page or a section is. A record
  // this backend held — its own id mapped to the entity it became — and no longer holds anywhere in the
  // folder it answered with was removed there: its file goes, and its mapping with it, so a file kept
  // anyway goes up as a new record on the next push. In a repository the pull writes this onto its
  // stand-in, so git merges the removal, or stops on it where the record was changed here too. A record
  // never pushed to this backend has no mapping and is never touched, and a pull that took no folder
  // removes nothing. ⛔ Until 2026-11-13 the file stayed, and a push called it unchanged, since nothing
  // in it had changed: a record its owner deleted in the app stayed in a static build of the same files,
  // and the copy and the site disagreed with nothing to say so (measured on a site, 2026-11-12).
  const removed = []
  if (opts.prune && folderDoc && opts.backend) {
    const held = new Set([...recordDocs.map((d) => d?.$uuid).filter(Boolean), ...folderIndex.keys(), ...poolPathByUuid.keys()])
    const goneOwnIds = Object.entries(recordMap)
      .filter(([, theirs]) => typeof theirs === 'string' && theirs && !held.has(theirs))
      .map(([own]) => own)
    if (goneOwnIds.length && !held.size) {
      // ⛔ AN ANSWER HOLDING NO RECORD REMOVES NONE, as an empty level of pages removes none
      // (`site-project.js`), so a malformed or partial answer can't empty the records directory. Said,
      // since a site whose records were all removed in the app still has them in its files.
      warnings.push(
        `the backend's folder holds no records, so this pull removed none of the ${goneOwnIds.length} this copy has pushed. ` +
          'If they were all removed in the app, delete their files'
      )
    } else if (goneOwnIds.length) {
      const files = recordFilesByOwnId(recordsRoot, new Set(mounts.map((m) => resolve(m.at))))
      for (const own of goneOwnIds) {
        const path = files.get(own)
        if (!path) continue
        unlinkSync(path)
        removed.push(path)
      }
      const gone = new Set(goneOwnIds)
      setBackendMap(siteRoot, opts.backend, 'records', Object.fromEntries(Object.entries(recordMap).filter(([own]) => !gone.has(own))))
    }
  }

  const records = folderToFolderYml({ folderDoc, siteRoot, poolPathByUuid, sourceLocale, banked })
  warnings.push(...records.warnings)
  for (const path of keptBib) {
    warnings.push(`${relative(siteRoot, path)}: a pull does not rewrite a BibTeX file — its records are kept as they are.`)
  }

  // Flush localized record-field translations to locales/records/{locale}.json,
  // and any prosemirror free-form body overrides to locales/freeform/{locale}/.
  const locales = writeLocaleTranslations(siteRoot, collector.byLocale, 'records', collector.says, collector.marks)
  const freeform = writeFreeformTranslations(siteRoot, collector.freeformPending)
  // A record this pull did not read keeps what is kept for it.
  writeKept(siteRoot, collector.kept, 'records', collector.keptRead)

  if (opts.backend && Object.keys(learned).length) {
    updateBackendMap(siteRoot, opts.backend, 'records', learned)
  }
  if (opts.backend && Object.keys(pulledFiles.learned).length) {
    updateBackendMap(siteRoot, opts.backend, 'files', pulledFiles.learned)
  }

  return {
    updated, placed, unchanged, removed, skipped, warnings, locales, freeform, records: records.status, recordsFile: records.file,
    // The files that took the name the app gave their record, `{ from, to }` each: `to` is in `updated`.
    renamed: named.renamed,
    // The places the app gives a record beside the one `folder.yml` says, `{ path, name, at }` each: kept on
    // the site as they are (`./folder.js::collectHeldEntries`).
    placedAgain: records.placedAgain,
    // The file records' bytes to fetch — `{ url, path, poolPath }` each (`./file-records.js`).
    fileDownloads: pulledFiles.downloads,
    // Mounted records, another site's files, which this pull read and left as they are.
    leftToOwner,
  }
}

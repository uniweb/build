// A site's QUERY declarations — the ONE resolution, for every lane.
//
// ⛔ THIS LIVED IN `uwx/` AND THE SITE BUILD COULD NOT SEE IT, so the site build
// used `site.yml::collections` directly and the two disagreed. Measured before the
// move: a collection declared only in `collections/collections.yml` resolved here
// and was INVISIBLE to the build — no `dist/data/<name>.json`, so `data: <name>`
// delivered nothing while sync pushed it fine. Declared in both files, the build
// took `site.yml`'s values and sync took `collections.yml`'s, so an author writing
// `sort: date desc` here got `date asc` baked into the static file.
//
// The broken case was the one the public docs recommend.
//
// ⭐ A QUERY IS SECOND-ORDER SITE CONTENT — it describes how to REACH content, and
// is evaluated rather than rendered. `queries.yml` is a BARE MAP of name → query at
// the site root; `site.yml::queries` is the same vocabulary for a site that would
// rather keep one file. Precedence (per-query, per-key): queries.yml > site.yml.
//
// ⛔ THE THREE JOBS `collections/<name>/` USED TO FUSE ARE NOW THREE THINGS.
// `records/{schema}/` holds the site's records (placing a file there is what makes
// it one), `records/folder.yml` sorts them into folders, and a query asks for a set. This
// file resolves the LAST of those only.
//
// ⚠️ `collections.yml` and `site.yml::collections` are GONE, with no alias and no
// deprecation path — the model's §5 ruling, and there is nothing outside this
// workspace on the old paths. Do not reintroduce dual support.
//
// When a query declares no schema, the query-name convention fills it
// (`articles` → `@/articles`). Absent the file entirely, a site simply has no
// queries — and therefore delivers no fetched data.

import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { recordLayout } from '@uniweb/schemas/conform'
import { isSystemRecordRef } from '@uniweb/schemas/system'
import { isBackendModel } from '../backend-models.js'
import { detectFoundationType, parseCatalogRef } from './foundation-ref.js'
import { readRegisteredFoundation } from './registered-foundation.js'
import { buildDataSchemaMap, SCHEMA_NOT_FOUND } from '../resolve-data-schema.js'
import { schemaPreview } from '../foundation/entity-previews.js'
import { resolveFoundationSrcPath } from '../utils/foundation-source-root.js'
import { buildSchema, loadFoundationConfig } from '../schema.js'
import { defaultSectionType } from '@uniweb/core/section-type'
import { refuseQueryRoute, refuseLimit, refuseFilter } from './data-fetcher.js'
import { readFile } from 'node:fs/promises'
import yaml from 'js-yaml'
import { inStandardScope } from '../standard-scopes.js'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { dataKeyTypes } from '../uwx/data-key-types.js'
import { siteSelfScope } from '../uwx/self-scope.js'
import { qualifyRef } from '@uniweb/schemas/refs'

// Read its own YAML rather than importing the site build's helper. That import
// pointed the wrong way — a config resolver reaching into the collector that
// consumes it — and became a cycle the moment the site build started calling
// this. Four lines beats a dependency between two modules that should not know
// about each other.
async function readYamlFile(filePath) {
  if (!existsSync(filePath)) return {}
  try {
    return yaml.load(await readFile(filePath, 'utf8'), YAML_OPTIONS) || {}
  } catch {
    return {}
  }
}

export const QUERIES_YML_RELPATH = 'queries.yml'

// The default data-schema ref for a query that declares none: the query's
// OWN NAME, unchanged. `@/` is the self scope — the local foundation's `schemas/` —
// so this stays backend-independent.
//
// ⛔ IT USED TO APPLY AN ENGLISH SINGULAR RULE to every language. Measured:
// `news` → `@/new`, `series` → `@/sery`, `analyses` → `@/analys`. Right for regular
// English plurals, right-by-accident elsewhere (`noticias` → `noticia`), and inert
// for languages with no plural marker.
//
// ⚠️ The failure was SILENT, which is why the rule was removed rather than improved.
// A default that does not resolve is not an error — the collection soft-skips to
// delivery-only — so a `news` collection simply never synced as entities, and
// nothing said the cause was a guess about English morphology.
//
// A more complete rule would move that boundary, not remove it: every irregular
// list belongs to one language, and a site names its collections in its own.
// Identity has no boundary to get wrong, and an author wanting a different schema
// name writes `schema:`, which is one line and says what it means.
//
// ⛔ A pull does not drop a `schema:` equal to this default: it writes the schema the site holds,
// in its one spelling (`uwx/records-project.js::declToFileShape`). Until 2026-10-08 it did, keeping
// a projected queries.yml as terse as the author left it — and a clone, with no author's file to
// look at, wrote `series: { schema: '@/series' }` back as `series: {}`.
export function defaultSchema(name) {
  return `@/${name}`
}

// Normalize one query entry (string shorthand or object) to the internal decl shape.
//
// ⛔ NO `path:` IS FILLED IN. A query names a `schema:` and the folder supplies
// the records; `path:`/`source:` mean something only for a REMOTE source, whose
// address nothing local can derive.
function normalizeQueryDecl(name, decl) {
  // ⭐ THE STRING SHORTHAND NAMES THE SCHEMA, because that is what a file-based
  // query actually needs — `records/{schema}/` supplies the records, so there is
  // no directory left to name. (It named a PATH while the pool was
  // `collections/<name>/` and the same directory answered both questions.)
  if (typeof decl === 'string') return { name, schema: decl }
  const d = decl && typeof decl === 'object' ? decl : {}
  return { name, ...d }
}

// ⛔ `defaultPoolPath` WAS DELETED, NOT KEPT AS A DEFAULT. A file-based query
// carries no `path:` at all now: the pool location is derivable from `schema:` on
// both sides (`site/entity-pool.js::poolDirsForSchema`), so shipping it would be
// emitting a derivation as though the author had written it — the exact defect
// `deferred:` taught. `source:` survives on the wire for REMOTE (`url:`) queries,
// where the address is genuinely external and nothing can derive it.

/**
 * Resolve a site's merged QUERY declarations.
 *
 * @param {string} siteRoot - directory containing site.yml + queries.yml
 * @param {object} [opts]
 * @param {object} [opts.siteYml] - an already-read site.yml (avoids a re-read)
 * @returns {Promise<{
 *   hasQueriesYml: boolean,
 *   declarations: object,           // { name: decl }  — merged, schema-defaulted
 * }>}
 */
export async function resolveQueriesConfig(siteRoot, opts = {}) {
  const siteYml = opts.siteYml || (await readYamlFile(join(siteRoot, 'site.yml')))
  const ymlPath = join(siteRoot, QUERIES_YML_RELPATH)
  const hasQueriesYml = existsSync(ymlPath)
  // ⛔ A BARE MAP — `queries.yml` has no root key. The file IS the map, the way
  // `records/folder.yml` IS the list. A `queries:` key inside it would be a name a query
  // could then collide with.
  const queriesYml = hasQueriesYml ? await readYamlFile(ymlPath) : {}

  const declarations = {}

  // site.yml::queries first (lower precedence) — the same vocabulary, for a site
  // that would rather not carry a second file.
  const siteQueries = siteYml?.queries
  if (siteQueries && typeof siteQueries === 'object' && !Array.isArray(siteQueries)) {
    for (const [name, decl] of Object.entries(siteQueries)) {
      declarations[name] = normalizeQueryDecl(name, decl)
    }
  }

  // queries.yml overlay (higher precedence; per-key merge).
  if (queriesYml && typeof queriesYml === 'object' && !Array.isArray(queriesYml)) {
    for (const [name, decl] of Object.entries(queriesYml)) {
      const incoming = normalizeQueryDecl(name, decl)
      declarations[name] = { ...(declarations[name] || {}), ...incoming, name }
    }
  }

  for (const decl of Object.values(declarations)) refuseQueryDeclaration(decl)

  // Schema default (query-name convention) + `model:`→`schema:` synonym.
  // `schemaExplicit` records whether the author asked for this schema: an explicit
  // schema that fails to resolve is a hard error; a convention-defaulted one that
  // fails to resolve soft-skips (so a delivery-only query never breaks sync).
  for (const decl of Object.values(declarations)) {
    if (decl.schema) {
      decl.schemaExplicit = true
    } else if (decl.model) {
      decl.schema = decl.model // migration synonym
      decl.schemaExplicit = true
    } else if (decl.url === undefined) {
      decl.schema = defaultSchema(decl.name) // query-name convention; an external query has none
      decl.schemaExplicit = false
    }
  }

  // ⛔ A `path:` ON A FILE-BASED QUERY DOES NOTHING, so say so. It resolved the
  // pool while the pool was `collections/<name>/`; now `schema:` does, and a key
  // that is quietly inert is how an author spends an afternoon on a query that
  // was reading a different set of files all along. (Beside `url:` it is refused.)
  for (const decl of Object.values(declarations)) {
    if (decl.path && decl.url === undefined) {
      console.warn(
        `[uniweb] query "${decl.name}": \`path: ${decl.path}\` is ignored. A query names a ` +
          `\`schema:\` and \`records/{schema}/\` supplies its records — there is no directory ` +
          `for it to name. Move the files under the schema folder instead.`
      )
    }
  }

  // ⛔ `folderSync` AND `folders` WERE DELETED HERE, 2026-09-06. Both were
  // `collections.yml` survivors kept "for one step" while `records.yml` took
  // over, and both had become literals — `true` and `null` — that no longer
  // decided anything. `folderSync` was `collections.yml::sync`; its one reader
  // guarded on `!folderSync`, a branch that had been unreachable since the
  // literal landed. `folders` was the virtual org, and by the time it was
  // deleted it had **no reader at all** — the comment naming
  // `uwx/sync-package.js` was itself stale.
  //
  // ⚠️ The lesson is the shape, not the keys: a vestige parked as a literal
  // stops failing, so nothing brings anyone back to remove it.
  return {
    hasQueriesYml,
    declarations,
  }
}

/** What a query over the site's records declares, which an external query cannot. */
const SITE_RECORDS_ONLY = ['schema', 'model', 'scope', 'excerpt', 'path']
/** The keys of an external query's `record:` request. */
const RECORD_KEYS = ['url', 'method', 'body', 'transform']

/**
 * ⛔ WHAT A QUERY DECLARATION MAY NOT SAY — refused on the build and the sync push
 * alike, since both resolve queries here.
 *
 * ⭐ AN EXTERNAL QUERY is a query with `url:` (ruled 2026-09-13 [Diego]: *"Setting
 * `url` would classify it as external"*): an address, `method` and `body` for a POST,
 * `transform` (a dot-path to its records), `where` / `sort` / `limit` evaluated over
 * them, and `record:` — `{ url, method, body, transform }` — for one record on a
 * parametric page. What describes the site's records — `schema`, `scope`,
 * `excerpt` — is refused beside `url:`. ⛔ `detailUrl:` and `detail:` are
 * retired everywhere: their one real case is `record.url`. ⛔ And `limit:` is a whole
 * number, 0 or more (`refuseLimit`).
 *
 * ⛔ `route:` is retired everywhere too (2026-09-14 [Diego]): a record links to the page
 * whose route query is its query, as `$route`, which the runtime fills at render time
 * on every lane — and a fetch that wants another page names it with `detailPage:`. The
 * build baked `route:` into each compiled record as `route`, a field in the author's
 * namespace that it overwrote.
 *
 * @param {Object} decl - one normalized declaration (`{ name, … }`)
 */
export function refuseQueryDeclaration(decl) {
  const where = `query "${decl.name}"`
  if (decl.detailUrl !== undefined) {
    throw new Error(
      `[uniweb] ${where}: \`detailUrl:\` is retired. An API's single-record address is \`record: { url: … }\` ` +
        `on an external query — one with \`url:\`.`
    )
  }
  // ⛔ `detail:` too — retired on a fetch 2026-09-13, and accepted here in silence until
  // 2026-09-14, carried into `config.queries` where nothing read it.
  if (decl.detail !== undefined) {
    throw new Error(
      `[uniweb] ${where}: \`detail:\` is retired. An API's single-record request is \`record: { url: … }\` ` +
        `on an external query — one with \`url:\`.`
    )
  }
  // ⛔ `deferred:` IS RETIRED (2026-09-27 [Diego]: "the `deferred:` concept keeps getting in the way
  // and doesn't match a hosted lane"). A list carries each record's brief, on every site, so a
  // field a list should leave out belongs in a section of its own, outside the brief — where a
  // host leaves it out too. `deferred:` only made a static site's lists differ from a hosted one's.
  if (decl.deferred !== undefined) {
    throw new Error(
      `[uniweb] ${where}: \`deferred:\` is retired. A list carries each record's brief — the fields ` +
        `of its schema's brief section — so a field a list should leave out belongs in a section of ` +
        `its own, outside the brief. Remove the key.`
    )
  }
  refuseQueryRoute(decl, where)
  refuseLimit(decl.limit, where)
  refuseFilter(decl, where)
  // ⛔ `sync:` IS RETIRED (2026-09-21). `sync: false` kept a query's records off a
  // backend while a query owned its records; every record in `records/` is pushed
  // now, whatever reads it, so an ignored `sync: false` would push exactly what the
  // author meant to hold back. Refused, naming what does that now.
  if (decl.sync !== undefined) {
    throw new Error(
      `[uniweb] ${where}: \`sync:\` is retired — a query does not own its records. Every file in ` +
        `\`records/\` is a record and is pushed; a file whose name starts with \`_\` is not a record.`
    )
  }
  const external = decl.url !== undefined
  if (!external) {
    for (const key of ['method', 'body', 'transform', 'record']) {
      if (decl[key] === undefined) continue
      throw new Error(
        `[uniweb] ${where}: \`${key}:\` belongs on an external query — one with \`url:\`. A query over the site's ` +
          `records names a \`schema:\` instead.`
      )
    }
    return
  }
  if (typeof decl.url !== 'string' || decl.url.trim() === '') {
    throw new Error(`[uniweb] ${where}: \`url:\` is the external source's address — a non-empty string.`)
  }
  const clash = SITE_RECORDS_ONLY.filter((key) => decl[key] !== undefined)
  if (clash.length > 0) {
    throw new Error(
      `[uniweb] ${where}: ${clash.map((k) => `\`${k}:\``).join(', ')} ${clash.length === 1 ? 'describes' : 'describe'} the ` +
        `site's records, and this query has \`url:\` — an external source. Declare a separate query for the site's records.`
    )
  }
  refuseMethod(decl.method, where)
  if (decl.transform !== undefined && typeof decl.transform !== 'string') {
    throw new Error(`[uniweb] ${where}: \`transform:\` is a dot-path to the records in the response, e.g. \`data.items\`.`)
  }
  if (decl.record === undefined) return
  if (!decl.record || typeof decl.record !== 'object' || Array.isArray(decl.record)) {
    throw new Error(`[uniweb] ${where}: \`record:\` is the request for one record — \`{ url, method, body, transform }\`.`)
  }
  const unknown = Object.keys(decl.record).filter((key) => !RECORD_KEYS.includes(key))
  if (unknown.length > 0) {
    throw new Error(
      `[uniweb] ${where}: \`record:\` takes ${RECORD_KEYS.map((k) => `\`${k}\``).join(', ')} — not ${unknown.map((k) => `\`${k}\``).join(', ')}.`
    )
  }
  refuseMethod(decl.record.method, `${where} record`)
  if (decl.record.transform !== undefined && typeof decl.record.transform !== 'string') {
    throw new Error(`[uniweb] ${where} record: \`transform:\` is a dot-path to the record in the response.`)
  }
}

function refuseMethod(method, where) {
  if (method === undefined) return
  if (typeof method === 'string' && ['GET', 'POST'].includes(method.toUpperCase())) return
  throw new Error(`[uniweb] ${where}: \`method: ${JSON.stringify(method)}\` — an external query is read with \`GET\` or \`POST\`.`)
}

/**
 * The declarations as `config.queries` should carry them.
 *
 * `schemaExplicit` records whether the AUTHOR asked for a schema or the
 * subfolder-name convention supplied one. That decides how a failed resolution
 * behaves during sync — hard error vs soft skip — and is nobody's business
 * downstream. It is stripped here rather than at each consumer, so the payload
 * has one shape and no consumer has to know the field existed.
 *
 * ⛔ `name` too: a declaration carries its query's name for the build's own messages, and
 * `config.queries` is keyed by it — repeated inside, it was a second copy nothing read, and it
 * held a key a declaration may want for something else [Diego, 2026-09-27]. Until then every
 * query on the payload read `{ name: 'articles', … }` under `articles`.
 *
 * ⭐ A query that declares no `schema:` and whose records a data key types carries the TYPE —
 * `articles` → `@/post` (`dataKeyTyping`) — which is what a push names it on the wire
 * (`uwx/site.js::queriesNested`). The schema a page's query carries is what a section's key is
 * filled by at render (automatic `as`), so the two lanes fill the same keys. ⛔ Until 2026-10-08 the
 * static payload carried the name (`@/articles`), and a key typed `@/post` filled on a hosted site
 * and stayed empty on a static one.
 *
 * Returns undefined for a site with no queries, so `config.queries`
 * stays absent rather than becoming an empty object — an empty object reads as
 * "declared, and empty" to anything checking for presence.
 *
 * @param {object} declarations - `resolveQueriesConfig(…).declarations`
 * @param {Map<string, string>|null} [typing] - `dataKeyTyping`: name-defaulted ref → its type
 */
export function toConfigQueries(declarations, typing = null) {
  const names = Object.keys(declarations || {})
  if (names.length === 0) return undefined
  const out = {}
  for (const key of names) {
    const { schemaExplicit, name, ...rest } = declarations[key]
    const typed = schemaExplicit === false ? typing?.get(rest.schema) : null
    out[key] = typed ? { ...rest, schema: typed } : rest
  }
  return out
}

/**
 * The site's queries as its payload carries them (`config.queries`): every declaration
 * (`resolveQueriesConfig`), a name-defaulted one typed by the data key of its name
 * (`dataKeyTyping`). One answer for the collector, which puts it in the payload, and for a command
 * that compiles the site's records with no build, as `uniweb i18n extract` does.
 *
 * @param {string} siteRoot
 * @param {object} [opts]
 * @param {object} [opts.siteYml] - an already-read site.yml
 * @returns {Promise<object|undefined>} undefined for a site with no queries (`toConfigQueries`)
 */
export async function siteQueries(siteRoot, opts = {}) {
  const siteYml = opts.siteYml || (await readYamlFile(join(siteRoot, 'site.yml')))
  const { declarations } = await resolveQueriesConfig(siteRoot, { siteYml })
  const nameDefaulted = Object.values(declarations).some((d) => d?.schemaExplicit === false)
  const typing = nameDefaulted ? await dataKeyTyping(siteRoot, declarations, { siteYml }) : null
  return toConfigQueries(declarations, typing)
}

/**
 * ⭐ THE TYPE A DATA KEY GIVES A NAME — `@/articles` → `@/post` (ruled 2026-09-25 [Diego];
 * `uwx/data-key-types.js`), decided for the static build as a push decides it
 * (`uwx/records.js::typedFor`), so both lanes give a query one schema.
 *
 * A name-defaulted ref, `@/<name>`, stands for the type of the data key of that name when:
 *
 *   - no data schema has the name — `@/<name>` resolves to nothing;
 *   - the foundation's section types declare the key `<name>` with one type, and it resolves;
 *   - no query asks for `@/<name>` explicitly — that one is the author's, and fails loudly.
 *
 * Then `records/<name>/` holds records of the type, and a query named `<name>` that declares no
 * schema is a query of it. ⚠️ Where the records live on disk and how their translations are keyed
 * stay keyed by the name.
 *
 * @param {string} siteRoot
 * @param {object} declarations - `resolveQueriesConfig(…).declarations`, for which refs are explicit
 * @param {object} [opts]
 * @param {object} [opts.siteYml] - an already-read site.yml
 * @returns {Promise<Map<string, string>>} name-defaulted ref → the type; empty when none
 */
export async function dataKeyTyping(siteRoot, declarations, opts = {}) {
  const typing = new Map()
  const siteYml = opts.siteYml || (await readYamlFile(join(siteRoot, 'site.yml')))
  const keyTypes = dataKeyTypes(await foundationSections(siteRoot, siteYml))
  if (keyTypes.size === 0) return typing
  const explicit = new Set(
    Object.values(declarations || {})
      .filter((d) => d && d.schemaExplicit === true)
      .map((d) => d.schema)
  )
  const named = [...keyTypes.keys()].map(defaultSchema)
  const { schemas } = await resolveRecordSchemas(siteRoot, [...named, ...keyTypes.values()], { siteYml })
  for (const [key, type] of keyTypes) {
    const ref = defaultSchema(key)
    // A type only a site backend holds (`@uniweb/catalog`) has no definition here, and is a type all
    // the same (`../backend-models.js`).
    if (schemas[ref] || explicit.has(ref) || !(schemas[type] || isBackendModel(type))) continue
    typing.set(ref, type)
  }
  return typing
}


/**
 * The data schemas a site's records are shaped by, keyed by ref — each resolved from
 * the LOCAL foundation's SOURCE by the resolver its build uses (`buildDataSchemaMap`),
 * so the static lane delivers a record in the shape a component is written against
 * (`query-processor.js`) whether or not the foundation has been built.
 *
 * ⛔ Not `dist/meta/schema.json`, which `foundationDataSchemas` below reads for the
 * sync lane: a dev server does not build the foundation, so a site that had never been
 * built would compile its records in one shape under `pnpm dev` and another in
 * production — and a component reads them in exactly one.
 *
 * A `@/name` ref the foundation's own `schemas/` does not define is looked for under the
 * foundation's scope (`@acme/name`), as a push names it — a library of that scope may define
 * it. When neither does, it is in `missing`: a ref this build could check, and found nothing
 * for, which a record cannot be of (`query-processor.js` refuses it). A ref of another scope
 * found nowhere on disk is absent without a word, since it may be registered where this build
 * cannot read; one that fails to load is reported in `failures`. With no local foundation only
 * `@std/*` refs resolve — from the build's own copy of the standard schemas — and the system
 * Models a record may name (`@uniweb/link`), since nothing else is on disk; nothing is `missing`
 * then, as nothing could be checked.
 *
 * @param {string} siteRoot
 * @param {Iterable<string>} refs - the `schema:` refs of the site's queries
 * @param {{ siteYml?: object }} [opts] - an already-read site.yml
 * @returns {Promise<{ schemas: object, failures: Array<{ ref: string, message: string }>, missing: string[] }>}
 */
export async function resolveRecordSchemas(siteRoot, refs, opts = {}) {
  const wanted = [...new Set([...(refs || [])].filter((r) => typeof r === 'string' && r))]
  const schemas = {}
  const failures = []
  const missing = []
  if (wanted.length === 0) return { schemas, failures, missing }
  const siteYml = opts.siteYml || (await readYamlFile(join(siteRoot, 'site.yml')))
  const srcDir = localFoundationSrcDir(siteRoot, siteYml)
  let scope // the foundation's, read once, when a foundation-relative ref needs it
  for (const ref of wanted) {
    if (!srcDir && !inStandardScope(ref) && !isSystemRecordRef(ref)) continue
    try {
      Object.assign(schemas, await buildDataSchemaMap([ref], { srcDir: srcDir ?? siteRoot }))
    } catch (err) {
      if (err?.code !== SCHEMA_NOT_FOUND) {
        failures.push({ ref, message: err?.message || String(err) })
        continue
      }
      if (!srcDir || !ref.startsWith('@/')) continue
      if (scope === undefined) scope = (await siteSelfScope(siteRoot)) ?? null
      const qualified = scope ? qualifyRef(ref, scope) : ref
      if (qualified !== ref && (await definedOnDisk(qualified, srcDir))) continue
      missing.push(ref)
    }
  }
  return { schemas, failures, missing }
}

/**
 * By query name, the function that previews its records, for each query whose data schema says which
 * fields stand for one (`schemaPreview`). What compiling the queries fills in for its caller
 * (`processQueries`'s `previews`), for a step that compiles none.
 *
 * @param {string} siteRoot
 * @param {Object} [queries] - the site's `config.queries`
 * @returns {Promise<Object>}
 */
export async function queryPreviews(siteRoot, queries) {
  const typed = Object.entries(queries || {}).filter(([, query]) => typeof query?.schema === 'string')
  const { schemas } = await resolveRecordSchemas(siteRoot, typed.map(([, query]) => query.schema))
  return Object.fromEntries(typed.map(([name, query]) => [name, schemaPreview(schemas[query.schema])]).filter(([, preview]) => preview))
}

/** Whether a scoped ref resolves on disk — a package of the foundation's workspace or a library. */
async function definedOnDisk(ref, srcDir) {
  try {
    await buildDataSchemaMap([ref], { srcDir })
    return true
  } catch (err) {
    return err?.code !== SCHEMA_NOT_FOUND
  }
}

/** The source directory of the site's foundation when it is local, else null. */
function localFoundationSrcDir(siteRoot, siteYml) {
  if (!siteYml?.foundation) return null
  try {
    const info = detectFoundationType(siteYml.foundation, siteRoot)
    return info?.type === 'local' && info.path ? resolveFoundationSrcPath(info.path) : null
  } catch {
    return null // a declaration the resolver refuses is reported by the build that reads it
  }
}

/**
 * A site's foundation's section types, each with its `data:` — what types a query named for a data
 * key (`uwx/data-key-types.js`). Read from the foundation's SOURCE when it is local, as
 * `resolveRecordSchemas` reads its data schemas, so `pnpm dev` without a built foundation types a
 * query as a production build does; else from its built or registered `schema.json`
 * (`foundationSchemaJson`). Null when there is neither.
 *
 * @param {string} siteRoot
 * @param {object} [siteYml] - an already-read site.yml
 * @returns {Promise<object|null>}
 */
export async function foundationSections(siteRoot, siteYml = null) {
  const yml = siteYml || (await readYamlFile(join(siteRoot, 'site.yml')))
  const srcDir = localFoundationSrcDir(siteRoot, yml)
  if (srcDir) {
    try {
      // Not strict: a declaration the foundation's build stops on is warned of here, and read
      // (`buildSchema`'s `strict`).
      return await buildSchema(srcDir, null, { strict: false })
    } catch {
      // a foundation whose source does not read is reported by the build that builds it
    }
  }
  return foundationSchemaJson(siteRoot, yml)
}

/**
 * The type a section that names none renders with on this site — its foundation's
 * `defaultSection`, else `Section` (`@uniweb/core/section-type`, the rule the site's render
 * asks). A push fills it into such a section, since a store requires a type, and a pull leaves it
 * out of the section's file again. Read like `foundationSections`: from the foundation's source
 * when it is local, else from its built or registered `schema.json`, else `Section`.
 *
 * @param {string} siteRoot
 * @param {object} [siteYml] - an already-read site.yml
 * @returns {Promise<string>}
 */
export async function siteDefaultSectionType(siteRoot, siteYml = null) {
  const yml = siteYml || (await readYamlFile(join(siteRoot, 'site.yml')))
  const srcDir = localFoundationSrcDir(siteRoot, yml)
  if (srcDir) {
    try {
      return defaultSectionType(await loadFoundationConfig(srcDir))
    } catch {
      // a foundation whose source does not read is reported by the build that builds it
    }
  }
  return defaultSectionType(foundationSchemaJson(siteRoot, yml)?._self)
}

/** The data schemas a site's foundation declares, or null when unresolvable. */
export function foundationDataSchemas(siteRoot, siteYml) {
  return foundationSchemaJson(siteRoot, siteYml)?.dataSchemas || null
}

/**
 * A site's foundation's built `schema.json` whole — its section types (each with its `data:`)
 * beside `_self` and `dataSchemas` — or null when the foundation is not in the project or not
 * built.
 */
export function foundationSchemaJson(siteRoot, siteYml) {
  if (!siteYml?.foundation) return null
  // ⭐ A foundation named by catalog ref — every clone's — is read from the registered version the
  // project keeps (`registered-foundation.js`): its section types, with their `data:`, and no data
  // schemas, which travel as Models. Null until a push or a pull has read it.
  if (parseCatalogRef(siteYml.foundation)) {
    return readRegisteredFoundation(siteRoot, siteYml.foundation)?.schema || null
  }
  let info
  try {
    info = detectFoundationType(siteYml.foundation, siteRoot)
  } catch {
    return null // a declaration this resolver refuses is not this function's error
  }
  if (info?.type !== 'local' || !info.path) return null
  const schemaPath = join(info.path, 'dist', 'meta', 'schema.json')
  if (!existsSync(schemaPath)) return null
  try {
    return JSON.parse(readFileSync(schemaPath, 'utf8')) || null
  } catch {
    return null
  }
}

/** Path to the queries.yml file (whether or not it exists yet). */
export function queriesYmlPath(siteRoot) {
  return join(siteRoot, QUERIES_YML_RELPATH)
}

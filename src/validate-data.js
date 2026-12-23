/**
 * Data-conformance checker (build time)
 *
 * Checks a project's file-based data inputs against the data schemas the
 * foundation declared for the sections that consume them. Answers one
 * question: *is my data correct according to the schemas I said it should
 * comply with?*
 *
 * Two layers, and only the second one lives here:
 *   - `validateItem(schema, item)` — pure, facet-driven: walks a normalized
 *     schema's declared facets (required / type / enum / format / nested
 *     object+array) and emits one finding per failed facet. No I/O.
 *     It now lives in `@uniweb/schemas/conform`, beside the vocabulary it must
 *     agree with, and is re-exported below so every caller here is unchanged.
 *   - `validateDataInputs({ siteRoot, foundationPath })` — the join: pairs each
 *     section's data input with the schema its `meta.js` binds to that key,
 *     validates each unique (file, schema) pair once, and attributes findings
 *     back to the sections that use it. This half needs a disk, so it stays.
 *
 * This is a pre-live dev/CI gate, not a render-time guard. The runtime stays
 * tolerant (apply defaults, ignore the rest); a wrong value is best caught
 * here, before a site is live — so the engine returns findings and the caller
 * decides whether they should fail a build (CI treats them as errors).
 */

import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from './utils/yaml-schema.js'
import { queryNameFromUrl, declaredKeys, fillDeclaredKeys, fetchLevels, pageRouteQuery } from '@uniweb/core'
import { parentRouteOf } from '@uniweb/core/route-match'

import { validateItem, validateRecordFile, validateBound, validateKeyValue, contentBodyField, rootListSection, referencesOf, undeclaredFields } from '@uniweb/schemas/conform'
import { normalizeData } from '@uniweb/schemas/foundation'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { isUuid } from './uwx/uuid.js'
import { validateAndNormalizeSchema, buildDataSchemaMap } from './resolve-data-schema.js'

// The pure checker, re-exported so `@uniweb/build/validate` stays the one import
// path callers know (`uniweb validate`, the CLI, and the contract tests all
// reach it here) even though the implementation moved next to the vocabulary.
export { validateItem, isStaticallyCheckable } from '@uniweb/schemas/conform'
import { buildSchema } from './schema.js'
import { resolveRecordsDir, readEntityPool, groupPoolBySchema } from './site/entity-pool.js'
import { dataKeyTypes, keyOfDefaultRef } from './uwx/data-key-types.js'
import { readEntityFile } from './uwx/entity-source.js'
import { toFetchList } from './site/data-fetcher.js'
import { resolveFoundationSrcPath } from './utils/foundation-source-root.js'
import { collectSiteContent } from './site/content-collector.js'
import { processQueries } from './site/query-processor.js'
import { ownsType, undeclaredAdvice } from './site/undeclared-fields.js'
import { siteSelfScope } from './uwx/self-scope.js'

// --- the join: sections ↔ schemas -------------------------------------------

/**
 * The keys a section type declares with an inline shape — a field map or a form — whose every
 * field gives a `default:` with something in it: the words a section draws itself, which it shows
 * when the section holds no block of its own (`uniweb guide foundation` § A section's own words).
 * Read by the one normalizer every form of a declaration goes through (`normalizeData`).
 *
 * ⛔ A blank default is not a word: `default: ''`, `null` or an empty list leaves the section nothing
 * to show, which an editor pre-fills as empty — an older way to declare a key a fetch fills, every
 * field blank. ⛔ Until 2026-11-11 (the day this check learned of own words) any `default:` counted.
 *
 * @param {object|undefined} data - a section type's `data:`
 * @returns {Set<string>}
 */
function keysWithOwnWords(data) {
  const out = new Set()
  let normalized = {}
  try {
    normalized = normalizeData(data, { strict: false }) || {}
  } catch {
    return out // a declaration the foundation's build stops on is reported there
  }
  for (const [key, decl] of Object.entries(normalized)) {
    const fields = decl?.kind === 'fields' ? Object.values(decl.fields || {}) : decl?.kind === 'form' ? decl.fields : null
    // Every field gives a default, and at least one shows: a word that is empty by default (a second
    // line an author may add, a mark beside a required field) is still the section's own, while a
    // key whose every default is blank has nothing to show without data. ⛔ Until 2026-11-22 every
    // default had to show, and a section whose words included one empty by default was reported.
    if (
      Array.isArray(fields) &&
      fields.length > 0 &&
      fields.every((f) => f && typeof f === 'object' && f.default !== undefined) &&
      fields.some((f) => shows(f.default))
    ) {
      out.add(key)
    }
  }
  return out
}

/** Whether a field's `default:` gives the section something to show. */
function shows(value) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Walk a site's sections, pair each governed data input with its schema, and
 * validate. The section is the join point: it has a *type* (→ `meta.js` → a
 * schema per input key) and *data inputs* (→ files). Keying off the section is
 * the only well-defined granularity — one collection bound under two schemas in
 * two sections has no single "collection schema"; each section input does. It's
 * also the same join the runtime uses to apply defaults, so check and fill
 * agree on which schema governs what by construction.
 *
 * Inputs are consumed from what the canonical build parsers already compute —
 * `section.fetch` (the binding resolved from `query:` / `fetch:`) and
 * `schema.json[type].data` (the key→ref bindings). Re-deriving either would let
 * this command and the build disagree about what feeds what.
 *
 * Data is acquired without a full build: the foundation schema via schema
 * discovery, the site sections via the content collector, the byQuery via
 * the collection processor (in-memory, full records — so `deferred:`
 * field-stripping never causes a false "missing required").
 *
 * @param {Object} params
 * @param {string} params.siteRoot - Absolute path to the site directory.
 * @param {string} params.foundationPath - Absolute path to the local foundation.
 * @returns {Promise<Report>}
 *
 * @typedef {Object} Report
 * @property {Array<Object>} violations - Each: { file, schema, item, field, rule, message, users }.
 * @property {Array<Object>} deferred - Inputs not checked: data not in the project (an external query), or an inline schema on a binding — { route, section, key, reason, ref?, url? }.
 * @property {Array<Object>} setupErrors - Read failures: { file, message, users }.
 * @property {{ records: number, schemas: number, violations: number, deferred: number }} summary
 */
export async function validateDataInputs({ siteRoot, foundationPath }) {
  if (!siteRoot) throw new Error('validateDataInputs: siteRoot is required')
  if (!foundationPath) throw new Error('validateDataInputs: foundationPath is required')

  const srcDir = resolveFoundationSrcPath(foundationPath)
  // Not strict: validating a site's records reads its foundation's declarations, and warns of one
  // the foundation's build stops on rather than refusing the site (`buildSchema`'s `strict`).
  const foundation = await buildSchema(srcDir, null, { strict: false })
  const dataSchemas = foundation.dataSchemas || {}
  // The type each data key names — a records folder named for a typed key holds records of
  // that type when no data schema has its name (`uwx/data-key-types.js`).
  const keyTypes = dataKeyTypes(foundation)

  // warnBlueprint: what a backend would leave out of `blueprint.yml` is not this check's to say — the
  // push it gates says it (`uwx/blueprint.js`), and `uniweb doctor` does; said here too, a push said it twice.
  const site = await collectSiteContent(siteRoot, { foundationPath, warnBlueprint: false })
  const config = site.config || {}
  const basePath = typeof config.base === 'string' ? config.base : '/'

  // Compile file-based byQuery in-memory (the same step the data-only
  // pipeline runs). Full records — `writeQueryFiles` is the stage that
  // strips `deferred:` fields, and we skip it.
  // Drafts included: a draft is content the site will deliver, so it is checked now.
  // noteUnsendable: what a push cannot carry is reported below, as a violation (`validateRecordFiles`).
  // ⭐ Run with no queries too: it stops on a records folder whose data schema resolves to nothing,
  // as a push does. ⛔ Until 2026-11-11 it ran only for a site that declares queries.
  const byQuery = await processQueries(siteRoot, config.queries || {}, resolveRecordsDir(siteRoot, config.paths).rel, basePath, { includeDrafts: true, noteUnsendable: false })

  // Declared here rather than beside pass 2's other accumulators because pass 1
  // now writes to it as well — see THE JOIN, RUN THE OTHER WAY below.
  const setupErrors = []

  // Pass 1 — discover unique (file, schema-ref) pairs and who uses each.
  const work = new Map() // pairKey -> { path, ref, schema, users: [{ route, section, key }] }
  const deferred = []

  const byRoute = new Map((site.pages || []).map((p) => [p.route, p]))
  // ⭐ The parent by the ONE parent rule, not the declared field alone: a payload may omit
  // `parent`, and reading it raw gives a page no parent here while every other lane infers one —
  // so the site's fetch reached pages it does not reach, and a parent's reached none.
  const parentOf = (page) => {
    if (!page?.route) return null
    const route = parentRouteOf(page.route, { declared: page.parent ?? null, has: (r) => byRoute.has(r) })
    return route ? byRoute.get(route) ?? null : null
  }
  const access = {
    routeOf: (p) => p?.route,
    parentOf,
    fetchOf: (p) => p?.fetch ?? null,
    sectionsOf: (p) => p?.sections,
    site: config.fetch,
  }
  // The fetches some section took, wherever on the site it is, and the sections that received none of
  // what reached them — judged once the whole site is walked (THE JOIN, RUN THE OTHER WAY).
  const taken = new Set()
  const unread = []
  // Every section receives the foundation's own keys too (`main.js` `data:`), for its handlers.
  const everywhere = declaredKeys(undefined, foundation._self?.data)
  const take = (declared, levels, held = []) => {
    const fills = fillDeclaredKeys(declared, levels, { queries: config.queries, held })
    for (const { fetch } of fills.values()) taken.add(fetch)
    return fills
  }
  for (const page of site.pages || []) {
    const parent = parentOf(page)
    // Its route query, when it is on a parametric route — a page nested inside one included,
    // which is a level this check did not have.
    const route = pageRouteQuery(page, access)
    // The binding keys of what filled a key of any section on the page.
    const reached = new Set()
    walkSections(page.sections || [], (section) => {
      const type = section.type
      if (!type) return
      const bindings = foundation[type]?.data
      // ⭐ THE RUNTIME'S JOIN (2026-09-14): a section receives the keys its component
      // declares, and which fetch fills each is automatic `as` — `fillDeclaredKeys`, the
      // same function the entity store delivers by — so a `post: '@std/article'` key
      // filled by an `articles` fetch is checked against `@std/article`, and a fetch that
      // fills no declared key is not checked at all, since no component receives it. The
      // levels are the rule's, so this check sees what the render sees (`fetchLevels`,
      // `@uniweb/core/page-data`) — ⛔ it wrote its own list until 2026-09-19, which read only
      // the declared parent and had no route binding for a nested page.
      const declared = declaredKeys(bindings)
      // Each key's schema ref as the runtime reads it — never the raw value, whose spelling varies
      // (⛔ until 2026-10-07 a `'…/*'` value was looked up whole here, matched no schema, and its
      // key was never checked).
      const refOf = new Map(declared.map(([key, ref]) => [key, ref]))
      const levels = fetchLevels({ own: section.fetch, page: page.fetch, parent, route, site: config.fetch })
      const inputs = collectInputs(levels)
      const held = nodesOfType(section.content, 'dataBlock').map((node) => node.attrs?.tag).filter(Boolean)
      const fills = take(declared, levels, held)
      take(everywhere, levels)
      for (const { fetch: input } of fills.values()) if (typeof input?.as === 'string') reached.add(input.as)

      // ⭐ **THE JOIN, RUN THE OTHER WAY: data arrived, and no key this section reads is
      // filled by it.** Everything below asks "for each filled key, is its data right?".
      // This asks "was anything this section reads filled?" — and the answer was silence
      // until 2026-09-02.
      //
      // A section reads `content.data.<key>` for the keys its `meta.js` `data:` declares.
      // When nothing on the page fills them — no fetch under the key, none of its schema —
      // the section renders its heading and nothing else: no error, no warning, HTTP 200,
      // a clean console. Reported by `flows`, measured in a real browser — two
      // records-backed sections carrying 8 and 6 characters of text beside static ones
      // carrying 182/572/289/529/99.
      //
      // ⚖️ **Narrow on purpose: only when SOMETHING was delivered.** A section declaring
      // keys on a page with no data at all is ordinary and silent. What is not ordinary is
      // a page that fetched something and a section on it that receives none of it —
      // there the author demonstrably intended data to arrive and the names did not meet.
      //
      // ⛔ A CONCEPT BLOCK'S KEY IS NOT ONE A FETCH FILLS. `'md:prompt'` in `data:` reads a
      // ```md:prompt fence written in the section, and nothing else delivers it, so a section with
      // no such fence is ordinary — the describer lists it as `{ key, kind: 'concept' }`
      // (`@uniweb/schemas/content`). ⛔ Until 2026-10-28 it was counted here, and a page whose
      // query fed another section reported it as data that failed to arrive.
      const concepts = new Set(
        (foundation[type]?.content || []).filter((e) => e?.kind === 'concept').map((e) => e.key)
      )
      // ⛔ NOR IS A SECTION'S OWN WORDS. A key declared with an inline shape whose every field gives
      // a `default:` holds the words a section draws itself, which an author overrides with a
      // ```yaml:labels block (`uniweb guide foundation` § A section's own words): with no block the
      // component shows the type's own, so it renders without data, and a page's query that feeds
      // another section has not failed to reach it. ⛔ Until 2026-11-11 it was counted, and every
      // publish of a site whose blog page queries its articles reported the page's Hero.
      const ownWords = keysWithOwnWords(bindings)
      // ⛔ NOR IS A BLOCK TYPE'S. A key typed by a data schema that is not linkable (`linkable: false`,
      // as `@std/overlay` is) is filled by the section's own block and never by a query: a Model's
      // unlinkable entries stay out of every site's folder, so a query has none to answer with. A
      // section holding no such block renders without it. ⛔ Until 2026-11-22 it was counted, and a
      // blog page whose Hero can carry a picture's words (`overlay: '@std/overlay'`) reported it.
      const blockTypes = new Set(declared.filter(([, ref]) => ref && dataSchemas[ref]?.linkable === false).map(([key]) => key))
      const declaredNames = declared
        .map(([key]) => key)
        .filter((key) => !concepts.has(key) && !ownWords.has(key) && !blockTypes.has(key))
      if (declaredNames.length > 0 && inputs.length > 0 && fills.size === 0 && !declaredNames.some((k) => held.includes(k))) {
        const own = new Set(toFetchList(section.fetch).map((f) => f?.as).filter((as) => typeof as === 'string'))
        unread.push({ page, reached, type, declaredNames, inputs, own })
      }

      for (const [key, { fetch: input }] of fills) {
        // An external query's records are its address's, fetched where the page renders.
        const external = typeof input.query === 'string' ? config.queries?.[input.query]?.url : undefined
        if (input.url || external) {
          deferred.push({ route: page.route, section: type, key, reason: 'external query', url: input.url ?? external })
          continue
        }
        if (!input.path) continue

        const ref = refOf.get(key)
        if (!ref) continue // ungoverned key — no schema declared for it

        const schema = dataSchemas[ref]
        if (!schema) continue // build guarantees refs resolve; defensive skip

        // ⭐ Every schema is checked (2026-09-24): a sections-form one per record, flat or
        // written by section, and one whose ROOT IS A LIST as the list the key receives
        // (pass 2). A list root was deferred here until then, though the query's records
        // are exactly that list.

        // ⭐ WHAT THE QUERY'S RECORDS ARE, for a key typed by a schema whose root is a list: the
        // list's ITEMS when the query selects other records (`@/link` records feeding `@/menu`), but
        // ENTITIES of the list schema — each holding a whole list — when the query names that schema
        // itself (`menus: { schema: '@/menu' }`). ⛔ Until 2026-09-26 both were checked as items, so
        // every query over a list schema failed ("missing required field '[0].label'") and a push,
        // which gates on this check, stopped.
        const decl = typeof input.query === 'string' ? config.queries?.[input.query] : null
        const querySchema = decl ? decl.schema ?? keyTypes.get(input.query) ?? `@/${input.query}` : undefined

        const pairKey = `${input.path} ${ref}`
        let entry = work.get(pairKey)
        if (!entry) {
          entry = { path: input.path, ref, schema, users: [], entities: querySchema === ref }
          work.set(pairKey, entry)
        }
        entry.users.push({ route: page.route, section: type, key })
      }
    })
  }

  // A layout area's sections, and the not-found page's, read the site's own query.
  const areas = Object.values(site.layouts || {}).flatMap((layout) => Object.values(layout || {}))
  for (const { sections } of [...areas, site.notFound].filter(Boolean)) {
    walkSections(sections || [], (section) => {
      take(declaredKeys(foundation[section.type]?.data, foundation._self?.data), fetchLevels({ own: section.fetch, site: config.fetch }))
    })
  }

  // ⛔ NOR WHAT ANOTHER SECTION TOOK. A section is reported for what reached it and no section took,
  // and for a query of its own that fills nothing: there the author meant data to arrive and the
  // names didn't meet. A delivery another section took arrived where it was meant to; a section that
  // reads none of it, such as a form that can name a person on a location's page whose query fed the
  // location's header, renders as it should.
  // ⭐ ANOTHER SECTION OF THE PAGE, OR OF ANY PAGE THE FETCH REACHES. The site asks for its settings
  // or its store once, for whichever sections read them, a footer's or one page's, and a page's query
  // reaches its child pages too, so whether one arrived is a question about the site.
  // ⛔ Until 2026-11-22 each section was asked on its own, and every record page whose query fed
  // its header reported the form beside it; until 2026-12-23 each page was, and a query in `site.yml`
  // was reported on every page where nothing reads it.
  for (const { page, reached, type, declaredNames, inputs, own } of unread) {
    const delivered = inputs.filter((i) => own.has(i.as) || !(reached.has(i.as) || taken.has(i))).map((i) => i.as)
    if (!delivered.length) continue
    setupErrors.push({
      file: `${page.route || '/'} · ${type}`,
      message:
        `section reads ${declaredNames.map((k) => `content.data.${k}`).join(' or ')}, ` +
        `but this page delivers ${delivered.map((k) => `\`${k}\``).join(', ')}, and none of it fills them — ` +
        `not by name, and not by schema. The section will render with no data and nothing else will say so. ` +
        `Name the query for the key the section reads, give the fetch that key with \`as:\`, or give the ` +
        `section its own \`query: <name>\`.`,
      // One user per declared key, so `uniweb validate` can print
      // `used by /team › Team › data.team` — the key is the thing to rename.
      users: declaredNames.map((k) => ({ route: page.route, section: type, key: k })),
    })
  }

  // Pass 2 — validate each unique pair ONCE, attribute findings to its users.
  const violations = []
  const schemasSeen = new Set()
  let recordCount = 0
  // (schema, slug) of every record this pass checked, so pass 4 checks the rest.
  const checkedRecords = new Set()

  for (const entry of work.values()) {
    const { records, error } = await resolveRecords(entry.path, { byQuery, siteRoot })
    if (error) {
      setupErrors.push({ file: entry.path, message: error, users: entry.users })
      continue
    }

    schemasSeen.add(entry.ref)
    const items = Array.isArray(records) ? records : [records]

    // A schema whose ROOT IS A LIST describes the whole value the key receives, and a query of
    // other records delivers that list — so they are checked once, as the list. Any other
    // schema describes one record, checked per record — and so are the entities of a list
    // schema a query of that schema delivers, each holding its list (`validateItem`).
    if (rootListSection(entry.schema) && !entry.entities) {
      recordCount += items.length
      const base = { file: entry.path, schema: entry.ref, users: entry.users }
      for (const finding of validateBound(entry.schema, items)) {
        violations.push(listViolation(finding, (idx) => itemLabel(items[idx], idx), base))
      }
      continue
    }

    items.forEach((item, idx) => {
      recordCount++
      // A delivered record is named by `$name` — the handle its file's pool entry is keyed by.
      if (item && typeof item.$name === 'string') checkedRecords.add(recordKey(entry.ref, item.$name))
      for (const finding of validateItem(entry.schema, item, READ_RICH_TEXT)) {
        violations.push({
          file: entry.path,
          schema: entry.ref,
          item: itemLabel(item, idx),
          users: entry.users,
          ...finding,
        })
      }
    })
  }

  // ⛔ No pass checks a ```md:<tag> CONCEPT BLOCK — removed 2026-09-24 [Diego]. Its
  // structure is recovered from the markdown by the semantic parser, so a schema has
  // nothing to add: the pass matched `md:<tag>` to `@std/<tag>` and checked the parsed
  // items, which either could not produce a finding (a schema in the item vocabulary)
  // or produced ones no author could satisfy (`name` on `md:person` — markdown has no
  // `name`). It was advisory while findings only warned; they now fail the run.

  // Pass 3 — tagged data blocks, which join by the component's OWN binding.
  const blocks = validateTaggedDataBlocks(site, foundation, dataSchemas)
  violations.push(...blocks.violations)
  deferred.push(...blocks.deferred)
  for (const ref of blocks.schemas) schemasSeen.add(ref)
  recordCount += blocks.checked

  // Pass 4 — every record file no section's binding reached, against the data schema
  // its folder names. ⭐ The set a push sends: every file in the records directory is
  // a record and every record is pushed, whether or not a section reads it — and
  // until 2026-09-24 one that no section read was never checked here.
  // The foundation's scope says which types it defines, and so which can be given a field.
  const scope = await siteSelfScope(siteRoot, { foundationDir: foundationPath })
  const files = await validateRecordFiles(siteRoot, { srcDir, dataSchemas, keyTypes, paths: config.paths, checked: checkedRecords, scope })
  violations.push(...files.violations)
  setupErrors.push(...files.setupErrors)
  for (const ref of files.schemas) schemasSeen.add(ref)
  recordCount += files.checked

  return {
    violations,
    deferred,
    setupErrors,
    summary: {
      records: recordCount,
      schemas: schemasSeen.size,
      violations: violations.length,
      deferred: deferred.length,
    },
  }
}

const recordKey = (ref, slug) => `${ref}\u0000${slug}`

// A finding from checking a whole list (`validateBound`) names its element by index —
// `[3].label` — so the element is named the way a per-record finding names its record,
// by `label(3)`, and the path is left relative to it.
function listViolation(finding, label, base) {
  const m = /^\[(\d+)\]\.?/.exec(finding.field || '')
  if (!m) return { ...base, item: 'the list', ...finding }
  const idx = Number(m[1])
  return { ...base, item: label(idx), ...finding, field: finding.field.slice(m[0].length) || finding.field }
}

/**
 * A rich-text field written as markdown, read into the document a push sends, so its `max_length`
 * counts the characters a reader sees (`@uniweb/schemas/rich-text-length`, 2026-11-17).
 */
const READ_RICH_TEXT = { readRichText: (markdown) => markdownToProseMirror(markdown) }

/**
 * Check the records in the records directory that pass 2 did not, each against the
 * data schema its folder names (`records/member/` → `@/member`).
 *
 * A record is checked as its FILE holds it (`validateRecordFile`) — read the way a push
 * reads it (`uwx/entity-source.js`), a markdown body in its schema's content body field
 * unless the file sets that field, which is what a push sends it as (`uwx/records.js`).
 * So a finding names the path an author edits (`article.title`), and a field written in
 * the retired flat form is reported under the rule `section`. Pass 2 checks the records
 * a section receives, in the shape it receives them (`validateItem`).
 *
 * Every record's references are checked here too, whichever pass checked the rest: one
 * that names no record of its schema is reported under the rule `ref`, since a push
 * cannot send it.
 *
 * ⭐ A folder named for a data key the foundation types, when no data schema has its name,
 * holds records of that type and is checked against it — `records/team/` against `@/member`
 * for `data: { team: '@/member' }` — the way a push sends them [Diego, 2026-09-25]
 * (`uwx/data-key-types.js`). A folder whose schema this check cannot read (a foundation that is
 * not local) is left out in silence; one it can read and finds nothing for has already stopped
 * `processQueries`, since every record has a data schema [Diego, 2026-11-11].
 *
 * @returns {Promise<{ violations: object[], setupErrors: object[], schemas: Set<string>, checked: number }>}
 */
async function validateRecordFiles(siteRoot, { srcDir, dataSchemas, keyTypes = new Map(), paths, checked, scope = null }) {
  const out = { violations: [], setupErrors: [], schemas: new Set(), checked: 0 }
  const pool = await readEntityPool(siteRoot, { dir: resolveRecordsDir(siteRoot, paths).rel })
  // Every record is read first: a reference names a record of another schema by its
  // name — its file's, or its `slug:` — or by the id its file carries.
  const read = []
  const names = new Map() // schema (as its folder names it) → the names and ids of its records
  for (const [folderRef, entities] of groupPoolBySchema(pool.entities)) {
    let ref = folderRef
    let schema = await schemaForRecords(folderRef, { srcDir, dataSchemas })
    const typed = schema ? null : keyTypes.get(keyOfDefaultRef(folderRef))
    if (typed) {
      schema = await schemaForRecords(typed, { srcDir, dataSchemas })
      if (schema) ref = typed
    }
    // Records are named under what they ARE — a reference to `@/member` finds the ones kept
    // in `records/team/` — and under the folder's own ref as well.
    const known = names.get(ref) ?? new Set()
    names.set(ref, known)
    if (ref !== folderRef) names.set(folderRef, known)
    for (const pooled of entities) {
      // ⭐ A FILE RECORD'S FILE IS ITS VALUE, never its data (`site/file-records.js`): nothing in it
      // is read, so there is nothing to check — only its name, which a reference may give.
      // ⛔ Until 2026-09-28 its bytes were parsed as YAML here, and every push of a site holding a
      // PDF warned "directives end mark is expected".
      if (pooled.fileRecord) {
        known.add(String(pooled.slug))
        continue
      }
      let records
      try {
        records = await readEntityFile(pooled.absPath)
      } catch (err) {
        out.setupErrors.push({ file: pooled.relPath, message: err.message, users: [] })
        continue
      }
      for (const r of records) {
        if (r.slug) known.add(String(r.slug))
        if (typeof r.data?.$uuid === 'string') known.add(r.data.$uuid)
      }
      // An entity of a list-rooted schema too: it holds the list under its section's key.
      // ⛔ Until 2026-09-24 such a folder was skipped here without a word.
      if (schema) read.push({ ref, schema, pooled, records })
    }
  }
  for (const { ref, schema, pooled, records } of read) {
    for (const r of records) {
      if (!r.slug) continue
      const record = withBody(schema, r)
      if (!checked.has(recordKey(ref, r.slug))) {
        out.checked++
        out.schemas.add(ref)
        for (const finding of validateRecordFile(schema, record, READ_RICH_TEXT)) {
          out.violations.push({ file: pooled.relPath, schema: ref, item: r.slug, users: [], ...finding })
        }
      }
      // ⭐ WHAT A PUSH CANNOT CARRY, in every record file, whichever pass checked the rest: a key
      // its schema has no place for (`undeclaredFields`), and a markdown body with no field to hold
      // it. The push refuses both (`uwx/records.js`), and runs this check first. ⛔ Until 2026-11-11
      // neither was reported here, so `uniweb validate` passed a site whose push then stopped.
      const owned = ownsType(ref, scope)
      for (const { path, declared } of undeclaredFields(schema, record)) {
        out.violations.push({
          file: pooled.relPath,
          schema: ref,
          item: r.slug,
          users: [],
          field: path,
          rule: 'undeclared',
          message:
            `not a field of ${ref}, so a push cannot carry it, and a pull would drop it from the file. ` +
            undeclaredAdvice({ type: ref, owned, declared: path.includes('.') || path.includes('[') ? [] : declared }),
        })
      }
      if (typeof r.body === 'string' && r.body.trim() !== '' && !contentBodyField(schema)) {
        out.violations.push({
          file: pooled.relPath,
          schema: ref,
          item: r.slug,
          users: [],
          field: '',
          rule: 'body',
          message:
            `the file has a markdown body, and ${ref} has no field for it (a \`markdown\` or \`richtext\` field), ` +
            `so a push cannot carry it. ${owned ? 'Add one to the schema, or move the text into a field.' : 'Move the text into a field, or give these records a type of your own.'}`,
        })
      }
      // ⭐ A reference must name a record — a push refuses one that does not. A uuid is
      // left alone: it may be a record the backend holds and this project does not.
      for (const { path, ref: target, value } of referencesOf(schema, record)) {
        if (typeof value !== 'string' || isUuid(value) || names.get(target)?.has(value)) continue
        out.violations.push({
          file: pooled.relPath,
          schema: ref,
          item: r.slug,
          users: [],
          field: path,
          rule: 'ref',
          message: `names "${value}", and no record of ${target} is called that`,
        })
      }
    }
  }
  return out
}

// The schema a records folder names — the one a section binds if any does, else
// resolved the way every other ref is. Null when nothing resolves.
async function schemaForRecords(ref, { srcDir, dataSchemas }) {
  if (dataSchemas[ref]) return dataSchemas[ref]
  try {
    return (await buildDataSchemaMap([ref], { srcDir }))[ref] || null
  } catch {
    return null
  }
}

// A record as its file holds it, with a markdown body in the schema's content body field
// — under its section, in a file written by section — when the file does not set it.
function withBody(schema, r) {
  const record = { ...(r.data || {}) }
  if (typeof r.body !== 'string' || r.body.trim() === '') return record
  const target = contentBodyField(schema)
  if (!target) return record
  if (!target.fileSection) {
    if (record[target.key] === undefined) record[target.key] = r.body
    return record
  }
  const held = record[target.fileSection]
  if (held != null && (typeof held !== 'object' || Array.isArray(held))) return record
  if (held?.[target.key] === undefined) record[target.fileSection] = { ...(held || {}), [target.key]: r.body }
  return record
}

function nodesOfType(doc, type) {
  const out = []
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (!node) continue
      if (node.type === type) out.push(node)
      else if (Array.isArray(node.content)) walk(node.content)
    }
  }
  walk(doc?.content)
  return out
}

/**
 * Check each ```` ```yaml:<tag> ```` / ```` ```json:<tag> ```` data block against
 * the schema the section's own component BOUND to that key.
 *
 * This is the pass that closes an odd hole: a component declares
 * `data: { form: '@std/form' }`, an author writes a ```` ```yaml:form ```` block,
 * and until now **nothing checked one against the other**. The join walked
 * `section.fetch` — byQuery and fetches — so a schema bound to a key that a
 * tagged block fills was never applied to anything. `@std/form` existed for
 * exactly this and had never run outside its own contract test.
 *
 * The join is the binding the component actually declared, so there is no naming
 * rule and no registry — a tag nobody bound is simply not governed, and says
 * nothing.
 *
 * The value needs no parsing: a tagged fence lands as a `dataBlock` node with its
 * parsed value already on `attrs.data`, and a body that FAILED to parse never
 * becomes one (it falls back to `codeBlock`), so a malformed block cannot reach
 * here and be misreported as a schema violation.
 *
 * ⭐ A block holds what its key DECLARES (ruled 2026-10-07 [Diego]): a list of records, or one
 * with `single: true`; each its brief, or as stored with `whole: true`; a list schema's list either
 * way — `validateKeyValue`, the one rule for a key's value. ⛔ Until 2026-10-07 the schema's root
 * alone decided (`validateBound`), so a block under a key typed by a record schema had to hold ONE
 * record while a query under the same key delivered a list — and a key declared `'…/*'` was looked
 * up with its suffix, matched no schema, and was never checked.
 *
 * @param {Object} site - collected site content
 * @param {Object} foundation - the built foundation schema (type → { data })
 * @param {Object} dataSchemas - normalized schemas keyed by ref
 * @returns {{ violations: Array, schemas: Set<string>, checked: number, deferred: Array }}
 */
export function validateTaggedDataBlocks(site, foundation, dataSchemas) {
  const violations = []
  const schemas = new Set()
  const deferred = []
  let checked = 0

  for (const page of site?.pages || []) {
    walkSections(page.sections || [], (section) => {
      const type = section.type
      const bindings = type && foundation?.[type]?.data
      if (!bindings || typeof bindings !== 'object') return

      const declared = new Map(declaredKeys(bindings).map(([key, ref, whole, single]) => [key, { ref, whole, single }]))
      for (const node of nodesOfType(section.content, 'dataBlock')) {
        const tag = node.attrs?.tag
        if (!tag) continue

        const declaration = declared.get(tag)
        if (declaration === undefined) continue // this key is not governed — say nothing

        // A key is typed by a named ref, or by an inline schema. Only a ref resolves to a
        // normalized schema here; an inline one is reported rather than guessed at.
        const { ref, whole, single } = declaration
        if (typeof ref !== 'string') {
          deferred.push({ route: page.route, section: type, key: tag, reason: 'inline schema on the binding' })
          continue
        }
        const schema = dataSchemas?.[ref]
        if (!schema) continue // unresolved ref — the build reports that on its own

        schemas.add(ref)
        checked++
        for (const finding of validateKeyValue(schema, node.attrs?.data, { whole, single })) {
          violations.push({
            file: `${page.route || '/'} › ${type} › ${node.attrs?.language || 'yaml'}:${tag}`,
            schema: ref,
            item: `data.${tag}`,
            users: [{ route: page.route, section: type, key: tag }],
            ...finding,
          })
        }
      }
    })
  }

  return { violations, schemas, checked, deferred }
}

/**
 * The data inputs reaching a section, deduped by key — the fetches of its levels, most
 * specific first; when two levels share a key, the nearer one wins. What each input fills
 * is `fillDeclaredKeys`'s to say; this lists what arrived, for the message when nothing
 * the section reads is filled.
 */
function collectInputs(levels) {
  const byKey = new Map()
  // ⭐ Each level may declare SEVERAL — `query: [team, articles]` — so each is
  // flattened rather than read. Order is least- to most-specific and `set`
  // overwrites, which is what makes a section's declaration win the key.
  for (const source of [...levels].reverse()) {
    for (const f of toFetchList(source)) {
      // ⛔ Gate on the BINDING KEY. A gate on the wrong name silently yields
      // NOTHING here — no inputs collected, no violations found, a green run —
      // which is exactly how the rename was caught: the integration test went
      // from flagging the seeded violations to flagging none.
      const key = f?.as
      if (f && (f.path || f.url) && typeof key === 'string') {
        byKey.set(key, f)
      }
    }
  }
  return [...byKey.values()]
}

/**
 * Visit every section on a page, descending into nested child sections
 * (`subsections`). A nested section is still a section with a type and a fetch,
 * so it joins to a schema the same way a top-level one does.
 */
function walkSections(sections, visit) {
  for (const section of sections) {
    if (!section || typeof section !== 'object') continue
    visit(section)
    if (Array.isArray(section.subsections) && section.subsections.length > 0) {
      walkSections(section.subsections, visit)
    }
  }
}

/**
 * Resolve a fetch `path` to its records. Declared byQuery come from the
 * in-memory compile (full records, current); a bare file under `public/`
 * (hand-authored data) is read from disk. Either way no prior build is needed.
 */
async function resolveRecords(path, { byQuery, siteRoot }) {
  // A compiled-collection URL → a declared collection? Use the compiled
  // records. Anything else falls through to the file read below.
  const name = queryNameFromUrl(path)
  let records
  if (Object.prototype.hasOwnProperty.call(byQuery, name)) {
    records = byQuery[name]
  } else {
    // Otherwise read the file from public/ (the data-fetcher's resolution root).
    const filePath = join(siteRoot, 'public', path)
    if (!existsSync(filePath)) {
      return { error: `file not found: public${path}` }
    }
    try {
      const text = await readFile(filePath, 'utf8')
      if (path.endsWith('.json')) records = JSON.parse(text)
      else if (path.endsWith('.yml') || path.endsWith('.yaml')) records = yaml.load(text, YAML_OPTIONS)
      else {
        // Unknown extension — try JSON, then YAML.
        try {
          records = JSON.parse(text)
        } catch {
          records = yaml.load(text, YAML_OPTIONS)
        }
      }
    } catch (err) {
      return { error: err.message }
    }
  }

  // Validate the shape that actually SHIPS. `/data/*.json` is JSON, so anything a
  // JSON round trip changes is checked as it arrives, while booleans / numbers /
  // nesting are unchanged. Checking the JSON-round-tripped form makes the checker
  // agree with the serialized payload the runtime and backend receive — and with the
  // prerendered HTML oracle. (A YAML date no longer needs it: the build's YAML
  // resolves no timestamps, `utils/yaml-schema.js`, so it is the string as written.)
  return { records: toShippedShape(records) }
}

/** The JSON-serialized shape a record takes once written to `/data/*.json`. */
function toShippedShape(value) {
  if (value === undefined) return value
  return JSON.parse(JSON.stringify(value))
}

function itemLabel(item, idx) {
  if (item && typeof item === 'object') {
    if (typeof item.$name === 'string' && item.$name) return item.$name
    if (typeof item.id === 'string' && item.id) return item.id
  }
  return String(idx)
}

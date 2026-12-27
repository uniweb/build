/**
 * Data-schema reference resolver + validator (build time)
 *
 * Resolves a foundation's data-schema refs to validated, normalized schema
 * objects on disk, and validates the schema definition format so a developer
 * gets a clear error at build time, not after publish. Refs are a Uniweb
 * namespacing concept — NOT Node module resolution, nothing fetched:
 *
 *   '@/name'         → this foundation's own namespace:
 *                      <srcDir>/schemas/name.{js,json,yml,yaml}
 *   '@std/name'      → the shared standard schemas, shipped in the framework's
 *                      `@uniweb/schemas` package (resolved from the FOUNDATION's
 *                      node_modules)
 *   '@academic/name' → the standard schemas for academic institutions, shipped in
 *                      the same package and resolved the same way
 *   '@org/name'      → an org's own schemas: the package of this workspace, or the
 *                      library this foundation bundles, whose name or `uniweb.scope`
 *                      gives the scope and that defines `name` (a foundation's own
 *                      `schemas/`, or a schemas package), with nothing configured;
 *                      else a package of that scope installed for it that does, in
 *                      its `schemas/`; else what the entry of that org's installed
 *                      `@org/schemas` package exports. Either way shared across
 *                      foundations locally, no backend. (The org becomes a real
 *                      registry scope at publish time.)
 *   '@uniweb/name'   → reserved: the platform system namespace, not a data
 *                      schema source (rejected, with a pointer to '@std').
 *
 * Alias routing (`schemas.config.js`): a foundation may route a scope to a
 * directory of schema files ('@org' → a folder), so '@org/name' resolves to a
 * bare folder anywhere on disk — no package, no install. It may also override a
 * SINGLE schema to an exact file ('@org/name' → a file), which wins over the
 * scope directory for that one name. Both take precedence over the workspace and
 * an installed package (file over directory over workspace over package); see
 * `loadSchemaAliases`, `workspaceTypeFiles` and `installedTypeFiles`.
 *
 * The authoring format itself — the type vocabulary and the normalization of its
 * friendly aliases to canonical kinds — lives in `@uniweb/schemas/format`, and is
 * re-exported below so every existing import of this module keeps working. It was
 * moved there because it is a contract with more than one consumer (this build,
 * the `@uniweb/schemas` package's own `validate()`, and any tooling that reads a
 * schema), and a reader that cannot reach it grows a second copy that drifts —
 * which is exactly what had happened. This module keeps the half that needs a
 * disk: finding a ref's file, alias routing, and closing the resolution graph.
 */

import { foundAt } from './foundation/libraries.js'
import { installedTypeFiles, workspaceTypeFiles } from './foundation/shared-types.js'
import { readFile } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, isAbsolute, extname, basename } from 'node:path'
import { dataRefOf } from '@uniweb/core/data-keys'
import { SYSTEM_RECORD_SCHEMAS } from '@uniweb/schemas/system'
import { BACKEND_MODELS, isBackendModel } from './backend-models.js'
import { STANDARD_PACKAGE, standardSet } from './standard-scopes.js'
import { assertOptionsTargets, assertI18nPaths } from './uwx/data-schema.js'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from './utils/yaml-schema.js'
import { importAsWritten } from './utils/import-as-written.js'

import {
  SCHEMA_EXTENSIONS,
  parseSchemaRef,
  validateAndNormalizeSchema,
  collectNestedRefs,
} from '@uniweb/schemas/format'

// The authoring format, re-exported so this module stays the build's single
// entry point for schema resolution + normalization (no call site moved when the
// format itself did).
export {
  SCALAR_KINDS,
  STRUCTURAL_KINDS,
  FORMAT_TYPES,
  SECTION_KINDS,
  AUTHORING_TYPES,
  SCHEMA_EXTENSIONS,
  parseSchemaRef,
  validateAndNormalizeSchema,
  collectNestedRefs,
} from '@uniweb/schemas/format'

// Scope → schema package resolution. The standard schemas, '@std' and '@academic',
// ship in the framework's '@uniweb/schemas' package, each set at an entry of its own
// (`./standard-scopes.js`); every other '@org' maps by convention to that org's own
// '@org/schemas' package, so a team can define org-scoped schemas once (a workspace
// package) and share them across foundations — locally, with no backend. '@uniweb' is
// reserved for the platform system namespace and is never a data-schema source.

/**
 * The `code` of the error a ref raises when nothing this foundation reads defines it — the
 * one failure that is an answer rather than a fault. For a `@/name` a folder or a query
 * named, it is the answer a build refuses with: every record has a data schema
 * (`site/query-processor.js::refuseRecordsWithoutSchema`).
 */
export const SCHEMA_NOT_FOUND = 'SCHEMA_NOT_FOUND'
const RESERVED_SYSTEM_SCOPE = 'uniweb'
const packageForScope = (scope) => standardSet(scope)?.entry ?? `@${scope}/schemas`

/**
 * A NAMED data schema — a `schemas/` file, `@std/<name>`, `@org/<name>` — validated and
 * normalized, and refused when a field declares a `default`.
 *
 * ⛔ A named schema declares no default — ruled 2026-10-05 [Diego], when the runtime stopped
 * filling fields: nothing would read one. The runtime fills no field, the declaration a
 * registry stores carries none (`uwx/data-schema.js`), and the foundation schema an editor
 * reads leaves `dataSchemas` out (`uwx/registry-package.js`) — so a `default:` here would be a
 * promise kept nowhere. What an absent field renders as is the component's choice. A default
 * stays where an editor reads it: a component's own inline field map or form in `data:`.
 *
 * @param {object} schema - the schema as authored
 * @param {string} ref - its ref, for the message
 * @returns {object} the normalized schema
 */
function normalizeNamedSchema(schema, ref) {
  const normalized = validateAndNormalizeSchema(schema, ref)
  const paths = fieldsWhere(normalized, (spec) => spec.default !== undefined)
  if (paths.length > 0) {
    throw new Error(
      `Data schema '${ref}': a named data schema declares no default — remove \`default:\` from ` +
        `${paths.map((p) => `'${p}'`).join(', ')}. A component decides what an absent field ` +
        `renders as; an editor pre-fills from a component's own inline field map or form in \`data:\`.`
    )
  }
  // ⛔ The same reason, two more keys (2026-10-15): nothing keeps them for a named schema. A
  // registry has no slot for a field's `help` or for a leaf's `constraints` — it refuses the
  // first, and a section key cannot sit on a leaf — and no reader of the build reads either.
  // Until then both were dropped when the schema was registered, without a word.
  const helped = fieldsWhere(normalized, (spec) => spec.help !== undefined)
  if (helped.length > 0) {
    throw new Error(
      `Data schema '${ref}': a named data schema declares no \`help\` — write it as the field's ` +
        `\`description\`, which a registry keeps: ${helped.map((p) => `'${p}'`).join(', ')}.`
    )
  }
  const ruled = fieldsWhere(normalized, (spec) => spec.constraints !== undefined && !isSectionShaped(spec))
  if (ruled.length > 0) {
    throw new Error(
      `Data schema '${ref}': ${ruled.map((p) => `'${p}'`).join(', ')} declare${ruled.length === 1 ? 's' : ''} ` +
        `\`constraints\` on a value — they are a section's rules, naming its fields: declare them in the ` +
        `\`constraints:\` of the section that holds the field (beside \`fields:\` in a \`fields:\` schema).`
    )
  }
  return normalized
}

// A field that lowers into a section — a nested object, a list of records — and so
// may carry a section's `constraints`.
function isSectionShaped(spec) {
  if (spec.type === 'object') return true
  return spec.type === 'array' && spec.items?.type === 'object'
}

/** The dotted paths of every field in a normalized schema that `test` holds for. */
function fieldsWhere(schema, test) {
  const found = []
  const walkFields = (fields, prefix) => {
    if (!fields || typeof fields !== 'object') return
    for (const [name, spec] of Object.entries(fields)) walkSpec(spec, `${prefix}${name}`)
  }
  const walkSpec = (spec, path) => {
    if (!spec || typeof spec !== 'object') return
    if (test(spec)) found.push(path)
    walkFields(spec.fields, `${path}.`)
    if (spec.items) walkSpec(spec.items, `${path}[]`)
  }
  const walkSections = (sections, prefix) => {
    if (!sections || typeof sections !== 'object') return
    for (const [name, section] of Object.entries(sections)) {
      walkFields(section?.fields, `${prefix}${name}.`)
      walkSections(section?.sections, `${prefix}${name}.`)
    }
  }
  walkFields(schema?.fields, '')
  walkSections(schema?.sections, '')
  return found
}

/**
 * Collect every distinct schema ref used by a foundation's section bindings.
 * Reads `data: { key: '<ref>' }` (short) and `data: { key: { schema: '<ref>' } }`
 * (full). Non-string / schemaless entries are ignored.
 *
 * ⛔ **The foundation's own `data:` counts too, and did not until 2026-09-16.**
 * `main.js` may declare `data:` and those keys reach EVERY section
 * (`declaredKeys`, `@uniweb/core/data-keys`) — but only components were scanned
 * here, so a ref at that tier was neither resolved into `dataSchemas` nor
 * rejected when dangling, while the key was still delivered at runtime. The
 * symptom would have been no schema for the editor, with no build error. It bit
 * nobody only because every foundation-tier declaration in the templates is
 * ref-less.
 *
 * @param {Object} components - Map of componentName → full meta (with `data`)
 * @param {Object|false|null} [foundationData] - the foundation's `main.js` `data:`
 * @returns {Set<string>}
 */
export function collectSchemaRefs(components, foundationData = null) {
  const refs = new Set()
  const readData = (data) => {
    if (!data || typeof data !== 'object' || data === false) return
    for (const binding of Object.values(data)) {
      // A ref, short or long (`{ schema, single, whole }`) — the flags change nothing about which
      // schema the key is typed by.
      const { ref } = dataRefOf(binding)
      if (ref) refs.add(ref)
    }
  }
  for (const meta of Object.values(components || {})) readData(meta?.data)
  readData(foundationData)
  return refs
}

/**
 * Resolve one ref to its validated, normalized schema object.
 *
 * @param {string} ref
 * @param {{ srcDir: string }} ctx - Foundation source root
 * @returns {Promise<Object>} normalized schema
 */
export async function resolveSchemaRef(ref, { srcDir, aliases }) {
  const { scope, name } = parseSchemaRef(ref)

  if (scope === '') {
    const file = findSelfSchemaFile(srcDir, name)
    if (!file) {
      const tried = SCHEMA_EXTENSIONS.map((e) => `schemas/${name}${e}`).join(', ')
      throw Object.assign(
        new Error(`Data schema '${ref}' not found. Expected one of: ${tried} under the foundation root.`),
        { code: SCHEMA_NOT_FOUND }
      )
    }
    return normalizeNamedSchema(await loadSchemaFile(file), ref)
  }

  // ⭐ THE SYSTEM MODELS A SITE'S RECORDS MAY NAME — `@uniweb/link` — resolve from the build's own
  // copy (`@uniweb/schemas/system`), whatever the foundation holds: a site with no backend builds,
  // validates and renders a link record with it. A backend-held one — `@uniweb/catalog` — has no
  // copy here (`./backend-models.js`): `buildDataSchemaMap` passes over it, so asking for its
  // definition is a mistake that says so. Every other `@uniweb/` name is platform plumbing, never a
  // data-schema source. (The whole scope was refused until 2026-09-28.)
  if (scope === RESERVED_SYSTEM_SCOPE) {
    const system = SYSTEM_RECORD_SCHEMAS[name]
    if (system) return normalizeNamedSchema(system, ref)
    if (isBackendModel(ref)) {
      throw new Error(
        `'${ref}' is a site backend's own Model: only the backend defines it, and a site's records are never ` +
          `of it. A site reads it with a query or a data key.`
      )
    }
    const allowed = Object.keys(SYSTEM_RECORD_SCHEMAS).map((n) => `'@${scope}/${n}'`).join(', ')
    const read = BACKEND_MODELS.map((m) => `'${m}'`).join(', ')
    throw new Error(
      `'@${scope}' is the reserved platform system namespace: the only data schemas a site's records ` +
        `may name in it are ${allowed}, and a query or a data key may also read ${read}, which a site ` +
        `backend holds. Use '@std/${name}' for the shared standard schemas.`
    )
  }

  // Alias routing (schemas.config.js), most-specific first — no package, no
  // install, no node_modules; '@/' (self) and the reserved '@uniweb' scope are
  // handled above and are never aliasable.
  //
  // A per-schema alias ('@org/name' → a FILE) overrides one schema to an exact
  // file. It's the explicit way to keep a shared scope routed to a catalog while
  // swapping in one local definition — no symlink, no forked scope. It wins over
  // the scope directory (checked next), which wins over the package (below).
  const aliasedFile = aliases?.[`@${scope}/${name}`]
  if (aliasedFile) {
    const file = resolveAliasedSchemaFile(aliasedFile)
    if (!file) {
      throw new Error(
        `Data schema '${ref}' is aliased to '${aliasedFile}' (via schemas.config.js), but no schema file ` +
          `exists there. Point it at a ${SCHEMA_EXTENSIONS.join(' / ')} file.`
      )
    }
    return normalizeNamedSchema(await loadSchemaFile(file), ref)
  }

  // A scope alias ('@org' → a DIR) resolves 'name' to a bare schema FILE in that
  // directory. This lets a foundation point '@agency' at a shared schema folder
  // anywhere on disk.
  const aliasDir = aliases?.[`@${scope}`]
  if (aliasDir) {
    const file = findSchemaFileInDir(aliasDir, name)
    if (!file) {
      const tried = SCHEMA_EXTENSIONS.map((e) => `${name}${e}`).join(', ')
      let msg =
        `Data schema '${ref}' not found in the directory '@${scope}' is aliased to ('${aliasDir}' ` +
        `via schemas.config.js). Expected one of: ${tried}.`
      // The confusing case: the '@org/schemas' package is ALSO installed. A routed
      // scope never falls back to it (fail-loud beats silently loading a different
      // definition), so say so rather than leave the developer wondering.
      if (isScopePackageInstalled(scope, srcDir)) {
        msg +=
          ` Note: '${packageForScope(scope)}' is installed, but a routed scope takes precedence over the ` +
          `package and does not fall back to it. Override this one schema with a '@${scope}/${name}' file alias, ` +
          `or add '${name}' to the routed directory.`
      }
      throw new Error(msg)
    }
    return normalizeNamedSchema(await loadSchemaFile(file), ref)
  }

  // ⭐ A type another package of this workspace, or a library this foundation bundles, defines: a
  // foundation whose name gives the scope, or a schemas package of it, read with nothing configured
  // (`workspaceTypeFiles`). After the routes `schemas.config.js` gives, which are explicit, and
  // before an installed package, since a workspace or a library is the copy being worked on. Two
  // packages defining it are refused, naming both: there is one definition of a type.
  const inWorkspace = await workspaceTypeFiles(`@${scope}/${name}`, srcDir)
  if (inWorkspace.length > 1) {
    throw new Error(
      `Data schema '${ref}' is defined by ${inWorkspace.length} packages this foundation reads: ` +
        `${inWorkspace.join(', ')}. A type has one definition: keep one file, and name the type in ` +
        `full in the others (\`uniweb doctor\` lists the types the workspace's packages define twice).`
    )
  }
  if (inWorkspace.length === 1) return normalizeNamedSchema(await loadSchemaFile(inWorkspace[0]), ref)

  // Every other scope is an org namespace, and an installed package of that org's defines `name`: in
  // its `schemas/`, or for '@org/schemas' in what its entry exports (the standards, '@std' and
  // '@academic', ship in '@uniweb/schemas'). Resolved from the foundation's node_modules, so each
  // foundation can pin its own version, and a shared package needs no backend.
  const pkg = packageForScope(scope)
  const standard = standardSet(scope)
  if (!standard) {
    const installed = await installedTypeFiles(`@${scope}/${name}`, srcDir)
    if (installed.length > 1) {
      throw new Error(
        `Data schema '${ref}' is defined by ${installed.length} packages installed for this foundation: ` +
          `${installed.join(', ')}. A type has one definition: say which file is this one's with ` +
          `schemas.config.js ('@${scope}/${name}': '<its file>').`
      )
    }
    if (installed.length === 1) return normalizeNamedSchema(await loadSchemaFile(installed[0]), ref)
    if (!isScopePackageInstalled(scope, srcDir)) {
      throw Object.assign(
        new Error(
          `Data schema '${ref}' is defined nowhere this foundation can read: no package of its workspace, ` +
            `no library it bundles and no package it depends on, of the scope '@${scope}', defines ` +
            `'${name}'${foundAt(srcDir, pkg) ? '' : `, and '${pkg}' is not installed`}. Keep it in the ` +
            `schemas/ of a library the foundation depends on, whose package.json gives ` +
            `"uniweb": { "scope": "@${scope}" }; name the foundation that defines it ` +
            `'@${scope}/<name>' in its main.js; route the type with schemas.config.js ` +
            `('@${scope}/${name}': '<its file>'); or add '${pkg}' to the foundation's devDependencies.`
        ),
        { code: SCHEMA_NOT_FOUND }
      )
    }
  }
  const schema = await resolveScopedSchema(pkg, name, srcDir, standard)
  if (!schema) {
    throw new Error(`Unknown data schema '${ref}': '${pkg}' exports no schema named '${name}'.`)
  }
  return normalizeNamedSchema(schema, ref)
}

/**
 * Resolve every ref to its normalized schema, keyed by ref verbatim, CLOSED
 * under references: a schema's nested `ref`/`options` targets are resolved too
 * (transitively, cycle-guarded), so the published map carries the whole graph.
 * An unresolvable target throws — naming it (publish guarantee: references
 * always resolve).
 *
 * @param {Iterable<string>} refs
 * @param {{ srcDir: string }} ctx
 * @returns {Promise<Object>} `{ [ref]: normalizedSchema }`
 */
export async function buildDataSchemaMap(refs, { srcDir }) {
  // Load the foundation's optional schemas.config.js once; every ref (and every
  // transitively-discovered ref) resolves against the same alias map. This is
  // the single entry schema discovery and `uniweb validate` go through, so the
  // editor's schema.json and the check of a site's data resolve refs identically.
  const aliases = await loadSchemaAliases(srcDir)
  const map = {}
  const queue = Array.from(refs)
  while (queue.length > 0) {
    const ref = queue.shift()
    // A backend-held system Model (`@uniweb/catalog`) is a ref with no definition here: a data key or
    // a query reads it, and the backend's definition is the only one (`./backend-models.js`).
    if (map[ref] || isBackendModel(ref)) continue
    map[ref] = await resolveSchemaRef(ref, { srcDir, aliases })
    for (const target of collectNestedRefs(map[ref])) {
      if (!map[target]) queue.push(target)
    }
  }
  // A picklist names a section of the Model holding its choices — refused here, at the author's
  // screen, when it names none (`optionsSectionPath`), rather than when the schema is registered.
  // So does a translation whose path names no label of its schema (`assertI18nPaths`).
  assertOptionsTargets(map)
  assertI18nPaths(map)
  return map
}

/**
 * Collect every data schema a STANDALONE schemas package defines, normalized and
 * keyed by self-ref (`@/<name>`) — the input to a foundation-less registry
 * publish (buildSchemaOnlyPackage). A package registers the schemas a foundation's
 * build reads from it, so they are found where the build finds them:
 *
 *   1. A `schemas/` directory of `*.{js,json,yml,yaml}` files — one schema per
 *      file, named by basename. A foundation's build reads a local package's types
 *      from it: a package of its workspace, or a library it bundles
 *      (`foundation/shared-types.js`).
 *   2. Otherwise, module exports — the package entry exports `getSchemaNames()` +
 *      `getSchema()` (or a `schemas` map / a default map): the `@org/schemas`
 *      package contract a foundation consumes from an installed package
 *      (`resolveScopedSchema` below), e.g. `@uniweb/schemas` → the standards.
 *
 * ⭐ THE DIRECTORY FIRST. A library holds code and types, and its entry is its code:
 * React components, which Node does not load. ⛔ Until 2026-11-10 the entry was
 * imported first, so `uniweb register` in a library whose `index.js` exports a
 * component stopped with "Unknown file extension .jsx" — and a package holding both
 * registered its exports, which no local build had read.
 *
 * Names only, no uuids; normalization only (no lowering to any storage model).
 * Each schema is validated, so a malformed one throws a clear error before publish.
 *
 * ⭐ `@uniweb/schemas` HOLDS A SET FOR EACH STANDARD SCOPE, so which of its schemas are registered is
 * the scope's to say: under `@academic`, the academic ones alone.
 *
 * @param {string} packageDir - the schemas package root.
 * @param {{ scope?: string|null }} [options] - the bare scope they are registered under (`academic`).
 * @returns {Promise<Record<string, object>>} `{ '@/<name>': normalizedSchema }`
 */
export async function collectStandaloneSchemas(packageDir, { scope = null } = {}) {
  const dir = join(packageDir, 'schemas')
  if (schemaFilesIn(dir).length > 0) return collectSchemasFromDir(dir)
  return collectSchemasFromExports(packageDir, scope)
}

// Source 2: a package whose entry exports schemas. Mirrors how a foundation
// consumes an `@org/schemas` package (getSchema / schemas / default), plus
// `getSchemaNames()` for enumeration. Returns `{}` when the package exports none.
async function collectSchemasFromExports(packageDir, scope) {
  const pkgPath = join(packageDir, 'package.json')
  if (!existsSync(pkgPath)) return {}
  let pkg
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  } catch {
    return {}
  }
  const set = pkg.name === STANDARD_PACKAGE ? standardSet(scope) : null
  const entry = resolvePackageEntryFile(packageDir, pkg, set ? `.${set.entry.slice(STANDARD_PACKAGE.length)}` : '.')
  if (!entry || !existsSync(entry)) return {}

  let mod
  try {
    mod = await import(pathToFileURL(entry).href)
  } catch (err) {
    throw new Error(`Could not load the schemas package entry (${entry}): ${err.message}`)
  }
  const names =
    typeof mod.getSchemaNames === 'function'
      ? mod.getSchemaNames()
      : Object.keys(mod.schemas ?? mod.default ?? {})
  const get = (name) =>
    typeof mod.getSchema === 'function' ? mod.getSchema(name) : (mod.schemas?.[name] ?? mod.default?.[name])

  const out = {}
  for (const name of names) {
    const schema = get(name)
    if (!schema || typeof schema !== 'object') continue
    out[`@/${name}`] = normalizeNamedSchema(schema, `@/${name}`)
  }
  return out
}

// Source 1: a `schemas/` directory of schema files, one schema per file
// (named by basename). Returns `{}` when the directory is absent.
async function collectSchemasFromDir(dir) {
  const out = {}
  for (const { file, name } of schemaFilesIn(dir)) {
    out[`@/${name}`] = normalizeNamedSchema(await loadSchemaFile(join(dir, file)), `@/${name}`)
  }
  return out
}

// The schema files directly in a folder, one schema per file, named by basename.
// ⭐ A leading `_` leaves a file out — a draft — as it does for a record.
function schemaFilesIn(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .sort()
    .filter((file) => SCHEMA_EXTENSIONS.includes(extname(file)) && !file.startsWith('_'))
    .map((file) => ({ file, name: basename(file, extname(file)) }))
}

/**
 * The data schemas a foundation DEFINES: one `@/<name>` per file in its `schemas/`
 * folder, a file named with a leading `_` left out.
 *
 * ⭐ THE FOLDER IS THE DECLARATION [Diego, 2026-09-24] — the same rule as for a
 * record: placing the file there is what makes it one. Until then a foundation's
 * data schemas were only the ones a section binding reached, so a type only the app
 * uses — a lesson, a quiz, a learner's progress, which no section renders — was
 * never in `schema.json` and never registered.
 *
 * @param {string} srcDir - the foundation's source root
 * @returns {string[]}
 */
export function ownSchemaRefs(srcDir) {
  return ownSchemaFiles(srcDir).map(({ name }) => `@/${name}`)
}

/**
 * The files `ownSchemaRefs` reads its names from: each schema a foundation defines, by name, with the
 * file that defines it.
 *
 * @param {string} srcDir - the foundation's source root (a schemas package's own folder)
 * @returns {{ name: string, file: string }[]}
 */
export function ownSchemaFiles(srcDir) {
  const dir = join(srcDir, 'schemas')
  return schemaFilesIn(dir).map(({ name, file }) => ({ name, file: join(dir, file) }))
}

// Resolve a package's module entry FILE (absolute) from its package.json —
// `exports['.']` (string or a conditional import/default/node), else `main`, else
// `index.js`. Loads a schemas package's own exports without self-resolution. Another
// `subpath` is what `exports` gives for it, or null.
function resolvePackageEntryFile(packageDir, pkg, subpath = '.') {
  if (subpath !== '.') return typeof pkg.exports?.[subpath] === 'string' ? join(packageDir, pkg.exports[subpath]) : null
  let entry = typeof pkg.main === 'string' ? pkg.main : null
  const exp = pkg.exports
  if (exp) {
    const dot = typeof exp === 'string' ? exp : (exp['.'] ?? exp['./index'])
    const e = typeof dot === 'string' ? dot : (dot?.import ?? dot?.default ?? dot?.node)
    if (typeof e === 'string') entry = e
  }
  return join(packageDir, entry || 'index.js')
}

// --- internals --------------------------------------------------------------

function findSelfSchemaFile(srcDir, name) {
  return findSchemaFileInDir(join(srcDir, 'schemas'), name)
}

// Find a schema file named `name` (any supported extension) directly inside a
// directory. Used for both '@/' self-schemas (in <srcDir>/schemas) and aliased
// scopes (in the directory schemas.config.js maps the scope to).
function findSchemaFileInDir(dir, name) {
  for (const ext of SCHEMA_EXTENSIONS) {
    const candidate = join(dir, name + ext)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Load a foundation's optional `schemas.config.js` and return a map of
 * `'@key' → absolute path`. The file default-exports a plain object; each key is
 * either a SCOPE (routing the whole scope to a directory of schema files) or a
 * single SCHEMA (`@scope/name`, overriding that one schema to an exact file):
 *
 *   // <foundation>/schemas.config.js
 *   export default {
 *     '@agency':        '../shared/agency-schemas',   // scope → directory
 *     '@agency/person': './schemas/agency-person.yml', // one schema → a file
 *     '@brand':         process.env.BRAND_SCHEMAS,     // machine-specific, via env
 *   }
 *
 * It's plain JS (consistent with main.js / vite.config.js), so paths compute
 * natively — relative, absolute, env-based, or homedir — with no expansion DSL.
 * Relative paths resolve against the foundation source dir. A key whose value is
 * null/undefined (e.g. an unset env var) is skipped — that scope/schema falls
 * back to the next source (scope directory, then the '@org/schemas' package).
 * Returns `{}` when the file is absent.
 *
 * @param {string} srcDir - Foundation source root (where main.js lives).
 * @returns {Promise<Record<string, string>>}
 */
/**
 * Whether the foundation's `schemas.config.js` routes `ref`: the type to a file, or its scope to a
 * folder. A routed type is read from where the route says, ahead of the workspace, a library or a
 * package (`resolveSchemaRef`), so whatever asks which package defines a type asks this first.
 *
 * @param {string} ref - `@scope/name`
 * @param {string} srcDir - the foundation's source folder, which holds `schemas.config.js`
 * @returns {Promise<boolean>}
 */
export async function routedSchema(ref, srcDir) {
  const m = /^@([^/]+)\/(.+)$/.exec(ref || '')
  if (!m) return false
  const aliases = await loadSchemaAliases(srcDir)
  return !!(aliases[ref] || aliases[`@${m[1]}`])
}

export async function loadSchemaAliases(srcDir) {
  const file = join(srcDir, 'schemas.config.js')
  if (!existsSync(file)) return {}

  let raw
  try {
    const mod = await importAsWritten(file)
    raw = mod.default
  } catch (err) {
    throw new Error(`Failed to load schemas.config.js: ${err.message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`schemas.config.js must default-export a map of '@scope' (or '@scope/name') → path.`)
  }

  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value == null) continue // unset (e.g. missing env var) → not aliased
    if (typeof value !== 'string') {
      throw new Error(`schemas.config.js: alias '${key}' must be a path string, got ${typeof value}.`)
    }
    validateAliasKey(key)
    out[key] = isAbsolute(value) ? value : resolve(srcDir, value)
  }
  return out
}

// A schemas.config.js key is either a scope ('@agency' → a directory of schema
// files) or a single schema ('@agency/person' → one file). Reject '@/' (self —
// put the file in the foundation's schemas/), the reserved '@uniweb' scope, and
// anything malformed. The message keeps the "must be a scope like '@agency'"
// phrasing so the guidance reads the same for the common no-'@' slip.
function validateAliasKey(key) {
  if (typeof key !== 'string' || key[0] !== '@') {
    throw new Error(
      `schemas.config.js: alias key '${key}' must be a scope like '@agency' (or a single schema like '@agency/person').`
    )
  }
  const slash = key.indexOf('/')
  const scope = slash === -1 ? key.slice(1) : key.slice(1, slash)
  const name = slash === -1 ? '' : key.slice(slash + 1)
  if (!scope) {
    throw new Error(`schemas.config.js: alias key '${key}' must be a scope like '@agency' (not '@/…' — that's the foundation's own schemas/).`)
  }
  if (scope === RESERVED_SYSTEM_SCOPE) {
    throw new Error(`schemas.config.js: '@${scope}' is reserved and cannot be aliased. Use '@std' for the standard schemas.`)
  }
  if (slash !== -1 && (!name || name.includes('/'))) {
    throw new Error(`schemas.config.js: alias key '${key}' must be '@scope' or '@scope/name' (a single schema name).`)
  }
}

// Resolve a per-schema alias VALUE (already an absolute path) to a loadable
// schema file: the exact path if it names a file, else the path + each known
// extension (so a '@acme/person' → '.../person' value finds 'person.yml'). A
// directory is not a file — returns null so the caller errors clearly.
function resolveAliasedSchemaFile(absPath) {
  if (existsSync(absPath) && !statSync(absPath).isDirectory()) return absPath
  for (const ext of SCHEMA_EXTENSIONS) {
    if (existsSync(absPath + ext)) return absPath + ext
  }
  return null
}

// Is the scope's '@org/schemas' package resolvable from the foundation? Used only
// to enrich a routed-scope "not found" error — never throws, never loads.
function isScopePackageInstalled(scope, srcDir) {
  try {
    createRequire(join(srcDir, 'package.json')).resolve(packageForScope(scope))
    return true
  } catch {
    return false
  }
}

async function loadSchemaFile(filePath) {
  if (filePath.endsWith('.js')) return (await importAsWritten(filePath)).default
  const text = await readFile(filePath, 'utf8')
  if (filePath.endsWith('.json')) return JSON.parse(text)
  return yaml.load(text, YAML_OPTIONS) // .yml / .yaml
}

/**
 * Load a scope's schema package and pull the named schema.
 *
 * The FOUNDATION's context is the primary resolution and stays that way: it is
 * what lets each foundation pin its own version of a shared schema package. An
 * `@org/schemas` is genuinely third-party — we cannot know it exists — so a
 * foundation that references one must declare it.
 *
 * ⭐ THE STANDARD SETS ARE THE ONE EXCEPTION, BECAUSE THEY ARE OURS. `@std` and
 * `@academic` ship in `@uniweb/schemas`, a framework package `@uniweb/build`
 * already depends on and imports directly (the `@uniweb/schemas/format` import at
 * the top of this file). Requiring a foundation author to install a package the
 * tool doing the resolution is already carrying is a requirement with nothing
 * behind it, so when the foundation has no copy we fall back to ours — or when its
 * copy is older than the set it names, which that copy has no entry for.
 *
 * ⚠️ A FALLBACK, NOT A REDIRECT. A foundation that declares `@uniweb/schemas`
 * in its package.json still gets its own — pinning and vendoring keep working —
 * and `@org` behaviour does not change at all.
 *
 * ⛔ DECLARED, NOT MERELY RESOLVABLE. Node's lookup walks past the project into
 * any enclosing directory's node_modules, so a foundation that declares nothing
 * could read a copy it never chose (a framework checkout linked at the root of
 * a larger workspace, say), while the rules that read the definitions,
 * `@uniweb/schemas/format` above, are the build's own copy. A definition from
 * one version then meets the rules of another: a standard schema a newer copy
 * holds is refused, and an unreleased one is built as if it were published.
 *
 * ⛔ AND IT THROWS RATHER THAN DEGRADING. Neighbouring code soft-skips a schema
 * it cannot resolve (a collection falls back to delivery-only), which is right
 * for "the author never asked for one" and wrong here: a `@std/` ref IS the
 * asking. Answering it with silence would turn a missing package into a schema
 * that merely appears not to exist.
 */
async function resolveScopedSchema(pkg, name, srcDir, standard) {
  if (standard && !declaresPackage(srcDir, STANDARD_PACKAGE)) return readNamedSchema(standard.own, name)
  const req = createRequire(join(srcDir, 'package.json'))
  let entry
  try {
    entry = req.resolve(pkg)
  } catch {
    if (standard) return readNamedSchema(standard.own, name)
    throw new Error(
      `'${pkg}' is not installed in this foundation, but a schema ref needs it. ` +
        `Add '${pkg}' to the foundation's devDependencies to resolve those refs ` +
        `(it is needed to BUILD the foundation; nothing it provides reaches the bundle).`
    )
  }
  return readNamedSchema(await import(pathToFileURL(entry).href), name)
}

/** Whether the foundation's package.json names `pkg` in any of its dependency lists. */
function declaresPackage(srcDir, pkg) {
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(srcDir, 'package.json'), 'utf8'))
  } catch {
    return false
  }
  return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some(
    (list) => manifest?.[list]?.[pkg] != null
  )
}

/** Pull one named schema out of a loaded schemas package. */
function readNamedSchema(mod, name) {
  if (typeof mod.getSchema === 'function') return mod.getSchema(name)
  return mod.schemas?.[name] ?? mod.default?.[name]
}

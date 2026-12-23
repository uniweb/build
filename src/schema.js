/**
 * Schema Discovery and Loading Utilities
 *
 * Discovers section type meta files and loads them for schema.json generation.
 * Schema data is for editor-time only, not runtime.
 *
 * Discovery rules, in sections/ alone:
 * - root: bare files and folders are addressable by default (implicit empty meta)
 * - nested, at any depth: meta.js required for addressability
 */

import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { isFontVar } from '@uniweb/theming'
import { join, dirname, extname, basename, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { jsxInJsMessage } from './jsx-extension.js'
import { areaNames, describeChildren, describePlacement, describeVisuals, lowerChildren } from '@uniweb/schemas/component'
import { describeContent, lowerData } from '@uniweb/schemas/content'
import { normalizeData, normalizePlaceholders, schemaDeclarationOf } from '@uniweb/schemas/foundation'
import { rootListSection } from '@uniweb/schemas/conform'
import { SECTION_PARAMS, SECTION_KEYS, stickyDeclaration, underHeaderDeclaration, heightDeclaration, whenChangedDeclaration } from '@uniweb/schemas/section'
import { collectSchemaRefs, buildDataSchemaMap, ownSchemaRefs } from './resolve-data-schema.js'
import { buildMappingMap } from './foundation/mappings.js'
import {
  composeRequires,
  composeSupports,
  deriveRecordsSupport,
  unnameableIn,
} from './foundation/derive-supports.js'
import { RENAMED_SERVICES } from './uwx/services-request.js'
import { resolveDefaultLayout } from './foundation/default-layout.js'
import { foundationNameOf, splitFoundationName } from './foundation-name.js'
import { resolveFoundationSrcDir } from './utils/foundation-source-root.js'
import { SECTIONS_PATH } from './foundation/sections-folder.js'

// Component meta file name
const META_FILE_NAME = 'meta.js'

// Foundation authored-declarations file name.
const FOUNDATION_FILE_NAMES = ['main.js']

// Extensions recognized as component entry files
const COMPONENT_EXTENSIONS = new Set(['.jsx', '.tsx', '.js', '.ts'])

// The layouts path where layout components are discovered
export const LAYOUTS_PATH = 'layouts'

/**
 * Which form a foundation schema's entries hold — `_self.schemaFormat`.
 *
 *   (absent)  1 — each entry is its `meta.js`, copied as written
 *   2         `content:` and `children:` lowered (2026-09-29): `content` is the canonical
 *             list `describeContent` returns, concept blocks included, and `children` the
 *             object form `lowerChildren` returns; `data:` keys are the keys a component
 *             reads (`lowerData`). `visuals` and the `content:` element `data` are refused.
 *
 * ⭐ A registered version never changes, so a reader holding one learns its form here,
 * before the form ever changes again — never by sniffing a key's shape.
 */
export const SCHEMA_FORMAT = 2

/**
 * Load a meta.js file via dynamic import — as it is on disk now.
 *
 * ⛔ Node caches an ES module by its URL for the life of the process, so a dev server
 * that regenerates the foundation entry after a `meta.js` edit re-imported the file it
 * had started with, and the entry kept the old meta. The entry inlines that meta, and a
 * section receives only the `data:` keys it declares (2026-09-14), so a key added in dev
 * reached no component until the server restarted. Measured in a dev server before this
 * fix. The URL now carries the file's content hash: an unchanged file is the cached
 * module, an edited one is read again. A module the meta.js itself imports is still
 * cached until restart, with one exception below.
 *
 * ⭐ A `meta.js` that only passes another on (`export { default } from 'ui/sections/Banner/meta.js'`,
 * what a foundation keeps for a type a library holds, libraries.md § *Section types*) is read as
 * the file it names, by that file's content. Imported through the pass-on, the library's file was
 * the module cached at the first read, so an edit to a shared type's `meta.js` reached no foundation
 * entry until the dev server restarted (measured 2026-11-29: the entry regenerated and kept the old
 * default). A pass-on whose target doesn't resolve from the file is imported as written.
 */
async function loadMetaFile(filePath) {
  const source = await readFile(filePath, 'utf8')
  const target = passedOn(filePath, source)
  if (target) return loadMetaFile(target)
  const version = createHash('sha1').update(source).digest('hex').slice(0, 16)
  const module = await import(`${pathToFileURL(filePath).href}?content=${version}`)
  return module.default
}

// A file that is nothing but `export { default } from '<specifier>'`, comments and a semicolon aside.
const PASS_ON = /^export\s*\{\s*default\s*\}\s*from\s*(['"])([^'"]+)\1\s*;?$/

/**
 * The file a pass-on `meta.js` names, resolved from it as Node resolves the import, or null when the
 * file is not one, or what it names doesn't resolve.
 *
 * @param {string} filePath
 * @param {string} source - the file's text
 * @returns {string|null}
 */
function passedOn(filePath, source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').trim()
  const m = PASS_ON.exec(code)
  if (!m) return null
  const specifier = m[2]
  try {
    const target = specifier.startsWith('.') ? resolve(dirname(filePath), specifier) : createRequire(filePath).resolve(specifier)
    return target !== filePath && existsSync(target) ? target : null
  } catch {
    return null
  }
}

/**
 * Find and load meta file for a component directory
 * Returns null if no meta file found
 *
 * ⭐ A `meta.js` that does not load STOPS THE BUILD, naming the file and the error [Diego,
 * 2026-11-11: "It's okay for the foundation build to fail if it has problems in any `meta.js` or
 * elsewhere."]. ⛔ Until then it warned and went on as if the file were not there: a type at the
 * root of `sections/` lost everything its `meta.js` declares, its name, params, presets, labels and
 * data keys (so it was given no records), and a nested one vanished, under a green build.
 */
export async function loadComponentMeta(componentDir) {
  const filePath = join(componentDir, META_FILE_NAME)
  if (!existsSync(filePath)) {
    return null
  }
  try {
    const meta = await loadMetaFile(filePath)
    return { meta, fileName: META_FILE_NAME, filePath }
  } catch (error) {
    throw new Error(`[uniweb] ${filePath} could not be loaded: ${error.message}`, { cause: error })
  }
}

/**
 * `package.json`'s `uniweb.engine` — the oldest Application Engine release a foundation's code
 * works with, as MAJOR.MINOR (or MAJOR.MINOR.PATCH), a string. `register` sends it as
 * `info.engine` (`uwx/registry-package.js::buildInfo`), and a backend refuses the registration of
 * a floor it doesn't serve: another major, or an older release.
 *
 * ⭐ The CLI raises it, and a developer seldom writes it: each time `uniweb dev` registers the
 * foundation on the engine on their machine, it raises the floor to that engine's release, never
 * lowering it, so the floor says what the code was tested against [Diego, 2026-11-30: "ok, go
 * with engine and tell backend"].
 *
 * Absent is no floor. ⛔ A value that isn't such a string stops the build, naming what to write:
 * a backend refuses it (`400`), and a floor dropped quietly would say the code runs anywhere.
 *
 * @param {*} value - the raw `uniweb.engine`, if any
 * @param {string} packagePath - for the message
 * @returns {{engine?: string}}
 */
function engineFloor(value, packagePath) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'string' || !/^\d+\.\d+(\.\d+)?$/.test(value)) {
    throw new Error(
      `[uniweb] ${packagePath}: \`uniweb.engine\` is ${JSON.stringify(value)}; it is the oldest engine release ` +
        'the foundation works with, as a string such as "1.6". `uniweb dev` writes it; remove it, or write it so.'
    )
  }
  return { engine: value }
}

/**
 * Normalize `package.json`'s `uniweb.supports` — the host services this
 * foundation is BUILT AGAINST.
 *
 * A foundation states what it is prepared to honour; a host states what it
 * offers (`config.services.<name>`, read by `@uniweb/core/services`). The two
 * declarations point in opposite directions across the same seam, which is why
 * this one is spelled `supports` and never `services`.
 *
 * ## ⭐ THREE STATES, AND COLLAPSING THE FIRST TWO IS THE WHOLE POINT
 *
 *   absent        UNKNOWN — an older CLI, or a developer who never met this key
 *   `[]`          an explicit NONE
 *   `['search']`  these, and only these
 *
 * Same lift as `info.runtime` (`uwx/registry-package.js::buildInfo`), whose
 * comment states the rule this follows: *"a consumer must read the omission as
 * UNKNOWN rather than unconstrained, since a floor nobody stated cannot be shown
 * to be satisfied."* An unstated support set is not a refusal, and a reader that
 * treats it as one blocks every foundation built before this existed.
 *
 * ⛔ **So this returns `{}` for absent and `{ supports: [] }` for empty**, and
 * they must not be flattened downstream. A default of any kind here — assuming
 * search is present because most foundations have one — would claim a service on
 * behalf of the developer who never heard of the feature, which is the same
 * person as the developer who forgot to declare it. That trades a loud failure
 * (a capability reported unknown) for a silent one (an operator paying for
 * something their site will not render).
 *
 * ⚖️ Whether an unknown service is still worth offering is a POLICY question
 * about that service, and policy on this seam is not the framework's: this
 * package is public, and it encodes no tiers, no plan names and no entitlement
 * (`core/src/services.js`). We report faithfully, including reporting that we do
 * not know.
 *
 * Sorted and de-duplicated so a re-export of one foundation version is
 * byte-identical — the same reason `buildRefs` sorts.
 *
 * ⭐ `uniweb.requires` — the services the foundation cannot work without — takes the
 * same grammar through the same function (`key`), so the two lists can never be
 * spelled differently. What it becomes on the wire is `composeRequires`' to say.
 *
 * @param {*} value - the raw `uniweb.supports` (or `uniweb.requires`) value, if any
 * @param {string} packagePath - for the warning message
 * @param {'supports'|'requires'} [key]
 * @returns {{supports?: string[]}} `{}` when undeclared, keyed by `key`
 */
function normalizeSupports(value, packagePath, key = 'supports') {
  if (value === undefined || value === null) return {}

  if (!Array.isArray(value)) {
    console.warn(
      `Warning: ${packagePath} declares \`uniweb.${key}\` as ${typeof value}; expected an array of service names. Ignoring it.\n` +
        (key === 'supports'
          ? `  An ignored declaration reads downstream as UNKNOWN, not as "supports nothing".`
          : `  An ignored declaration requires nothing.`),
    )
    return {}
  }

  const names = []
  const dropped = []
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim()) names.push(entry.trim())
    else dropped.push(entry)
  }
  if (dropped.length > 0) {
    console.warn(
      `Warning: ${packagePath} has ${dropped.length} non-name entr${dropped.length === 1 ? 'y' : 'ies'} in \`uniweb.${key}\`. Ignoring ${dropped.length === 1 ? 'it' : 'them'}.`,
    )
  }

  return { [key]: [...new Set(names)].sort() }
}

/**
 * Load package.json from a foundation's root.
 * Extracts identity fields: name, version, description.
 *
 * The foundation's `package.json` lives at the *foundation root*, not at
 * the source root. For the legacy nested layout (`main: "./src/_entry.generated.js"`),
 * foundation root is `dirname(srcDir)`. For the flat layout
 * (`main: "./_entry.generated.js"`), `srcDir` IS the foundation root —
 * so we check srcDir first, then fall back to its parent.
 *
 * @param {string} srcDir - Foundation source directory
 * @returns {Object} Identity fields from package.json
 */
export async function loadPackageJson(srcDir) {
  const candidates = [
    join(srcDir, 'package.json'),          // flat layout: srcDir IS the foundation root
    join(dirname(srcDir), 'package.json'), // legacy nested layout
  ]
  const packagePath = candidates.find(p => existsSync(p))

  if (!packagePath) {
    return {}
  }

  try {
    const content = await readFile(packagePath, 'utf-8')
    const pkg = JSON.parse(content)

    // Extract only identity fields for schema. `name` here is the package's — the
    // FALLBACK for the foundation's name, which `main.js` supplies first
    // (`foundation-name.js`, applied in `buildSchema`).
    //
    // ⛔ `uniweb.id` is no longer read (retired 2026-09-21): it was a registry-name
    // override, and the name lives in `main.js` now. Said here rather than refused —
    // a build does not register, and `uniweb register` refuses it by name.
    if (pkg.uniweb?.id !== undefined) {
      console.warn(
        `[uniweb] ${packagePath}: \`uniweb.id\` is no longer read — a foundation's name is ` +
          `\`name\` in main.js's default export (name: '${pkg.uniweb.id}').`
      )
    }
    // ⛔ `uniweb.scope` likewise (retired 2026-09-22) — the scope is part of the name.
    // The build never read it; `uniweb register` refuses it, naming the line to write.
    if (pkg.uniweb?.scope !== undefined) {
      console.warn(
        `[uniweb] ${packagePath}: \`uniweb.scope\` is no longer read — a foundation's scope is ` +
          `part of its name in main.js's default export (name: '@<org>/<name>').`
      )
    }
    return {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      // `uniweb.supports` joins them because it is the same KIND of fact: static,
      // publish-time, read by whoever resolves a whole site, never executed here.
      // Spread rather than assigned so an absent declaration stays ABSENT — see
      // normalizeSupports for why that is load-bearing.
      ...normalizeSupports(pkg.uniweb?.supports, packagePath),
      // `uniweb.requires`, the same grammar: the services it cannot work without.
      ...normalizeSupports(pkg.uniweb?.requires, packagePath, 'requires'),
      // `uniweb.engine`, the oldest Application Engine its code works with (`engineFloor`).
      ...engineFloor(pkg.uniweb?.engine, packagePath),
    }
  } catch (error) {
    // A package.json that is there and cannot be read stops the build, as a `meta.js` does
    // (`loadComponentMeta`): it holds the foundation's identity, and an empty one is a quiet lie.
    throw new Error(`[uniweb] ${packagePath} could not be read: ${error.message}`, { cause: error })
  }
}

/**
 * A local foundation's name, read from its source by the one rule
 * (`foundation-name.js`) — for `uniweb register` and for `push` / `publish` looking
 * the foundation up, which need it before a build, or without one.
 *
 * ⛔ Refuses `package.json::uniweb.id` (retired 2026-09-21) and `uniweb.scope`
 * (retired 2026-09-22 — the scope is part of the name). This is the reader whose
 * answer registers, so a leftover stops here rather than registering the foundation
 * under a different name than the one it was given.
 *
 * @param {string} foundationDir - the foundation package's root
 * @returns {Promise<{ name: string|null, source: 'main.js'|'package.json'|null, mainFile: string }>}
 *   `mainFile` is the foundation's `main.js`, whether or not it exists yet
 */
export async function readFoundationName(foundationDir) {
  const pkgPath = join(foundationDir, 'package.json')
  let pkg = {}
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(await readFile(pkgPath, 'utf-8')) || {}
    } catch {
      pkg = {}
    }
  }
  if (pkg.uniweb?.id !== undefined) {
    throw new Error(
      `${pkgPath}: \`uniweb.id\` is no longer read — a foundation's name is \`name\` in ` +
        `main.js's default export. Move it there (name: '${pkg.uniweb.id}') and remove uniweb.id.`
    )
  }
  const srcDir = join(foundationDir, resolveFoundationSrcDir(foundationDir))
  const config = await loadFoundationConfig(srcDir)
  const read = foundationNameOf({ config, pkg })
  // ⛔ `package.json::uniweb.scope` is retired (2026-09-22): a foundation's scope is
  // part of its name. Refused here, the reader whose answer registers, because a
  // leftover would register the name and the data schemas under two different orgs.
  if (pkg.uniweb?.scope !== undefined) {
    throw new Error(retiredScopeMessage(pkgPath, pkg.uniweb.scope, read.name))
  }
  return {
    ...read,
    mainFile: join(srcDir, FOUNDATION_FILE_NAMES[0]),
  }
}

/**
 * What to say about a leftover `package.json::uniweb.scope`: the `main.js` line that
 * replaces it, or — when `main.js` already scopes the name — that it can go.
 */
function retiredScopeMessage(pkgPath, scope, name) {
  const { scope: nameScope, bare } = splitFoundationName(name)
  const intro = `${pkgPath}: \`uniweb.scope\` is no longer read — a foundation's scope is part of its name, \`name\` in main.js's default export.`
  if (nameScope) return `${intro} main.js already names it '${name}', so remove uniweb.scope.`
  const handle = String(scope ?? '').replace(/^@/, '').replace(/\/.*$/, '') || '<org>'
  return `${intro} Move it there (name: '@${handle}/${bare || '<name>'}') and remove uniweb.scope.`
}

/**
 * Load the foundation's declarations from `src/main.js`.
 *
 * ⛔ There is no `foundation.js` fallback — the legacy name was removed
 * 2026-09-05. A leftover `foundation.js` with no `main.js` beside it is
 * REFUSED rather than ignored; see `loadFoundationConfig`.
 *
 * Contains foundation-wide configuration:
 * - vars: CSS custom properties sites can override
 * - defaultLayout: Default layout name
 * - Future: providers, middleware, etc.
 */
/**
 * Capability keys that only work as keys of the DEFAULT export.
 *
 * The list is `cli/partials/agents.md`'s ("A single `export default { … }` whose
 * top-level keys are the capabilities the foundation provides"). `vars` is
 * deliberately absent: it is the one capability that also works named, because
 * `generate-entry.js` reads it explicitly.
 */
const DEFAULT_ONLY_CAPABILITIES = [
  'name',
  'description',
  'defaultLayout',
  'defaultSection',
  'viewTransitions',
  'defaultInsets',
  'xref',
  'outputs',
  'handlers',
  'extension',
  // the keys every section receives — what the foundation's handlers read (2026-09-14)
  'data',
]

/**
 * Warn when a capability was written as a named export.
 *
 * `generate-entry.js` builds `capabilities` from the DEFAULT export only — the code the
 * runtime calls, referenced, and its data, lean (`extractFoundationRuntime`; until
 * 2026-10-01 it spread the whole default export). A named `export const xref =
 * …` is therefore dropped with no error, no warning, and a build that succeeds.
 * Whatever the capability did simply does not happen, which reads as "the
 * feature is not implemented" rather than "it is declared in the wrong place".
 *
 * Real incident (2026-07-31): cross-references were wired onto uniweb.io as
 * named `xref` and `defaultInsets` exports. The build passed, the site ran, and
 * every `[#id]` rendered as its own literal text — indistinguishable from a
 * foundation that had never opted in. Found only by reading generate-entry.js.
 *
 * ⚠️ THAT DIAGNOSIS WAS CORRECT AND INCOMPLETE, and the rest took three weeks
 * to find (2026-08-23). The same commit that moved those keys onto the default
 * export also added `import … from '@uniweb/kit/xref'`, whose graph reaches
 * `Ref.jsx`. `loadFoundationConfig` could not parse that, so the config never
 * loaded at all — the identical symptom, from an unrelated cause, arriving on
 * the same day the correct fix was applied. The fix looked inert because it
 * was: where the keys sat could not matter while nothing was read.
 *
 * ⛔ AND IT DISABLED THIS WARNING. `warnMisplacedCapabilities` runs AFTER the
 * import; a config that throws never reaches it. The guard added to catch that
 * incident was, from that day, unable to fire on the project it was written
 * for. A check downstream of the thing most likely to fail is not a check.
 *
 * To tell the two apart: a misplaced named export loses only that capability.
 * A config that fails to load loses everything the file declares — `vars`
 * included, so the site also renders with no theme variables at all. If the
 * theme is gone too, stop looking at export placement.
 *
 * A warning rather than an error: a foundation may legitimately export a name
 * that collides for its own use, and failing someone's build over a naming
 * coincidence is worse than telling them what we ignored.
 */
function warnMisplacedCapabilities(module, filePath) {
  const onDefault = module.default && typeof module.default === 'object' ? module.default : {}
  const misplaced = DEFAULT_ONLY_CAPABILITIES.filter(
    key => module[key] !== undefined && onDefault[key] === undefined,
  )
  if (misplaced.length === 0) return

  const list = misplaced.map(k => `\`${k}\``).join(', ')
  console.warn(
    `Warning: ${filePath} exports ${list} as named export${misplaced.length > 1 ? 's' : ''}, ` +
      `which the build ignores.\n` +
      `  Capabilities are read from the default export only — move ${misplaced.length > 1 ? 'them' : 'it'} into ` +
      `\`export default { … }\`.\n` +
      `  (\`vars\` is the exception and may stay a named export.)`,
  )
}

/**
 * Import a foundation config, transpiling it when Node alone cannot.
 *
 * ⛔ A foundation config routinely imports JSX, and Node cannot parse it.
 * `defaultInsets` and `xref` take REACT COMPONENTS — that is what they are
 * for — so `main.js` legitimately reads:
 *
 *     import { buildXrefRegistry, Ref } from '@uniweb/kit/xref'
 *
 * kit ships source, so that resolves to `Ref.jsx` and a bare `import()`
 * throws `Unknown file extension ".jsx"`. The config is fine; the loader was
 * the problem.
 *
 * Fast path first: a plain `import()`, which is free and covers the common
 * case of a config that is pure data. Only when Node rejects the SYNTAX do we
 * pay for a bundle — the same fallback shape Vite uses for `vite.config.ts`.
 *
 * React stays external because Node imports it happily and it is the bulk of
 * the graph; everything else is inlined so no `.jsx` survives to be resolved
 * at run time. What Node imports is a copy (`configCopyPath`), so `import.meta.url`
 * is defined as the config's own address, which a path written against it needs.
 */
async function importFoundationConfig(filePath) {
  // ⭐ IMPORTED BY CONTENT, as `loadMetaFile` imports `meta.js`: Node caches a module
  // by URL, so a second read in one process returned the FIRST content. That matters
  // since 2026-09-21, when `register` can write a `name` into this file and `push`
  // reads the name again after the release, in the same process that read it before.
  const content = createHash('sha1').update(await readFile(filePath)).digest('hex').slice(0, 16)
  const href = `${pathToFileURL(filePath).href}?content=${content}`
  try {
    return await import(href)
  } catch (error) {
    if (!isUnparseableByNode(error)) throw error

    const esbuild = (await import('esbuild')).default ?? (await import('esbuild'))
    const outfile = await configCopyPath(filePath)
    try {
      await esbuild.build({
        entryPoints: [filePath],
        outfile,
        bundle: true,
        format: 'esm',
        platform: 'node',
        jsx: 'automatic',
        define: { 'import.meta.url': JSON.stringify(pathToFileURL(filePath).href) },
        // Node can load these as-is, and they dominate the graph.
        external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
        logLevel: 'silent',
      })
      return await import(`${pathToFileURL(outfile).href}?content=${content}`)
    } catch (bundleError) {
      // JSX in a `.js` file — `main.js` itself or a module it imports — compiles nowhere
      // (jsx-extension.js): say so, rather than esbuild's "The JSX syntax extension is not
      // currently enabled".
      const jsx = bundleError?.errors?.find(
        (e) => /JSX syntax extension/.test(e.text) && /\.m?js$/.test(e.location?.file ?? ''),
      )
      if (!jsx) throw bundleError
      const file = relative(dirname(filePath), resolve(jsx.location.file))
      throw new Error(`${file} (line ${jsx.location.line}): ${jsxInJsMessage(file)}`, { cause: bundleError })
    } finally {
      await rm(outfile, { force: true }).catch(() => {})
    }
  }
}

/**
 * Where the transpiled copy of a config goes: `.uniweb-temp/` in the nearest
 * `node_modules` above it, where a bare import resolves as it does from the
 * config itself, as Vite does with its own config. Beside the config only where
 * there is none (Yarn's Plug'n'Play) or it can't be written to. Each read has a
 * name of its own, so two at once never remove each other's.
 *
 * ⛔ Until 2026-12-20 it was always written beside the config, which moved that
 * folder's time, and a folder newer than the build is how a deleted source file
 * makes a build stale (the CLI's `foundation-freshness.js`). So a foundation
 * whose `main.js` imports a component was rebuilt before every build of a site,
 * and since Vite 8.4 refuses a second build of a project while one is running,
 * two sites sharing one could not be built side by side.
 */
async function configCopyPath(filePath) {
  const name = `${basename(filePath)}.${randomUUID()}.mjs`
  for (let dir = dirname(filePath); ; dir = dirname(dir)) {
    const modules = join(dir, 'node_modules')
    if (existsSync(modules)) {
      const temp = join(modules, '.uniweb-temp')
      try {
        await mkdir(temp, { recursive: true })
        return join(temp, name)
      } catch {
        break
      }
    }
    if (dirname(dir) === dir) break
  }
  return join(dirname(filePath), `.${name}`)
}

/**
 * Does this error mean "Node cannot read this file", as opposed to "the
 * config threw"? Only the former is worth re-trying through a bundler —
 * re-running a config that threw on its own would just throw again.
 */
function isUnparseableByNode(error) {
  if (error instanceof SyntaxError) return true
  const code = error?.code
  return code === 'ERR_UNKNOWN_FILE_EXTENSION' || code === 'ERR_UNSUPPORTED_DIR_IMPORT'
}

export async function loadFoundationConfig(srcDir) {
  let filePath = null
  for (const name of FOUNDATION_FILE_NAMES) {
    const candidate = join(srcDir, name)
    if (existsSync(candidate)) {
      filePath = candidate
      break
    }
  }
  if (!filePath) {
    // ⛔ A LEFTOVER `foundation.js` IS NOT "NO CONFIG", AND MUST NOT READ AS ONE.
    //
    // The legacy name was removed 2026-09-05 (`FOUNDATION_FILE_NAMES` is
    // `main.js` alone). This line used to return `{}` here regardless — so a
    // project that kept the old name built "successfully" with every
    // declaration silently gone: no `vars`, no `defaultLayout`, no
    // `defaultSection`, no `props`. That is the exact outcome the guard below
    // refuses on the import-failure path, reached through a door it did not
    // cover. Found 2026-09-10 checking two downstream projects before an update;
    // one would have lost its default layout and its output-format declarations.
    //
    // ⇒ Throw, like the guard below, rather than warn: a build log is where a
    // warning goes to be missed, and the fix is a one-file rename.
    const legacy = join(srcDir, 'foundation.js')
    if (existsSync(legacy)) {
      throw new Error(
        `${legacy} is no longer read — rename it to main.js.\n` +
          `  A foundation's declarations (vars, defaultLayout, defaultSection, name) live in\n` +
          `  main.js. Left as foundation.js, the build would continue with none of them.`,
      )
    }
    // ⛔ The same for `main.jsx`, which the entry used to import while this read nothing — the
    // editor saw none of its declarations, the runtime all of them (until 2026-10-01).
    // ⛔ This said "rename it to main.js, which may hold JSX" until 2026-10-11, and main.js never
    // could: JSX compiles only in .jsx files, here and in Vite (jsx-extension.js). A main.jsx's
    // components move into a .jsx file the new main.js imports.
    const jsx = join(srcDir, 'main.jsx')
    if (existsSync(jsx)) {
      throw new Error(
        `${jsx} is not read — rename it to main.js, and move any JSX it holds into a .jsx file it imports.\n` +
          `  A foundation's declarations live in main.js, which is plain JavaScript; left as main.jsx, the build would continue with none of them.`,
      )
    }
    return {}
  }

  let module
  try {
    module = await importFoundationConfig(filePath)
  } catch (error) {
    // ⛔ NEVER degrade to `{}` here. Everything a foundation declares — `vars`,
    // `xref`, `defaultInsets`, `name` — arrives through this one call, so an
    // empty return silently produces a foundation with NO THEME VARIABLES. The
    // symptom is a site whose `px-[var(--section-padding-x)]` resolves to 0 and
    // whose `max-w-[var(--width-content)]` resolves to `none`: content sprawls
    // edge to edge and every layout token is gone, with nothing in the output
    // naming a cause. Measured 2026-08-23 on a real site that had been shipping
    // that way for three weeks behind a single `console.warn`.
    throw new Error(
      `Failed to load foundation config ${filePath}: ${error.message}\n` +
        `  Everything the foundation declares (vars, xref, defaultInsets, name) comes from this file,\n` +
        `  so the build cannot continue without it — a partial load would emit a site with no theme variables.`,
      { cause: error },
    )
  }

  warnMisplacedCapabilities(module, filePath)
  // Support both default export and named exports
  return {
    ...module.default,
    vars: inferFontVarTypes(module.vars || module.default?.vars),
    defaultLayout: module.default?.defaultLayout,
  }
}

/**
 * Infer `type: 'font'` on a `font-*`-named foundation var that doesn't declare a
 * type (and isn't a CSS longhand). The runtime already treats such vars as
 * typefaces; persisting the type here surfaces them as fonts in schema.json — so
 * the editor sees them as fonts too. Explicit types are never overridden; a
 * bare-named font var still needs an explicit `type: 'font'`.
 */
function inferFontVarTypes(vars) {
  if (!vars || typeof vars !== 'object') return vars
  const out = {}
  for (const [name, config] of Object.entries(vars)) {
    const isObj = config !== null && typeof config === 'object'
    const hasType = isObj && config.type !== undefined
    if (!hasType && isFontVar(name, config)) {
      out[name] = isObj ? { ...config, type: 'font' } : { default: config, type: 'font' }
    } else {
      out[name] = config
    }
  }
  return out
}

/**
 * Check if a filename looks like a PascalCase component (starts with uppercase)
 */
function isComponentFileName(name) {
  return /^[A-Z]/.test(name)
}

/**
 * Check if a name is a valid layout identifier.
 * Layout names are lowercase identifiers (e.g., 'docs', 'marketing')
 * but PascalCase is also accepted for backward compatibility.
 * Skips private names (leading _ or .).
 */
function isLayoutName(name) {
  return /^[a-zA-Z]/.test(name)
}

/**
 * Check if a directory has a valid entry file (Name.ext or index.ext)
 */
function hasEntryFile(dirPath, dirName) {
  for (const ext of ['.jsx', '.tsx', '.js', '.ts']) {
    if (existsSync(join(dirPath, `${dirName}${ext}`))) return true
    if (existsSync(join(dirPath, `index${ext}`))) return true
  }
  return false
}

/**
 * Create an implicit empty meta for a section type discovered without meta.js
 */
function createImplicitMeta() {
  return {}
}

/**
 * What lowering an entry could not read — said once, when the schema is built
 * (`reportPlacementDeclarations`), rather than at every discovery: the entry is also
 * discovered to generate the foundation's entry file.
 */
const loweringProblems = new WeakMap()

/**
 * Build a component entry: the `meta.js` default export, plus the build's `name`
 * and `path`, with its declarations LOWERED — the form a foundation registers
 * (`SCHEMA_FORMAT`).
 *
 * ⭐ `title` IS THERE ONLY WHEN THE DEVELOPER WROTE ONE, so its absence says the
 * component is unnamed. That difference decides whether a name can be translated:
 * an authored title is the foundation's own words and is shown verbatim in every UI
 * language, while for an unnamed component a consumer has better strings — its
 * `family`'s translated label, else `inferTitle(name)` from `@uniweb/schemas/component`,
 * the words this build used to write in.
 *
 * ⛔ Until 2026-09-27 the build filled `title` from the name whenever `meta.js`
 * declared none, and added `titleInferred: true` to restore the fact the filling-in
 * erased. Consumers derive the title where they use it instead [Diego, 2026-09-27].
 *
 * ⭐ `content:` and `children:` ARE LOWERED, and `data:` with them (ruled 2026-09-29):
 * `content` becomes the canonical list `describeContent` returns — `image:` and
 * `videos:` as the `media` element, a count as `min` / `max`, a label only where one
 * was written, and each `'md:<tag>'` concept block as `{ key, kind: 'concept' }` —
 * `children` the object form `lowerChildren` returns, and a `'md:<tag>'` key in `data:`
 * the key a component reads (`lowerData`), so the lean runtime schema delivers
 * `content.data.<tag>`. A reader of the registered schema needs no framework grammar.
 * ⛔ Until then every key was copied as written.
 */
function buildComponentEntry(name, relativePath, meta) {
  refuseRetired(name, meta)

  // ⭐ `name` and `path` are the build's facts, so they are set AFTER the spread: a
  // `meta.js` declaring either cannot change them. ⛔ Until 2026-09-27 they came first,
  // and a `meta.js` `name` became the entry's `name` — which an editor reads as the
  // section type — while the schema stayed keyed by the folder's name.
  const entry = {
    ...meta,
    name,
    path: relativePath,
  }

  // ⭐ `[]` says the component TAKES NO CONTENT — `content: {}` or `content: []` in its `meta.js`
  // [Diego, 2026-10-01] — a component that only reads `content.data`, say. Absent says it
  // declared nothing, which is unknown. ⛔ Until 2026-10-01 both came out absent.
  const content = describeContent(meta)
  if (content.elements.length > 0) entry.content = content.elements
  else if (declaresNoContent(meta.content)) entry.content = []
  else delete entry.content

  const children = lowerChildren(meta)
  if (children) entry.children = children
  else delete entry.children

  if (meta.data !== undefined) entry.data = lowerData(meta.data)
  refuseDataDeclarations(`${name} (meta.js)`, entry.data)
  refuseStickyDeclaration(`${name} (meta.js)`, meta.sticky)
  refuseDeclaration(`${name} (meta.js)`, underHeaderDeclaration, meta.underHeader)
  refuseDeclaration(`${name} (meta.js)`, heightDeclaration, meta.height)
  refuseDeclaration(`${name} (meta.js)`, whenChangedDeclaration, meta.whenChanged)
  refuseAreaDeclaration(`${name} (meta.js)`, meta.area)

  const problems = [...content.problems, ...describeChildren(meta).problems]
  if (problems.length > 0) loweringProblems.set(entry, problems)
  return entry
}

/**
 * Refuse a `sticky` that is not `true`, `false` or `{ default, top }` (`stickyDeclaration`,
 * `@uniweb/schemas/section`), naming the component — the lean runtime schema checks it too,
 * without the name. The entry keeps it as written; `register` writes it in one shape (format 3).
 *
 * @param {string} owner - who declares it, for the message
 * @param {*} sticky - `meta.js`'s `sticky`
 */
function refuseStickyDeclaration(owner, sticky) {
  if (sticky === undefined) return
  try {
    stickyDeclaration(sticky)
  } catch (err) {
    throw new Error(`[uniweb] ${owner}: ${err.message}`)
  }
}

/**
 * Refuse a declaration its one rule cannot read — `underHeader`, `height`, `whenChanged` (`@uniweb/schemas/section`) —
 * naming the component. Nothing declared, nothing checked.
 *
 * @param {string} owner - who declares it, for the message
 * @param {(declared: *) => *} rule
 * @param {*} declared - the value, as written
 */
function refuseDeclaration(owner, rule, declared) {
  if (declared === undefined) return
  try {
    rule(declared)
  } catch (err) {
    throw new Error(`[uniweb] ${owner}: ${err.message}`)
  }
}

/**
 * Refuse a section type's `area:` that `areaNames` cannot read — anything but `true`, `false`, an
 * area's name or a list of names. A refusal, not a warning: an editor reads such a value as no
 * area, and would offer the type among a page's sections, the opposite of what was meant.
 *
 * @param {string} owner - who declares it, for the message
 * @param {*} area - the `area:` value, as written
 */
function refuseAreaDeclaration(owner, area) {
  try {
    areaNames(area)
  } catch (err) {
    throw new Error(`[uniweb] ${owner}: ${err.message}`)
  }
}

/**
 * The areas the runtime's built-in layout draws (`runtime/src/default-layout.js`): a page renders with it
 * when it names no layout and the foundation has no default one. Any other area is passed in and not drawn.
 */
const BUILT_IN_LAYOUT_AREAS = ['header', 'footer']

/**
 * Warn about a section type whose `area:` names an area no layout of this foundation draws: an editor
 * offers a type for the areas it names, and no page would have that one. What a layout draws is what its
 * `meta.js` declares in `areas:`. When the foundation has no default layout (`resolveDefaultLayout`), a
 * page that names none renders with the built-in one, which draws the header and the footer, so those
 * count too, and a foundation with no layouts has those alone. Nothing is said for an extension, whose
 * host's layouts it cannot see, or when any layout declares no `areas`, since that one could draw any.
 * A warning, never a refusal: the type still renders wherever an author places it.
 * ⛔ Until 2026-11-05 the built-in layout was left out: a foundation with no layouts was never warned,
 * a typo such as `area: 'heder'` included, and one whose layouts declare no header was warned for it.
 *
 * @param {Object} components - discovered section types, by name
 * @param {Object} [layouts] - discovered layouts, by name
 * @param {Object} [options]
 * @param {boolean} [options.isExtension]
 * @param {string|null} [options.defaultLayout] - the layout a page that names none renders with, null for
 *   the built-in one
 */
export function reportAreaNames(components, layouts = {}, { isExtension = false, defaultLayout = null } = {}) {
  const all = Object.values(layouts || {})
  if (isExtension || all.some((layout) => !Array.isArray(layout?.areas))) return
  const drawn = new Set([...all.flatMap((layout) => layout.areas), ...(defaultLayout ? [] : BUILT_IN_LAYOUT_AREAS)])
  for (const [name, entry] of Object.entries(components)) {
    for (const area of describePlacement(entry).areas || []) {
      if (drawn.has(area)) continue
      console.warn(
        `Warning: ${name} (meta.js): area names "${area}", which no layout of this foundation draws ` +
          `(they draw ${[...drawn].join(', ')}). An editor offers the type only where an author fills an ` +
          `area it names. Name one of those, or add "${area}" to the areas: of the layout that draws it.`
      )
    }
  }
}

/**
 * Refuse a `data:` key typed by a schema that is not written as one: the retired `/*` suffix, a
 * property of the long form other than `schema`, `single` and `whole`, or a flag that is not a
 * boolean (`schemaDeclarationOf`; ruled 2026-10-07 [Diego]). A refusal, not a warning: the runtime would
 * read a mistyped flag as absent, and deliver a list where the author asked for one record.
 *
 * @param {string} owner - who declares it, for the message
 * @param {*} data - a `data:` map, lowered
 */
function refuseDataDeclarations(owner, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  for (const [key, value] of Object.entries(data)) {
    try {
      schemaDeclarationOf(value)
    } catch (err) {
      throw new Error(`[uniweb] ${owner}: data.${key}: ${err.message}`)
    }
  }
}

/**
 * Refuse `single` or `whole` on a key whose schema is a LIST — `@std/nav`, `@std/form`: a schema
 * whose root is one list section describes the key's whole value, so the key holds that list, and
 * neither one record of it nor a record as stored means anything. Checked once the schemas resolve.
 *
 * @param {Array<[string, *]>} owners - `[who, data:]` pairs
 * @param {Object} dataSchemas - normalized schemas by ref
 * @param {string} srcDir - to resolve a ref no binding brought in (a layout's)
 */
async function refuseFlagsOnListSchemas(owners, dataSchemas, srcDir) {
  for (const [owner, data] of owners) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue
    for (const [key, value] of Object.entries(data)) {
      const declaration = schemaDeclarationOf(value)
      if (!declaration || (!declaration.single && !declaration.whole)) continue
      let schema = dataSchemas[declaration.schema]
      if (!schema) {
        try {
          schema = (await buildDataSchemaMap([declaration.schema], { srcDir }))[declaration.schema]
        } catch {
          schema = null // an unresolvable ref is reported where refs resolve
        }
      }
      if (schema && rootListSection(schema)) {
        const flags = ['single', 'whole'].filter((flag) => declaration[flag]).map((flag) => `\`${flag}\``).join(' and ')
        throw new Error(
          `[uniweb] ${owner}: data.${key}: ${declaration.schema} is a list — its key holds that list, so ${flags} ` +
            `does not apply. Write data.${key}: '${declaration.schema}'.`
        )
      }
    }
  }
}

/** `content: {}` or `content: []` — the component's way of saying it takes no content. */
function declaresNoContent(content) {
  if (Array.isArray(content)) return content.length === 0
  return content !== null && typeof content === 'object' && Object.keys(content).length === 0
}

/**
 * Refuse a declaration that was retired, naming what replaces it. A refusal, not a
 * warning: a retired key would otherwise register as if it still meant something.
 */
function refuseRetired(name, meta) {
  if (meta.visuals !== undefined) {
    // ⛔ Retired 2026-09-29: the slot is the `media` element of `content:`.
    const { max, types } = describeVisuals(meta)
    const count = max === null ? '' : ` [0-${max}]`
    const suggestion = types
      ? `media: { label: 'Visual${count}', types: ${JSON.stringify(types).replace(/"/g, "'")} }`
      : `media: 'Visual${count}'`
    throw new Error(
      `[uniweb] ${name} (meta.js): \`visuals\` is retired. Declare the slot in \`content:\` as \`media\` — ` +
        `an image, a video, or an embedded component — here, \`${suggestion}\`.`
    )
  }
  if (meta.content && typeof meta.content === 'object' && meta.content.data !== undefined) {
    // ⛔ Retired 2026-09-29: it named no tag, and declaring it delivered nothing.
    const declared = Object.keys(meta.data && typeof meta.data === 'object' ? meta.data : {})
    throw new Error(
      `[uniweb] ${name} (meta.js): the \`content:\` element \`data\` is retired — it named no tag. ` +
        `Declare the block's tag as a key in \`data:\`: \`'md:<tag>': '<label>'\` for a concept block ` +
        `(\`\`\`md:<tag>), \`<tag>: {}\` for a data block.` +
        (declared.length > 0
          ? ` ${name} already declares \`data: { ${declared.join(', ')} }\`, so remove \`content.data\`.`
          : '')
    )
  }
}

/**
 * Discover section types in sections/ with relaxed rules
 *
 * Root level: bare files and folders are addressable by default.
 * Nested levels: meta.js required for addressability.
 *
 * @param {string} srcDir - Source directory (e.g., 'src')
 * @param {string} sectionsRelPath - Relative path to sections dir (e.g., 'sections')
 */
async function discoverSectionsInPath(srcDir, sectionsRelPath) {
  const fullPath = join(srcDir, sectionsRelPath)

  if (!existsSync(fullPath)) {
    return {}
  }

  const entries = await readdir(fullPath, { withFileTypes: true })
  const components = {}

  // Collect names from both files and directories to detect collisions
  const fileNames = new Set()
  const dirNames = new Set()

  for (const entry of entries) {
    const ext = extname(entry.name)
    if (entry.isFile() && COMPONENT_EXTENSIONS.has(ext)) {
      const name = basename(entry.name, ext)
      if (isComponentFileName(name)) {
        fileNames.add(name)
      }
    } else if (entry.isDirectory()) {
      dirNames.add(entry.name)
    }
  }

  // Check for name collisions (e.g., Hero.jsx AND Hero/)
  for (const name of fileNames) {
    if (dirNames.has(name)) {
      throw new Error(
        `Name collision in ${sectionsRelPath}/: both "${name}.jsx" (or similar) and "${name}/" exist. ` +
        `Use one or the other, not both.`
      )
    }
  }

  // Discover bare files at root
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const ext = extname(entry.name)
    if (!COMPONENT_EXTENSIONS.has(ext)) continue
    const name = basename(entry.name, ext)
    if (!isComponentFileName(name)) continue

    const meta = createImplicitMeta()
    components[name] = {
      ...buildComponentEntry(name, sectionsRelPath, meta),
      // Bare file: the entry file IS the file itself (not inside a subdirectory)
      entryFile: entry.name,
    }
  }

  // Discover directories at root
  for (const entry of entries) {
    if (!entry.isDirectory()) continue

    const dirPath = join(fullPath, entry.name)
    const relativePath = join(sectionsRelPath, entry.name)

    // PascalCase directories are addressable section types at root
    if (isComponentFileName(entry.name)) {
      const result = await loadComponentMeta(dirPath)

      if (result && result.meta) {
        // Has meta.js — use explicit meta
        if (result.meta.hidden) continue
        components[entry.name] = buildComponentEntry(entry.name, relativePath, result.meta)
      } else if (hasEntryFile(dirPath, entry.name)) {
        // No meta.js but has entry file — implicit section type at root
        components[entry.name] = buildComponentEntry(entry.name, relativePath, createImplicitMeta())
      }
    }

    // Always recurse — lowercase directories (e.g. insets/) may contain
    // nested section types with meta.js
    await discoverNestedSections(srcDir, dirPath, relativePath, components)
  }

  return components
}

/**
 * Discover layout components in src/layouts/ with relaxed rules
 *
 * Same discovery pattern as sections: root-level files and directories
 * are addressable by default. No recursion — layouts are flat.
 *
 * @param {string} srcDir - Source directory (e.g., 'src')
 * @param {string} layoutsRelPath - Relative path to layouts dir (e.g., 'layouts')
 * @returns {Object} Map of layoutName -> { name, path, ...meta }
 */
export async function discoverLayoutsInPath(srcDir, layoutsRelPath = LAYOUTS_PATH) {
  const fullPath = join(srcDir, layoutsRelPath)

  if (!existsSync(fullPath)) {
    return {}
  }

  const entries = await readdir(fullPath, { withFileTypes: true })
  const layouts = {}

  // Collect names from both files and directories to detect collisions
  const fileNames = new Set()
  const dirNames = new Set()

  for (const entry of entries) {
    const ext = extname(entry.name)
    if (entry.isFile() && COMPONENT_EXTENSIONS.has(ext)) {
      const name = basename(entry.name, ext)
      if (isLayoutName(name)) {
        fileNames.add(name)
      }
    } else if (entry.isDirectory()) {
      if (isLayoutName(entry.name)) {
        dirNames.add(entry.name)
      }
    }
  }

  // Check for name collisions (e.g., docs.jsx AND docs/)
  for (const name of fileNames) {
    if (dirNames.has(name)) {
      throw new Error(
        `Name collision in ${layoutsRelPath}/: both "${name}.jsx" (or similar) and "${name}/" exist. ` +
        `Use one or the other, not both.`
      )
    }
  }

  // Discover bare files at root
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const ext = extname(entry.name)
    if (!COMPONENT_EXTENSIONS.has(ext)) continue
    const name = basename(entry.name, ext)
    if (!isLayoutName(name)) continue

    const meta = createImplicitMeta()
    layouts[name] = {
      ...buildComponentEntry(name, layoutsRelPath, meta),
      entryFile: entry.name,
    }
  }

  // Discover directories at root (no recursion for layouts)
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!isLayoutName(entry.name)) continue

    const dirPath = join(fullPath, entry.name)
    const relativePath = join(layoutsRelPath, entry.name)
    const result = await loadComponentMeta(dirPath)

    if (result && result.meta) {
      if (result.meta.hidden) continue
      layouts[entry.name] = buildComponentEntry(entry.name, relativePath, result.meta)
    } else if (hasEntryFile(dirPath, entry.name)) {
      layouts[entry.name] = buildComponentEntry(entry.name, relativePath, createImplicitMeta())
    }
  }

  return layouts
}

/**
 * Recursively discover nested section types that have meta.js
 *
 * @param {string} srcDir - Source directory
 * @param {string} parentFullPath - Absolute path to parent directory
 * @param {string} parentRelPath - Relative path from srcDir to parent
 * @param {Object} components - Accumulator for discovered components
 */
async function discoverNestedSections(srcDir, parentFullPath, parentRelPath, components) {
  let entries
  try {
    entries = await readdir(parentFullPath, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue

    const dirPath = join(parentFullPath, entry.name)
    const relativePath = join(parentRelPath, entry.name)
    const result = await loadComponentMeta(dirPath)

    if (result && result.meta) {
      if (result.meta.hidden) continue
      components[entry.name] = buildComponentEntry(entry.name, relativePath, result.meta)
    }

    // Continue recursing regardless — deeper levels may have meta.js
    await discoverNestedSections(srcDir, dirPath, relativePath, components)
  }
}

/**
 * Discover all section types in a foundation: those in its `sections/`, the one place they are
 * (bare files and folders at its root; below it, a folder with a meta.js, at any depth).
 *
 * @param {string} srcDir - Source directory (e.g., 'src')
 * @returns {Object} Map of sectionTypeName -> { name, path, ...meta }
 */
export async function discoverComponents(srcDir) {
  return discoverSectionsInPath(srcDir, SECTIONS_PATH)
}

/**
 * Stop on a service `uniweb.supports` names by its old name (`RENAMED_SERVICES`), as
 * `site.yml::services` does. A foundation claiming `api` claims a service no host offers
 * now — and the build derives `backend` from the code itself, through kit's and
 * `@uniweb/sdk`'s literals, so a renamed claim could only ever disagree with it.
 *
 * ⛔ Before the dev-rebuild bail, like `reportSupports`' warning: dev is where the
 * developer is working.
 *
 * @param {string} srcDir
 * @param {string[]|undefined} authored - normalized `uniweb.supports` (or `uniweb.requires`)
 * @param {'supports'|'requires'} [key]
 * @throws {Error} naming each old name and the new one
 */
function refuseRenamedSupports(srcDir, authored, key = 'supports') {
  const renamed = (authored || []).filter((s) => RENAMED_SERVICES[s])
  if (!renamed.length) return
  throw new Error(
    `${srcDir}/package.json: \`uniweb.${key}\` names ${renamed.map((s) => `\`${s}\``).join(', ')}, which is now ` +
      `${renamed.map((s) => `\`${RENAMED_SERVICES[s]}\``).join(', ')} — the site's own backend is the \`backend\` ` +
      'service. Rename it in package.json.',
  )
}

/**
 * Say what the derivation added, at the one moment the developer is looking.
 *
 * ⭐ This is the whole answer to *"a developer may not realize they have to
 * declare the service"*. `uniweb doctor` cannot reach that developer — it is
 * opt-in, and someone who does not know the key exists has no reason to run it.
 * A build is on the path they already walk.
 *
 * ⛔ It reports; it never edits. Writing the names into `package.json` is
 * `uniweb doctor --fix`, where it is a thing the developer asked for and can
 * read in a diff — a build that rewrites source on every run is a surprise, and
 * the artifact is already correct without it.
 */
function reportSupports(srcDir, authored, derived, emitted, required) {
  // ⛔ BEFORE the dev-rebuild bail: a name this field may not carry is dropped
  // from what ships, and a developer who typed one has to hear it. Left below
  // the bail it would be silent in dev, which is where they are working.
  for (const [key, names] of [['supports', authored], ['requires', required]]) {
    const dropped = unnameableIn(names)
    if (dropped.length > 0) {
      console.warn(
        `Warning: ${srcDir}/package.json declares \`uniweb.${key}: ${dropped.join(', ')}\`, ` +
          `which this field does not carry. A foundation renders no surface for it — the runtime ` +
          `handles it for every foundation alike — so naming it would tell a consumer that any ` +
          `foundation NOT naming it lacks the capability, which is false. Dropped.`,
      )
    }
  }

  if (!derived) return

  // What the BUNDLE added: a required name the code never reaches is said below, and is
  // not "derived".
  const added = (emitted || []).filter((s) => derived.services.includes(s) && !(authored || []).includes(s))

  if (added.length > 0) {
    const list = added.join(', ')
    if (authored === undefined) {
      console.log(`Derived uniweb.supports from the bundle: ${list}`)
      console.log(`  Nothing was declared, so this is what the foundation publishes.`)
      console.log(`  \`uniweb doctor --fix\` writes it into package.json if you want it in the file.`)
    } else if (authored.length === 0) {
      // An explicit `[]` says "this foundation honours no host service", and the
      // bundle contradicts it. The union wins — evidence beats a stale claim —
      // but silently overriding what someone typed is how a declaration stops
      // meaning anything, so say it.
      console.warn(
        `Warning: ${srcDir}/package.json declares \`uniweb.supports: []\` (no services), ` +
          `but the bundle reaches for ${list}. Publishing ${list}.`,
      )
    } else {
      console.log(`Derived uniweb.supports additions: ${list} (declared: ${authored.join(', ')})`)
    }
  }

  // A required service the code never reaches: published as declared (a need is the
  // developer's claim, and the reach may be a computed name), but likely a typo or a
  // leftover, and a site would have it locked on for nothing.
  const unreached = (composeRequires(required) || []).filter((s) => !derived.services.includes(s))
  if (unreached.length > 0) {
    console.warn(
      `Warning: ${srcDir}/package.json declares \`uniweb.requires: ${unreached.join(', ')}\`, ` +
        `but no code in the bundle reaches ${unreached.length === 1 ? 'it' : 'them'}. ` +
        `A site using this foundation will have ${unreached.length === 1 ? 'it' : 'them'} always on. ` +
        `Check the name, unless the code reaches ${unreached.length === 1 ? 'it' : 'them'} by a computed name.`,
    )
  }

  // ⛔ WARN WHENEVER THE DERIVATION WAS BLIND — not only when it came back empty.
  //
  // A published list is complete (`composeSupports`), so a blind derivation with
  // nothing authored publishes NO list, even when it found some services: the
  // developer is the one person who can complete it. With something authored, the
  // authored list is published and claimed complete, so they must hear the build
  // could not check it.
  if (derived.blind) {
    const found = derived.services.length > 0 ? ` It found ${derived.services.join(', ')}.` : ''
    console.warn(
      emitted === undefined
        ? `Warning: a service is resolved by a computed name, so \`uniweb.supports\` cannot be ` +
            `derived completely and is left undeclared — a published list must be complete.${found} ` +
            `List every service the foundation uses in package.json to publish it.`
        : `Warning: a service is resolved by a computed name, so the build cannot check that ` +
            `\`uniweb.supports\` [${emitted.join(', ')}] is complete, and a consumer reads it as complete. ` +
            `Add any service missing from it to package.json.`,
    )
    for (const at of derived.blindAt || []) console.warn(`  at ${at}`)
  }
}

/**
 * Stop the build on a `data:` value `register` will refuse — one the normalized form it sends
 * cannot write (`@uniweb/schemas/foundation`): an inline field map that is not a valid data schema.
 * Every such value is named at once. ⛔ Until 2026-11-11 the build warned and went on, since the
 * site renders the map as before, and `register` was where it stopped; a foundation build now fails
 * on a problem in its declarations [Diego, 2026-11-11], as it already did for the other `data:`
 * declarations it cannot read.
 *
 * @param {Object} components - discovered section types, by name
 * @param {Object} [layouts] - discovered layouts, by name
 * @param {Object} [foundationConfig] - the foundation's `main.js`, whose `data:` reaches every section
 */
export function reportUnregistrableData(components, layouts = {}, foundationConfig = {}, { strict = true } = {}) {
  const owners = [
    ...Object.entries(components).map(([name, entry]) => [`${name} (meta.js)`, entry?.data]),
    ...Object.entries(layouts || {}).map(([name, entry]) => [`layout ${name} (meta.js)`, entry?.data]),
    ['the foundation (main.js)', foundationConfig?.data],
  ]
  const problems = []
  for (const [owner, data] of owners) {
    try {
      normalizeData(data, { owner })
    } catch (err) {
      problems.push(`${err.message} \`uniweb register\` refuses it too.`)
    }
  }
  stopOrWarn(problems, strict)
}

/**
 * The site values the foundation reads, as `main.js` declares them in `placeholders:`: one field
 * map in the shape an inline `data:` map takes, checked as `register` will normalize it
 * (`normalizePlaceholders`), and carried in `_self` as written. An editor shows a site's
 * placeholders as the fields it declares; a page reads them at `website.config.placeholders`, and
 * the runtime fills no `default`, so a declaration never reaches a page.
 *
 * @param {*} placeholders - `main.js`'s `placeholders`, as written
 * @param {{ strict: boolean }} options - stop, or warn as a site reading its foundation does
 */
function checkPlaceholders(placeholders, { strict }) {
  if (placeholders === undefined) return
  try {
    normalizePlaceholders(placeholders)
  } catch (err) {
    stopOrWarn([err.message], strict)
  }
}

/**
 * One error naming every declaration problem the build found, so a developer fixes them in one
 * pass rather than one build at a time.
 *
 * @param {string[]} problems - each a sentence that names its owner (`Hero (meta.js): …`)
 */
function declarationsError(problems) {
  return [`[uniweb] The foundation declares what its build cannot use:`, ...problems.map((p) => `  - ${p}`)].join('\n')
}

/**
 * The foundation's build stops on them; a site reading its foundation warns of each and goes on
 * (`buildSchema`'s `strict`).
 *
 * @param {string[]} problems
 * @param {boolean} strict
 */
function stopOrWarn(problems, strict) {
  if (!problems.length) return
  if (strict) throw new Error(declarationsError(problems))
  for (const problem of problems) console.warn(`Warning: ${problem} The foundation's build stops on it.`)
}

/**
 * Stop the build on `content`, `children` and `params` declarations a section type cannot use:
 * what lowering them could not read (`@uniweb/schemas`, the grammar the editor reads them with),
 * and a param the component is never given. Every one is named at once [Diego, 2026-11-11: "It's
 * okay for the foundation build to fail if it has problems in any `meta.js` or elsewhere."]. ⛔ Until
 * then these were warnings under a green build, and a foundation registered with them.
 *
 * ⭐ A `children.types` entry must name one of this foundation's section types. A hidden
 * one is not a section type at all, and a child of a type nothing provides renders
 * "Component not found". It stays a WARNING, since it has one false alarm: a type an extension
 * provides, which this foundation cannot see — the message says so.
 *
 * @param {Object} components - discovered section types, by name
 */
export function reportPlacementDeclarations(components, { strict = true } = {}) {
  const errors = []
  for (const [name, entry] of Object.entries(components)) {
    // An entry built here was lowered, and kept what it could not read aside; one handed
    // in as written is read now. (A lowered entry reads as itself, with no problems.)
    const children = describeChildren(entry)
    const problems = [
      ...(loweringProblems.get(entry) || []),
      ...describeContent(entry).problems,
      ...children.problems,
    ]
    for (const problem of problems) {
      errors.push(`${name} (meta.js): ${problem}`)
    }
    for (const type of children.types || []) {
      if (components[type]) continue
      console.warn(
        `Warning: ${name} (meta.js): children.types names "${type}", which is not a section type of this ` +
          `foundation — hidden, misspelled, or provided by an extension. A child section of a type nothing ` +
          `provides renders "Component not found".`
      )
    }
    // A name framework reserves in a section's params: a setting of the SECTION, which framework
    // applies — `component: false` in `@uniweb/schemas/section`. A component that declares one in
    // its `params:` declares a setting it is never given. ⛔ Until 2026-09-28 this said the param
    // "never receives the author's theme:" and to rename it — read as "the section loses the
    // author's value", the opposite of what happens: the section gets it, and framework applies it.
    const params = entry.params && typeof entry.params === 'object' ? entry.params : {}
    for (const [param, reserved] of Object.entries(SECTION_PARAMS)) {
      if (reserved.component || !Object.hasOwn(params, param)) continue
      errors.push(
        `${name} (meta.js): params declares "${param}", a setting of the section, not of its ` +
          `component — framework applies an author's ${param}: to the section and never passes it to the ` +
          `component, and an editor offers it for every section (@uniweb/schemas/section). Remove it from params:.` +
          (param === 'grid'
            ? ` To offer layouts for the child sections, declare children: { grid: [...] } and lay them out with kit's ChildGrid.`
            : '')
      )
    }
    // …and a key of a section's frontmatter that is not a param at all (`SECTION_KEYS`): the build
    // takes it out before the params are stored, so a param of that name is never given one.
    for (const [key, { is }] of Object.entries(SECTION_KEYS)) {
      if (!Object.hasOwn(params, key)) continue
      errors.push(
        `${name} (meta.js): params declares "${key}", a key a section's frontmatter keeps for ` +
          `itself — ${is} — so the component is never given it (@uniweb/schemas/section). Remove it from params:.`
      )
    }
    // A setting's choices are `options:`, the one spelling an editor offers and `@uniweb/schemas`
    // reads (`settingLabels`). `enum:` is how a data field lists its values, in an inline field map or
    // a data schema; a setting that lists its choices there offers none, and an editor draws it as a
    // text box with nothing saying why [Diego, 2026-11-29: "let's go with stop as you recommended"].
    for (const [param, spec] of Object.entries(params)) {
      if (!spec || typeof spec !== 'object' || !Object.hasOwn(spec, 'enum')) continue
      errors.push(
        `${name} (meta.js): params.${param} lists its choices as enum:, which is how a data field lists ` +
          `its values. A setting lists them as options:, the choices an editor offers. ` +
          (Array.isArray(spec.options)
            ? 'Remove enum: — options: already lists them.'
            : `Write options: ${JSON.stringify(spec.enum)} in its place.`)
      )
    }
  }
  stopOrWarn(errors, strict)
}

/**
 * Build complete schema for a foundation
 * Returns { _self: { identity + config }, ComponentName: componentMeta, ... }
 *
 * The _self object contains:
 * - Identity from package.json (version, description, and the name when main.js gives none)
 * - Declarations from main.js (name, vars, etc.)
 *
 * @param {string} srcDir - Source directory
 * @param {{services: string[], blind: boolean}} [derivedSupports] - what the
 *   module graph says this foundation reaches for (`foundation/derive-supports.js`).
 *   Omitted on a dev rebuild, where nothing reads the result.
 * @param {Object} [options]
 * @param {boolean} [options.strict=true] - stop on a declaration the build cannot use (the
 *   foundation's own build, `register`). ⭐ A SITE reading its foundation's declarations passes
 *   false (`foundationSections`, `validate`): it warns as it always did and keeps reading, since
 *   the foundation's build is what stops, and a site step that threw would lose every
 *   declaration in silence (it falls back to a schema.json, or to none).
 */
export async function buildSchema(srcDir, derivedSupports = null, { strict = true } = {}) {
  // Load identity from package.json
  const identity = await loadPackageJson(srcDir)

  // Load the declarations from main.js
  const foundationConfig = await loadFoundationConfig(srcDir)

  refuseDataDeclarations('the foundation (main.js)', lowerData(foundationConfig.data))
  checkPlaceholders(foundationConfig.placeholders, { strict })

  // Discover section types
  const components = await discoverComponents(srcDir)
  reportPlacementDeclarations(components, { strict })

  // Resolve the data schemas the foundation DEFINES — every file in its `schemas/`
  // folder (`ownSchemaRefs`) — and the ones its section bindings reference, carried
  // in schema.json for the editor/platform (see named-data-schemas.md); `register`
  // submits the `@/` ones. Bound refs come first, so a foundation whose schemas are
  // all bound builds the same schema.json it always did.
  const dataSchemas = await buildDataSchemaMap(
    new Set([...collectSchemaRefs(components, foundationConfig.data), ...ownSchemaRefs(srcDir)]),
    { srcDir },
  )

  // The mappings it defines — every file in its `mappings/` folder (`foundation/mappings.js`),
  // registered beside its data schemas. Editor-time: `_mappings`, never on a page.
  const mappings = await buildMappingMap(srcDir, { ownTypes: ownSchemaRefs(srcDir) })
  // And the library mappings its main.js carries (`mappings: ['@acme/x']`), in full — imported
  // here, not above, since what finds them reads foundations' names through this module.
  if (foundationConfig.mappings !== undefined) {
    const { resolveLibraryMappings } = await import('./foundation/library-mappings.js')
    const { map, warnings } = await resolveLibraryMappings(foundationConfig.mappings, {
      srcDir,
      ownScope: splitFoundationName(foundationNameOf({ config: foundationConfig, pkg: identity }).name || '').scope,
    })
    for (const warning of warnings) console.warn(`[uniweb] ${warning}`)
    Object.assign(mappings, map)
  }

  // Its compute functions — every file in its `compute/` folder (`foundation/compute.js`), shipped
  // as written — and the library ones its main.js carries (`compute: ['@acme/x']`), in full.
  // Editor-time: `_compute` holds each file's exports, never on a page.
  const compute = {}
  {
    const { buildComputeMap } = await import('./foundation/compute.js')
    const own = await buildComputeMap(srcDir)
    for (const warning of own.warnings) console.warn(`[uniweb] ${warning}`)
    Object.assign(compute, own.map)
  }
  if (foundationConfig.compute !== undefined) {
    const { resolveLibraryCompute } = await import('./foundation/library-compute.js')
    const { map, warnings } = await resolveLibraryCompute(foundationConfig.compute, {
      srcDir,
      ownScope: splitFoundationName(foundationNameOf({ config: foundationConfig, pkg: identity }).name || '').scope,
    })
    for (const warning of warnings) console.warn(`[uniweb] ${warning}`)
    Object.assign(compute, map)
  }

  // Its agent tools — every file in its `tools/` folder (`foundation/tools.js`): the name, label and
  // description an owner chooses from, and the ability a tool uses. The tool's code and
  // `input_schema` stay in the foundation.
  // Editor-time: `_tools`, never on a page.
  const tools = {}
  {
    const { buildToolMap } = await import('./foundation/tools.js')
    for (const [name, { label, description, uses }] of Object.entries(await buildToolMap(srcDir))) {
      tools[name] = { ...(label !== undefined && { label }), description, ...(uses !== undefined && { uses }) }
    }
  }

  // Its agents — every file in its `agents/` folder (`foundation/agents.js`): each agent the owner
  // admits, limits and instructs apart, and the tools it may use. None: one agent, every tool.
  // Editor-time: `_agents`, never on a page.
  let agents = {}
  {
    const { buildAgentMap } = await import('./foundation/agents.js')
    const built = await buildAgentMap(srcDir, Object.keys(tools))
    agents = built.agents
    if (built.unlisted.length) {
      console.warn(
        `[uniweb] no agent in src/agents/ lists ${built.unlisted.map((t) => `\`${t}\``).join(', ')}, so no member can be offered ${built.unlisted.length === 1 ? 'it' : 'them'}.`
      )
    }
  }

  // Discover layouts from src/layouts/
  const layouts = await discoverLayoutsInPath(srcDir)
  // The layout a page that names none renders with — the entry gets the same answer
  // (`generate-entry.js`), so an editor reading `_self.defaultLayout` offers what the runtime draws.
  const defaultLayout = resolveDefaultLayout(foundationConfig.defaultLayout, Object.keys(layouts))
  await refuseFlagsOnListSchemas(
    [
      ...Object.entries(components).map(([name, entry]) => [`${name} (meta.js)`, entry?.data]),
      ...Object.entries(layouts).map(([name, entry]) => [`layout ${name} (meta.js)`, entry?.data]),
      ['the foundation (main.js)', lowerData(foundationConfig.data)],
    ],
    dataSchemas,
    srcDir,
  )
  reportUnregistrableData(components, layouts, foundationConfig, { strict })

  // Determine extension role
  const isExtension = !!foundationConfig.extension
  reportAreaNames(components, layouts, { isExtension, defaultLayout })

  // Warn if extension declares things it shouldn't
  if (isExtension) {
    if (foundationConfig.vars && Object.keys(foundationConfig.vars).length > 0) {
      console.warn(`Warning: Extension declares theme variables (vars). Extensions don't define theme variables — the primary foundation owns those.`)
    }
    if (Object.keys(layouts).length > 0) {
      console.warn(`Warning: Extension provides layouts. Extensions don't provide layouts — the primary foundation owns the layout.`)
    }
  }

  // Build _self, stripping the raw extension boolean in favor of normalized role, and the
  // declared `defaultLayout` in favor of the resolved one (`resolveDefaultLayout`)
  // `mappings` goes to `_mappings` with the foundation's own, and `compute` to `_compute`, each fact once.
  const { extension: _ext, defaultLayout: _declaredLayout, mappings: _libraryMappings, compute: _libraryCompute, ...configWithoutExtension } = foundationConfig

  // `supports` is the one identity field the build knows better than the file.
  // `identity.supports` is already normalized (absent stays absent, `[]` stays
  // `[]`), and composeSupports keeps that three-state distinction while adding
  // what the build proves — see its table. Spread AFTER `...identity` so it
  // replaces the authored-only value rather than being overwritten by it.
  //
  // ⭐ TWO DERIVATIONS, TWO ARTIFACTS. `derivedSupports` is read off the bundle's
  // post-tree-shake module graph; `records` cannot be, because its resolver is in
  // externalized core. It comes from the component schema, which is right here.
  //
  // ⛔ GATED WITH THE GRAPH DERIVATION, DELIBERATELY. This one is free to compute
  // and would work on a dev rebuild, where `derivedSupports` is null. It is
  // skipped there anyway: dev never registers, and a dev-built schema.json whose
  // `supports` differs from the one a real build produces is a trap rather than a
  // convenience — the artifact would disagree with itself depending on which
  // command wrote it. One rule: the derivation runs on a real build.
  refuseRenamedSupports(srcDir, identity.supports)
  refuseRenamedSupports(srcDir, identity.requires, 'requires')
  const derived = derivedSupports && {
    ...derivedSupports,
    services: deriveRecordsSupport(components, foundationConfig.data)
      ? [...new Set([...derivedSupports.services, 'records'])].sort()
      : derivedSupports.services,
  }

  // `requires` is authored only, and emitted only when authored (`composeRequires`): its
  // presence tells a reader the `supports` beside it is complete. It is unioned into `supports`.
  const requires = composeRequires(identity.requires)
  const supports = composeSupports(identity.supports, derived, requires)
  reportSupports(srcDir, identity.supports, derived, supports.supports, identity.requires)

  // The foundation's name, by the one rule every reader shares (`foundation-name.js`):
  // `main.js`'s `name`, else `package.json`'s. ⚠️ Until 2026-09-21 the `main.js` value
  // was described here as "editor-facing identity", as if a display name — but it is
  // the name that registers, and the only name the framework sends.
  const { name } = foundationNameOf({ config: foundationConfig, pkg: identity })

  return {
    _self: {
      ...configWithoutExtension,
      ...identity,
      ...supports,
      ...(requires && { requires }),
      ...(name && { name }),
      ...(foundationConfig.description && { description: foundationConfig.description }),
      ...(defaultLayout && { defaultLayout }),
      ...(isExtension && { role: 'extension' }),
      // The build's fact, last: which form the entries below hold.
      schemaFormat: SCHEMA_FORMAT,
    },
    // Layout metadata (full, for editor)
    ...(Object.keys(dataSchemas).length > 0 && { dataSchemas }),
    ...(Object.keys(mappings).length > 0 && { _mappings: mappings }),
    ...(Object.keys(compute).length > 0 && { _compute: compute }),
    ...(Object.keys(tools).length > 0 && { _tools: tools }),
    ...(Object.keys(agents).length > 0 && { _agents: agents }),
    ...(Object.keys(layouts).length > 0 && { _layouts: layouts }),
    ...components,
  }
}

/**
 * Get list of section type names
 *
 * @param {string} srcDir - Source directory
 */
export async function getExposedComponents(srcDir) {
  const components = await discoverComponents(srcDir)
  return Object.keys(components)
}

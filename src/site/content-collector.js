/**
 * Content Collector
 *
 * Collects site content from a site directory structure:
 * - site.yml: Site configuration
 * - pages/: Directory of page folders
 *   - page.yml: Page metadata
 *   - *.md: Section content with YAML frontmatter
 * - layout/: Layout panel folders (header, footer, left, right)
 *
 * Section frontmatter reserved properties:
 * - type: Component type (e.g., "Hero", "Features")
 * - hidden: `true` hides the section wherever a page is shown — a published build, and `uniweb dev`
 *   unless started with `--hidden` (`withoutHidden`)
 * - props: Additional component props (merged with other params)
 * - fetch: The section's binding — names a query (query, as, where, sort, limit, current,
 *   prerender, detailPage); `query:` is its shorthand
 *
 * Uses @uniweb/content-reader for markdown → ProseMirror conversion.
 *
 * @module @uniweb/build/site
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { overlayProblems } from './background-check.js'
import { siteQueries, foundationSections } from './queries-config.js'
import { isSectionKey } from '@uniweb/schemas/section'
import { parseNumericPrefix, compareByNumericPrefix } from '../utils/numeric-prefix.js'
import { isMarkdownFile, isIgnoredFolder } from '../utils/content-files.js'
import { sectionFilesNamedTwice, describeSectionsNamedTwice } from './section-files.js'
import { readLayoutFolder, DEFAULT_LAYOUT, layoutAreaRoute } from './layout-folder.js'
import { mountEntriesOf } from './mount-entries.js'
import { basename, join, parse, relative, resolve, sep } from 'node:path'
import { existsSync, statSync, realpathSync, readdirSync } from 'node:fs'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { collectSectionAssets, mergeAssetCollections, collectConfigAssets, disambiguateAssetRefs } from './assets.js'
import { collectSectionIcons, mergeIconCollections, buildIconManifest, refuseRetiredIconKey } from './icons.js'
import { normalizeHideIn, dropUnpublishedPages, dropHiddenSections } from './nav-visibility.js'
import { warnOfDuplicatePageIds } from './duplicate-page-ids.js'
import { parseFetchConfig, toFetchList } from './data-fetcher.js'
import { resolveExtensionUrls } from './extension-urls.js'
import { buildTheme, extractFoundationVars } from '../theme/index.js'
import { resolveDefaultLocale, resolvePublishableLocales, validateLanguageConfig, pageRouteQuery, currentFor } from '@uniweb/core'
import { authoredRedirectTarget } from '@uniweb/core/resolve-route'
import { parentRouteOf } from '@uniweb/core/route-match'
import { compareVersionFolders, isVersionFolder } from '@uniweb/projections/versions'
import { parseFrontmatter } from '../utils/frontmatter.js'
import { noteSectionFile, rewriteFileLinks } from './file-links.js'
import { valuesCutByComment } from '../utils/yaml-comment-trap.js'
import { parseGrid } from '@uniweb/schemas/grid'
import { namedLanguages } from '../i18n/locales.js'
import { runtimeServicesConfig, refuseRetiredServiceKeys, refuseUnreadableServices } from '../uwx/services-request.js'
import { readBlueprint, refuseUnreadableBlueprint, siteBlueprintChecks, refuseMisfitMappings } from '../uwx/blueprint.js'
import { siteSelfScope } from '../uwx/self-scope.js'
import { refuseUnreadableAddress } from './site-address.js'
import { warnOutsideVocabulary } from './vocabulary-warnings.js'
import { warnPlacementsNotOffered } from './placement-warnings.js'
import { extensionSectionTypes, noteUnknownSectionType } from './unknown-section-type.js'
import { noteSubroutes } from './subroute-pages.js'
import { atomicPageConfig, isAtomicPageKey, warnPageKeysNamingParams } from './page-settings.js'
import { noteParamsNamedForContent } from './params-named-for-content.js'
import { markdownToProseMirror } from '@uniweb/content-reader'

/**
 * The multi-segment route folder — ONE fixed spelling, ruled 2026-09-04 [Diego].
 * `[...slug]`, `[...rest]` and a bare `[...]` are NOT the marker: an author does
 * not name how the URL is parsed. The capture is split by the runtime into the
 * standard `:path` / `:dir` / `:slug` variables (`@uniweb/core/route-match`).
 */
const CATCH_ALL_FOLDER = '[...path]'

/**
 * The site-level `fetcher:` vocabulary the default fetcher used to read —
 * `baseUrl`, `headers`, `envelope`, `supports`, `request` — was RETIRED on
 * 2026-09-04 [Diego]: a third-party endpoint is a foundation TRANSPORT, never a
 * knob on the runtime every site loads. What stays under `fetcher:` is the
 * site's SELECTION of transports (`transports:`) and the binding config a named
 * transport reads (`fetcher.<name>:`). A retired key is dropped from the payload
 * and said out loud, once, because silently ignoring it is the failure class
 * this seam exists to remove: the author's backend simply stops being reached.
 */
const RETIRED_FETCHER_KEYS = ['baseUrl', 'headers', 'envelope', 'supports', 'request']
let warnedRetiredFetcher = false
function warnRetiredFetcherKeys(fetcher) {
  if (!fetcher || typeof fetcher !== 'object' || Array.isArray(fetcher)) return fetcher
  const retired = RETIRED_FETCHER_KEYS.filter((k) => k in fetcher)
  if (retired.length === 0) return fetcher
  if (!warnedRetiredFetcher) {
    warnedRetiredFetcher = true
    console.warn(
      `[uniweb] site.yml fetcher: ${retired.map((k) => `\`${k}\``).join(', ')} ` +
        `${retired.length === 1 ? 'is' : 'are'} retired and ignored. The default fetcher reads a ` +
        `site's own files and a host's records lane; a backend of your own is reached through a ` +
        `foundation transport (docs: development/data-sources.md). Kept: ` +
        `\`fetcher.transports\` and a transport's own binding config.`
    )
  }
  const kept = {}
  for (const [k, v] of Object.entries(fetcher)) if (!RETIRED_FETCHER_KEYS.includes(k)) kept[k] = v
  return kept
}

/**
 * Check if a folder name represents a dynamic route (e.g., [slug], [id], [...path])
 * @param {string} folderName - The folder name to check
 * @returns {boolean}
 */
function isDynamicRoute(folderName) {
  return folderName === CATCH_ALL_FOLDER || /^\[(\w+)\]$/.test(folderName)
}

/** Is this the multi-segment route folder? */
function isCatchAllRoute(folderName) {
  return folderName === CATCH_ALL_FOLDER
}

/**
 * Extract the parameter name from a dynamic route folder (e.g., [slug] → slug).
 *
 * `[...path]` yields `slug`: the record is delivered by its handle — the LAST
 * segment of the capture — exactly as under `[slug]`, so a query written for
 * one route kind behaves the same under the other.
 * @param {string} folderName - The folder name (e.g., "[slug]")
 * @returns {string|null} The parameter name or null if not a dynamic route
 */
function extractRouteParam(folderName) {
  if (isCatchAllRoute(folderName)) return 'slug'
  const match = folderName.match(/^\[(\w+)\]$/)
  return match ? match[1] : null
}

/** `?` starts a URL's query, `#` its fragment and `%` an escape. */
const URL_CHARACTER = /[?#%]/

/**
 * A route holds none of a URL's own characters [Diego, 2026-11-02]. Without them a route goes into
 * a link as it is, whoever writes the link: kit, the runtime, or a foundation's own
 * `href={page.route}`. With one, the page still answered and the links to it broke:
 * `/What-is-this?` was linked as `/What-is-this`, and `/C#-guide` as `/C` and a fragment.
 *
 * Every place a route is made asks this, on a build and on a push: a folder's name
 * (`assertRouteFolder`), a page file's name (`folderModePageFiles`), a page's `slug:`
 * (`buildRouteTranslations`, and the push's `localizeRouteSlugs`) and `site.yml`'s
 * `i18n.routeTranslations` (`collectSiteContent`, and the push's `localizeRouteSlugs`).
 *
 * @param {string} value - the name, slug or route
 * @param {string} what - says where it is, with the value, e.g. "a folder named `faq?`"
 */
export function refuseUrlCharacters(value, what) {
  const found = typeof value === 'string' ? value.match(URL_CHARACTER) : null
  if (!found) return
  throw new Error(
    `[uniweb] pages: ${what} holds \`${found[0]}\`, and a route can't hold \`?\`, \`#\` or \`%\`: ` +
      `a URL reads them as its own, so every link to the page would break. Rename it without them.`
  )
}

/**
 * `site.yml`'s `i18n.routeTranslations`, `{ <locale>: { <canonical route>: <its route there> } }`,
 * refused when a route in it holds `?`, `#` or `%` (`refuseUrlCharacters`).
 *
 * @param {*} map
 */
export function refuseUrlCharactersInTranslations(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return
  for (const [locale, table] of Object.entries(map)) {
    if (!table || typeof table !== 'object' || Array.isArray(table)) continue
    for (const [canonical, shown] of Object.entries(table)) {
      refuseUrlCharacters(shown, `\`site.yml\`'s \`i18n.routeTranslations.${locale}\` gives ${canonical} the route \`${shown}\`, which`)
    }
  }
}

/**
 * Folders the build refuses on a route, ruled 2026-09-11 [Diego]:
 *
 *   - `[dir]` and `[path]` — `:dir` and `:path` are route variables every
 *     parametric page already has, so a folder by either name would make one
 *     name mean two values (and `[path]` is most often a mistyped `[...path]`);
 *   - any folder inside a `[...path]` folder — the catch-all takes the rest of
 *     the URL, so a page below it has a route (`/docs/:path*\/edit`) that can
 *     never match. A folder that holds something other than a page is named
 *     with a leading `_`, which the walk skips.
 *
 * ⛔ And a bracketed name that is no parametric marker (2026-09-14) — `[...slug]`,
 * `[...rest]`, `[...]`, `[my-id]`. It matched neither `[...path]` nor `[name]`, so it
 * built a STATIC page whose route kept the brackets (`/docs/[...slug]`), and the sync
 * push carried it as a parametric page named `...slug` — two answers, neither meant.
 *
 * @param {string} name - the folder's name
 * @param {string} parentRoute - the route of the folder it sits in
 */
function assertRouteFolder(name, parentRoute) {
  refuseUrlCharacters(name, `a folder named \`${name}\``)
  if (name === '[dir]' || name === '[path]') {
    const hint = name === '[path]' ? ' Did you mean `[...path]`, which captures a path of any depth?' : ''
    throw new Error(
      `[uniweb] pages: a folder cannot be named \`${name}\` — \`:${name.slice(1, -1)}\` is a route ` +
        `variable every parametric page already has.${hint}`
    )
  }
  if (name.startsWith('[') && name.endsWith(']') && !isDynamicRoute(name)) {
    throw new Error(
      name.startsWith('[...')
        ? `[uniweb] pages: a folder cannot be named \`${name}\` — capturing the rest of the URL is spelled \`[...path]\`.`
        : `[uniweb] pages: a folder cannot be named \`${name}\` — a parametric folder's name is letters, digits and \`_\`, e.g. \`[slug]\`.`
    )
  }
  if (typeof parentRoute === 'string' && /\/:[A-Za-z0-9_-]+\*(\/|$)/.test(parentRoute)) {
    throw new Error(
      `[uniweb] pages: \`${name}\` sits inside a \`[...path]\` folder (${parentRoute}). The catch-all ` +
        `takes the rest of the URL, so a page below it could never be reached. Move it beside the ` +
        `\`[...path]\` folder, or name it \`_${name}\` if it holds something other than a page.`
    )
  }
}

/**
 * The route param a page nested inside a parametric page binds — its nearest
 * parametric ancestor's, the DEEPEST `:param` of the route it sits under. Null
 * when no ancestor is parametric.
 *
 * @param {string} parentRoute
 * @returns {string|null}
 */
function inheritedRouteParam(parentRoute) {
  if (typeof parentRoute !== 'string') return null
  const params = [...parentRoute.matchAll(/:([A-Za-z0-9_-]+)(?=\/|$)/g)].map((m) => m[1])
  return params.length ? params[params.length - 1] : null
}

/**
 * ⛔ `versions:` is retired. A build used to move the latest version's pages out of its folder and
 * read each version's label from this key, and a site published to a backend did neither. A version's
 * URL is its folder now, on every lane, and its label is its own page's `title`.
 */
function refuseVersionsKey(folderYml, pageYml, dirPath) {
  if (folderYml.versions === undefined && pageYml.versions === undefined) return
  const file = relative(process.cwd(), join(dirPath, folderYml.versions !== undefined ? 'folder.yml' : 'page.yml'))
  throw new Error(
    `[uniweb] ${file}: \`versions:\` is retired. A version is a folder named like \`v1\`, labelled by the ` +
      `\`title\` in its own page.yml, and the pages beside those folders are the latest. Move the latest ` +
      `version's pages up beside the folders, and delete this key. A foundation that draws versions needs ` +
      `the new \`useVersion\` too: \`versions\`, \`currentVersion\` and \`hierarchy\` are what it reads now, and ` +
      `\`versionedScopes\` and \`getVersionUrl\` are gone, so a section still reading those fails to render. ` +
      `See https://uniweb.io/docs/reference/versioning`
  )
}

/**
 * Version folders after the pages beside them, newest first, so a folder with no content of its own
 * leads to the latest pages rather than the oldest. An `order:` still comes first.
 */
function versionFoldersLast(a, b) {
  const [left, right] = [isVersionFolder(a), isVersionFolder(b)]
  if (left && right) return compareVersionFolders(a, b)
  return left ? 1 : right ? -1 : 0
}

/**
 * An id an author wrote — a page's `id:` in `page.yml`, a section's in its frontmatter — as the
 * string it names. YAML reads `id: 404` as a number, and an id is never one: a `page:404` link
 * names the string, and a store holds a stable id as text.
 *
 * ⛔ *Until 2026-10-24 the parsed value was kept, so a page with `id: 404` matched no `page:`
 * link, and a push sent its stable id as a number, which a backend refuses (measured that day:
 * HTTP 400, "item.data.stable_id must be a string").*
 *
 * @param {*} value
 * @returns {string|null} null for an id not written, or written empty
 */
export function authoredId(value) {
  return value === undefined || value === null || value === '' ? null : String(value)
}

/**
 * `query:` — the shorthand for `fetch: { query }`, at every level that declares
 * data: a section's frontmatter, `page.yml`, `folder.yml` and `site.yml`, on the
 * build and on the sync push alike. It names a query, or a list of them — "fetch
 * each", one `content.data` key per name (see `parseFetchConfig` for why a
 * declaration is plural and why that says nothing about request count). Anything
 * richer — a `limit`, a `where`, a source — is `fetch:`.
 *
 * ⛔ `data:` WAS THIS KEY until 2026-09-11 [Diego], and it is REFUSED, not
 * ignored: in frontmatter an unreserved key becomes a section param, so a stale
 * `data:` would render an empty section and say nothing. The word stays where it
 * names the data itself — a section type's `meta.js` `data:` (the shape of each
 * `content.data` key, which fetches nothing) and `content.data`.
 *
 * ⛔ `query:` beside `fetch:` is refused too. It was silent — `fetch:` won, and
 * the other declaration was dropped with nothing saying so.
 *
 * @param {Object|null|undefined} config - the level's authored config
 * @param {string} where - the file it was authored in, for the message
 * @returns {Object|Array<Object>|undefined} the level's `fetch:` declaration, as authored
 */
export function declaredFetch(config, where) {
  checkDeclaration(config, where)
  return config?.fetch ?? fetchFromQueryShorthand(config?.query)
}

/** `parseFetchConfig`'s arguments for a level: its declaration, the file it sits in, and the level. */
const fetchIn = (config, where, level) => [declaredFetch(config, where), where, { level }]

/**
 * The refusals `declaredFetch` makes, alone — for a reader that must keep the
 * desugaring inline (the sync push's `settings.fetch`, whose sources
 * `scripts/gen-emit-surface.mjs` reads off the expression).
 *
 * @param {Object|null|undefined} config
 * @param {string} where
 */
export function checkDeclaration(config, where) {
  if (!config || typeof config !== 'object') return
  if (config.data !== undefined) {
    const other = config.query !== undefined ? 'query' : config.fetch !== undefined ? 'fetch' : null
    throw new Error(
      other
        ? `[uniweb] ${where}: \`data:\` is retired, and this file already declares \`${other}:\` — delete the \`data:\` line.`
        : `[uniweb] ${where}: \`data:\` is retired — the shorthand for \`fetch: { query }\` is now \`query:\`. ` +
            `Write \`query: ${formatQueryNames(config.data)}\`.`
    )
  }
  if (config.query !== undefined && config.fetch !== undefined) {
    throw new Error(
      `[uniweb] ${where}: declare \`query:\` or \`fetch:\`, not both — \`query: x\` is the shorthand for \`fetch: { query: x }\`.`
    )
  }
  if (config.query !== undefined && !isQueryNames(config.query)) {
    const declaring = config.query && typeof config.query === 'object' && !Array.isArray(config.query)
    throw new Error(
      `[uniweb] ${where}: \`query:\` takes a query name or a list of names; anything richer is \`fetch:\` — ` +
        `e.g. \`fetch: { query: articles, limit: 3 }\`.` +
        (declaring ? ' Declaring queries? That is `queries:` (in site.yml) or queries.yml.' : '')
    )
  }
}

/**
 * Desugar a `query:` value: `team` → `{ query: 'team' }`, `[team, articles]` →
 * one config per name. ⛔ Before 2026-09-02 a list kept `[0]` and dropped the rest
 * silently — an author writing a list got one dataset and a section rendering
 * empty.
 *
 * @param {string|Array<string>|undefined|null} query - already checked (`checkDeclaration`)
 * @returns {Object|Array<Object>|undefined}
 */
export function fetchFromQueryShorthand(query) {
  if (query === undefined || query === null) return undefined
  if (Array.isArray(query)) return query.map((name) => ({ query: name }))
  return { query }
}

const isQueryName = (name) => typeof name === 'string' && name.trim() !== ''
const isQueryNames = (value) =>
  isQueryName(value) || (Array.isArray(value) && value.length > 0 && value.every(isQueryName))
const formatQueryNames = (value) =>
  isQueryNames(value) ? (Array.isArray(value) ? `[${value.join(', ')}]` : value) : '<name>'

/**
 * ⚠️ A `current:` NOTHING WILL READ — said once per binding. `current:` follows the query a
 * section's fetch names (`currentFor`, `@uniweb/core`, ruled 2026-09-14): on a page with a
 * route query (`pageRouteQuery`) it is read on a fetch of that query or of any other, so it
 * goes unread on a page with none — a static page, a parametric page whose sections name
 * different queries with nothing above them, a layout area. There the runtime ignores it,
 * and the author would see the section deliver its list as though the line were not there.
 * ⛔ Until 2026-09-14 this warned by key, as the runtime then read it: on any key but the
 * route query's.
 *
 * @param {Array<Object>} pages - collected pages, parents linked
 * @param {Object} layouts - collected layout areas (never on a parametric route)
 * @param {Object|Array|null} siteFetch - the parsed site fetch
 */
function warnUnreadCurrent(pages, layouts, siteFetch) {
  const byRoute = new Map(pages.map((p) => [p.route, p]))
  const access = {
    routeOf: (p) => p.route,
    parentOf: (p) => (p.parent ? byRoute.get(p.parent) ?? null : null),
    fetchOf: (p) => p.fetch,
    sectionsOf: (p) => p.sections,
    site: siteFetch,
  }
  const check = (sections, where, routeOf) => {
    for (const section of sections || []) {
      for (const one of toFetchList(section.fetch)) {
        if (one?.current === undefined) continue
        const route = routeOf()
        if (currentFor(one, route) !== null) continue
        console.warn(
          `[uniweb] ${where}: \`current: ${one.current}\` on content.data.${one.as} is ignored — it applies on a ` +
            `section of a parametric page, to a fetch that names a query` +
            (route ? ` (this page's URL names one of \`${route.key}\`).` : '; this page has none.')
        )
      }
      check(section.subsections, where, routeOf)
    }
  }
  for (const page of pages) {
    let route
    check(page.sections, page.route, () => (route === undefined ? (route = pageRouteQuery(page, access) ?? null) : route))
  }
  for (const [name, areas] of Object.entries(layouts || {})) {
    for (const [area, areaPage] of Object.entries(areas || {})) {
      check(areaPage?.sections, `layout ${name}/${area}`, () => null)
    }
  }
}

/**
 * Malformed YAML met during the current collect.
 *
 * ⛔ **A PARSE FAILURE USED TO BE A `console.warn` AND AN EMPTY OBJECT**, and
 * this function reads `site.yml`, `page.yml`, `folder.yml`, `theme.yml` and
 * every section's frontmatter — i.e. every configuration surface an author
 * writes. So a single typo silently discarded that file's entire contribution:
 * page order, nesting, `sections:`, `query:` declarations, theme. **The build
 * succeeded and shipped a site missing what the author asked for**, with one
 * line on stderr that named no file.
 *
 * ⭐ **Collected rather than thrown at the point of failure, on purpose.**
 * Throwing from `parseYaml` would end the collect at the FIRST bad file, so an
 * author with three typos fixes one, rebuilds, and learns about the next.
 * Accumulating lets `collectSiteContent` report every one at once and then
 * decide, which is also where the `strict` flag already lives.
 *
 * ⚠️ **Module-scoped, so it assumes one collect at a time in a process.** True
 * of the production path (`build-site-data.js` runs one) and harmless in dev,
 * where the outcome is a warning either way and an interleaved rebuild can only
 * mis-attribute a message. Do not read this as a general-purpose registry.
 */
let yamlFailures = []

/**
 * The foundation's section types for the current collect — its schema, each
 * type's entry by name (`foundationSections`) — so a section's file can be told
 * when it asks for a placement its type does not honour
 * (`./placement-warnings.js`). Null when the foundation is not at hand. Set once
 * per collect, and module-scoped for the reason `yamlFailures` gives.
 */
let sectionTypes = null

/** The site being collected, so a warning names a file as its author sees it. Reset per collect, as `yamlFailures` is. */
let collectRoot = null

/** The section types the site's workspace extensions offer, and whether it loads one whose types only the runtime knows (`./unknown-section-type.js`). */
let collectExtensions = { names: new Set(), unread: 0 }

/**
 * What this collect has told about each file. A push reads every file again after its collect
 * (`../uwx/site.js`, through `processMarkdownFile`), so each note on a file is said once, not once
 * per read. Reset per collect, so a dev rebuild says again what still holds.
 */
let toldAbout = new Set()

/**
 * Say each value the file's YAML cut short at a `#` its author meant as part of it — a
 * gradient, a color (`../utils/yaml-comment-trap.js`). A warning, not a failure: the YAML is
 * valid, and the site builds without the value, as it did before anything said so.
 */
function warnCutByComment(text, parsed, file) {
  for (const { message } of valuesCutByComment(text, parsed)) {
    console.warn(`[content-collector] ${collectRoot ? relative(collectRoot, file) : file}: ${message}`)
  }
}

/**
 * Parse YAML, recording a failure against the file it came from.
 *
 * @param {string} yamlString
 * @param {string} source - path or label of the file this text came from. It is
 *   the whole point of the record: the old message named nothing, so an author
 *   with a typo learned only that *some* YAML somewhere was bad.
 * @returns {Object} the parsed value, or `{}` when it could not be parsed
 */
function parseYaml(yamlString, source = '<unknown>') {
  try {
    const parsed = yaml.load(yamlString, YAML_OPTIONS) || {}
    warnCutByComment(yamlString, parsed, source)
    return parsed
  } catch (err) {
    yamlFailures.push({ source, message: err.message })
    console.warn(`[content-collector] YAML parse error in ${source}: ${err.message}`)
    return {}
  }
}

/**
 * Read and parse a YAML file
 */
async function readYamlFile(filePath) {
  try {
    const content = await readFile(filePath, 'utf8')
    return parseYaml(content, filePath)
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    throw err
  }
}

/**
 * Check if a filename uses the @ prefix (child section convention).
 * @-prefixed files are excluded from auto-discovered top-level sections —
 * they exist to be nested under a parent via `nest:` in page.yml.
 */
function isChildSection(filename) {
  return filename.startsWith('@')
}

/**
 * Strip leading @ characters from a filename to get the section name.
 * @card-a → card-a, @@sub-item → sub-item
 */
function stripAtPrefix(filename) {
  return filename.replace(/^@+/, '')
}

/**
 * Workspace-root content profiles, dispatched on the top-level config filename.
 *
 * - `site.yml` → site profile: content under `pages/`, page mode (multiple
 *   sections per page) by default, ordering field is `pages:`. The historical
 *   default; used for websites.
 * - `document.yml` → document profile: content under `content/`, folder mode
 *   (each .md file is its own page/chapter) by default, ordering field is
 *   `content:` (with `pages:` accepted as a fallback alias). Used by document
 *   tools like unipress where the natural noun is "content" / "chapter."
 *
 * Per-folder folder.yml/page.yml overrides keep working in both profiles —
 * the profile sets workspace-root defaults; per-folder configs take precedence.
 * An explicit `paths: { pages: ... }` in either config also overrides the
 * default content directory.
 *
 * Internal mode values match readFolderConfig: 'pages' (folder mode), 'sections' (page mode).
 */
const CONTENT_PROFILES = {
  'site.yml':     { contentDir: 'pages',   defaultMode: 'sections', orderField: 'pages' },
  'document.yml': { contentDir: 'content', defaultMode: 'pages',    orderField: 'content' }
}

// Short profile aliases, so a caller that knows its own context can select
// the profile explicitly (collectSiteContent's `profile` option) instead of
// inferring it from the config filename. unipress — always a document tool —
// uses this so an author can name a variant config anything (book.yml,
// print.yml) without it being misread as a site.
const PROFILE_ALIASES = {
  document: CONTENT_PROFILES['document.yml'],
  site: CONTENT_PROFILES['site.yml']
}

function getContentProfile(configFile) {
  return CONTENT_PROFILES[configFile] || CONTENT_PROFILES['site.yml']
}

/**
 * Read folder configuration, determining content mode from config file presence.
 *
 * - folder.yml present → folder mode (md files are child pages)
 * - page.yml present → page mode (md files are sections of this page)
 * - Neither → inherit mode from parent
 *
 * Internal mode values: 'pages' (folder mode), 'sections' (page mode)
 *
 * @param {string} dirPath - Directory path
 * @param {string} inheritedMode - Mode inherited from parent ('sections' or 'pages')
 * @returns {Promise<{config: Object, mode: string, source: string}>}
 */
async function readFolderConfig(dirPath, inheritedMode) {
  const folderYml = await readYamlFile(join(dirPath, 'folder.yml'))
  const pageYml = Object.keys(folderYml).length > 0 ? {} : await readYamlFile(join(dirPath, 'page.yml'))
  refuseVersionsKey(folderYml, pageYml, dirPath)
  const { mode, source } = folderContentMode(folderYml, pageYml, existsSync(join(dirPath, 'folder.yml')), inheritedMode)
  return { config: source === 'folder.yml' ? folderYml : source === 'page.yml' ? pageYml : {}, mode, source }
}

/**
 * A folder's content mode from its two config files — `readFolderConfig`'s rule, as a pure
 * function, so a synchronous reader applies the same one: the pull, which must know which pages
 * a folder's `.md` files are (`uwx/page-files.js`).
 *
 * - a `folder.yml` with keys → folder mode
 * - else a `page.yml` with keys → page mode
 * - else an empty `folder.yml` → folder mode (its presence is the declaration)
 * - else the parent's mode
 *
 * @param {object|null} folderYml - the parsed `folder.yml`, or empty
 * @param {object|null} pageYml - the parsed `page.yml`, or empty
 * @param {boolean} hasFolderYml - whether a `folder.yml` exists at all
 * @param {string} inheritedMode - 'sections' or 'pages'
 * @returns {{ mode: string, source: string }}
 */
export function folderContentMode(folderYml, pageYml, hasFolderYml, inheritedMode) {
  if (folderYml && Object.keys(folderYml).length > 0) return { mode: 'pages', source: 'folder.yml' }
  if (pageYml && Object.keys(pageYml).length > 0) return { mode: 'sections', source: 'page.yml' }
  if (hasFolderYml) return { mode: 'pages', source: 'folder.yml' }
  return { mode: inheritedMode, source: 'inherited' }
}

/**
 * Whether a mount target holds anything this collector would read.
 *
 * A mount declares "pages come from here." An existing, readable directory is
 * not the same claim — an uninitialized git submodule is exactly that, and it
 * is the state a plain `git clone` leaves one in. So look for content the walk
 * would actually pick up: a folder to recurse into, a markdown file, or a
 * folder/page config. README.md deliberately does not count; isMarkdownFile
 * excludes it as repo documentation.
 *
 * @param {string} dirPath - Absolute path to the mount target
 * @returns {boolean}
 */
function mountHasContent(dirPath) {
  let entries
  try {
    entries = readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return false
  }

  return entries.some(entry => {
    const { name } = entry
    if (name.startsWith('.') || isIgnoredFolder(name)) return false
    if (entry.isDirectory()) return true
    return isMarkdownFile(name) || name === 'folder.yml' || name === 'page.yml'
  })
}

// The one definition of a mount key, a leaf (`./mount-entries.js`), re-exported for its readers here.
export { mountEntriesOf }

/**
 * Extract page mounts from site.yml paths: config.
 *
 * Keys like `pages/docs: ../../../docs` map a route segment to an external
 * directory. All validation happens upfront before any page collection begins.
 *
 * @param {Object} pathsConfig - The paths: object from site.yml
 * @param {string} sitePath - Absolute path to the site directory
 * @param {string} pagesPath - Resolved absolute path to the pages directory
 * @param {Object} [options]
 * @param {boolean} [options.strict=false] - Treat a mount that contributes no
 *   pages as an error rather than a warning. Dev is forgiving — an empty folder
 *   is normal the moment an author creates one. A build is not: shipping a route
 *   with nothing under it is never what was meant.
 * @returns {Map<string, string>|null} Route segment → canonical absolute path, or null
 */
function resolveMounts(pathsConfig, sitePath, pagesPath, { strict = false } = {}) {
  if (!pathsConfig || typeof pathsConfig !== 'object') return null

  // Extract entries with "pages/" prefix (e.g., "pages/docs": "../../../docs")
  const mountEntries = mountEntriesOf(pathsConfig)

  if (mountEntries.length === 0) return null

  const resolved = new Map()
  const canonicalPagesPath = existsSync(pagesPath) ? realpathSync(pagesPath) : resolve(pagesPath)

  for (const [routeSegment, relativePath] of mountEntries) {
    // Validate route segment (simple name, no slashes, no special chars)
    if (!routeSegment || routeSegment.includes('/') || routeSegment.startsWith('.') || routeSegment.startsWith('_')) {
      throw new Error(
        `[content-collector] Invalid mount "pages/${routeSegment}" in site.yml paths.\n` +
        `  The segment after "pages/" must be a simple name (no slashes, dots, or underscores prefix).`
      )
    }

    // ⛔ A mount is its folder. `{ path, writable }` was its form for part of 2026-11-04; whether a pull
    // writes into a mount is no setting now, so the object is refused, saying what replaced it.
    if (relativePath !== null && typeof relativePath === 'object' && !Array.isArray(relativePath)) {
      const named = typeof relativePath.path === 'string' && relativePath.path ? relativePath.path : '../docs'
      throw new Error(
        `[content-collector] The mount "pages/${routeSegment}" in site.yml paths is an object. A mount is its folder: \`pages/${routeSegment}: ${named}\`.\n` +
        `  \`writable\` is retired: a pull writes the app's edits into a mounted folder wherever it can merge them — a folder of the site's repository, or of a submodule — and holds them where it cannot.`
      )
    }
    if (typeof relativePath !== 'string' || !relativePath) {
      throw new Error(
        `[content-collector] The mount "pages/${routeSegment}" in site.yml paths names no folder.\n` +
        `  Give it one: \`pages/${routeSegment}: ../docs\`.`
      )
    }

    const absolutePath = resolve(sitePath, relativePath)

    // Check existence
    if (!existsSync(absolutePath)) {
      throw new Error(
        `[content-collector] External pages path does not exist: ${absolutePath}\n` +
        `  Declared in site.yml: pages/${routeSegment}: ${relativePath}`
      )
    }

    // Check it's a directory
    if (!statSync(absolutePath).isDirectory()) {
      throw new Error(
        `[content-collector] External pages path is not a directory: ${absolutePath}\n` +
        `  Declared in site.yml: pages/${routeSegment}: ${relativePath}`
      )
    }

    // Existing, readable, and empty — which is what a mount looks like when its
    // git submodule was never fetched. Every check above passes and the route
    // builds with nothing under it, so say so rather than shipping the silence.
    if (!mountHasContent(absolutePath)) {
      const detail =
        `External pages path is empty: ${absolutePath}\n` +
        `  Declared in site.yml: pages/${routeSegment}: ${relativePath}\n` +
        `  The "${routeSegment}" route will have no pages under it.\n` +
        `  If this is a git submodule: git submodule update --init --recursive`

      if (strict) {
        throw new Error(`[content-collector] ${detail}`)
      }
      console.warn(`[content-collector] ${detail}`)
    }

    const canonical = realpathSync(absolutePath)

    // Reject node_modules
    if (canonical.includes(`${sep}node_modules${sep}`)) {
      throw new Error(
        `[content-collector] External pages path must not be inside node_modules: ${canonical}\n` +
        `  Declared in site.yml: pages/${routeSegment}: ${relativePath}`
      )
    }

    // Self-inclusion: must not overlap with site pages directory
    if (
      canonical === canonicalPagesPath ||
      canonical.startsWith(canonicalPagesPath + sep) ||
      canonicalPagesPath.startsWith(canonical + sep)
    ) {
      throw new Error(
        `[content-collector] External pages path overlaps with site pages directory:\n` +
        `  Path: ${canonical}\n` +
        `  Site pages: ${canonicalPagesPath}\n` +
        `  Declared in site.yml: pages/${routeSegment}`
      )
    }

    // Cross-mount overlap: no mount target should be ancestor/descendant of another
    for (const [otherKey, otherPath] of resolved) {
      if (
        canonical === otherPath ||
        canonical.startsWith(otherPath + sep) ||
        otherPath.startsWith(canonical + sep)
      ) {
        throw new Error(
          `[content-collector] External pages paths overlap:\n` +
          `  "pages/${routeSegment}" → ${canonical}\n` +
          `  "pages/${otherKey}" → ${otherPath}`
        )
      }
    }

    resolved.set(routeSegment, canonical)
  }

  return resolved.size > 0 ? resolved : null
}

/**
 * How a route read from a mount, a local folder of the same name, or both, is shaped: the two
 * configs layered, the mode it is read in, and the mode its children are walked in. ONE rule, for
 * the build's walk (`collectPagesRecursive`) and the push's (`uwx/site.js::orderedSubfolders`), so
 * a mounted route is the same page tree on both lanes.
 *
 * The configs LAYER rather than one replacing the other: the mounted repo declares what its content
 * is (ordering, title, how it nests), the local folder how this site presents it (layout, SEO, menu
 * visibility). Mode is not a config key — it comes from which config file exists — so it is not
 * spread: an explicit local declaration wins (a `page.yml` stub with its own markdown is a real
 * landing page above mounted children); otherwise the mount decides, because it owns the content.
 * A folder-mode route's children are walked in folder mode; a page-mode route's in the mount's own
 * mode when they come from one — it is the mount's tree — else in the route's.
 *
 * @param {string} name - the route segment
 * @param {{ config: object, mode: string, source: string }|null} local - the local folder's
 *   `readFolderConfig`, or null
 * @param {{ config: object, mode: string, source: string }|null} mounted - the mount target's
 *   `readFolderConfig`, or null
 * @param {string} contentMode - the mode of the level the route is on
 * @returns {{ dirConfig: object, dirMode: string, childMode: string }}
 */
export function layerMountedFolder(name, local, mounted, contentMode) {
  const dirConfig = mounted
    ? { title: mounted.config.title || name, ...mounted.config, ...local?.config }
    : local.config
  const dirMode = local && local.source !== 'inherited'
    ? local.mode
    : mounted?.mode ?? local?.mode ?? contentMode
  const childMode = dirMode === 'pages' ? 'pages' : mounted?.mode ?? dirMode
  return { dirConfig, dirMode, childMode }
}

/**
 * ⛔ A page with a `page.yml` of its own inside folder mode stops a site's build, and with it a push: in
 * folder mode each page is one `.md` file holding one section, so a page whose parent is in folder mode is
 * always that, and the app offers no second section there. A document's content (`document.yml`) is in
 * folder mode by default, and a chapter of several sections is a `page.yml` there, so this is a site's
 * rule only. A page of several sections, or a parametric one,
 * goes outside the folder. ⭐ One rule for the build's walk (`collectPagesRecursive`) and the push's
 * (`uwx/site.js::orderedSubfolders`), so a site that cannot build cannot sync either [Diego, 2026-11-04:
 * "we can agree with framework to forbid the case … We have never seen a need for it"]. ⛔ Until then a
 * `page.yml` there switched its folder back to page mode.
 *
 * @param {string} contentMode - the mode of the level the folder is on
 * @param {string} dirMode - the folder's own, from `layerMountedFolder`
 * @param {string} where - the folder, as the message names it
 */
export function refusePageInFolderMode(contentMode, dirMode, where) {
  if (contentMode !== 'pages' || dirMode !== 'sections') return
  throw new Error(
    `[uniweb] pages: \`${where}\` has a page.yml of its own inside folder mode, where each page is one \`.md\` ` +
      `file holding one section — a folder.yml above it puts it there. Make it one \`.md\` file, or move it out ` +
      `of the folder. A folder that holds no \`.md\` page of its own can take a page.yml instead of its folder.yml.`
  )
}

/**
 * A folder-mode folder's `.md` pages, in the order the build lists them: by filename (numeric
 * prefix first), then by the folder's own `pages:`. Each name is the page's slug — the filename
 * without its numeric prefix. Shared by the build's walk and the push's, so the sync lane sends the
 * pages the build makes, in the build's order.
 *
 * @param {string[]} entries - the folder's directory listing
 * @param {{ pages?: Array }} [orderConfig] - the folder's own config
 * @returns {{ files: Array<{ file: string, name: string }>, strict: Set<string>|null }} the pages
 *   in order, and the names a strict `pages:` lists (null when it is not strict)
 */
export function folderModePageFiles(entries, orderConfig) {
  const items = entries.filter(isMarkdownFile).sort(compareFilenames).map((file) => {
    const { name } = parse(file)
    refuseUrlCharacters(name, `a page file named \`${file}\``)
    return { file, name: parseNumericPrefix(name).name || name }
  })
  const parsed = Array.isArray(orderConfig?.pages) ? parseWildcardArray(orderConfig.pages) : null
  if (!parsed || parsed.mode === 'all') return { files: items, strict: null }
  return { files: applyWildcardOrder(items, parsed), strict: strictListNames(orderConfig) }
}

/**
 * A folder-mode level's children in one order: its `.md` pages, then its folders, each in the order
 * it already has, with its `pages:` over both, since that is one list. Shared by the build's walk
 * and the push's. ⛔ Until 2026-11-01 each kept to its own side, so `pages: [a, guides, b]` listed
 * `a`, `b`, `guides`, with no word about it.
 *
 * Sorted by rank, not picked by name, so a file and a folder of one name both stay.
 *
 * @template {{ name: string }} T
 * @param {T[]} files
 * @param {T[]} folders
 * @param {{ pages?: Array }} [orderConfig] - the level's own config
 * @returns {T[]}
 */
export function folderModeChildren(files, folders, orderConfig) {
  const children = [...files, ...folders]
  const parsed = Array.isArray(orderConfig?.pages) ? parseWildcardArray(orderConfig.pages) : null
  if (!parsed || parsed.mode === 'all') return children
  const before = parsed.before.map(extractItemName).filter(Boolean)
  const after = parsed.after.map(extractItemName).filter(Boolean)
  const rank = new Map([
    ...before.map((name, i) => [name, i]),
    ...after.map((name, i) => [name, before.length + 1 + i])
  ])
  const rankOf = (child) => rank.get(child.name) ?? before.length
  return children.sort((a, b) => rankOf(a) - rankOf(b))
}

/**
 * Parse numeric prefix from filename (e.g., "1-hero.md" → { prefix: "1", name: "hero" })
 * Supports:
 *   - Simple: "1", "2", "3"
 *   - Decimal ordering: "1.5" (between 1 and 2), "2.5" (between 2 and 3)
 */
/**
 * Extract the first H1 text from a ProseMirror document.
 * Returns null if no H1 is found.
 */
function extractH1(proseMirrorDoc) {
  const nodes = proseMirrorDoc?.content || proseMirrorDoc
  if (!Array.isArray(nodes)) return null

  for (const node of nodes) {
    if (node.type === 'heading' && node.attrs?.level === 1 && node.content) {
      return node.content.map(n => n.text || '').join('').trim() || null
    }
  }
  return null
}

/**
 * Prettify a slug into a human-readable title.
 * Strips a numeric prefix (`parseNumericPrefix`, the one rule), replaces hyphens with spaces, title-cases.
 * ⛔ Until 2026-11-04 it stripped by a rule of its own, so `2.5-setup` was titled "5 Setup".
 */
function prettifySlug(slug) {
  const stripped = parseNumericPrefix(slug).name
  return stripped
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * Resolve a page's display title when the author declared none.
 *
 * Keys on whether the node has content of its own — the property the page
 * payload already carries as `hasContent` — and deliberately NOT on which
 * config file declared the folder. `folder.yml` vs `page.yml` decides how a
 * directory's markdown is read; it says nothing about what the node IS, and
 * keying on it made a content-less group node's name depend on how it happened
 * to be declared. A `page.yml` folder with no markdown is the same group node
 * as a `folder.yml` one and renders identically in nav.
 *
 * A node with no sections of its own (a group/container node, a redirect stub)
 * has nothing to humanize from, so it shows the identifier the author actually
 * wrote — `v1` stays `v1`. A node with content falls back to the opening H1 of
 * its first section that publishes, and only then to a prettified slug.
 *
 * ⭐ "That publishes": a `hidden: true` section is a draft, so its heading never
 * titles the page — in dev as in a published build, so the title does not change
 * between them, and as a backend's publish does [2026-09-28]. A node whose sections
 * are all hidden takes the prettified slug.
 *
 * The runtime has no fallback of its own: an empty title renders empty. The
 * fill belongs here, at the producer, because `title` also feeds `<title>`,
 * `og:title`, `llms.txt` and the search index — a fix applied at render would
 * repair the nav row and leave the rest blank.
 *
 * @param {string|undefined} declaredTitle - Author-supplied title, if any
 * @param {string} segment - Route segment (directory or file name)
 * @param {Array|null} sections - The node's own sections, if any
 * @returns {string}
 */
function resolveDisplayTitle(declaredTitle, segment, sections) {
  if (declaredTitle) return declaredTitle
  if (!sections?.length) return segment
  const first = sections.find((section) => section?.hidden !== true)
  return extractH1(first?.content) || prettifySlug(segment)
}

/**
 * ⭐ A DOCUMENT FOLDER'S OWN REDIRECT OR REWRITE, from its `folder.yml`, as `processPage` reads a
 * `page.yml`'s. A page that redirects holds no section, so in folder mode it is a directory holding
 * only its `folder.yml`, as in page mode it is one holding only a `page.yml`. That is how a moved page
 * keeps its old address in either mode. The push sends it (`uwx/site.js::buildPageData`), a host serves
 * it (`resolveRoute`), and a pull writes it back (`uwx/site-project.js::pageRecordToYml`). ⛔ Until
 * 2026-11-21 neither container below read it: a hosted site redirected, while `uniweb dev` and a static
 * build showed an empty page there, as with a container's `fetch:` until 2026-09-11.
 *
 * @param {object} dirConfig - the folder's `folder.yml`
 * @param {string} route - the folder's route
 * @returns {object} the page fields its redirect or rewrite gives; none when it has neither
 */
function documentFolderRedirect(dirConfig, route) {
  // A relative redirect resolves against the page's own route — core's rule, as in `processPage`.
  if (dirConfig.redirect) return { redirect: authoredRedirectTarget(route, dirConfig.redirect), seo: { noindex: true } }
  if (dirConfig.rewrite) return { rewrite: dirConfig.rewrite, seo: { noindex: true } }
  return {}
}

/**
 * ⭐ A PAGE'S SETTINGS, read from its config by one rule: a `page.yml` or `folder.yml`, or the
 * frontmatter of a page that is one `.md` file (`page-settings.js`). Its title is the caller's,
 * worked out from what the page holds.
 *
 * ⛔ Until 2026-11-08 a page's `keywords:` was read by nothing here: a push sent it and a backend's
 * page stated it, while a static build left it out of the page, and so out of its head.
 *
 * @param {object} config - the page's settings as written
 * @param {string} title - the page's title
 * @returns {object} the page's setting fields, as the page payload carries them
 */
function pageSettingFields(config, title) {
  const seo = config.seo && typeof config.seo === 'object' && !Array.isArray(config.seo) ? config.seo : {}
  const keywords = Array.isArray(config.keywords) ? config.keywords.filter((k) => typeof k === 'string' && k) : config.keywords
  return {
    id: authoredId(config.id), // Stable page ID for page: links (survives reorganization)
    title,
    description: config.description || '',
    label: config.label || null, // Short label for navigation (defaults to title)
    ...((Array.isArray(keywords) ? keywords.length > 0 : typeof keywords === 'string' && keywords) ? { keywords } : {}),
    // Localized URL slug overrides: { <locale>: <segment> }. Compiled into
    // config.i18n.routeTranslations by collectSiteContent, then stripped from
    // the page payload (build is authoritative; runtime hydrates the map).
    ...(config.slug && typeof config.slug === 'object' && !Array.isArray(config.slug) ? { slug: config.slug } : {}),
    hidden: config.hidden || false, // Hide from all navigation
    hideIn: normalizeHideIn(config), // Named nav areas to suppress this page from
    // Knowledge page — content feeds AI pipeline instead of (or in addition to) rendering
    ...(config.knowledge != null ? { knowledge: config.knowledge } : {}),
    // Per-page section instrumentation opt-in. ⛔ PAGE-LEVEL ONLY, and it must
    // stay that way: a site-wide form would emit one event per section on every
    // page, whose cardinality a counter-based collector cannot store (measured:
    // ~160 distinct values against a 50-value cap folds ~70% into `(other)`).
    // Deliberately NOT part of the site → page → section cascade that
    // `prerender:` uses, even though that is the local convention — following it
    // would re-create the unscoped mode through the front door.
    // the tracking design, §10b.
    ...(config.trackSections != null ? { trackSections: config.trackSections } : {}),
    // A page that owns the path below its address: every address below it that reaches no page
    // below it is this page, in the state its code reads from the rest (`@uniweb/core/resolve-route`,
    // `subroute`). Only `true` says so.
    ...(config.subroutes === true ? { subroutes: true } : {}),
    seo: {
      noindex: seo.noindex || false,
      image: seo.image || null,
      ogTitle: seo.ogTitle || null,
      ogDescription: seo.ogDescription || null,
      canonical: seo.canonical || null,
      changefreq: seo.changefreq || null,
      priority: seo.priority || null
    }
  }
}

// ⭐ The rule now lives in `utils/numeric-prefix.js` — `records/folder.yml` needs the
// identical one, and a records reader cannot import this module without closing
// a cycle. Imported at the top; still re-exported below for existing callers.

/**
 * Compare filenames for sorting by numeric prefix.
 * Dots are treated as sub-level separators: 1, 1.5, 2, 2.5, etc.
 */
function compareFilenames(a, b) {
  const nameA = isChildSection(parse(a).name) ? stripAtPrefix(parse(a).name) : parse(a).name
  const nameB = isChildSection(parse(b).name) ? stripAtPrefix(parse(b).name) : parse(b).name
  return compareByNumericPrefix(nameA, nameB)
}

/**
 * Extract the name from a config array item.
 * Handles both string entries ("hero") and object entries ({ features: [...] }).
 * @param {*} item - Array item from sections: or pages: config
 * @returns {string|null} The name, or null if not a valid entry
 */
function extractItemName(item) {
  if (typeof item === 'string') return item
  if (typeof item === 'object' && item !== null) {
    const keys = Object.keys(item)
    if (keys.length === 1) return keys[0]
  }
  return null
}

/**
 * Parse a config array that may contain '...' rest markers.
 *
 * Returns structured info:
 * - mode 'strict': no '...' — only listed items visible in navigation
 * - mode 'inclusive': '...' present — pinned items + auto-discovered rest
 * - mode 'all': array is just ['...'] — equivalent to omitting config
 *
 * @param {Array} arr - Config array (may contain '...' strings and/or objects)
 * @returns {{ mode: 'strict'|'inclusive'|'all', before: Array, after: Array }|null}
 */
function parseWildcardArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null

  const firstRestIndex = arr.indexOf('...')
  if (firstRestIndex === -1) {
    return { mode: 'strict', before: [...arr], after: [] }
  }

  // Find last '...' index
  let lastRestIndex = firstRestIndex
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i] === '...') { lastRestIndex = i; break }
  }

  const before = arr.slice(0, firstRestIndex).filter(x => x !== '...')
  const after = arr.slice(lastRestIndex + 1).filter(x => x !== '...')

  if (before.length === 0 && after.length === 0) {
    return { mode: 'all', before: [], after: [] }
  }

  return { mode: 'inclusive', before, after }
}

/**
 * The names a level's strict `pages:` list gives, or null when its list isn't strict. A list without
 * `...` orders the pages it names and keeps every other page of the level routed and out of every
 * menu (`hideIn: ['*']`). One rule for the build, which hides those pages (`hideWhatTheListLeavesOut`),
 * the push, which sends them hidden (`uwx/site.js`), and the pull, which leaves that hiding to the
 * list (`uwx/site-project.js::strictListPlan`).
 *
 * @param {{ pages?: Array }} [orderConfig] - the level's own config
 * @returns {Set<string>|null}
 */
export function strictListNames(orderConfig) {
  const parsed = Array.isArray(orderConfig?.pages) ? parseWildcardArray(orderConfig.pages) : null
  return parsed?.mode === 'strict' ? new Set(parsed.before.map(extractItemName).filter(Boolean)) : null
}

/**
 * A mounted route's pages come from the mount, so a folder beside its local stub is never read. An
 * author's page simply isn't there, with no error, which is the worst way to learn it.
 */
async function warnOfLocalFoldersUnderAMount(localPath, name) {
  for (const entry of await readdir(localPath)) {
    if (isIgnoredFolder(entry)) continue
    if ((await stat(join(localPath, entry))).isDirectory()) {
      console.warn(`[content-collector] pages/${name}/${entry}/ is not read: pages/${name} is mounted, and a mounted route's pages come from the mount.`)
    }
  }
}

/**
 * A name in an order list that matches no page does nothing, and the list reads as if it worked:
 * every page is still there, in file order. The usual cause is a file's number, which isn't part of
 * its name, so `01-welcome` in a list names no page. Said here, or moving an entry changes nothing
 * and nobody knows why.
 */
function warnOfListedNamesThatMatchNothing(pageNames, parsed, dirPath) {
  const names = new Set(pageNames)
  for (const listed of [...parsed.before, ...parsed.after].map(extractItemName).filter(Boolean)) {
    if (names.has(listed)) continue
    const { name: withoutNumber } = parseNumericPrefix(listed)
    const hint = withoutNumber && names.has(withoutNumber) ? `: its name has no number, "${withoutNumber}"` : ''
    console.warn(`[content-collector] ${basename(dirPath)}: the page order lists "${listed}", and no page is called that${hint}`)
  }
}

/**
 * Two directories that differ by their number alone are one page. A `pages:` list that names it keeps one of the two,
 * so the other is on no page and in no push, and until 2026-12-30 nothing said so. Without a list both are pages at one
 * address, and a push refuses them.
 */
function warnOfPagesHeldTwice(folders, dirPath, siteRoot) {
  const held = new Map()
  for (const { name, dirName } of folders) held.set(name, [...(held.get(name) ?? []), dirName])
  for (const [name, dirs] of held) {
    if (dirs.length < 2) continue
    console.warn(
      `[content-collector] ${relative(siteRoot, dirPath)} holds the page "${name}" in ${dirs.length} directories: ${dirs.join(', ')}. ` +
        'A number orders a page and never names it. Rename one, or move what it holds into the other and remove it.'
    )
  }
}

/**
 * Apply wildcard-aware ordering to a list of named items.
 *
 * - strict: listed items first in listed order, then unlisted (all items returned)
 * - inclusive: before items, then rest (in existing order), then after items
 * - all/null: return items unchanged
 *
 * @param {Array} items - Items with a .name property
 * @param {{ mode: string, before: Array, after: Array }|null} parsed - From parseWildcardArray
 * @returns {Array} Reordered items
 */
function applyWildcardOrder(items, parsed) {
  if (!parsed || parsed.mode === 'all') return items

  const itemMap = new Map(items.map(i => [i.name, i]))
  const beforeNames = parsed.before.map(extractItemName).filter(Boolean)
  const afterNames = parsed.after.map(extractItemName).filter(Boolean)
  const allPinnedNames = new Set([...beforeNames, ...afterNames])

  const beforeItems = beforeNames.filter(n => itemMap.has(n)).map(n => itemMap.get(n))
  const afterItems = afterNames.filter(n => itemMap.has(n)).map(n => itemMap.get(n))
  const rest = items.filter(i => !allPinnedNames.has(i.name))

  if (parsed.mode === 'strict') {
    // Listed items first, then unlisted (hiding is applied separately)
    return [...beforeItems, ...rest]
  }

  // Inclusive: before + rest + after
  return [...beforeItems, ...rest, ...afterItems]
}

/**
 * Find the markdown file for a section name, handling numeric prefixes and @ prefix.
 * Search order: name.md → @name.md → N-name.md → @N-name.md
 *
 * @param {string} pagePath - Directory containing section files
 * @param {string} sectionName - Logical section name (e.g., 'hero', 'card-a')
 * @param {string[]} [cachedFiles] - Pre-read directory listing (optimization)
 * @returns {{ filePath: string, stableName: string, prefix: string|null, isChild: boolean }|null}
 */
function findSectionFile(pagePath, sectionName, cachedFiles) {
  // Try exact match: name.md
  const exactPath = join(pagePath, `${sectionName}.md`)
  if (existsSync(exactPath)) {
    return { filePath: exactPath, stableName: sectionName, prefix: null, isChild: false }
  }

  // Try @-prefixed exact match: @name.md
  const atPath = join(pagePath, `@${sectionName}.md`)
  if (existsSync(atPath)) {
    return { filePath: atPath, stableName: sectionName, prefix: null, isChild: true }
  }

  // Try prefix-based: N-name.md or @N-name.md
  const files = cachedFiles || []
  for (const file of files) {
    if (!isMarkdownFile(file)) continue
    const { name } = parse(file)
    const isChild = isChildSection(name)
    const stripped = isChild ? stripAtPrefix(name) : name
    const { prefix, name: parsedName } = parseNumericPrefix(stripped)
    if (parsedName === sectionName) {
      return { filePath: join(pagePath, file), stableName: sectionName, prefix, isChild }
    }
  }

  return null
}

/**
 * Extract a direct child's folder name from its route, relative to parentRoute.
 * Returns null for the index page (route === parentRoute) or non-direct-children.
 *
 * @param {string} route - Page route (e.g., '/about')
 * @param {string} parentRoute - Parent route (e.g., '/')
 * @returns {string|null}
 */
function getDirectChildName(route, parentRoute) {
  if (!route || route === parentRoute) return null
  const prefix = parentRoute === '/' ? '/' : parentRoute + '/'
  if (!route.startsWith(prefix)) return null
  const rest = route.slice(prefix.length)
  if (rest.includes('/')) return null
  return rest
}

/**
 * The name a level's `pages:` list knows one of the level's pages by, from the route the build gave
 * it: its segment, a homepage's from where it was found (`sourcePath`), and a parametric page's as its
 * directory is named (`[slug]` for `:slug`), the name the list orders it by. Null for a page below the
 * level. ⛔ Until 2026-12-06 a parametric page was matched by `:slug` here and by `[slug]` in the
 * order, so listing it ordered it and still hid it; no menu shows a parametric page either way.
 */
function listedNameOf(page, parentRoute) {
  const segment =
    getDirectChildName(page.route, parentRoute) || (page.sourcePath ? getDirectChildName(page.sourcePath, parentRoute) : null)
  if (!segment?.startsWith(':')) return segment
  return segment === ':path*' ? '[...path]' : `[${segment.slice(1)}]`
}

/**
 * Keep the pages a strict `pages:` list leaves out routed and out of every menu: the nav axis
 * (`hideIn: ['*']`), not the reachability axis (`hidden`), which would drop them from the published
 * output (`nav-visibility.js`). Only the level's own pages; `pages` may hold their descendants too.
 */
function hideWhatTheListLeavesOut(pages, listed, parentRoute) {
  for (const page of pages) {
    const name = listedNameOf(page, parentRoute)
    if (name && !listed.has(name) && !page.hideIn?.includes('*')) page.hideIn = [...(page.hideIn || []), '*']
  }
}

/**
 * Process a markdown file as a page of its own (folder mode): an atomic page, whose one section is
 * the file.
 *
 * ⭐ Its frontmatter holds the page's settings beside the section's type and params
 * (`page-settings.js`): a `title:`, else the file's first heading, else its name prettified; a
 * `description:`, a `label:`, `seo:` and the rest a `page.yml` gives a page. They are the page's, not
 * the section's params. `pageConfig` is them as written, which the push sends as the page's
 * (`uwx/site.js::folderModePageRecords`). ⛔ Until 2026-11-08 the page took only its title from the
 * file, and every one of those keys reached the section as a param.
 *
 * @param {string} filePath - Path to markdown file
 * @param {string} fileName - Filename (e.g., "getting-started.md")
 * @param {string} siteRoot - Site root directory for asset resolution
 * @param {string} parentRoute - Parent route (e.g., '/docs')
 * @returns {Promise<Object>} Page data with assets manifest, and the page's settings as written
 */
async function processFileAsPage(filePath, fileName, siteRoot, parentRoute) {
  const { name } = parse(fileName)
  const { prefix, name: stableName } = parseNumericPrefix(name)
  const pageName = stableName || name
  const route = parentRoute === '/' ? `/${pageName}` : `${parentRoute}/${pageName}`

  // Process the markdown as a single section — the page's own settings taken out of its params
  const { section, assetCollection, iconCollection, pageConfig } = await processMarkdownFile(
    filePath, '1', siteRoot, pageName, { atomic: true }
  )

  const fileStat = await stat(filePath)
  const settings = pageSettingFields(pageConfig, pageConfig.title || extractH1(section.content) || prettifySlug(pageName))
  noteSubroutes({ route, subroutes: settings.subroutes, sections: [section] }, collectRoot === siteRoot ? sectionTypes : null, (message) =>
    console.warn(`[content-collector] ${relative(siteRoot, filePath)}: ${message}`),
  )

  return {
    page: {
      route,
      sourcePath: null,
      isIndex: false,
      ...settings,
      // ⭐ Its id is its section's (`page-settings.js`): a page in an atomic-parent is known by its file.
      id: null,
      lastModified: fileStat.mtime?.toISOString() || null,
      isDynamic: false,
      paramName: null,
      // The file IS the page, so its `hidden: true` hides the page (`withoutHidden`) rather than
      // leaving a page with no section (2026-09-28).
      hidden: section.hidden === true,
      // As written: the caller lays the folder's and the site's under it (`mergeLayoutConfig`).
      layout: pageConfig.layout ?? {},
      fetch: null,
      hasContent: true,
      sections: [section],
      order: prefix ? parseFloat(prefix) : undefined
    },
    pageConfig,
    assetCollection,
    iconCollection
  }
}

/**
 * Process a markdown file into a section
 *
 * @param {string} filePath - Path to markdown file
 * @param {string} id - Section ID (numeric/positional)
 * @param {string} siteRoot - Site root directory for asset resolution
 * @param {string} defaultStableId - Default stable ID from filename (can be overridden in frontmatter)
 * @param {Object} [options]
 * @param {boolean} [options.atomic] - the file is a page of its own (`processFileAsPage`): its
 *   frontmatter's page keys are the page's settings, not params (`page-settings.js`)
 * @returns {Object} Section data with assets manifest, and for an atomic page its page's settings
 *   as written (`pageConfig`)
 */
async function processMarkdownFile(filePath, id, siteRoot, defaultStableId = null, { atomic = false } = {}) {
  const content = await readFile(filePath, 'utf8')
  let frontMatter = {}
  let markdown = content

  // Extract frontmatter through the ONE splitter (`utils/frontmatter.js`),
  // rather than re-implementing the `---\n` split for a fourth time.
  //
  // ⭐ **The catch is the point, not a workaround.** That function always
  // throws, and its header says a caller wanting tolerance should say so with a
  // `try` — explicit and local, instead of a helper that swallowed on behalf of
  // everyone. This IS that caller: a collect accumulates failures so it can
  // report every bad file at once and let `strict` decide, which is a policy
  // only the collect can hold.
  try {
    const parsed = parseFrontmatter(content, filePath)
    frontMatter = parsed.frontmatter
    markdown = parsed.body
    warnCutByComment(parsed.yaml, frontMatter, filePath)
  } catch (err) {
    yamlFailures.push({ source: filePath, message: err.message })
    console.warn(`[content-collector] ${err.message}`)
  }

  // ⭐ WHAT IS NOT A PARAM is `SECTION_KEYS` (`@uniweb/schemas/section`) — the list the build's
  // warning on a component's `params:` reads too — and `fetch`, one of the section's settings,
  // kept on the section as a field of its own. `query:` / `fetch:` declare the section's own
  // data, and a leftover `data:` is refused (`declaredFetch`). ⭐ In a page that is one file, nor are
  // its page's settings (`page-settings.js`): a param of one of those names is written under `props:`.
  const { type, hidden, preset, input, props, fetch, query, data, id: frontmatterId } = frontMatter
  const pageConfig = atomic ? atomicPageConfig(frontMatter) : null
  const params = Object.fromEntries(
    Object.entries(frontMatter).filter(([key]) => !isSectionKey(key) && key !== 'fetch' && !(atomic && isAtomicPageKey(key)))
  )
  // ⭐ `hidden: true` — a hidden section, the page's meaning one level down: left out wherever a
  // page is shown (`withoutHidden`), and synced as the section's own `hidden`, the field the app's
  // eye toggle writes [Diego, 2026-09-28: "make a section's hidden: real"]. ⛔ Until then it was an
  // ordinary param: the component received it and the section rendered everywhere. ⛔ From then
  // until 2026-11-28 `uniweb dev` kept it, unmarked, while the app's preview left it out.
  if (hidden !== undefined && typeof hidden !== 'boolean') {
    console.warn(
      `[content-collector] ${relative(siteRoot, filePath)}: hidden: ${JSON.stringify(hidden)} is not true or false — ` +
        `the section stays visible.`
    )
  }
  // ⛔ `preset:` and `input:` do nothing, so they are dropped with a warning rather than
  // handed to the component as params. Nothing ever read either [2026-09-27]: a preset is
  // a named set of params a section type's `meta.js` offers an editor, and a file writes
  // the params themselves (`uniweb add section <Type> --starter --preset <name>` writes them).
  for (const [key, value] of [['preset', preset], ['input', input]]) {
    if (value === undefined) continue
    console.warn(
      `[content-collector] ${relative(siteRoot, filePath)}: ${key}: ${JSON.stringify(value)} has no effect and is ignored` +
        (key === 'preset' ? ' — write the preset’s params in the frontmatter instead.' : '.')
    )
  }
  // ⭐ `grid` — the layout of the section's child sections, `3` or `'40/60'` [Diego,
  // 2026-09-27] — is a name framework reserves, and it stays in the params like
  // `background`: that is where it is stored and synced, with no field of its own.
  // `@uniweb/core` lifts it to `block.grid` (a component never receives it as a param)
  // and kit's `ChildGrid` lays the children out. ⛔ For a few hours on 2026-09-27 it was
  // taken out of the params into a field the sync wire could not carry.
  if (params.grid !== undefined && !parseGrid(params.grid)) {
    console.warn(
      `[content-collector] ${relative(siteRoot, filePath)}: grid: ${JSON.stringify(params.grid)} is not a layout — ` +
        `write a column count (grid: 3) or relative widths (grid: '40/60'). The component's own layout applies.`
    )
  }

  // An overlay the runtime won't draw as written (`./background-check.js`).
  for (const problem of overlayProblems(params.background)) {
    console.warn(`[content-collector] ${relative(siteRoot, filePath)}: ${problem}`)
  }

  // Convert markdown to ProseMirror. ⭐ Insets stay as the author wrote them —
  // `inset_ref`, `inset_block` — and `@uniweb/core` lifts both when it builds the
  // section's Block. ⛔ Until 2026-09-27 this extracted each leaf `inset_ref` into a
  // section-level `insets[]` and left a placeholder, so any document that did not
  // come through here (a free-form translation, a record body) kept raw references
  // nothing resolved, and the same section's content differed between a build and a
  // document stored as written.
  //
  // HTML in the markdown is not content: it shows as written, except `<br>`
  // (content-reader, since 2026-10-14). Say so with the file in hand.
  const warnHere = (message) => {
    const line = `[content-collector] ${relative(siteRoot, filePath)}: ${message}`
    const key = `${filePath}\0${line}`
    if (toldAbout.has(key)) return
    toldAbout.add(key)
    console.warn(line)
  }
  const proseMirrorContent = markdownToProseMirror(markdown, { onWarning: warnHere })
  warnOutsideVocabulary(proseMirrorContent, warnHere)
  // ⭐ The foundation's section types only for a file of the site being collected: the push reads its
  // files through this function too, after a collect of another site may have left that one's here.
  const typesHere = collectRoot === siteRoot ? sectionTypes : null
  noteUnknownSectionType(type || null, typesHere, { extensionTypes: collectExtensions.names, extensions: collectExtensions.unread > 0, warn: warnHere })
  warnPlacementsNotOffered(proseMirrorContent, type || null, typesHere, warnHere)
  if (pageConfig) warnPageKeysNamingParams(pageConfig, type || null, typesHere, warnHere)
  noteParamsNamedForContent({ ...params, ...props }, type || null, typesHere, { file: filePath, warn: warnHere })

  // `query: team` → `fetch: { query: team }`; a list, one config per name, each under
  // its own `as` — the one helper every level uses. Unrelated to a section type's
  // `meta.js` `data:`, which declares the `content.data` keys a component receives and
  // fetches nothing: which fetch fills each is worked out at render (`fillDeclaredKeys`,
  // `@uniweb/core`, 2026-09-14).
  const resolvedFetch = declaredFetch({ fetch, query, data }, relative(siteRoot, filePath))

  // Stable ID for scroll targeting: frontmatter id > filename-derived > null
  // This ID is stable across reordering (unlike the positional id)
  const stableId = authoredId(frontmatterId) || defaultStableId || null

  const section = {
    id,
    stableId,
    type: type || null,
    ...(hidden === true ? { hidden: true } : {}),
    params: { ...params, ...props },
    content: proseMirrorContent,
    fetch: parseFetchConfig(resolvedFetch, relative(siteRoot, filePath), { level: 'section' }),
    subsections: []
  }

  // Collect assets referenced in this section
  const assetCollection = collectSectionAssets(section, filePath, siteRoot)

  // Collect icons referenced in this section
  const iconCollection = collectSectionIcons(section)

  noteSectionFile(section, filePath)
  return { section, assetCollection, iconCollection, pageConfig }
}

/**
 * Process `nest:` config from page.yml to attach child sections to parents.
 *
 * nest:
 *   features: [card-a, card-b]
 *   card-a: [sub-1, sub-2]
 *
 * For each parent→children mapping, finds the parent section in the list,
 * processes child files (expected to use @ prefix), and attaches as subsections.
 * nest: overrides any inline nesting from sections: config.
 *
 * @param {Array} sections - Built top-level sections
 * @param {Object} nestConfig - The nest: object from page.yml
 * @param {string} pagePath - Path to page directory
 * @param {string} siteRoot - Site root for asset resolution
 * @param {string[]} cachedFiles - Pre-read directory listing
 * @returns {Object} { assetCollection, iconCollection, lastModified, attachedChildren }
 */
async function processNesting(sections, nestConfig, pagePath, siteRoot, cachedFiles) {
  const result = {
    assetCollection: { assets: {}, hasExplicitPoster: new Set() },
    iconCollection: { icons: new Set(), bySource: new Map() },
    lastModified: null,
    attachedChildren: new Set(),
  }

  if (!nestConfig || typeof nestConfig !== 'object') return result

  for (const [parentName, childNames] of Object.entries(nestConfig)) {
    if (!Array.isArray(childNames)) continue

    // Find parent section by stableId
    const parent = sections.find(s => s.stableId === parentName)
    if (!parent) {
      console.warn(`[content-collector] nest: parent section '${parentName}' not found`)
      continue
    }

    // Override any existing subsections (nest: wins over inline sections: nesting)
    parent.subsections = []

    let childIndex = 1
    for (const childName of childNames) {
      const found = findSectionFile(pagePath, childName, cachedFiles)
      if (!found) {
        console.warn(`[content-collector] nest: child section '${childName}' not found`)
        continue
      }

      // Validate @ prefix
      if (!found.isChild) {
        console.warn(
          `[content-collector] Section '${childName}' is declared as a child of '${parentName}' ` +
          `but the file doesn't use the @ prefix`
        )
      }

      const childId = `${parent.id}.${childIndex}`
      const { section, assetCollection, iconCollection } =
        await processMarkdownFile(found.filePath, childId, siteRoot, childName)
      parent.subsections.push(section)
      result.assetCollection = mergeAssetCollections(result.assetCollection, assetCollection)
      result.iconCollection = mergeIconCollections(result.iconCollection, iconCollection)
      result.attachedChildren.add(childName)

      const fileStat = await stat(found.filePath)
      if (!result.lastModified || fileStat.mtime > result.lastModified) {
        result.lastModified = fileStat.mtime
      }

      childIndex++
    }
  }

  return result
}

/**
 * Process explicit sections array from page.yml
 * Supports nested structure for subsections:
 *   sections:
 *     - hero
 *     - features:
 *         - logocloud
 *         - stats
 *     - pricing
 *
 * @param {Array} sectionsConfig - Sections array from page.yml
 * @param {string} pagePath - Path to page directory
 * @param {string} siteRoot - Site root for asset resolution
 * @param {string} parentId - Parent section ID for building hierarchy
 * @returns {Object} { sections, assetCollection, iconCollection, lastModified }
 */
async function processExplicitSections(sectionsConfig, pagePath, siteRoot, parentId = '') {
  const sections = []
  let assetCollection = {
    assets: {},
    hasExplicitPoster: new Set()
  }
  let iconCollection = {
    icons: new Set(),
    bySource: new Map()
  }
  let lastModified = null

  // Cache directory listing for prefix-based file resolution
  const cachedFiles = await readdir(pagePath)

  let index = 1
  for (const item of sectionsConfig) {
    let sectionName
    let subsections = null

    if (typeof item === 'string') {
      // Simple section: "hero"
      sectionName = item
    } else if (typeof item === 'object' && item !== null) {
      // Section with subsections: { features: [logocloud, stats] }
      const keys = Object.keys(item)
      if (keys.length === 1) {
        sectionName = keys[0]
        subsections = item[sectionName]
      } else {
        console.warn(`[content-collector] Invalid section entry:`, item)
        continue
      }
    } else {
      continue
    }

    // Build section ID
    const id = parentId ? `${parentId}.${index}` : String(index)

    // Look for the markdown file (exact match or prefix-based, e.g., "hero" → "1-hero.md")
    const found = findSectionFile(pagePath, sectionName, cachedFiles)
    if (!found) {
      console.warn(`[content-collector] Section file not found: ${sectionName}.md`)
      index++
      continue
    }
    const filePath = found.filePath

    // Process the section
    // Use sectionName as stable ID for scroll targeting (e.g., "hero", "features")
    const { section, assetCollection: sectionAssets, iconCollection: sectionIcons } = await processMarkdownFile(filePath, id, siteRoot, sectionName)
    assetCollection = mergeAssetCollections(assetCollection, sectionAssets)
    iconCollection = mergeIconCollections(iconCollection, sectionIcons)

    // Track last modified
    const fileStat = await stat(filePath)
    if (!lastModified || fileStat.mtime > lastModified) {
      lastModified = fileStat.mtime
    }

    // Process subsections recursively
    if (Array.isArray(subsections) && subsections.length > 0) {
      const subResult = await processExplicitSections(subsections, pagePath, siteRoot, id)
      section.subsections = subResult.sections
      assetCollection = mergeAssetCollections(assetCollection, subResult.assetCollection)
      iconCollection = mergeIconCollections(iconCollection, subResult.iconCollection)
      if (subResult.lastModified && (!lastModified || subResult.lastModified > lastModified)) {
        lastModified = subResult.lastModified
      }
    }

    sections.push(section)
    index++
  }

  return { sections, assetCollection, iconCollection, lastModified }
}

/**
 * Process a page directory
 *
 * @param {string} pagePath - Path to page directory
 * @param {string} pageName - Name of the page (folder name, not full path)
 * @param {string} siteRoot - Site root directory for asset resolution
 * @param {Object} options - Route options
 * @param {boolean} options.isIndex - Whether this page is the index for its parent route
 * @param {string} options.parentRoute - The parent route (e.g., '/' or '/docs')
 * @param {Object} options.parentFetch - Parent page's fetch config (for dynamic routes)
 * @returns {Object} Page data with assets manifest
 */
/**
 * Normalize an authored `layout:` into `{ name?, hide?, params? }`.
 *
 * ⭐ The authored form is documented in two shapes — the string shorthand
 * (`layout: DocsLayout`) and the expanded object (`{ name, hide, params }`,
 * `docs/reference/page-configuration.md`). Both reduce to the same record here so
 * every tier can be merged with the same rule.
 *
 * ⚠️ Only present keys are set. `hide: []` is a real value (hide nothing,
 * overriding an ancestor) and must survive; an absent `hide` must not shadow one.
 */
function normalizeLayoutConfig(raw) {
  if (typeof raw === 'string') return raw ? { name: raw } : {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  if (typeof raw.name === 'string' && raw.name) out.name = raw.name
  if (Array.isArray(raw.hide)) out.hide = raw.hide
  // A map, never an array: `params: []` passed a bare `typeof` check and replaced the inherited
  // params with a list nothing reads.
  if (raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)) out.params = raw.params
  return out
}

/**
 * Merge an inherited layout config with a nearer one — site → folder → page.
 *
 * ⭐ PER-FIELD, nearest wins, which is the cascade `seo` already documents:
 * *"the page wins, the site fills the gaps"*. So a page that sets only `hide`
 * keeps an ancestor's `name`.
 *
 * ⛔ NOT a union on `hide`. A page saying `hide: [footer]` under a site saying
 * `hide: [right]` hides the footer and shows the right rail — it REPLACES the
 * ancestor's list. Union would make an ancestor's hide impossible to undo from a
 * page, which is the one thing an override is for.
 */
function mergeLayoutConfig(inherited, own) {
  return { ...(inherited || {}), ...(own || {}) }
}

async function processPage(pagePath, pageName, siteRoot, { isIndex = false, parentRoute = '/', parentFetch = null, inheritedLayout = null } = {}) {
  const pageConfig = await readYamlFile(join(pagePath, 'page.yml'))

  // Note: We no longer skip hidden pages here - they still exist as valid pages,
  // they're just filtered from navigation. This allows direct linking to hidden pages.
  // if (pageConfig.hidden) return null

  // Redirect pages have no content — resolve target and return early
  if (pageConfig.redirect) {
    const route = isIndex ? parentRoute
      : parentRoute === '/' ? `/${pageName}` : `${parentRoute}/${pageName}`
    // A relative redirect resolves against the page's own route — core's rule, which a host
    // resolving a pushed payload applies too (`@uniweb/core/resolve-route`).
    const target = authoredRedirectTarget(route, pageConfig.redirect)

    return {
      page: {
        route,
        sourcePath: parentRoute === '/' ? `/${pageName}` : `${parentRoute}/${pageName}`,
        isIndex,
        // Its settings by the one rule every page's are read by, so a localized `slug:` gives it
        // its routes in each language, as a push sends it. A page with no content is never indexed.
        ...pageSettingFields(pageConfig, resolveDisplayTitle(pageConfig.title, pageName, null)),
        layout: {},
        seo: { noindex: true },
        redirect: target,
        sections: []
      },
      assetCollection: { assets: {}, hasExplicitPoster: new Set() },
      iconCollection: { icons: new Set(), bySource: new Map() }
    }
  }

  // Rewrite pages proxy to an external site — no content, no HTML output
  if (pageConfig.rewrite) {
    const route = isIndex ? parentRoute
      : parentRoute === '/' ? `/${pageName}` : `${parentRoute}/${pageName}`

    return {
      page: {
        route,
        sourcePath: parentRoute === '/' ? `/${pageName}` : `${parentRoute}/${pageName}`,
        isIndex,
        // Its settings by the one rule every page's are read by, so a localized `slug:` gives it
        // its routes in each language, as a push sends it. A page with no content is never indexed.
        ...pageSettingFields(pageConfig, resolveDisplayTitle(pageConfig.title, pageName, null)),
        layout: {},
        seo: { noindex: true },
        rewrite: pageConfig.rewrite,
        sections: []
      },
      assetCollection: { assets: {}, hasExplicitPoster: new Set() },
      iconCollection: { icons: new Set(), bySource: new Map() }
    }
  }

  // ⛔ One section, one file: `1-lost.md` beside `lost.md` is the section `lost` twice, which a merge
  // leaves without a word (`section-files.js`). A build draws both, so it says so and goes on, as a
  // build does; a push refuses the page (`sync-package.js`), and a pull names it after its merge.
  const twice = sectionFilesNamedTwice(await readdir(pagePath))
  if (twice.length) {
    console.warn(
      `[content-collector] ${describeSectionsNamedTwice(relative(siteRoot, pagePath).split(sep).join('/'), twice)}. ` +
        'A number orders a section and never names it, so a push refuses this page: give each its own name, or keep one.'
    )
  }

  let hierarchicalSections = []
  let pageAssetCollection = {
    assets: {},
    hasExplicitPoster: new Set()
  }
  let pageIconCollection = {
    icons: new Set(),
    bySource: new Map()
  }
  let lastModified = null

  // Check for explicit sections configuration
  const { sections: sectionsConfig } = pageConfig
  const sectionsParsed = Array.isArray(sectionsConfig) ? parseWildcardArray(sectionsConfig) : null

  if (sectionsConfig === undefined || sectionsConfig === '*' || sectionsParsed?.mode === 'all') {
    // Default behavior: discover all .md files, sort by numeric prefix
    // @-prefixed files are excluded from top-level (they're child sections for nest:)
    const files = await readdir(pagePath)
    const mdFiles = files.filter(isMarkdownFile).sort(compareFilenames)

    const sections = []
    for (const file of mdFiles) {
      if (isChildSection(file)) continue // Skip @-prefixed child sections

      const { name } = parse(file)
      const { prefix, name: stableName } = parseNumericPrefix(name)
      const id = prefix || name
      // Use the name part (after prefix) as stable ID for scroll targeting
      // e.g., "1-intro.md" → stableId: "intro", "2-features.md" → stableId: "features"
      const stableId = stableName || name

      const { section, assetCollection, iconCollection } = await processMarkdownFile(join(pagePath, file), id, siteRoot, stableId)
      sections.push(section)
      pageAssetCollection = mergeAssetCollections(pageAssetCollection, assetCollection)
      pageIconCollection = mergeIconCollections(pageIconCollection, iconCollection)

      // Track last modified time for sitemap
      const fileStat = await stat(join(pagePath, file))
      if (!lastModified || fileStat.mtime > lastModified) {
        lastModified = fileStat.mtime
      }
    }

    // Process nest: config to attach child sections to parents
    const nestResult = await processNesting(sections, pageConfig.nest, pagePath, siteRoot, files)
    pageAssetCollection = mergeAssetCollections(pageAssetCollection, nestResult.assetCollection)
    pageIconCollection = mergeIconCollections(pageIconCollection, nestResult.iconCollection)
    if (nestResult.lastModified && (!lastModified || nestResult.lastModified > lastModified)) {
      lastModified = nestResult.lastModified
    }

    // Warn about orphaned @-prefixed files (no parent in nest: or sections:)
    const childFiles = mdFiles.filter(isChildSection)
    for (const file of childFiles) {
      const { name } = parse(file)
      const stripped = stripAtPrefix(name)
      const { name: childName } = parseNumericPrefix(stripped)
      if (!nestResult.attachedChildren.has(childName)) {
        console.warn(`[content-collector] Orphaned child section: ${file} (no parent declared in nest:)`)
        // Graceful degradation: add to top level to avoid silent data loss
        const id = String(sections.length + 1)
        const { section, assetCollection, iconCollection } =
          await processMarkdownFile(join(pagePath, file), id, siteRoot, childName)
        sections.push(section)
        pageAssetCollection = mergeAssetCollections(pageAssetCollection, assetCollection)
        pageIconCollection = mergeIconCollections(pageIconCollection, iconCollection)
      }
    }

    hierarchicalSections = sections

  } else if (sectionsParsed?.mode === 'inclusive') {
    // Inclusive: pinned sections + auto-discovered rest via '...' wildcard
    // @-prefixed files are excluded from auto-discovery (they're child sections for nest:)
    const files = await readdir(pagePath)
    const mdFiles = files.filter(isMarkdownFile).sort(compareFilenames)

    // Build name → file info map from discovered files (excluding @ children)
    const discoveredMap = new Map()
    for (const file of mdFiles) {
      if (isChildSection(file)) continue // Skip @-prefixed child sections

      const { name } = parse(file)
      const { prefix, name: stableName } = parseNumericPrefix(name)
      const key = stableName || name
      if (!discoveredMap.has(key)) {
        discoveredMap.set(key, { file, prefix, stableName: key })
      }
    }

    // Collect subsection configs from the original array (e.g., { features: [a, b] })
    // BEFORE ordering, because the children they name must not also be treated as
    // top-level sections.
    const subsectionConfigs = new Map()
    for (const item of [...sectionsParsed.before, ...sectionsParsed.after]) {
      if (typeof item === 'object' && item !== null) {
        const keys = Object.keys(item)
        if (keys.length === 1) {
          subsectionConfigs.set(keys[0], item[keys[0]])
        }
      }
    }

    // A child named in `nest`-style config is already placed, so it must not fall
    // into the auto-discovered "rest" as well. `@`-prefixed files are excluded from
    // discovery above, but a child does NOT have to be `@`-prefixed: `uniweb pull`
    // writes every section — nested or not — as a flat `<stableId>.md` in the page
    // dir. Without this, an inclusive list flattens exactly the nesting the list
    // exists to preserve, promoting each child to a sibling of its own parent.
    const claimedChildren = new Set()
    for (const children of subsectionConfigs.values()) {
      for (const child of children || []) {
        const name = typeof child === 'string' ? child : Object.keys(child || {})[0]
        if (name) claimedChildren.add(name)
      }
    }

    // Create items with .name property for applyWildcardOrder
    const allItems = [...discoveredMap.keys()]
      .filter(name => !claimedChildren.has(name))
      .map(name => ({ name }))
    const ordered = applyWildcardOrder(allItems, sectionsParsed)

    // Process sections in wildcard-expanded order
    const sections = []
    let sectionIndex = 1
    for (const { name } of ordered) {
      const entry = discoveredMap.get(name)
      if (!entry) {
        console.warn(`[content-collector] Section '${name}' not found in ${pagePath}`)
        continue
      }

      const id = String(sectionIndex)
      const { section, assetCollection: sectionAssets, iconCollection: sectionIcons } =
        await processMarkdownFile(join(pagePath, entry.file), id, siteRoot, entry.stableName)
      sections.push(section)
      pageAssetCollection = mergeAssetCollections(pageAssetCollection, sectionAssets)
      pageIconCollection = mergeIconCollections(pageIconCollection, sectionIcons)

      // Track last modified
      const fileStat = await stat(join(pagePath, entry.file))
      if (!lastModified || fileStat.mtime > lastModified) {
        lastModified = fileStat.mtime
      }

      // Process subsections if configured (e.g., { features: [logocloud, stats] })
      const subsections = subsectionConfigs.get(name)
      if (Array.isArray(subsections) && subsections.length > 0) {
        const subResult = await processExplicitSections(subsections, pagePath, siteRoot, id)
        section.subsections = subResult.sections
        pageAssetCollection = mergeAssetCollections(pageAssetCollection, subResult.assetCollection)
        pageIconCollection = mergeIconCollections(pageIconCollection, subResult.iconCollection)
        if (subResult.lastModified && (!lastModified || subResult.lastModified > lastModified)) {
          lastModified = subResult.lastModified
        }
      }

      sectionIndex++
    }

    // Process nest: config to attach child sections (overrides inline nesting)
    if (pageConfig.nest) {
      const nestResult = await processNesting(sections, pageConfig.nest, pagePath, siteRoot, files)
      pageAssetCollection = mergeAssetCollections(pageAssetCollection, nestResult.assetCollection)
      pageIconCollection = mergeIconCollections(pageIconCollection, nestResult.iconCollection)
      if (nestResult.lastModified && (!lastModified || nestResult.lastModified > lastModified)) {
        lastModified = nestResult.lastModified
      }
    }

    hierarchicalSections = sections

  } else if (Array.isArray(sectionsConfig) && sectionsConfig.length > 0) {
    // Strict: explicit sections array (only listed sections processed)
    const cachedFiles = await readdir(pagePath)
    const result = await processExplicitSections(sectionsConfig, pagePath, siteRoot)
    hierarchicalSections = result.sections
    pageAssetCollection = result.assetCollection
    pageIconCollection = result.iconCollection
    lastModified = result.lastModified

    // Process nest: config (overrides inline nesting from sections:)
    if (pageConfig.nest) {
      const nestResult = await processNesting(hierarchicalSections, pageConfig.nest, pagePath, siteRoot, cachedFiles)
      pageAssetCollection = mergeAssetCollections(pageAssetCollection, nestResult.assetCollection)
      pageIconCollection = mergeIconCollections(pageIconCollection, nestResult.iconCollection)
      if (nestResult.lastModified && (!lastModified || nestResult.lastModified > lastModified)) {
        lastModified = nestResult.lastModified
      }
    }

  } else {
    // Empty sections (null, empty array, or invalid) = pure route with no content
    // hierarchicalSections stays empty, lastModified stays null
  }

  // Determine route
  // Index pages get the parent route as their canonical route (no dual routes)
  // sourcePath stores the original folder-based path for ancestor checking
  // ⭐ A page is PARAMETRIC when its folder is a bracket name or it sits inside
  // one (ruled 2026-09-11 [Diego]): `pages/members/[slug]/cv/` is `/members/:slug/cv`
  // and binds its ancestor's `slug`. Every lane — the SPA, the prefetch, the static
  // build — tells a parametric page by the parameter in its route; this flag says
  // the same thing to a consumer that reads the flag.
  const isBracket = isDynamicRoute(pageName)
  const inheritedParam = isBracket ? null : inheritedRouteParam(parentRoute)
  const isDynamic = isBracket || inheritedParam !== null
  const paramName = isBracket ? extractRouteParam(pageName) : inheritedParam

  // First, calculate the folder-based route (what the route would be without index handling)
  let folderRoute
  if (isBracket) {
    // Dynamic routes: /blog/[slug] → /blog/:slug (for route matching);
    // /blog/[...path] → /blog/:path* — the one multi-segment token the matcher knows.
    const token = isCatchAllRoute(pageName) ? ':path*' : `:${paramName}`
    folderRoute = parentRoute === '/' ? `/${token}` : `${parentRoute}/${token}`
  } else {
    // Normal pages get parent + their name
    folderRoute = parentRoute === '/' ? `/${pageName}` : `${parentRoute}/${pageName}`
  }

  // For index pages, the canonical route is the parent route
  // For non-index pages, the canonical route is the folder-based route
  const route = isIndex ? parentRoute : folderRoute
  // sourcePath is the original folder-based path (used for ancestor checking)
  // Only set for index pages where it differs from route
  const sourcePath = isIndex ? folderRoute : null

  // Extract configuration
  const { layout: layoutConfig } = pageConfig

  // Resolve the effective layout by cascading site → folder → page, per field.
  // ⛔ Until 2026-09-09 only `name` cascaded and `hide` / `params` were read from
  // the PAGE's own config alone, so the documented expanded form was silently
  // two-thirds ignored at every tier above the page — including `site.yml`, whose
  // `layout:` the collector already read for its name.
  const layoutObj = mergeLayoutConfig(inheritedLayout, normalizeLayoutConfig(layoutConfig))
  const resolvedLayoutName = layoutObj.name || null

  // ⛔ NO `parentSchema`. Which query a parametric page's URL names one record of
  // — its ROUTE QUERY — is worked out where it is read, by one function every lane
  // calls (`routeQuery`, `@uniweb/core/fetch-config`): the page's own query, its
  // parent's, the site's, or its sections' shared key. This emitted a copy chosen
  // by another rule (the closest ancestor with a query at ANY depth, never the
  // page's own or the site's), so the URL narrowed nothing, or a key no section
  // received — measured 2026-09-10. Removed 2026-09-11 [Diego].

  noteSubroutes({ route, subroutes: pageConfig.subroutes, sections: hierarchicalSections }, collectRoot === siteRoot ? sectionTypes : null, (message) =>
    console.warn(`[content-collector] ${relative(siteRoot, pagePath)}: ${message}`),
  )

  return {
    page: {
      route,
      sourcePath, // Original folder-based path (for ancestor checking in navigation)
      isIndex, // Marks this page as the index for its parent route
      // Its settings, by the one rule a page of one `.md` file is read by too (`pageSettingFields`)
      ...pageSettingFields(pageConfig, resolveDisplayTitle(pageConfig.title, pageName, hierarchicalSections)),
      lastModified: lastModified?.toISOString(),

      // Parametric route metadata
      isDynamic,
      paramName, // e.g., "slug" from [slug]; a nested page's ancestor's

      // Layout options (named layout + per-page overrides)
      layout: {
        ...(resolvedLayoutName ? { name: resolvedLayoutName } : {}),
        ...(layoutObj.hide ? { hide: layoutObj.hide } : {}),
        ...(layoutObj.params ? { params: layoutObj.params } : {}),
      },

      // Data fetching — `fetch:`, or the `query:` shorthand (`declaredFetch`)
      fetch: parseFetchConfig(...fetchIn(pageConfig, relative(siteRoot, join(pagePath, 'page.yml')), 'page')),

      hasContent: hierarchicalSections.length > 0,
      sections: hierarchicalSections
    },
    assetCollection: pageAssetCollection,
    iconCollection: pageIconCollection
  }
}

/**
 * A page folder's markdown files in the order the page has them, each child after its parent. A
 * file the page leaves out, as a `sections:` list not naming it does, is not among them.
 *
 * The page's own walk (`processPage`), so a tool that shows a page (`uniweb inspect`) has no second
 * rule for what is on it or in what order.
 *
 * @param {string} pagePath - The page's folder
 * @param {string} siteRoot - The site's folder
 * @returns {Promise<string[]>} File names
 */
export async function pageSectionFiles(pagePath, siteRoot) {
  const { page } = await processPage(pagePath, parse(pagePath).base, siteRoot)
  const filesOf = new Map()
  const files = (await readdir(pagePath)).filter(isMarkdownFile).sort(compareFilenames)
  for (const file of files) {
    const name = stripAtPrefix(parse(file).name)
    const key = parseNumericPrefix(name).name || name
    filesOf.set(key, [...(filesOf.get(key) || []), file])
  }
  const walk = (sections) =>
    sections.flatMap((section) => [filesOf.get(section.stableId)?.shift(), ...walk(section.subsections || [])])
  return walk(page.sections).filter(Boolean)
}

/**
 * The homepage ONE config declares: the first named `pages:` entry, else `index:`.
 * `undefined` when it declares none; `null` when its first `pages:` entry names
 * nothing usable, which has always meant "no homepage" rather than "fall through".
 *
 * The within-file rule, in one place — a level's config and each of the root's two
 * configs (`rootOrderConfig`) are read by it alike.
 *
 * @param {Object} [config] - `{ pages, index }` as authored
 * @returns {string|null|undefined}
 */
function declaredHomepage(config) {
  const { pages: pagesArray, index: indexName } = config || {}

  // 1. Explicit pages array - first non-'...' item is index
  if (Array.isArray(pagesArray) && pagesArray.length > 0) {
    const parsed = parseWildcardArray(pagesArray)
    if (parsed && parsed.before.length > 0) {
      return extractItemName(parsed.before[0])
    }
    // Array starts with '...' or is ['...'] — no index from pages, fall through
  }

  // 2. Explicit index property
  return indexName || undefined
}

/**
 * The homepage a level's order config names. The root's was already decided across
 * its two configs, and arrives as `homepage` (`rootOrderConfig`); any other level
 * that promotes one, a folder promoted to `/`, names it in its own config.
 */
function homepageOf(orderConfig) {
  return orderConfig && 'homepage' in orderConfig ? orderConfig.homepage : declaredHomepage(orderConfig)
}

/**
 * The site's TOP LEVEL — its order and its homepage — from the two configs that can
 * declare it: the site config (`site.yml`, or a document profile's own file) and the
 * pages directory's own config (`pages/folder.yml`, or `pages/page.yml`).
 *
 * ⭐ The pages directory's config is read as a MOUNTED directory's is: the content's
 * own declaration, under the site's. Every other directory's config orders its
 * children, and a mounted one's does too — but the root's was read for its mode
 * alone until 2026-09-19, so a content repository that orders itself kept its order
 * mounted below the root and lost it as the whole pages directory: alphabetical,
 * and in folder mode with no homepage at all.
 *
 * ⛔ THE HOMEPAGE IS DECIDED PER CONFIG, NOT PER KEY. Within one file the first
 * `pages:` entry beats `index:`, as it always has; across the two, whichever form the
 * site config uses beats the pages directory's. Merged key by key, a `pages:` list
 * from the pages directory would override a `site.yml` `index:`. The order is the
 * site config's `pages:`, else the pages directory's.
 *
 * ⚖️ `pages:` and `index:` ONLY. The root has no container page, so the keys that
 * describe one (`title`, `seo`, …) mean nothing here — a repository carries them for
 * when it is mounted below the root. And `layout:` stays the site config's alone: a
 * site's layout travels on the sync lane as that file's own value, verbatim, so a
 * second source would render on a static build and nowhere else.
 *
 * @param {{ pages?: Array, index?: string }} [site] - the site config's own order keys
 * @param {Object} [root] - the pages directory's config, as `readFolderConfig` read it
 * @returns {{ pages: Array|undefined, index: string|undefined, homepage: string|null|undefined }}
 */
export function rootOrderConfig(site = {}, root = {}) {
  const listed = (value) => Array.isArray(value) && value.length > 0
  const fromSite = declaredHomepage(site)
  const homepage = fromSite !== undefined ? fromSite : declaredHomepage(root)
  return {
    pages: listed(site?.pages) ? site.pages : listed(root?.pages) ? root.pages : undefined,
    index: homepage || undefined,
    homepage,
  }
}

/**
 * Determine the index page name from ordering config
 *
 * @param {Object} orderConfig - { pages: [...], index: 'name' } from parent
 * @param {Array} availableFolders - Array of { name, order } for folders at this level
 * @returns {string|null} The folder name that should be the index, or null
 */
function determineIndexPage(orderConfig, availableFolders) {
  // 1–2. The first named `pages:` entry, else `index:` (`declaredHomepage`).
  const declared = homepageOf(orderConfig)
  if (declared !== undefined) return declared

  // 3. Fallback: the page that comes first, in the order the level's menu lists them (`compareFolders`):
  // lowest `order:`, then a folder's number, then its name.
  // IMPORTANT: Dynamic route folders (e.g., [slug]) can never be index pages
  // They are templates for dynamic content, not actual navigable pages
  const staticFolders = availableFolders.filter(f => !isDynamicRoute(f.name))
  if (staticFolders.length === 0) return null

  return [...staticFolders].sort(compareFolders)[0].name
}

/**
 * The pages of a folder promoted to `/` are at the root and are still its pages, as a push sends
 * them, so their parent is the homepage. Their route can't say so: the one parent rule climbs a
 * route, and `/about` has nothing above it.
 */
function notePagesOfHomepage(pages) {
  for (const page of pages) {
    if (page.route !== '/' && page.route.lastIndexOf('/') === 0) page.ofHomepage = true
  }
}

/**
 * Recursively collect pages from a directory
 *
 * @param {string} dirPath - Directory to scan
 * @param {string} parentRoute - Parent route (e.g., '/' or '/docs')
 * @param {string} siteRoot - Site root directory for asset resolution
 * @param {Object} orderConfig - { pages: [...], index: 'name', order: [...] } from parent's config
 * @param {Object} parentFetch - Parent page's fetch config (for dynamic child routes)
 * @param {string} contentMode - 'sections' (default) or 'pages' (md files are child pages)
 * @param {boolean} [isSiteRoot] - This is the pages directory itself, where a homepage is promoted
 *   and a `404` folder is the site's not-found page. ⛔ Not `parentRoute === '/'`, which holds one
 *   level down too, for the pages of a folder promoted to `/`. Until 2026-11-02 that promoted the
 *   first page of a homepage folder with no content of its own, so a build served it at `/` with no
 *   page at its own address, while a push kept the folder as a container at `/`, leading to it.
 * @returns {Promise<Object>} { pages, assetCollection, iconCollection, notFound }
 */
async function collectPagesRecursive(dirPath, parentRoute, siteRoot, orderConfig = {}, parentFetch = null, contentMode = 'sections', mounts = null, parentLayout = null, isSiteRoot = false, isSite = true) {
  const entries = await readdir(dirPath)
  const pages = []
  let assetCollection = {
    assets: {},
    hasExplicitPoster: new Set()
  }
  let iconCollection = {
    icons: new Set(),
    bySource: new Map()
  }
  let notFound = null

  // First pass: discover all page folders and read their config.
  //
  // A route can be backed by a local directory, by a mount, or by both. When
  // both, the two configs LAYER rather than one replacing the other — the same
  // rule as params over meta defaults, or page over folder config. The division
  // it encodes: the mounted repo declares what its content is (ordering, title,
  // how it nests), the local folder declares how this site presents it (layout,
  // SEO, menu visibility). A local folder used to win outright, and since a
  // local folder is the only place `layout:` can be declared for a mounted
  // route, an author had to choose between a layout and the mounted repo's own
  // config. There was no way to see which one had been dropped.
  const localDirs = new Set()
  for (const entry of entries) {
    if (isIgnoredFolder(entry)) continue // Skip _prefixed folders
    const stats = await stat(join(dirPath, entry))
    if (stats.isDirectory()) localDirs.add(entry)
  }

  const routeNames = new Set([...localDirs, ...(mounts?.keys() ?? [])])

  const pageFolders = []
  for (const name of routeNames) {
    const mountPath = mounts?.get(name) ?? null
    const localPath = localDirs.has(name) ? join(dirPath, name) : null

    const mounted = mountPath ? await readFolderConfig(mountPath, 'pages') : null
    const local = localPath ? await readFolderConfig(localPath, contentMode) : null
    const { dirConfig, dirMode, childMode } = layerMountedFolder(name, local, mounted, contentMode)
    if (isSite) refusePageInFolderMode(contentMode, dirMode, relative(siteRoot, localPath ?? mountPath))
    if (mountPath && localPath) await warnOfLocalFoldersUnderAMount(localPath, name)

    const folderLayout = normalizeLayoutConfig(dirConfig.layout)

    pageFolders.push({
      // ⭐ ITS NAME AS A PAGE: the folder's, less the number that orders it — `2-about/` is `/about`, as
      // `1-install.md` is `/install` — on every lane [Diego, 2026-11-04: "The build should drop the number
      // too"]. ⛔ Until then the build served `2-about/` at `/2-about` while a push sent it as `about`.
      name: isDynamicRoute(name) ? name : parseNumericPrefix(name).name,
      dirName: name,
      path: localPath ?? mountPath,
      order: typeof dirConfig.order === 'number' ? dirConfig.order : undefined,
      dirConfig,
      dirMode,
      childMode,
      childOrderConfig: {
        pages: dirConfig.pages,
        index: dirConfig.index
      },
      childLayout: folderLayout
    })
  }

  // A level's folders in the order every lane reads them in (`compareFolders`): `order:`, then the
  // number a folder's name starts with, then its name.
  pageFolders.sort(compareFolders)
  warnOfPagesHeldTwice(pageFolders, dirPath, siteRoot)

  // Apply ordering: pages: (wildcard-aware) > order: [array] (backward compat) > default
  let orderedFolders
  let strictPageNames = null

  const pagesParsed = Array.isArray(orderConfig?.pages) ? parseWildcardArray(orderConfig.pages) : null

  if (pagesParsed && pagesParsed.mode !== 'all') {
    orderedFolders = applyWildcardOrder(pageFolders, pagesParsed)
    warnOfListedNamesThatMatchNothing(
      [...pageFolders.map(f => f.name), ...(contentMode === 'pages' ? folderModePageFiles(entries, null).files.map(f => f.name) : [])],
      pagesParsed,
      dirPath
    )
    strictPageNames = strictListNames(orderConfig)
  } else {
    orderedFolders = pageFolders
  }

  // --- Pages mode: .md files are child pages ---
  if (contentMode === 'pages') {
    // Each .md file is a page, in the order `folderModePageFiles` gives — the one the push sends
    // them in (`uwx/site.js`): by filename, then by this folder's `pages:`.
    const { files: mdFiles, strict: strictPageNamesFM } = folderModePageFiles(entries, orderConfig)
    const orderedMdPages = []
    for (const { file, name } of mdFiles) {
      const result = await processFileAsPage(join(dirPath, file), file, siteRoot, parentRoute)
      if (result) orderedMdPages.push({ name, result })
    }

    // In folder mode, determine index page (homepage only).
    // Index promotion only happens at the site root — at deeper levels,
    // pages: controls order only and every folder keeps its natural route.
    let indexName = null
    if (isSiteRoot) {
      indexName = homepageOf(orderConfig) ?? null
    }

    // The level's md-file-pages and subdirectories, in one order
    for (const child of folderModeChildren(orderedMdPages, orderedFolders, orderConfig)) {
      if (child.result) {
        const { name, result } = child
        const { page, assetCollection: pageAssets, iconCollection: pageIcons } = result
        assetCollection = mergeAssetCollections(assetCollection, pageAssets)
        iconCollection = mergeIconCollections(iconCollection, pageIcons)

        // Handle index: promote to parent route
        if (name === indexName) {
          page.isIndex = true
          page.sourcePath = page.route
          page.route = parentRoute
        }

        // Inherit the layout from the folder / site cascade.
        //
        // ⭐ THE WHOLE OBJECT, not just the name. `processFileAsPage` (folder-mode
        // `.md`-as-pages) takes no layout argument, so this post-hoc merge is where
        // the cascade reaches these pages at all — the threaded path above covers
        // every other kind. Until 2026-09-09 it patched `name` only, which is why a
        // folder or site `hide:` never reached a folder-mode page.
        //
        // `normalizeLayoutConfig` first so the page's own record has no undefined
        // keys to shadow an inherited value through the spread.
        page.layout = mergeLayoutConfig(parentLayout, normalizeLayoutConfig(page.layout))

        pages.push(page)
        continue
      }

      const { name: entry, dirName, path: entryPath, dirConfig, dirMode, childMode, childOrderConfig, childLayout } = child
      assertRouteFolder(dirName, parentRoute)
      const isIndex = entry === indexName
      const effectiveLayout = mergeLayoutConfig(parentLayout, childLayout)

      if (dirMode === 'sections') {
        // Subdirectory overrides to page mode — process normally
        const result = await processPage(entryPath, entry, siteRoot, {
          isIndex, parentRoute, parentFetch,
          inheritedLayout: effectiveLayout
        })

        if (result) {
          const { page, assetCollection: pageAssets, iconCollection: pageIcons } = result
          assetCollection = mergeAssetCollections(assetCollection, pageAssets)
          iconCollection = mergeIconCollections(iconCollection, pageIcons)

          // A ROOT-PROMOTED folder inherits the container's fetch config when it has
          // no fetch of its own. Without this, EntityStore cannot find the fetch config
          // for that page's sections, because promotion leaves it with no parent.
          //
          // ⛔ **Root only, and the example this comment used to give was impossible.**
          // It read "blog/index/ (isIndex)" — a NESTED index folder — but `indexName` is
          // assigned only under `parentRoute === '/'` (see above), so `entry === indexName`
          // is false at every deeper level and a nested `index/` folder is an ordinary page.
          // Measured 2026-09-12: `pages/docs/index/` collects as `/docs/index`, isIndex=false.
          if (isIndex && !page.fetch && parentFetch) {
            page.fetch = parentFetch
          }

          pages.push(page)

          // Recurse into subdirectories (page mode). When the children come from
          // a mount, they are walked in the mount's own mode — it is the mount's
          // tree, and its root config is what declared how its content is shaped.
          const childDirPath = mounts?.get(dirName) || entryPath
          const childParentRoute = isIndex ? parentRoute : page.route
          const childFetch = page.fetch || parentFetch
          const childContentMode = childMode
          const subResult = await collectPagesRecursive(childDirPath, childParentRoute, siteRoot, childOrderConfig, childFetch, childContentMode, null, effectiveLayout, false, isSite)
          pages.push(...subResult.pages)
          assetCollection = mergeAssetCollections(assetCollection, subResult.assetCollection)
          iconCollection = mergeIconCollections(iconCollection, subResult.iconCollection)
        }
      } else {
        // Container directory in folder mode — create minimal page, recurse
        const containerRoute = isIndex
          ? parentRoute
          : parentRoute === '/' ? `/${entry}` : `${parentRoute}/${entry}`

        // Resolve layout for container page

        const containerPage = {
          route: containerRoute,
          sourcePath: isIndex ? (parentRoute === '/' ? `/${entry}` : `${parentRoute}/${entry}`) : null,
          isIndex,
          // ⭐ Its settings by the one rule every page is read by (`pageSettingFields`). ⛔ Until
          // 2026-11-08 this read its own few: a `folder.yml`'s `keywords`, `slug`, `trackSections`
          // and Open Graph title and description reached a backend on a push, and no static build.
          ...pageSettingFields(dirConfig, resolveDisplayTitle(dirConfig.title, entry, null)),
          lastModified: null,
          isDynamic: false,
          paramName: null,
          // `effectiveLayout` is ALREADY this container's resolved layout —
          // `mergeLayoutConfig(parentLayout, normalizeLayoutConfig(dirConfig.layout))`
          // — so re-reading `dirConfig.layout` here would drop the inherited half.
          layout: effectiveLayout,
          // ⭐ `declaredFetch`, as every other level: this read `dirConfig.fetch`
          // alone until 2026-09-11, so a container's `folder.yml` shorthand reached
          // a backend on `push` and was dropped from a static build.
          fetch: parseFetchConfig(...fetchIn(dirConfig, relative(siteRoot, join(entryPath, 'folder.yml')), 'page')) || null,
          hasContent: false,
          sections: [],
          order: typeof dirConfig.order === 'number' ? dirConfig.order : undefined,
          ...documentFolderRedirect(dirConfig, containerRoute)
        }

        pages.push(containerPage)

        // Recurse in folder mode — pass container's own fetch config (or fall back to parent's)
        const childDirPath = mounts?.get(dirName) || entryPath
        const containerFetch = containerPage.fetch || parentFetch
        const subResult = await collectPagesRecursive(childDirPath, containerRoute, siteRoot, childOrderConfig, containerFetch, childMode, null, effectiveLayout, false, isSite)
        pages.push(...subResult.pages)
        assetCollection = mergeAssetCollections(assetCollection, subResult.assetCollection)
        iconCollection = mergeIconCollections(iconCollection, subResult.iconCollection)
      }
    }

    // A strict `pages:` (no '...') keeps the pages it leaves out routed and out of every menu.
    if (strictPageNamesFM) hideWhatTheListLeavesOut(pages, strictPageNamesFM, parentRoute)

    if (parentRoute === '/' && !isSiteRoot) notePagesOfHomepage(pages)
    return { pages, assetCollection, iconCollection, notFound }
  }

  // --- Sections mode (default): existing behavior ---

  // Determine which page is the index for this level.
  // Index promotion only happens at the site root — the
  // homepage needs to live at '/'.  At all other levels, folders keep their
  // natural route (1:1 folder-to-route mapping).  Content-less containers
  // exist in the hierarchy with hasContent: false and auto-redirect at runtime.
  const hasExplicitOrder = orderConfig?.index || (Array.isArray(orderConfig?.pages) && orderConfig.pages.length > 0)
  const hasMdContent = entries.some(e => isMarkdownFile(e))
  const indexPageName = isSiteRoot && !hasMdContent
    ? determineIndexPage(orderConfig, orderedFolders)
    : null

  // Second pass: process each page folder
  for (const folder of orderedFolders) {
    const { name: entry, dirName, path: entryPath, dirConfig, dirMode, childMode, childOrderConfig, childLayout } = folder
    assertRouteFolder(dirName, parentRoute)
    const isIndex = entry === indexPageName
    const effectiveLayout = mergeLayoutConfig(parentLayout, childLayout)

    if (dirMode === 'pages') {
      // Child directory switches to folder mode (has folder.yml) —
      // create container page with empty sections, recurse in folder mode
      const containerRoute = isIndex
        ? parentRoute
        : parentRoute === '/' ? `/${entry}` : `${parentRoute}/${entry}`

      // Resolve layout for container page

      const containerPage = {
        route: containerRoute,
        sourcePath: isIndex ? (parentRoute === '/' ? `/${entry}` : `${parentRoute}/${entry}`) : null,
        isIndex,
        // Its settings by the one rule every page is read by (`pageSettingFields`) — see the note
        // on the sibling container above.
        ...pageSettingFields(dirConfig, resolveDisplayTitle(dirConfig.title, entry, null)),
        lastModified: null,
        isDynamic: false,
        paramName: null,
        // Already resolved — see the note on the sibling container above.
        layout: effectiveLayout,
        // ⭐ The folder's own declaration, as the folder-mode container above and
        // every other level read it. ⛔ This was `fetch: null` until 2026-09-11:
        // a `folder.yml` here lost its `fetch:` (and its shorthand) on a static
        // build while `push` carried it, so its pages had the folder's data on a
        // hosted site and none on an exported one.
        fetch: parseFetchConfig(...fetchIn(dirConfig, relative(siteRoot, join(entryPath, 'folder.yml')), 'page')) || null,
        hasContent: false,
        sections: [],
        order: typeof dirConfig.order === 'number' ? dirConfig.order : undefined,
        ...documentFolderRedirect(dirConfig, containerRoute)
      }

      if (isSiteRoot && entry === '404') {
        notFound = containerPage
      } else {
        pages.push(containerPage)
      }

      // The container's own fetch config, or the parent's — as the folder-mode
      // container above passes it.
      const childDirPath = mounts?.get(dirName) || entryPath
      const containerFetch = containerPage.fetch || parentFetch
      const subResult = await collectPagesRecursive(childDirPath, containerRoute, siteRoot, childOrderConfig, containerFetch, childMode, null, effectiveLayout, false, isSite)
      pages.push(...subResult.pages)
      assetCollection = mergeAssetCollections(assetCollection, subResult.assetCollection)
      iconCollection = mergeIconCollections(iconCollection, subResult.iconCollection)
    } else {
      // Sections mode — process directory as a page (existing behavior)
      const result = await processPage(entryPath, entry, siteRoot, {
        isIndex, parentRoute, parentFetch,
        inheritedLayout: effectiveLayout
      })

      if (result) {
        const { page, assetCollection: pageAssets, iconCollection: pageIcons } = result
        assetCollection = mergeAssetCollections(assetCollection, pageAssets)
        iconCollection = mergeIconCollections(iconCollection, pageIcons)

        // Modern pattern: articles/index/ (isIndex) inherits the container's fetch config
        // when it has no fetch of its own. Without this, EntityStore can't find the
        // fetch config for sections on the index page.
        if (isIndex && !page.fetch && parentFetch) {
          page.fetch = parentFetch
        }

        // Handle 404 page - only at root level
        if (isSiteRoot && entry === '404') {
          notFound = page
        } else {
          pages.push(page)
        }

        // Recursively process subdirectories. Children coming from a mount are
        // walked in the mount's own mode — its root config declared how its
        // content is shaped, and this local stub holds none of that content.
        {
          const childDirPath = mounts?.get(dirName) || entryPath
          const childParentRoute = isIndex
            ? (hasExplicitOrder ? parentRoute : (page.sourcePath || page.route))
            : page.route
          const childFetch = page.fetch || parentFetch
          const childContentMode = childMode
          const subResult = await collectPagesRecursive(childDirPath, childParentRoute, siteRoot, childOrderConfig, childFetch, childContentMode, null, effectiveLayout, false, isSite)
          pages.push(...subResult.pages)
          assetCollection = mergeAssetCollections(assetCollection, subResult.assetCollection)
          iconCollection = mergeIconCollections(iconCollection, subResult.iconCollection)
        }
      }
    }
  }

  // A strict `pages:` (no '...') keeps the pages it leaves out routed and out of every menu.
  if (strictPageNames) hideWhatTheListLeavesOut(pages, strictPageNames, parentRoute)

  if (parentRoute === '/' && !isSiteRoot) notePagesOfHomepage(pages)
  return { pages, assetCollection, iconCollection, notFound }
}

/**
 * Load foundation schema data needed by the content collector.
 *
 * `hasContentHandler` reports whether the foundation declares `handlers.content`
 * — the hook that resolves `{…}` in page content. It is NOT used to decide
 * anything about the build; its only consumer is the `placeholders:` warning at
 * the call site, which needs to know whether a declared value has any reader.
 * ⚠️ It cannot tell WHICH engine the handler uses (a handler is a function, and
 * the build never calls it), so it answers "something could resolve this",
 * never "Loom will".
 *
 * ⛔ **No layout names.** This returned the foundation's layouts until 2026-09-13,
 * for `collectLayouts` to decide whether a folder under `layout/` was a named
 * layout. A site's meaning does not depend on a foundation the build may not have
 * — see `./layout-folder.js`, which reads that folder from the site alone.
 *
 * @param {string} foundationPath - Path to foundation directory
 * @returns {Promise<{ vars: Object, hasContentHandler: boolean }>}
 */
export async function loadFoundationInfo(foundationPath) {
  if (!foundationPath) return { vars: {}, hasContentHandler: false }

  // ⛔ **NOT `dist/meta/schema.json`.** That file is the EDITOR's artifact — the
  // rich per-section declaration a visual editor needs to render parameter forms
  // and component pickers — and it is not a source of truth for a site build.
  // The architecture is explicit that the declaration is emitted in two shapes
  // for two audiences (the site / foundation / runtime model, § The two-audience
  // schema): the lean runtime half ships INSIDE `dist/entry.js`
  // as `capabilities`, and the rich half is for authoring tools only.
  //
  // Reading the editor's copy here was wrong twice over. It made a site build
  // depend on the foundation having been BUILT, and it read a derived artifact
  // when the source it derives from is right there — `generate-entry.js` calls
  // the same function to produce the very `schema.json` this used to read back.
  const { resolveFoundationSrcPath } = await import('../utils/foundation-source-root.js')
  const { loadFoundationConfig } = await import('../schema.js')
  const srcDir = resolveFoundationSrcPath(foundationPath)

  let vars = {}
  let hasContentHandler = false
  try {
    const config = await loadFoundationConfig(srcDir)
    vars = config?.vars || {}
    // `loadFoundationConfig` spreads the module's default export, so `handlers`
    // arrives intact even though it holds functions and never reaches schema.json.
    hasContentHandler = typeof config?.handlers?.content === 'function'
  } catch (err) {
    console.warn(
      `[content-collector] Could not read the foundation's declared theme vars from ${srcDir}: ${err.message}\n` +
        `[content-collector]   Continuing WITHOUT them — the wrapped error above is about loading that config, not about this build stopping.\n` +
        `[content-collector]   Every foundation theme var is therefore undefined, and sections styled with var(--…) will render with collapsed spacing.`
    )
  }

  return { vars, hasContentHandler }
}

/**
 * Collect the site's layout areas: `{ <layout>: { <area>: { route, title, sections } } }`.
 *
 * ⭐ Read through `readLayoutFolder` (`./layout-folder.js`) — the ONE reader the
 * sync producer uses too. Depth decides what a folder under `layout/` is, never the
 * foundation. ⛔ Until 2026-09-13 a folder was a named layout here only when the
 * foundation declared a layout by that name, and an area of the default layout
 * otherwise, while sync called every folder a named layout: `layout/header/` was a
 * default header on a static build and a layout named `header` once synced
 * (measured).
 *
 * An area is a container of sections, not a page: no `page.yml` is read, so an area
 * carries no `fetch`, `seo` or section ordering of its own. ⭐ Its sections' assets
 * and icons join the site's manifests — ⛔ they were dropped until 2026-09-13, so a
 * logo referenced from a header section never entered the asset manifest (measured).
 *
 * @param {string} layoutDir - Path to layout directory
 * @param {string} siteRoot - Path to site root
 * @returns {Promise<{ layouts: Object|null, assetCollection: Object, iconCollection: Object }>}
 */
async function collectLayouts(layoutDir, siteRoot) {
  let assetCollection = { assets: {}, hasExplicitPoster: new Set() }
  let iconCollection = { icons: new Set(), bySource: new Map() }

  const areas = await readLayoutFolder(layoutDir, { siteRoot })
  if (areas.length === 0) return { layouts: null, assetCollection, iconCollection }

  const layouts = {}
  for (const area of areas) {
    const sections = []
    for (const file of area.files) {
      const { name } = parse(file)
      const { prefix, name: stableName } = parseNumericPrefix(name)
      // A one-section area keeps the handles it has always had: positional id `1`,
      // and the area's name as its stable id — what sync sends as its `$id`. A
      // section of a multi-section area is named the way a page's section is.
      const id = area.form === 'file' ? '1' : (prefix || name)
      const stableId = area.form === 'file' ? area.area : (stableName || name)
      const result = await processMarkdownFile(join(area.dir, file), id, siteRoot, stableId)
      sections.push(result.section)
      assetCollection = mergeAssetCollections(assetCollection, result.assetCollection)
      iconCollection = mergeIconCollections(iconCollection, result.iconCollection)
    }
    const route = layoutAreaRoute(area.layout, area.area)
    layouts[area.layout] ??= {}
    layouts[area.layout][area.area] = {
      route,
      title: area.area.charAt(0).toUpperCase() + area.area.slice(1),
      description: '',
      layout: {},
      sections,
    }
  }

  return { layouts, assetCollection, iconCollection }
}

/**
 * Collect all site content
 *
 * @param {string} sitePath - Path to site directory
 * @param {Object} options - Collection options
 * @param {string} options.foundationPath - Path to foundation directory (for theme vars)
 * @param {string} [options.configFile='site.yml'] - Name of the top-level config file inside sitePath. Defaults to 'site.yml'. Document tools (unipress) pass 'document.yml'.
 * @param {'document'|'site'} [options.profile] - Explicit content profile, authoritative over the filename. Lets a tool that knows its context (unipress → 'document') read an arbitrarily named config with the right directory/mode/ordering. Falls back to the configFile-derived profile when omitted.
 * @param {boolean} [options.strict=false] - Fail on content problems that would ship broken output rather than warning about them. A production build passes true; dev leaves it false, because a folder an author just created is empty for a moment and that is not an error.
 * @returns {Promise<Object>} Site content object with assets manifest
 */
/**
 * `site.yml` as a payload carries it — without what is authoring or publish intent,
 * and without the backend-scoped `$` keys. One rule for every path that ships a
 * site's config.
 *
 * `publishLanguages` is authoring/publish intent — it has no runtime consumer and
 * never ships in a payload (the visitor runtime is list-unaware; the sync lane reads
 * site.yml directly, not this output). The `query:` shorthand ships as
 * `config.fetch`, desugared by the caller; carried raw it would sit beside
 * `config.queries`, the declarations, and read as one.
 *
 * ⭐ `services` ships as each service's SITE TIER, `config.<name>`
 * (`runtimeServicesConfig`), and never whole: at `config.services` it would be the HOST
 * tier, where a present block declines every service it does not name, and its
 * request half is not an answer. *(Until 2026-10-06 the whole block shipped there, and
 * doubled as an undocumented way to simulate a host's offer locally; the site tier was
 * the top-level `search:` / `submit:` / `assistant:` / `tracking:` / `api:` keys,
 * refused now.)*
 *
 * ⛔ `$`-prefixed keys were the project's BACKEND-SCOPED state — `$uuid`, `$org`,
 * `$backend`, `$services`, `$secrets` — until they moved to `sync.json` (2026-09-20),
 * and a `site.yml` written before then can still carry them. This payload is a
 * PUBLISHED artifact that a visitor can fetch. They have no runtime reader (nothing in
 * core, runtime or kit reads a `config.$*` key), so this removes noise for four of
 * them and a real disclosure for the fifth: `$secrets` carries no values, but its
 * entries name every secret the site has, and an inventory of credential names is not
 * something an `export` should publish.
 *
 * @param {object} siteConfig
 * @returns {object}
 */
function payloadSiteConfig(siteConfig) {
  const {
    publishLanguages: _publishLanguages,
    query: _query,
    services,
    ...runtimeSiteConfig
  } = siteConfig
  for (const key of Object.keys(runtimeSiteConfig)) {
    if (key.startsWith('$')) delete runtimeSiteConfig[key]
  }
  // ⭐ Each service's SITE TIER, from its entry: `config.<name>` — the switch, an
  // address the site brings, its options — never the request, and never a credential.
  const warn = (m) => console.warn(`[site-content] ${m}`)
  for (const [name, value] of Object.entries(runtimeServicesConfig(services, { warn }))) {
    if (name in runtimeSiteConfig) {
      warn(`\`services.${name}\` names a site.yml key that is not a service — ignoring it.`)
      continue
    }
    runtimeSiteConfig[name] = value
  }
  return runtimeSiteConfig
}

/**
 * Warn when a page writes `{name}` for one of the site's placeholders and the foundation has no
 * content handler to resolve it, so the page prints the braces. A placeholder no page writes
 * says nothing: a foundation may read it as a site value (`website.config.placeholders`).
 *
 * @param {string[]} names - the site's placeholder names, or none when the foundation resolves them
 * @param {Array<object>} pages - the collected pages
 */
function warnUnresolvedPlaceholders(names, pages) {
  if (!names.length) return
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const written = new RegExp(`\\{\\s*(${escaped.join('|')})(?=[\\s.}])`, 'g')
  const text = JSON.stringify(pages)
  const used = [...new Set([...text.matchAll(written)].map((m) => m[1]))]
  if (!used.length) return
  console.warn(
    `[uniweb] Pages write ${used.map((n) => `\`{${n}}\``).join(', ')}, which site.yml declares under \`placeholders:\`, ` +
      `but the foundation has no \`handlers.content\` to resolve them — those pages render the braces as text.\n` +
      `[uniweb]   A foundation opts in with \`handlers: createLoomHandlers({ vars })\` from @uniweb/loom.`
  )
}

/** What this process has said of a site's `blueprint.yml` (`collectSiteContent`). */
const saidOfBlueprint = new Set()

export async function collectSiteContent(sitePath, options = {}) {
  const { foundationPath, configFile = 'site.yml', profile: profileName, dropUnpublished = false, base = '/', strict = false, warnBlueprint = true } = options

  // Fresh accounting per collect — see `yamlFailures`. A dev rebuild runs this
  // function again, so without the reset a typo fixed three saves ago would
  // still be counted.
  yamlFailures = []
  sectionTypes = null
  collectRoot = sitePath
  collectExtensions = { names: new Set(), unread: 0 }
  toldAbout = new Set()

  // Read site config and raw theme config
  const siteConfig = await readYamlFile(join(sitePath, configFile))
  // What each section type honours — read before any section is, so a file asking
  // for a placement its type does not offer is told (`./placement-warnings.js`).
  sectionTypes = await foundationSections(sitePath, siteConfig)
  collectExtensions = await extensionSectionTypes(sitePath, siteConfig, base)
  refuseRetiredServiceKeys(siteConfig, configFile)
  refuseRetiredIconKey(siteConfig, configFile)
  refuseUnreadableAddress(siteConfig, configFile)
  refuseUnreadableServices(siteConfig, configFile)
  // How a backend started from this site begins (`uwx/blueprint.js`): checked as a push checks it,
  // and then left out of everything the build writes, since no page reads it.
  const blueprint = readBlueprint(sitePath)
  refuseUnreadableBlueprint(blueprint, { siteYml: siteConfig })
  // ⭐ Its warnings are each said once a process, as the dev server's other notes about a file that
  // seldom changes: it collects the site again on every edit. ⛔ A line whose mapping doesn't fit its
  // channel is refused on every collect, as a push refuses it [Diego, 2026-11-28] (`mappingMisfits`).
  if (blueprint) {
    const scope = await siteSelfScope(sitePath)
    const { warnings: said, misfits } = await siteBlueprintChecks(sitePath, { scope, siteYml: siteConfig, primary: sectionTypes })
    refuseMisfitMappings(misfits)
    if (warnBlueprint) {
      for (const line of said) {
        if (saidOfBlueprint.has(line)) continue
        saidOfBlueprint.add(line)
        console.warn(`[content-collector] ${line}`)
      }
    }
  }

  // Queries are declared in TWO files — `site.yml::queries` and `queries.yml`,
  // the latter winning per key — and resolving them is one question with one
  // answer. The site build used to read `site.yml` alone while the sync lane
  // merged both, so a declaration in the second file was invisible here: never
  // compiled, `data: <name>` delivering nothing, while sync pushed it fine.
  //
  // ⭐ `config.queries` — what a page's queries are, which a section's keys are filled by. A
  // backend-served payload carries its own projection of each (`schema`, `where`, `sort`,
  // `limit`, `scope`) since 2026-09-05. ⛔ This said the backend's projector never emitted it,
  // which was true only before then.
  //
  // ⭐ A query a data key types carries the type, as a push names it (`dataKeyTyping`), so a key
  // typed `@/post` fills from `articles:` on a static site as it does on a hosted one.
  const byQuery = await siteQueries(sitePath, { siteYml: siteConfig })
  if (byQuery) siteConfig.queries = byQuery

  // Record the RESOLVED base (--base > UNIWEB_BASE > site.yml::base) on the
  // config so every consumer reads one value. Prerender sets website.basePath
  // from `config.base` alone — it has no access to Vite's BASE_URL — so a base
  // that arrived via UNIWEB_BASE (what the generated GitHub Pages workflow
  // uses) was invisible to it, and prerendered <a href>s came out with no
  // base prefix while the hydrated browser routes were fine.
  //
  // Only a real base is written. At '/' the field stays absent, because in
  // shell mode `config.base` is the SERVING layer's channel — the host injects
  // whatever subpath it serves the site under, and a build-time '/' would be a
  // meaningless value sitting in its slot. The build deliberately does not model
  // what that subpath looks like; that is the host's shape, not ours.
  if (base && base !== '/') {
    siteConfig.base = base

    // Extension module URLs are resolved HERE, not at load time. What reaches
    // the runtime is final — the loader anchors it to the document origin and
    // applies no base of its own, so the primary foundation and every extension
    // resolve by one rule. See site/extension-urls.js for why the producer owns
    // this. Non-URL entries (registry refs) and absolute URLs pass through.
    siteConfig.extensions = resolveExtensionUrls(siteConfig.extensions, base)
  }

  // Profile selects workspace-root defaults: site.yml → pages/ + page mode +
  // pages: ordering; document.yml → content/ + folder mode + content: ordering.
  const profile = (profileName && PROFILE_ALIASES[profileName]) || getContentProfile(configFile)

  // Resolve content paths from <config>.paths: group, defaulting per profile.
  // Backward compatibility: when the document profile's `content/` is missing
  // but a `pages/` directory exists, fall back to `pages/` so existing unipress
  // projects (and any document.yml-using setup that predates the profile)
  // keep working without edits.
  let pagesPath
  if (siteConfig.paths?.pages) {
    pagesPath = resolve(sitePath, siteConfig.paths.pages)
  } else {
    const profileDefault = join(sitePath, profile.contentDir)
    const legacyFallback = join(sitePath, 'pages')
    pagesPath = (profile.contentDir !== 'pages' && !existsSync(profileDefault) && existsSync(legacyFallback))
      ? legacyFallback
      : profileDefault
  }

  const mounts = resolveMounts(siteConfig.paths, sitePath, pagesPath, { strict })

  const layoutPath = siteConfig.paths?.layout
    ? resolve(sitePath, siteConfig.paths.layout)
    : join(sitePath, 'layout')
  const rawThemeConfig = await readYamlFile(join(sitePath, 'theme.yml'))

  // Load foundation info (vars) and process theme
  const { vars: foundationVars, hasContentHandler } = await loadFoundationInfo(foundationPath)

  // ⭐ `placeholders:` IS DECLARED FOR A READER THAT MAY NOT EXIST, and that is
  // the one way this feature fails. Resolving `{…}` in page content is a
  // FOUNDATION capability (`handlers.content`, normally @uniweb/loom), not
  // something the framework does for every site — so on a foundation that
  // declares no content handler the block is inert and the page renders the
  // literal `{vendor.email}`. That reads as an authoring typo, which is why it
  // is worth a build-time line rather than leaving the author to find it.
  //
  // ⚖️ A WARNING, never an error: the site may be mid-migration, or the author
  // may be about to switch foundations, and a declared-but-unread value harms
  // nothing. Same rule as the retired-`fetcher:` keys above — warn once, carry on.
  //
  // ⭐ ONLY WHEN A PAGE WRITES ONE (`warnUnresolvedPlaceholders`, once the pages are read). A
  // foundation's components may read a site's placeholders themselves
  // (`website.config.placeholders.currency`), with no content handler: a site value set once.
  // ⛔ Until 2026-11-11 the warning fired on any `placeholders:`, and told such a site its pages
  // would print `{name}` when none did.
  const placeholderNames =
    !hasContentHandler && siteConfig.placeholders && typeof siteConfig.placeholders === 'object' && !Array.isArray(siteConfig.placeholders)
      ? Object.keys(siteConfig.placeholders)
      : []
  // `base` reaches the theme because self-hosted font faces are authored
  // root-relative (`/fonts/x.woff2`) and the emitted @font-face lives in an
  // inline <style> — under a subdirectory deployment it must carry the base.
  const { config: processedTheme, css: themeCSS, links: themeLinks, warnings, errors } = buildTheme(rawThemeConfig, { foundationVars, base })

  // Log what theme.yml gets wrong — the check's findings (`errors`: a colour that
  // is not one, a key nothing reads) and what processing left out (`warnings`).
  // Neither stops the build: the theme renders with what could be used. ⛔ Until
  // 2026-10-19 the findings were dropped here, so a misspelled `code:` key or an
  // invalid colour reached no one.
  for (const message of [...(errors || []), ...(warnings || [])]) {
    console.warn(`[theme] ${message}`)
  }

  // Check if pages directory exists
  if (!existsSync(pagesPath)) {
    if (mounts) {
      console.warn(`[content-collector] ${relative(sitePath, pagesPath)}/ doesn't exist, so the site has no pages, and what paths: mounts is not read. Create the folder.`)
    }
    return {
      config: payloadSiteConfig(siteConfig),
      theme: {
        ...processedTheme,
        css: themeCSS,
        links: themeLinks
      },
      pages: [],
      assets: {}
    }
  }

  // Root content mode default comes from the profile (folder mode for
  // documents, page mode for sites). A folder.yml/page.yml in the pages root
  // overrides the profile default per readFolderConfig.
  const { mode: rootContentMode, config: rootFolderConfig } = await readFolderConfig(pagesPath, profile.defaultMode)

  // Extract page ordering config from the top-level config.
  // Document profile reads the `content:` field (with `pages:` as a back-compat
  // alias); site profile reads `pages:`. Either way the internal field name is
  // `pages` so collectPagesRecursive doesn't need to care about profile.
  // ⭐ Layered over the pages directory's own `pages:` / `index:` — see `rootOrderConfig`.
  const siteOrderConfig = rootOrderConfig({
    pages: profile.orderField === 'pages'
      ? siteConfig.pages
      : (siteConfig[profile.orderField] ?? siteConfig.pages),
    index: siteConfig.index
  }, rootFolderConfig)

  // Collect layout areas from the layout/ directory, read from the site alone
  const { layouts, assetCollection: layoutAssets, iconCollection: layoutIcons } =
    await collectLayouts(layoutPath, sitePath)

  // Site-level layout (from `site.yml::layout`) — the ROOT of the cascade, and
  // the whole object, not just its name.
  const siteLayout = normalizeLayoutConfig(siteConfig.layout)

  // Recursively collect all pages
  let { pages, assetCollection, iconCollection, notFound } =
    await collectPagesRecursive(pagesPath, '/', sitePath, siteOrderConfig, null, rootContentMode, mounts, siteLayout, true, profile === CONTENT_PROFILES['site.yml'])

  // The layout sections' assets and icons, beside the pages'.
  assetCollection = mergeAssetCollections(assetCollection, layoutAssets)
  iconCollection = mergeIconCollections(iconCollection, layoutIcons)

  warnUnresolvedPlaceholders(placeholderNames, pages)

  // One manifest key per file: a co-located ref written the same way in two
  // folders (`./media/shot.png`) names two files, and would otherwise share one
  // entry — every page rendering the last one collected. Before the config
  // assets, which have no written place to rename.
  disambiguateAssetRefs(assetCollection, sitePath)

  // Merge top-level config assets (e.g. document.yml's book.covers.front,
  // banner images, logos) into the manifest. The compile pipeline reads
  // website.assets[<original src>] to resolve these to filesystem paths
  // (Node) or URLs (browser) without doing its own I/O.
  const configAssets = collectConfigAssets(siteConfig, sitePath)
  if (Object.keys(configAssets).length > 0) {
    assetCollection = mergeAssetCollections(assetCollection, { assets: configAssets })
  }

  // Deduplicate: at the root level, homepage promotion can create a route
  // collision between the promoted page and a content-less container.
  // At deeper levels, 1:1 mapping means collisions shouldn't happen — warn.
  const routeCounts = new Map()
  for (const page of pages) {
    const existing = routeCounts.get(page.route)
    if (!existing) {
      routeCounts.set(page.route, [page])
    } else {
      existing.push(page)
    }
  }
  for (const [route, group] of routeCounts) {
    if (group.length > 1) {
      if (route !== '/') {
        console.warn(`[content-collector] Unexpected route collision at '${route}' — ${group.length} pages share this route`)
      }
      // Keep the page with content, remove content-less duplicates
      const withContent = group.filter(p => p.sections && p.sections.length > 0)
      const toRemove = withContent.length > 0
        ? group.filter(p => !p.sections || p.sections.length === 0)
        : group.slice(1) // If none have content, keep first
      for (const page of toRemove) {
        const idx = pages.indexOf(page)
        if (idx !== -1) pages.splice(idx, 1)
      }
    }
  }

  warnOfDuplicatePageIds(pages)

  // Compute parent route for each page (hierarchy declaration), by the one parent rule
  // (`parentRouteOf`) — so the parent declared here is the one every lane derives. This runs
  // once at build time so runtime doesn't need to re-derive hierarchy.
  const pageRouteMap = new Map()
  for (const page of pages) {
    pageRouteMap.set(page.route, page)
    if (page.sourcePath) {
      pageRouteMap.set(page.sourcePath, page)
    }
  }
  const hasPage = (route) => pageRouteMap.has(route)
  for (const page of pages) {
    const parentRoute = parentRouteOf(page.route, { declared: page.ofHomepage ? '/' : null, has: hasPage })
    page.parent = parentRoute ? pageRouteMap.get(parentRoute).route : null
    delete page.ofHomepage
  }

  const siteFetch = parseFetchConfig(...fetchIn(siteConfig, 'site.yml', 'site'))
  warnUnreadCurrent(pages, layouts, siteFetch)

  // Page order is determined by per-level sorting during collection:
  // 1. Numeric 'order' property in page.yml (lower first, within each level)
  // 2. pages: array in parent config (wildcard-aware, overrides numeric order)
  // 3. order: [array] in parent config (non-strict, backward compat)
  // No global re-sort — collection order is authoritative.

  // Links written as files, now that every file has its page.
  rewriteFileLinks(pages, {
    siteRoot: sitePath,
    warn: (message) => console.warn(`[content-collector] ${message}`)
  })

  // Log asset summary
  const assetCount = Object.keys(assetCollection.assets).length
  const explicitCount = assetCollection.hasExplicitPoster.size
  if (assetCount > 0) {
    console.log(`[content-collector] Found ${assetCount} asset references${explicitCount > 0 ? ` (${explicitCount} with an explicit poster)` : ''}`)
  }

  // Build icon manifest from collected icons
  const iconManifest = buildIconManifest(iconCollection)
  if (iconManifest.count > 0) {
    console.log(`[content-collector] Found ${iconManifest.count} icon references from ${iconManifest.families.length} families: ${iconManifest.families.join(', ')}`)
  }


  // Compile per-page `slug:` maps into config.i18n.routeTranslations
  // (canonical route → per-locale display route). Producer-only: the runtime
  // (@uniweb/core website.js) and the sitemap generator already consume this
  // map; nothing else produces it on the file-based lane. The default locale
  // keeps the canonical (folder-based) route. Strip the build-time `slug` from
  // pages afterward — the runtime hydrates the precomputed map, not per-page
  // slugs (see "Minimize Runtime Payload").
  refuseUrlCharactersInTranslations(siteConfig?.i18n?.routeTranslations)
  const defaultLocale = resolveDefaultLocale(siteConfig)
  const langValidation = validateLanguageConfig(siteConfig)
  for (const { message } of langValidation.warnings) {
    console.warn(`[content-collector] ${message}`)
  }
  // Errors stop a publish build (below); in dev they are said, so the author meets them here
  // rather than first at a push.
  if (!dropUnpublished) {
    for (const { message } of langValidation.errors) console.warn(`[content-collector] ${message}`)
  }
  // Publish filter (the sync format's "Per-locale publish
  // readiness"): on published build paths, only the publishable intersection
  // (publishLanguages ∩ languages; absent field = all declared) ships — in
  // the embedded languages list and in route translations. Dev keeps the
  // full declared set so draft locales stay previewable: a language not yet
  // published is one in progress, not hidden. Invalid publish configs (nothing publishable /
  // default not publishable) hard-error the publish build, warn-only in dev.
  const { publishable, explicit: hasPublishList } = resolvePublishableLocales(siteConfig)
  if (dropUnpublished && langValidation.errors.length > 0) {
    throw new Error(
      `[content-collector] invalid language configuration:\n` +
        langValidation.errors.map((e) => `  - ${e.message}`).join('\n')
    )
  }
  const publishFilterActive = dropUnpublished && hasPublishList
  const effectiveLanguages = Array.isArray(siteConfig.languages)
    ? publishFilterActive
      ? publishable
      : namedLanguages(siteConfig.languages)
    : null
  const routeTranslations = buildRouteTranslations(pages, {
    defaultLocale,
    languages: effectiveLanguages,
  })
  for (const page of pages) {
    if (page.slug) delete page.slug
  }

  const runtimeSiteConfig = payloadSiteConfig(siteConfig)

  // ⛔ **A BUILD does not ship a site whose config failed to parse.**
  // `strict` is already this codebase's word for it — `build-site-data.js` sets
  // it, and `plugin.js` passes `strict: isProduction` — so the decision lands
  // where the flag already is, rather than in `parseYaml`, which cannot know.
  //
  // ⚠️ **`isProduction` is a misnomer worth not repeating: it is
  // `config.command === 'build'`** (`plugin.js:788`), i.e. a vite BUILD rather
  // than a dev server. It says nothing about deployment environments, which
  // backend a site talks to, or `NODE_ENV`. Both build lanes get it — `export`
  // and `deploy --host` through vite, `publish` through `build-site-data.js` —
  // and only `uniweb dev` does not.
  //
  // ⭐ Every bad file at once, not the first. Ending the collect at the first
  // failure would make an author with three typos fix one, rebuild, and meet the
  // next; the list is the difference between one round trip and three.
  //
  // ⚖️ **The dev server deliberately continues.** The author is mid-keystroke
  // and a half-typed `page.yml` must not blank their running site — they have
  // the per-file warning above, and the next save fixes it. The asymmetry is the
  // same one `plugin.js` already draws around the collect as a whole; this puts
  // the author's own files on the same footing as the machinery around them.
  // ⚠️ De-duplicated by source: several call sites legitimately read the same
  // file (a directory's `page.yml` is read once as its own config and again when
  // its parent resolves nesting), so the raw list counts one typo twice and
  // "2 files" would be a lie about the author's tree.
  const distinctFailures = [...new Map(yamlFailures.map((f) => [f.source, f])).values()]
  if (distinctFailures.length > 0 && strict) {
    const lines = distinctFailures.map((f) => `  ${f.source}\n    ${f.message}`)
    throw new Error(
      `${distinctFailures.length} file${distinctFailures.length === 1 ? '' : 's'} could not be parsed as YAML:\n` +
        `${lines.join('\n')}\n\n` +
        `  Each one contributed NOTHING to this build — page order, nesting,\n` +
        `  sections:, query: and theme settings in these files were dropped.\n` +
        `  Fix them and rebuild; the dev server reports the same files without failing.`
    )
  }

  const collected = {
    config: {
      ...runtimeSiteConfig,
      // Embed the RESOLVED effective default (defaultLanguage || languages[0]
      // || 'en') so every downstream reader — prerender, search, runtime,
      // shell-mode consumers — sees an explicit value instead of re-deriving
      // it (historically with inconsistent fallbacks). The backend projection
      // normalizes identically on its lane (default_language || languages[0]).
      defaultLanguage: defaultLocale,
      // On publish builds the embedded languages list is the publishable
      // intersection — a draft locale is indistinguishable from an
      // undeclared one to visitors (no locale switcher entry). Otherwise it is
      // the list as written, less any entry that names no language.
      ...(effectiveLanguages ? { languages: effectiveLanguages } : {}),
      // ⛔ `query:` IS THE SHORTHAND FOR `fetch:` AND BOTH LANES MUST READ IT.
      // This read `siteConfig.fetch` alone until 2026-09-09, so a site-level
      // shorthand reached a backend on the sync lane and was silently ignored on
      // a static build — the works-on-one-lane shape. Every level reads it
      // through `declaredFetch` now.
      fetch: siteFetch,
      fetcher: warnRetiredFetcherKeys(siteConfig.fetcher),
      // NOTE: `intelligence.yml` was read here and emitted as `config.intelligence`.
      // Removed 2026-08-12 — the assistant surface is `site.yml::assistant`, which
      // needs no line at all on this lane (`config` spreads all of site.yml) and one
      // line on the sync lane, so it reaches BOTH. The separate file could only ever
      // reach this one, which is what made an authored persona vanish on hosted
      // sites.
      ...(routeTranslations
        ? { i18n: { ...(siteConfig.i18n || {}), routeTranslations } }
        : {}),
    },
    theme: {
      ...processedTheme,
      css: themeCSS,
      // Font <link> tags (Google Fonts stylesheet + preconnects, preload hints
      // for self-hosted faces). The theme CSS stopped carrying an @import for
      // these, so they only reach the page if a consumer injects `links`.
      links: themeLinks
    },
    // Reachability axis: what is hidden is left out on the published build paths here, and by
    // the dev server unless it was asked to show it (`withoutHidden`, `./dev-hidden.js`).
    pages,
    // Layout area sets: { default: { header: page, footer: page, ... }, marketing: { ... } }
    layouts,
    notFound,
    assets: assetCollection.assets,
    hasExplicitPoster: assetCollection.hasExplicitPoster,
    // Icon manifest for preloading
    icons: iconManifest
  }
  return dropUnpublished ? withoutHidden(collected) : collected
}

/**
 * The site as it is shown: without its hidden pages, each with its whole subtree, and without
 * every hidden section with its child sections, in the pages, the layout areas and the 404 alike.
 * `hidden: true` means hidden wherever a page is shown: a published build, the app's preview, and
 * `uniweb dev` unless it was started with `--hidden` [Diego, 2026-11-28]. One rule for all three,
 * so the dev server leaves out exactly what a published build does.
 *
 * ⭐ THE 404 SLOT TOO. `hideIn: ['*']` is the control for "routed but in no nav".
 * ⛔ The 404 was exempt BY ACCIDENT until 2026-09-12: it is lifted out of `pages` before the
 * prune runs, and the prune only filtered `pages`, so the flag never reached it — we published a
 * page its author had marked as not for publishing, while a backend-published site dropped it.
 * Ruled [Diego, 2026-09-12]: the flag is literal and framework moves to the lane that honoured
 * it. The site still gets a `404.html` (the SPA fallback shell). No cascade to resolve: this slot
 * is root-level only, so its own flag is the only one that can apply.
 *
 * @param {Object} content - what `collectSiteContent` collected, hidden content kept
 * @returns {Object} the same content without what is hidden
 */
export function withoutHidden(content) {
  if (!content) return content
  return {
    ...content,
    pages: dropUnpublishedPages(content.pages).map(withoutHiddenSections),
    layouts: withoutHiddenAreas(content.layouts),
    notFound: content.notFound?.hidden ? null : withoutHiddenSections(content.notFound),
  }
}

// A page (or a layout area) without its hidden sections — `dropHiddenSections`.
function withoutHiddenSections(page) {
  if (!page || !Array.isArray(page.sections)) return page
  return { ...page, sections: dropHiddenSections(page.sections) }
}

// Every layout's areas without their hidden sections — and without an area whose sections
// were all hidden: drafting every section of an area drafts the area, so a layout gets no area
// there rather than an empty one (a backend's publish does the same).
function withoutHiddenAreas(layouts) {
  if (!layouts || typeof layouts !== 'object') return layouts
  return Object.fromEntries(
    Object.entries(layouts).map(([name, areas]) => {
      if (!areas || typeof areas !== 'object') return [name, areas]
      const kept = {}
      for (const [area, page] of Object.entries(areas)) {
        const shown = withoutHiddenSections(page)
        const hadSections = Array.isArray(page?.sections) && page.sections.length > 0
        if (hadSections && shown.sections.length === 0) continue
        kept[area] = shown
      }
      return [name, kept]
    })
  )
}

// Shared pure / IO helpers. Exported for testing AND reused by
// @uniweb/build/uwx, the .uwx exporter, which re-walks the source rather
// than the flattened collector output but reuses these primitives so
// markdown→ProseMirror, ordering, and mode detection stay consistent with a
// normal build. Additive: no existing behavior changes.
/**
 * Whether a value is a usable single URL path segment (no slashes, no
 * whitespace). Localized slug segments must satisfy this to be applied.
 */
function isValidSlugSegment(s) {
  return typeof s === 'string' && s.length > 0 && !s.includes('/') && !/\s/.test(s)
}

/**
 * Compose the full localized display route for a canonical route in a locale,
 * substituting the localized segment for any ancestor (or self) that declares
 * one in `slugByRoute`. Falls back to the canonical segment where no valid
 * localized slug exists. E.g. with /blog→blogue and /blog/my-post→mon-article,
 * `/blog/my-post` (fr) → `/blogue/mon-article`.
 */
function composeLocalizedRoute(canonicalRoute, locale, slugByRoute) {
  if (!canonicalRoute || canonicalRoute === '/') return canonicalRoute || '/'
  const segments = canonicalRoute.split('/').filter(Boolean)
  let cumulative = ''
  const out = []
  for (const seg of segments) {
    cumulative += `/${seg}`
    const localized = slugByRoute.get(cumulative)?.[locale]
    out.push(isValidSlugSegment(localized) ? localized : seg)
  }
  return '/' + out.join('/')
}

/**
 * Build `config.i18n.routeTranslations` from per-page `slug:` maps.
 *
 * Author surface: a page declares `slug: { <locale>: <segment> }` in its
 * page.yml. The canonical route stays the folder name; for each non-default
 * locale the localized URL substitutes the declared segment(s). The runtime
 * (`@uniweb/core` website.js: translateRoute/getLocaleUrl/getPageHierarchy) and
 * the build sitemap already consume this map — this is its only producer on the
 * file-based lane. Children without their own slug inherit a localized ancestor
 * via the runtime's prefix-cascade, so only pages that declare a slug get an
 * explicit entry.
 *
 * Pure + non-mutating. Returns `{ [locale]: { [canonicalRoute]: displayRoute } }`,
 * or null when no page declares a usable localized slug.
 *
 * @param {Array} pages - Flat page list (each with canonical `route` + optional `slug`).
 * @param {Object} [opts]
 * @param {string} [opts.defaultLocale='en'] - Default locale; its routes are the
 *   canonical keys, so default-locale slugs are skipped (renaming the default
 *   URL away from the folder name is a separate, heavier concern).
 * @param {string[]|null} [opts.languages=null] - Declared site locales; when an
 *   array, slug locales outside it are skipped with a warning. null = no filter.
 * @returns {Object|null}
 */
function buildRouteTranslations(pages, { defaultLocale = 'en', languages = null } = {}) {
  if (!Array.isArray(pages)) return null

  // Index canonical route → { locale: segment } for pages declaring a slug map.
  const slugByRoute = new Map()
  for (const page of pages) {
    const slug = page?.slug
    if (slug && typeof slug === 'object' && !Array.isArray(slug) && page.route) {
      slugByRoute.set(page.route, slug)
    }
  }
  if (slugByRoute.size === 0) return null

  const langSet = Array.isArray(languages) ? new Set(languages) : null
  const result = {}

  for (const [canonicalRoute, localeMap] of slugByRoute) {
    for (const [locale, segment] of Object.entries(localeMap)) {
      // Default locale keeps the canonical (folder-based) route.
      if (locale === defaultLocale) continue
      if (langSet && !langSet.has(locale)) {
        console.warn(
          `[content-collector] slug locale '${locale}' on '${canonicalRoute}' is not in site languages — skipping`
        )
        continue
      }
      refuseUrlCharacters(segment, `\`slug.${locale}\` of the page at ${canonicalRoute}, \`${segment}\`,`)
      if (!isValidSlugSegment(segment)) {
        console.warn(
          `[content-collector] invalid slug '${segment}' for '${canonicalRoute}' (${locale}) — must be a single URL-safe path segment`
        )
        continue
      }
      const display = composeLocalizedRoute(canonicalRoute, locale, slugByRoute)
      ;(result[locale] ||= {})[canonicalRoute] = display
    }
  }

  // Warn on within-locale display collisions (two canonical routes → same URL).
  for (const [locale, map] of Object.entries(result)) {
    const seen = new Map()
    for (const [canon, disp] of Object.entries(map)) {
      const prev = seen.get(disp)
      if (prev) {
        console.warn(
          `[content-collector] localized route collision in '${locale}': '${canon}' and '${prev}' both map to '${disp}'`
        )
      } else {
        seen.set(disp, canon)
      }
    }
  }

  return Object.keys(result).length > 0 ? result : null
}

/**
 * Two of a level's page folders, in the order every lane reads them: explicit `order:`, then version
 * folders after the rest, then the number a folder's name starts with, then its name. The build's walk
 * (`collectPagesRecursive`) sorts with it, and `orderFolders` below.
 *
 * @param {{ dirName: string, order?: number }} a
 * @param {{ dirName: string, order?: number }} b
 */
function compareFolders(a, b) {
  return (a.order ?? Infinity) - (b.order ?? Infinity) || versionFoldersLast(a.dirName, b.dirName) || compareFilenames(a.dirName, b.dirName)
}

/**
 * One level's pages in the order a push walks them, and a pull reproduces: `compareFolders`, then the
 * parent config's `pages:` list — the order the build gives them too. Shared by the push's walk
 * (`uwx/site.js::orderedSubfolders`) and the pull (`uwx/site-project.js`), so no two lanes can
 * disagree on what a level's order is.
 *
 * @param {Array<{ dirName: string, name: string, order?: number }>} folders
 * @param {Array} [parentPages] - the parent config's `pages:`
 * @returns {Array} the folders, ordered
 */
function orderFolders(folders, parentPages) {
  const sorted = [...folders].sort(compareFolders)
  const parsed = Array.isArray(parentPages) ? parseWildcardArray(parentPages) : null
  return parsed && parsed.mode !== 'all' ? applyWildcardOrder(sorted, parsed) : sorted
}

export {
  assertRouteFolder,
  buildRouteTranslations,
  composeLocalizedRoute,
  isValidSlugSegment,
  declaredHomepage,
  orderFolders,
  extractItemName,
  parseWildcardArray,
  applyWildcardOrder,
  getDirectChildName,
  readYamlFile,
  readFolderConfig,
  isMarkdownFile,
  isChildSection,
  stripAtPrefix,
  isIgnoredFolder,
  parseNumericPrefix,
  compareFilenames,
  processMarkdownFile,
  processFileAsPage,
  resolveMounts,
  findSectionFile,
  processNesting,
  // The title a folder-mode `.md` page gives — its first heading, else its name — which a pull asks
  // before it writes one back (`uwx/page-files.js`).
  extractH1,
  prettifySlug,
}

export default collectSiteContent

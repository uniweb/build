/**
 * SSG Prerendering for Uniweb Sites
 *
 * Renders each page to static HTML at build time.
 * Uses @uniweb/runtime/ssr for the rendering pipeline (init, render, inject).
 * This file handles build-specific orchestration: data fetching, locale discovery,
 * dynamic route expansion, extension loading, and build-specific HTML injections.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  resolveDefaultLocale,
  resolveFetchConfigs,
  pageRouteQuery,
  routeSelection,
  routeParamValues,
  routeParamName,
  routeBinding,
  parentRouteOf,
  deriveCacheKey,
  evaluateQuery,
} from '@uniweb/core'
import { previewFor } from '@uniweb/core/data-keys'
import { isDynamicRoute, applyRecordHead, routePatternToRegex, routeFieldOf } from '@uniweb/core/route-match'
import DataStore from '@uniweb/core/datastore'
import { DEFAULT_ICON_BASE } from '@uniweb/core/icon-corpus'
import { executeFetch, mergeDataIntoContent, toFetchList } from './site/data-fetcher.js'
import { createFileTransport } from './site/file-transport.js'
import { shouldSplitContent } from './site/split-content.js'
import { jsonForScript, splitPageSections } from '@uniweb/core/data-script'
import { FONT_LINKS_MARKER } from './site/head-markers.js'
import { getAdapter } from './hosts/index.js'
import { detectCiContext } from './hosts/detect-ci-context.js'
import { stripBasePath } from './site/extension-urls.js'
import { isSiteRelative, resolveExtensionDist } from './site/emit-extensions.js'
import { crawlerFiles, sitemapEntriesOf } from './site/seo-files.js'
import { agentFiles } from './site/projections.js'
import { recordProjections, compiledData, wholeRecord } from './site/record-projections.js'
import { absoluteUrl } from '@uniweb/core/site-address'
import { rendererModules } from './renderer-modules.js'

/**
 * Resolve an extension URL to the file prerender imports.
 * Browser URLs like "/effects/entry.js" need mapping to local files.
 *
 * ⭐ AN EXTENSION IS IMPORTED FROM ITS OWN BUILD, as the primary foundation is
 * (`<foundation>/dist/entry.js`, in prerenderSite). A foundation build leaves its
 * externals — `@uniweb/core`, `react`, `react/jsx-runtime` — as bare imports, which
 * the renderer's own copies answer (`./renderer-modules.js`). Before Node 22.15
 * they resolve from where the FILE sits: inside the extension's own package, which
 * depends on them.
 *
 * ⛔ Not from the copy the site build emits into `dist/` (site/emit-extensions.js).
 * That copy is the browser's, which resolves the same imports through the page's
 * import map; here it sits under the site package, which need not depend on
 * `@uniweb/core` at all. It was the first candidate until 2026-09-28 — an order
 * written when nothing put a file there — and once the build began emitting one
 * (2026-08-05), every workspace extension failed here with "Cannot find package
 * '@uniweb/core'", and the static HTML carried `Component not found` where its
 * sections belonged until the page ran in the browser.
 *
 * Resolution order:
 * 1. The extension's own build — the `dist/` of the workspace extension with the
 *    URL's name, `<name>/` or `extensions/<name>/` in the folder the site is in or
 *    a folder above it, up to the workspace root (site/workspace-extension.js) —
 *    found by the emitter's lookup (`resolveExtensionDist`), so the two lanes find
 *    the same build.
 * 2. A file in the site's dist, for an extension no workspace package builds (a
 *    pre-built module placed in `public/`). Its bare imports resolve only where
 *    the site's own dependencies carry them.
 * 3. Original URL (absolute or remote — let import() handle it)
 *
 * @param {string} url - as the payload carries it
 * @param {string} distDir - the site's `dist/`
 * @param {string} projectRoot - the folder the site is in, where the search starts
 * @param {string} [base] - the site's deployment base
 */
export function resolveExtensionPath(url, distDir, projectRoot, base) {
  // The payload now carries FINAL, base-resolved URLs (see
  // site/extension-urls.js), but `dist/` has no base segment — a site deployed
  // at `/docs/` still writes `dist/effects/entry.js`. Strip the base before
  // mapping onto the build tree. A URL without the base is returned unchanged,
  // so a payload produced before this change still resolves.
  url = stripBasePath(url, base)

  // Return as-is for absolute paths or remote URLs
  if (!isSiteRelative(url)) return url

  const build = resolveExtensionDist(url, projectRoot)
  if (build) {
    const inBuild = join(build.distDir, build.rest)
    if (existsSync(inBuild)) return inBuild
  }

  const inDist = join(distDir, url)
  if (existsSync(inDist)) return inDist

  return url
}

/**
 * Execute all data fetches for prerender
 * Processes site, page, and section level fetches, merging data appropriately
 *
 * @param {Object} siteContent - The site content from site-content.json
 * @param {string} siteDir - Path to the site directory
 * @param {function} onProgress - Progress callback
 * @param {Object} [localeInfo] - Locale info for collection data localization
 * @param {string} [localeInfo.locale] - Active locale code
 * @param {string} [localeInfo.defaultLocale] - Default locale code
 * @param {string} [localeInfo.distDir] - Path to dist directory (where locale-specific data lives)
 * @returns {Object} { fetched, fetchedData } - what each level fetched, by binding key (for
 *   parametric-page expansion), and the entries for DataStore pre-population. ⛔ It no longer
 *   bakes the views an expanded page binds to its route: the render loop asks for those by the
 *   rule the render uses, per page (`loadPageData`, 2026-09-20).
 */
export async function executeAllFetches(siteContent, siteDir, onProgress, localeInfo) {
  // The locale this pass renders, which a `sort` collates texts in.
  const locale = localeInfo?.locale ?? localeInfo?.defaultLocale ?? resolveDefaultLocale(siteContent.config) ?? null
  const fetchOptions = { siteRoot: siteDir, publicDir: 'public', locale }
  const fetchedData = [] // Collected for DataStore pre-population

  // For non-default locales, translated collection data lives in dist/{locale}/data/
  // instead of public/data/.
  const isNonDefaultLocale = localeInfo &&
    localeInfo.locale !== localeInfo.defaultLocale &&
    localeInfo.distDir

  // ⭐ RESOLVED THE WAY THE RUNTIME RESOLVES IT — the one rule in
  // `@uniweb/core/fetch-config`, which is what makes the entries below hydrate:
  // the SPA looks each one up under `deriveCacheKey(config)` of ITS resolved
  // config, so the config baked here must be the same object — the same
  // localized path (this used to prefix `/{locale}` by hand), the same `depth`
  // (a `deferred:` query's compiled file is a list of briefs), the same detail
  // pattern. A hand-built copy of that rule is how a prerendered site came to
  // refetch on boot without anyone noticing.
  const resolveOptions = {
    locale: localeInfo?.locale ?? null,
    defaultLocale: localeInfo?.defaultLocale ?? null,
    queries: siteContent.config?.queries ?? null,
    records: null, // the build lane: no live records; the compiled file answers
  }
  const resolveForBuild = (oneFetch) =>
    resolveFetchConfigs([oneFetch], resolveOptions).get(oneFetch.as) ?? oneFetch

  // Fetch options pointing to dist/ for localized data
  const localizedFetchOptions = isNonDefaultLocale
    ? { siteRoot: localeInfo.distDir, publicDir: '.', locale }
    : fetchOptions
  const optionsFor = (cfg, oneFetch) => (cfg.path !== oneFetch.path ? localizedFetchOptions : fetchOptions)
  const entry = (cfg, data, scope) => ({ config: cfg, data, meta: { whole: cfg.whole }, _scope: scope })
  // What each level fetched, by binding key — what `expandDynamicPages` iterates.
  const fetched = { site: new Map(), pages: new Map(), sections: new Map() }

  /**
   * Read one resolved config ONCE, as two things: its query's SET (`routeSelection` —
   * the query as saved, its `limit` included), and the view it delivers — that set
   * with the fetch's `narrow` applied (`evaluateQuery`). ⭐ The view is what a page
   * renders and hydrates; the set is what a parametric page expands over, because a
   * parametric page has a URL for each record of its route query's set and no other —
   * a fetch's narrowing never decides which pages exist (ruled 2026-09-14 [Diego]).
   *
   * ⛔ Until 2026-09-13 the expansion read the list a `limit` cut, so a list's
   * `limit: 2` made two detail pages of five; from then until 2026-09-14 it read the
   * records with no `limit` at all, the query's included. Null when the read failed.
   */
  const read = async (cfg, oneFetch) => {
    const result = await executeFetch(routeSelection(cfg), optionsFor(cfg, oneFetch))
    if (!result.data || result.error) return null
    const selection = result.data
    const view = cfg.narrow ? evaluateQuery(selection, { narrow: cfg.narrow }, { locale }) : selection
    return { selection, view }
  }

  /**
   * The first binding of a key at one level is the one every lane uses
   * (`resolveFetchConfigs`); a later one under the same key is ignored — and the
   * parser has said so (`warnDuplicateBindings`). Counted BEFORE `prerender: false`
   * is honoured, so a deferred first binding is not replaced by a baked second.
   */
  const firstOfKey = () => {
    const seen = new Set()
    return (as) => {
      if (seen.has(as)) return false
      seen.add(as)
      return true
    }
  }

  // 1. Site-level fetch. ⛔ `toFetchList` rather than a property read: a `fetch:`
  // or `query:` LIST parses to an array, and `siteFetch.prerender` on one is
  // `undefined` — which passes the `!== false` test and then fetches nothing.
  const firstSite = firstOfKey()
  for (const oneFetch of toFetchList(siteContent.config?.fetch)) {
    // ⭐ EVERY binding is FETCHED; only the first per key is KEPT as the key's set.
    // Ruled 2026-09-20 [Diego]: where several fetches of one schema meet several declared
    // keys of it and no `as` pairs them, they pair POSITIONALLY — so a second binding under
    // one key fills another key and its data is needed. ⛔ Skipping it baked nothing for that
    // key and the section rendered empty. What stays first-per-key is the SET a parametric
    // page expands over, which is the route query's — and it is counted before
    // `prerender: false` is honoured, so a deferred first binding is not replaced by a baked
    // second.
    const isFirst = firstSite(oneFetch.as)
    // ⭐ `prerender` is read off the RESOLVED config: an external query's binding is the
    // browser's unless it says otherwise, which only the resolver knows.
    const cfg = resolveForBuild(oneFetch)
    if (cfg.prerender === false) continue
    onProgress(`  Fetching site data: ${cfg.path || cfg.url}`)
    const got = await read(cfg, oneFetch)
    if (got) {
      fetchedData.push(entry(cfg, got.view, '__site__'))
      if (isFirst) fetched.site.set(oneFetch.as, got.selection)
    }
  }

  // 2. Process each page and track fetched data by route and binding key. ⭐ EVERY
  // key, at every level — the static build expands a parametric page over the
  // data of its ROUTE QUERY, which may be the page's own, its parent's, the site's
  // or its sections' (`routeQuery`). ⛔ Until 2026-09-11 this kept only the FIRST
  // prerendered fetch per page, while the collector named the first DECLARED one
  // as `parentSchema`: a page whose first query was `prerender: false` expanded
  // over its second and baked that key, and the SPA narrowed the first.
  const keep = (byRoute, route, as, data) => {
    const m = byRoute.get(route) ?? new Map()
    if (!m.has(as)) m.set(as, data)
    byRoute.set(route, m)
  }

  for (const page of siteContent.pages || []) {
    // Page-level fetch — every declaration on the page.
    const firstPage = firstOfKey()
    for (const oneFetch of toFetchList(page.fetch)) {
      // Every binding fetched, the first per key kept as the key's set — see the site level.
      const isFirst = firstPage(oneFetch.as)
      const cfg = resolveForBuild(oneFetch)
      if (cfg.prerender === false) continue
      onProgress(`  Fetching page data for ${page.route}: ${cfg.path || cfg.url}`)
      const got = await read(cfg, oneFetch)
      if (got) {
        fetchedData.push(entry(cfg, got.view, page.route))
        if (isFirst) keep(fetched.pages, page.route, oneFetch.as, got.selection)
      }
    }

    // Section-level fetches — a section's own, into its `parsedContent.data`.
    // ⛔ Not on a parametric page: there the sections are the runtime's to fill,
    // because what one receives depends on the URL — the record under the route
    // key, a view its route binds under any other. A list baked into the template
    // was cloned into every expanded page and outranked both (measured 2026-09-13:
    // `/blog/b` rendered all three records). Its views are read per expanded page
    // instead — by the render loop's data step, per page (`loadPageData`).
    await processSectionFetches(page.sections, {
      resolve: resolveForBuild,
      read,
      onProgress,
      record: (as, data) => keep(fetched.sections, page.route, as, data),
      bake: !page.isDynamic,
    })
  }

  return { fetched, fetchedData }
}

/**
 * Expand parametric pages into concrete pages over their route query's records.
 * A parametric page like /blog/:slug whose route query holds
 * [{ slug: 'post-1' }, { slug: 'post-2' }] becomes /blog/post-1 and /blog/post-2.
 *
 * @param {Array} pages - Original pages array
 * @param {{ site?: Map, pages?: Map, sections?: Map }} fetched - what each level
 *   selected, by binding key (`executeAllFetches`): `site` key → data; `pages` and
 *   `sections` route → (key → data). Each binding's query SET — the query as saved,
 *   its `limit` included, without the fetch's narrowing: a record past a list's count
 *   still gets its page, and one past the query's gets none
 * @param {function} onProgress - Progress callback
 * @param {Object} [stats] - receives `unrouted[route]`, the records with no param value
 * @param {Object} [options]
 * @param {Object|Array|null} [options.siteFetch] - the site's `fetch`, the last level of a route query
 * @param {Object|null} [options.queries] - the site's `config.queries`: a route query that binds the
 *   URL's last segment to a field (`where: { slug: ':slug' }`, `routeFieldOf`) is expanded by that field
 * @returns {Array} Expanded pages array with dynamic pages replaced by concrete instances
 */
/**
 * Where a content-less container's redirect stub should point, in THIS locale.
 *
 * A folder with no body of its own gets a `<meta http-equiv="refresh">` stub so
 * the redirect works without JS. `page.getNavigableRoute()` answers in CANONICAL
 * routes — right, because the hierarchy is canonical and "does this folder have
 * a page of its own?" is not a language question. But the stub is per-locale, so
 * the destination has to be localized exactly the way `outputRoute` is: translate
 * the slug, then re-apply the locale prefix.
 *
 * Emitting the canonical route raw sent a reader who asked for `/fr/<container>`
 * to the DEFAULT-locale page — a language switch they never asked for, from a
 * URL that was correct. The in-app redirect had the identical bug and was fixed
 * first. ⭐ Since 2026-09-30 that one is `resolveRoute`'s (`@uniweb/core/resolve-route`,
 * `localeUrl`); this is the static twin of its destination — the same prefix and
 * translated slug, with the deployment base this pass writes under — and the two
 * must agree or a container behaves differently on a cold load than in the app.
 *
 * The DECISION to redirect stays canonical (`target !== page.route`) — only the
 * destination is localized. Comparing a localized destination against a
 * canonical route would make a folder with an index child redirect to itself.
 *
 * @param {string} target - Canonical route from getNavigableRoute()
 * @param {Object} ctx
 * @param {Object} ctx.website - Website instance (for translateRoute / basePath)
 * @param {string} ctx.locale - Locale being rendered
 * @param {boolean} ctx.isDefault - Is this the site's default locale?
 * @param {string} ctx.routePrefix - Locale prefix for this pass ('' or '/fr')
 * @returns {string} Absolute path for the stub's refresh + canonical link
 */
export function localizeRedirectTarget(target, { website, locale, isDefault, routePrefix = '' }) {
  const localized = isDefault ? target : routePrefix + website.translateRoute(target, locale)
  const withSlash = localized.startsWith('/') ? localized : '/' + localized
  return (website.basePath || '') + withSlash
}

export function expandDynamicPages(pages, fetched, onProgress = () => {}, stats = { unrouted: {} }, { siteFetch = null, queries = null, foundations = [], read = null } = {}) {
  if (!stats.unrouted) stats.unrouted = {}
  const expandedPages = []

  // Static pages win over the dynamic `[slug]` catch-all, matching the SPA's
  // route resolution (Website.getPage checks exact static routes before the
  // `:param` loop). Without this guard, a record whose param value collides
  // with a static sibling's segment (e.g. slug:'about' + a static /blog/about)
  // would emit a duplicate concrete route; the write loops are keyed on
  // page.route and last-writer-wins, silently clobbering the static page's
  // HTML. Collect the static routes up front so we can skip + warn on collision.
  const staticRoutes = new Set(
    pages.filter((p) => !p.isDynamic).map((p) => p.route)
  )
  const byRoute = new Map(pages.filter((p) => p?.route).map((p) => [p.route, p]))
  const has = (route) => byRoute.has(route)
  const parentOf = (p) => {
    const route = parentRouteOf(p.route, { declared: p.parent ?? null, has })
    return route ? byRoute.get(route) : null
  }
  const levels = {
    site: fetched?.site ?? new Map(),
    pages: fetched?.pages ?? new Map(),
    sections: fetched?.sections ?? new Map(),
  }

  for (const page of pages) {
    if (!page.isDynamic) {
      // Regular page - include as-is
      expandedPages.push(page)
      continue
    }

    // ⭐ THE ROUTE QUERY, by the rule every lane reads it with (`pageRouteQuery`,
    // `@uniweb/core/fetch-config`), off the parents every lane finds
    // (`parentRouteOf`) — chosen at the page that captured the URL's variable: its
    // own query, its parent's, the site's, or its sections' shared key. A page
    // nested inside a parametric page expands over its capturing page's records.
    // The records it expands over are that query's, at the level it came from.
    // ⛔ Until 2026-09-11 this read `parentSchema` and always expanded over the
    // parent route's first prerendered fetch; until 2026-09-13 a nested page looked
    // one parent up, and expanded only when the `[slug]` page declared the query.
    const route = pageRouteQuery(page, {
      routeOf: (p) => p.route,
      parentOf,
      fetchOf: (p) => p.fetch,
      sectionsOf: (p) => p.sections,
      site: siteFetch,
    })

    if (!route) {
      onProgress(`  Keeping ${page.route} for runtime — no query for its URL to narrow`)
      expandedPages.push(page)
      continue
    }

    const capturing = route.capturing
    const data = route.level === 'page' ? levels.pages.get(capturing.route)?.get(route.key)
      : route.level === 'parent' ? levels.pages.get(parentOf(capturing)?.route)?.get(route.key)
        : route.level === 'site' ? levels.site.get(route.key)
          : levels.sections.get(capturing.route)?.get(route.key)

    if (!Array.isArray(data)) {
      // No build-time data available (e.g., prerender: false on the route query).
      // Keep the dynamic template so the runtime can match it client-side.
      onProgress(`  Keeping dynamic template ${page.route} for runtime (no build-time data)`)
      expandedPages.push(page)
      continue
    }

    const paramName = routeParamName(page.route, page.paramName)
    const { paramNames, catchAll } = routePatternToRegex(page.route)

    // A route with a parameter the records cannot fill — `/orgs/:org/members/:slug`
    // expanded over one query knows no `org` — is matched in the browser.
    if (paramNames.length > 1) {
      onProgress(`  Keeping ${page.route} for runtime — it has more than one route parameter`)
      expandedPages.push(page)
      continue
    }

    const items = data
    const key = route.key
    // The field the route query binds the URL's last segment to, if any — else `[slug]` names `$name`.
    const query = queries?.[route.config?.query ?? key]
    const field = routeFieldOf(query)
    // What stands for an entity of the query's type, where a foundation says (`Website#entityPreview`),
    // read from the record whole: its line may come from a text its card doesn't have. The compiled file is
    // named where the query is asked, on the page, never in the site's `queries`.
    const preview = previewFor(query?.schema, foundations)
    const path = route.config?.path
    const whole = (item) => (read && path ? wholeRecord(read, path, item) : item)

    onProgress(`  Expanding ${page.route} → ${items.length} pages from ${key}`)

    // ⛔ COUNTED, not only logged per record. A record with no value for the
    // route's param gets no page — correct — but "Skipping item without slug"
    // once per record is a line nobody reads: an author who files twenty
    // records and names three gets three pages and no idea why. The total is
    // said once at the end, and handed back on `stats` for a caller to assert.
    let unrouted = 0
    // route → the value that claimed it, so a second claim is reported, not silent
    const claimed = new Map()

    // Create a concrete page for each item
    for (const item of items) {
      // EVERY value the record answers to — one for a scalar, one per member for a
      // `multi` field (`routeParamValues`, the map every lane matches through:
      // `[slug]` its handle, `[uuid]` its identity, any other name its field). A
      // record holding `['a','b']` gets /tags/a AND /tags/b; a `multi` holding one
      // value — the case the rule is for — gets exactly one page. Ruled 2026-09-12
      // [Diego]. ⛔ This read `item[paramName]` until 2026-09-11 and the whole array
      // until 2026-09-12, which baked `/tags/a%2Cb`, a URL no lane matches.
      const values = routeParamValues(item, paramName, field)
      if (values.length === 0) {
        unrouted += 1
        continue
      }
      for (const paramValue of values) {

        // Create concrete route: /blog/:slug → /blog/my-post, and the same under
        // `[...path]`: a record carries no branch, so its own URL is its handle alone
        // (ruled 2026-09-27 [Diego]), the URL its `$route` names (`fillRoutePattern`).
        // ⛔ Until then this prefixed the record's `path`. ⛔ A FILE PATH, so decoded: the
        // server decodes the request before looking the file up.
        const capture = catchAll ? String(paramValue) : null
        const concreteRoute = catchAll
          ? page.route.replace(new RegExp(`:${catchAll}\\*$`), () => capture)
          : page.route.replace(`:${paramName}`, paramValue)

        // ⛔ TWO RECORDS, ONE ROUTE — normal the moment the route field is not
        // unique, which a `multi` member shared by two records makes easy. The first
        // wins; WHICH is first is this lane's record order, and a hosted site orders
        // by its own store — so it is said out loud here rather than discovered as a
        // different record on the same URL.
        const claimant = claimed.get(concreteRoute)
        if (claimant !== undefined) {
          onProgress(`    ⚠️ ${concreteRoute} is claimed by more than one ${key} record (${paramName}: '${claimant}', '${paramValue}') — the first keeps it`)
          continue
        }
        claimed.set(concreteRoute, paramValue)

        // Static sibling wins: skip a record whose concrete route collides with
        // an existing static page rather than overwriting its HTML at write time.
        if (staticRoutes.has(concreteRoute)) {
          onProgress(`    Skipping ${concreteRoute} — a static page already claims this route (${paramName}:'${paramValue}')`)
          continue
        }

        // Deep clone the page with modifications
        const concretePage = JSON.parse(JSON.stringify(page))
        concretePage.route = concreteRoute
        concretePage.isDynamic = false // No longer dynamic
        concretePage.paramName = undefined

        // The route's binding, as the SPA makes it (`routeBinding`): the three
        // variables a query binds, the param and its value, and the template's
        // route. ⛔ No `schema`: the key the URL narrows is worked out where it is
        // read (deleted 2026-09-11). The record (`currentItem`) and the full sibling
        // list (`allItems`) are deliberately NOT baked in: the record is delivered
        // via content.data and the others via `fetch: { query, current: exclude }`,
        // and embedding `allItems` duplicated the whole collection onto every
        // prerendered page in split mode.
        const binding = routeBinding(page.route, catchAll ? { [catchAll]: capture } : { [paramName]: paramValue }, paramName)
        concretePage.dynamicContext = {
          templateRoute: page.route,
          params: binding.variables,
          paramName: binding.paramName,
          paramValue: binding.paramValue,
        }

        // The record gives the page its title, its description and its shared picture, by the SPA's own
        // rule. ⛔ Until 2026-09-14 this read `title` alone, so a person record's page kept the
        // template's own title, and until 2026-11-06 a rich-text `description` was `[object Object]`.
        applyRecordHead(concretePage, item, preview?.(whole(item)))

        expandedPages.push(concretePage)
      }
    }

    if (unrouted > 0) {
      stats.unrouted[page.route] = unrouted
      onProgress(
        `  ⚠️ ${unrouted} of ${items.length} ${key} records have no "${paramName === 'slug' ? field || '$name' : paramName}" — no page was ` +
          `generated for them under ${page.route}`
      )
    }
  }

  return expandedPages
}

/**
 * Process fetch configs for sections (and subsections recursively)
 * Section-level fetches fill parsedContent.data, each under its own key (not cascaded).
 *
 * ⭐ RESOLVED BY THE RUNTIME'S RULE, as page fetches are (`resolve`). ⛔ Until
 * 2026-09-13 a section's fetch was executed as authored: a non-default locale baked
 * the default locale's records (measured: a French page's section held the English
 * file), and a named query's routed clauses and, once its `limit` stopped being
 * compiled into the file, its `limit` never applied.
 *
 * @param {Array} sections - Array of section objects
 * @param {Object} options
 * @param {(cfg: Object) => Object} options.resolve - resolves one binding
 * @param {(cfg: Object, authored: Object) => Promise<{selection: any, view: any}|null>} options.read
 * @param {function} options.onProgress - Progress callback
 * @param {(as: string, data: any) => void} [options.record] - receives each key's selection
 * @param {boolean} [options.bake=true] - write the view into `parsedContent.data`
 */
async function processSectionFetches(sections, { resolve, read, onProgress, record = null, bake = true }) {
  if (!sections || !Array.isArray(sections)) return

  for (const section of sections) {
    // Execute every section-level fetch. Each lands under its own key, so
    // several accumulate into one `parsedContent.data` — the same keyed map the
    // runtime's EntityStore builds. ⛔ The FIRST binding of a key, as there: each
    // replaced the last until 2026-09-13, so the build delivered the last binding
    // and the runtime the first.
    const seen = new Set()
    for (const sectionFetch of toFetchList(section.fetch)) {
      if (seen.has(sectionFetch.as)) continue
      seen.add(sectionFetch.as)
      const cfg = resolve(sectionFetch)
      if (cfg.prerender === false) continue
      onProgress(`  Fetching section data: ${cfg.path || cfg.url}`)
      const got = await read(cfg, sectionFetch)
      if (!got) continue
      // What a section fetched, by key — the route query of a parametric page
      // whose sections alone declare it (`routeQuery`).
      if (record) record(sectionFetch.as, got.selection)
      if (bake) {
        section.parsedContent = mergeDataIntoContent(
          section.parsedContent || {},
          got.view,
          sectionFetch.as
        )
      }
    }

    // Process subsections recursively
    if (section.subsections && section.subsections.length > 0) {
      await processSectionFetches(section.subsections, { resolve, read, onProgress, record, bake })
    }
  }
}

/**
 * Discover all locale content files in the dist directory
 * Returns an array of { locale, contentPath, htmlPath, isDefault }
 *
 * @param {string} distDir - Path to dist directory
 * @param {Object} defaultContent - Default site content (to get default locale)
 * @returns {Array} Locale configurations
 */
async function discoverLocaleContents(distDir, defaultContent) {
  const locales = []
  const defaultLocale = resolveDefaultLocale(defaultContent.config)

  // Add the default locale (root level)
  locales.push({
    locale: defaultLocale,
    contentPath: join(distDir, 'site-content.json'),
    htmlPath: join(distDir, 'index.html'),
    isDefault: true,
    routePrefix: ''
  })

  // Check for locale subdirectories with site-content.json
  try {
    const entries = readdirSync(distDir)
    for (const entry of entries) {
      const entryPath = join(distDir, entry)
      // Skip if not a directory
      if (!statSync(entryPath).isDirectory()) continue

      // Check if this looks like a locale code (2-3 letter code)
      if (!/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(entry)) continue

      // Check if it has a site-content.json
      const localeContentPath = join(entryPath, 'site-content.json')
      const localeHtmlPath = join(entryPath, 'index.html')

      if (existsSync(localeContentPath)) {
        locales.push({
          locale: entry,
          contentPath: localeContentPath,
          htmlPath: localeHtmlPath,
          isDefault: false,
          routePrefix: `/${entry}`
        })
      }
    }
  } catch (err) {
    // Ignore errors reading directory
    if (process.env.UNIWEB_DEBUG) {
      console.error('Error discovering locale contents:', err.message)
    }
  }

  return locales
}

/**
 * Strip the internal `_scope` tag off a fetchedData entry, leaving the clean
 * `{ config, data }` shape the runtime's hydrateDataStore expects.
 */
function stripFetchScope(entry) {
  const { _scope, _routeBound, ...clean } = entry
  return clean
}

/**
 * Scope `fetchedData` for a single page's inline __SITE_CONTENT__.
 *
 * Every fetchedData entry is tagged (in executeAllFetches) with `_scope`:
 * '__site__' for a site-level fetch, or the owning page's route for a
 * page-level fetch. A page's first render only ever reads the cascade
 * block → page → page.parent → site (see @uniweb/core EntityStore), so in
 * split-content mode we embed just the entries that cascade can reach —
 * site-level plus the page's own route and its parent's route (`scopeRoutes`).
 * Other pages' data, and dynamic detail data reached only by client-side
 * navigation, is fetched on demand and must not ride in every page's payload.
 *
 * `scopeRoutes == null` means "don't scope" (non-split mode, or the SPA
 * fallback): keep every entry. Either way the internal `_scope` tag is stripped.
 *
 * @param {Array<{config: Object, data: any, _scope?: string}>} fetchedData
 * @param {Set<string>|null} scopeRoutes - Routes whose entries to keep, or null.
 * @returns {Array<{config: Object, data: any}>}
 */
export function scopeFetchedData(fetchedData, scopeRoutes, currentRoute = null) {
  if (!Array.isArray(fetchedData)) return fetchedData
  // A route-bound entry — what a page's own data step asked for — belongs to that page, in
  // either mode: carried everywhere, a site of N such pages would embed N views —
  // or N whole records — in every page.
  const own = (e) => !e._routeBound || e._scope === currentRoute
  const kept = scopeRoutes
    ? fetchedData.filter((e) => own(e) && (e._scope === '__site__' || scopeRoutes.has(e._scope)))
    : fetchedData.filter(own)
  return dedupeByAddress(kept).map(stripFetchScope)
}

/**
 * One entry per ADDRESS in a page's embedded data — first occurrence wins.
 *
 * ⛔ Entries are collected per PAGE (`executeAllFetches` tags each with the route
 * that asked for it), so a query several pages declare produced one entry per page
 * and unsplit mode embedded all of them in every page. Measured 2026-09-12 on a
 * four-page site whose pages share two queries: 8 entries of which 2 were distinct,
 * and **46% of the HTML was the duplicates**.
 *
 * ⭐ Keyed by `deriveCacheKey`, which is what the SPA looks each entry up under
 * (`hydrateDataStore`) — so two entries with one key are the same answer to the
 * same question by construction, and dropping the later ones cannot change what any
 * page reads. A page's own route-bound view has its own address and survives.
 *
 * @param {Array<{config: Object}>} entries
 * @returns {Array<Object>} the same entries, minus repeats of an address
 */
function dedupeByAddress(entries) {
  const seen = new Set()
  const out = []
  for (const entry of entries) {
    const key = entry?.config ? deriveCacheKey(entry.config) : null
    if (key !== null) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    out.push(entry)
  }
  return out
}

/**
 * ⭐ THE ICON CORPUS, ASKED BY THE DATA STEP ONCE PER ICON AND NEVER WAITED FOR TWICE. The step asks
 * for a page's icons on every page, skips the ones the graph holds and waits a moment for the rest
 * (`loadPageData`, `icons: true`), so an icon that arrived is asked once. One that did not, a name
 * the corpus lacks or a request the network drops, would be asked again by every page naming it,
 * and a dropped one costs each of those pages the whole wait. So:
 *
 * - each icon address's answer is kept for the build, every locale's pages included, and a later
 *   page gets it at once, a failure as well;
 * - a request from an earlier page still on its way when the next page starts says the corpus
 *   answers slower than the step waits, so the rest of the build asks it nothing and says so once.
 *   Those icons stay on the browser's path, as every such icon was before the step asked for them.
 *
 * Measured 2026-11-04 with every icon request dropped, each failing at Node's 10 s connect timeout:
 * a project of 13 pages built in 44 s with 104 icon requests while the step asked for icons this
 * way, and in 26 s with 52 since, where it took 23 s and 38 when the step asked for none; one of 288
 * pages in 24 languages, 450 s and 3,540 requests, then 246 s and 272, where none took 245 s and
 * 264. What is left is the site-wide prefetch's, which waits once for each language. Built on a
 * working network, both drew every icon either way, in the same time.
 *
 * @param {string} base - the icon corpus the step asks, as `iconUrl` builds its addresses
 * @param {Function} warn - told once, when the corpus stops being asked
 */
function iconAsker(base, warn) {
  const prefix = `${String(base).replace(/\/+$/, '')}/`
  const answers = new Map()
  // ⭐ What is still on its way is abandoned when the corpus stops being asked, and when the build
  // is done: a request a page stopped waiting for otherwise holds the build open until the
  // network gives up on it.
  const abandon = new AbortController()
  let onTheirWay = 0
  let silent = false
  const answered = (entry, url) => {
    if (!entry.answer) throw new TypeError(`[prerender] no answer for ${url}`)
    return new Response(entry.answer.body || null, { status: entry.answer.status })
  }
  return {
    /** Abandons what is still on its way: the build has drawn its last page. */
    done() {
      abandon.abort()
    },
    /** The transport for one page's step, over the build's own (`createFileTransport`). */
    forPage(transport) {
      if (onTheirWay > 0 && !silent) {
        silent = true
        abandon.abort()
        warn(`The icon corpus at ${base} is answering slower than a page waits; the rest of this build leaves the icons its pages name beyond their content for the browser to fetch.`)
      }
      return async function stepTransport(input, init) {
        const url = typeof input === 'string' ? input : input?.url
        if (typeof url !== 'string' || !url.startsWith(prefix)) return transport(input, init)
        const known = answers.get(url)
        if (known) {
          if (known.answer === undefined) throw new TypeError(`[prerender] ${url} is still on its way`)
          return answered(known, url)
        }
        if (silent) throw new TypeError(`[prerender] not asked, the icon corpus is not answering: ${url}`)
        const entry = { answer: undefined }
        answers.set(url, entry)
        onTheirWay++
        try {
          const signal = init?.signal ? AbortSignal.any([init.signal, abandon.signal]) : abandon.signal
          const response = await transport(input, { ...init, signal })
          entry.answer = { status: response.status, body: response.ok ? await response.text() : null }
        } catch {
          entry.answer = null
        } finally {
          onTheirWay--
        }
        return answered(entry, url)
      }
    },
  }
}

/** The icons a page's HTML already carries in `__ICON_CACHE__`, by key; none when it carries none. */
function embeddedIcons(html) {
  const script = html.match(/<script[^>]*id="__ICON_CACHE__"[^>]*>([\s\S]*?)<\/script>/)
  if (!script) return {}
  try {
    return JSON.parse(script[1])
  } catch {
    return {}
  }
}

/**
 * Inject build-specific data into HTML (theme CSS, __SITE_CONTENT__, icon cache).
 * Called after the shared injectPageContent for build-specific additions.
 *
 * @param {string} html - HTML with prerendered content already injected
 * @param {Object} siteContent - Site content JSON
 * @param {Object} [options]
 * @param {boolean} [options.splitContent=false] - Whether split content mode is active
 * @param {string|null} [options.currentRoute=null] - Route of the page this HTML is for
 * @returns {string} HTML with build-specific data injected
 */
export function injectBuildData(html, siteContent, { splitContent = false, currentRoute = null, scopeRoutes = null } = {}) {
  let result = html

  // Neither the theme <style> NOR the font <link>s are injected here anymore.
  // Both are derived from the website graph (`website.themeData`), so they
  // belong to the shared seam — @uniweb/runtime/ssr's injectPageContent(),
  // which runs just before this — and every lane gets them from one
  // implementation. The theme CSS sat here until 2026-07-28 and cloud-rendered
  // pages were unstyled the whole time; the font links followed once
  // FONT_LINKS_MARKER moved to @uniweb/theming, the one package both this and
  // the runtime can read it from.
  //
  // See the "which side of the seam?" note there before adding a new head
  // injection, and note that this file has now got it wrong twice. The guard
  // against a third is mechanical: tests/head-seam-parity.test.js fails if this
  // function's <head> output gains anything outside its BUILD_ONLY allowlist.

  // The pre-paint appearance script is NOT injected here. It belongs to the
  // shared seam — @uniweb/runtime/ssr's injectPageContent(), which runs just
  // before this — so the cloud worker's just-in-time render gets it too. See the
  // "which side of the seam?" note there before adding a new head injection.

  // Inject site content as JSON for hydration
  // Strip CSS and font links from theme (both are already in <head>)
  let contentForJson = { ...siteContent }
  // The bundle's note to the step that makes each other language's pages, which takes it out
  // (`i18n/index.js::buildLocalizedContent`) — and no page's, if that step failed.
  delete contentForJson.builtAssets
  if (contentForJson.theme?.css || contentForJson.theme?.links) {
    contentForJson.theme = { ...contentForJson.theme }
    delete contentForJson.theme.css
    delete contentForJson.theme.links
  }

  // Split mode: sections for the current page and every dynamic template only — the rule a host
  // writes its `__DATA__` by too (`@uniweb/core/data-script`). Every other page's are in `_pages/`.
  if (splitContent) {
    contentForJson = { ...contentForJson, pages: splitPageSections(contentForJson.pages, currentRoute) }
  }

  // Scope fetched (collection / API) data to this page's cascade in split mode,
  // so a page never carries other pages' collections. Non-split keeps it all
  // (single-file inline). Either way the internal `_scope` tag is stripped.
  if (Array.isArray(contentForJson.fetchedData)) {
    contentForJson = {
      ...contentForJson,
      fetchedData: scopeFetchedData(contentForJson.fetchedData, splitContent ? scopeRoutes : null, currentRoute),
    }
  }

  // ⭐ Replacer functions, here and for the icons below: in a replacement string `$$`, `$&`, `` $` ``
  // and `$'` are patterns, and this is the site's own text. ⛔ Until 2026-11-11 a page saying `$$x$$`
  // embedded `$x$`, which the browser's render then drew. The shell this replaces escapes every `<`
  // too (`jsonForScript`), so the first `</script>` after it is its own.
  const contentScript = `<script id="__SITE_CONTENT__" type="application/json">${jsonForScript(contentForJson)}</script>`
  if (result.includes('__SITE_CONTENT__')) {
    // Replace existing site content with updated version (includes expanded dynamic routes)
    result = result.replace(
      /<script[^>]*id="__SITE_CONTENT__"[^>]*>[\s\S]*?<\/script>/,
      () => contentScript
    )
  } else {
    result = result.replace(
      '</head>',
      () => `  ${contentScript}\n  </head>`
    )
  }

  // ⭐ THE PAGE'S ICONS, so the browser draws them without fetching: the site's content icons,
  // which every page embeds so the next page a visit opens has them too, and whatever else this
  // page drew, which its render wrote here (`injectPageContent`): a link's icon, a param's, a
  // record's. Those follow in key order, so a build writes the same page every time. Replacing the
  // render's copy instead would blank them in the browser's first render.
  if (siteContent._iconCache) {
    const icons = { ...siteContent._iconCache }
    const drawn = embeddedIcons(result)
    for (const key of Object.keys(drawn).sort()) if (!(key in icons)) icons[key] = drawn[key]
    const iconScript = `<script id="__ICON_CACHE__" type="application/json">${jsonForScript(icons)}</script>`
    if (result.includes('__ICON_CACHE__')) {
      result = result.replace(
        /<script[^>]*id="__ICON_CACHE__"[^>]*>[\s\S]*?<\/script>/,
        () => iconScript
      )
    } else {
      result = result.replace(
        '</head>',
        () => `  ${iconScript}\n  </head>`
      )
    }
  }

  return result
}

/**
 * Get output path for a route
 */
function getOutputPath(distDir, route) {
  let normalizedRoute = route

  // Handle root route
  if (normalizedRoute === '/' || normalizedRoute === '') {
    return join(distDir, 'index.html')
  }

  // Remove leading slash
  if (normalizedRoute.startsWith('/')) {
    normalizedRoute = normalizedRoute.slice(1)
  }

  // Create directory structure: /about -> /about/index.html
  return join(distDir, normalizedRoute, 'index.html')
}

/**
 * Pre-render all pages in a built site to static HTML
 *
 * @param {string} siteDir - Path to the site directory
 * @param {Object} options
 * @param {string} options.foundationDir - Path to foundation directory (default: ../foundation)
 * @param {function} options.onProgress - Progress callback
 * @param {string} [options.host] - Name of the host adapter whose postBuild
 *   hook runs after pages are written. Default: 'cloudflare-pages'.
 * @returns {Promise<{pages: number, files: string[]}>}
 */
export async function prerenderSite(siteDir, options = {}) {
  const modules = rendererModules()
  try {
    return await prerenderPages(siteDir, options, modules)
  } finally {
    modules.end()
  }
}

// `modules`: where the foundation's and the extensions' shared imports are answered (`./renderer-modules.js`).
async function prerenderPages(siteDir, options, modules) {
  const {
    foundationDir = join(siteDir, '..', 'foundation'),
    onProgress = () => {},
    host: hostOverride = null,
  } = options

  const distDir = join(siteDir, 'dist')

  // Verify build exists
  if (!existsSync(distDir)) {
    throw new Error(`Site must be built first. No dist directory found at: ${distDir}`)
  }

  // Load shared SSR functions from runtime (lazy — only when prerendering)
  const {
    initPrerender,
    hydrateDataStore,
    prefetchIcons,
    createPageRenderer,
    generate404Html,
    loadPageData,
  } = await import('@uniweb/runtime/ssr')

  // Load default site content
  onProgress('Loading site content...')
  const contentPath = join(distDir, 'site-content.json')
  if (!existsSync(contentPath)) {
    throw new Error(`site-content.json not found at: ${contentPath}`)
  }
  const defaultSiteContent = JSON.parse(await readFile(contentPath, 'utf8'))

  // Link-mode detection: if site.yml's foundation is a registry scoped ref
  // or a URL, the foundation lives on the hosting edge, not on disk. Static
  // prerender (which writes dist/<route>/index.html) has no local JS to
  // execute, so we skip cleanly here. This is the right call for CLI deploy
  // (where the Worker SSRs from R2 at serve time) and for any site whose
  // foundation is deliberately remote. Sites that still need prerender +
  // registry foundation would need a fetch-and-execute path, tracked as
  // future work.
  const fndRef = defaultSiteContent?.config?.foundation
  const isLinkModeFoundation = (
    (typeof fndRef === 'string' && (
      /^@[a-z0-9_-]+\/[a-z0-9_-]+@.+$/.test(fndRef) ||
      fndRef.startsWith('http://') ||
      fndRef.startsWith('https://')
    )) ||
    (fndRef && typeof fndRef === 'object' && fndRef.url)
  )
  if (isLinkModeFoundation) {
    onProgress(`Link-mode foundation (${typeof fndRef === 'string' ? fndRef : fndRef.url || fndRef.name}) — skipping prerender.`)
    onProgress('(HTML will be rendered by the serving worker / runtime.)')
    return { pages: 0, files: [] }
  }

  // Discover all locale content files
  // Said once more at the end: a build's log is long, and these lines are in the middle of it.
  const failedIcons = new Set()
  // The data step's way to the icon corpus, for every locale (`iconAsker`): made with the first.
  let icons = null
  const localeConfigs = await discoverLocaleContents(distDir, defaultSiteContent)
  if (localeConfigs.length > 1) {
    onProgress(`Found ${localeConfigs.length} locales: ${localeConfigs.map(l => l.locale).join(', ')}`)
  }

  // Load the foundation module (shared across all locales)
  onProgress('Loading foundation...')
  const foundationPath = join(foundationDir, 'dist', 'entry.js')
  if (!existsSync(foundationPath)) {
    throw new Error(`Foundation not found at: ${foundationPath}. Build foundation first.`)
  }
  modules.share(dirname(foundationPath))
  const foundation = await import(pathToFileURL(foundationPath).href)

  // Pre-render each locale
  const renderedFiles = []
  // The pages that didn't render, and those left to the browser. Every page has its turn before the
  // build fails, so the report can name them all.
  const failedPages = []
  const skippedPages = []
  // Each locale's sitemap entries, for the pages it wrote: the sitemap lists what this build serves.
  const sitemapEntries = []
  // A redirect stub names its target as the target's own pages do: absolutely, on the site's address.
  const stubCanonical = (target) => absoluteUrl(defaultSiteContent.config?.url, target) || target
  // With no icon named, a browser asks for `/favicon.ico` on its way through a stub, and logs a 404
  // on any site whose icon is called something else. A stub is gone at once, so it names none.
  const STUB_ICON = '<link rel="icon" href="data:,">'

  for (const localeConfig of localeConfigs) {
    const { locale, contentPath: localeContentPath, htmlPath, isDefault, routePrefix } = localeConfig

    onProgress(`\nRendering ${isDefault ? 'default' : locale} locale...`)

    // Load locale-specific content
    let siteContent = JSON.parse(await readFile(localeContentPath, 'utf8'))

    // Set the active locale in the content
    siteContent.config = siteContent.config || {}
    siteContent.config.activeLocale = locale

    // Execute data fetches (site, page, section levels)
    // For non-default locales, collection data is read from dist/{locale}/data/
    onProgress('Executing data fetches...')
    const defaultLocale = resolveDefaultLocale(defaultSiteContent.config)
    const { fetched, fetchedData, bake } = await executeAllFetches(
      siteContent, siteDir, onProgress,
      { locale, defaultLocale, distDir }
    )

    // Store fetchedData on siteContent for runtime DataStore pre-population
    siteContent.fetchedData = fetchedData

    // Build-specific: load extensions (secondary foundations via URL) BEFORE
    // the pages expand, since one may name the records of a type it shows, and initPrerender, so the
    // Website's FetcherDispatcher sees their routes.
    const extensionSources = siteContent.config?.extensions
    const loadedExtensions = []
    if (extensionSources?.length) {
      onProgress(`Loading ${extensionSources.length} extension(s)...`)
      const projectRoot = join(siteDir, '..')
      for (const ext of extensionSources) {
        try {
          const url = typeof ext === 'string' ? ext : ext.url
          const extPath = resolveExtensionPath(url, distDir, projectRoot, siteContent.config?.base)
          if (existsSync(extPath)) modules.share(dirname(extPath))
          const extModule = await import(pathToFileURL(extPath).href)
          loadedExtensions.push(extModule)
          onProgress(`  Extension loaded: ${url}`)
        } catch (err) {
          onProgress(`  Warning: Extension failed to load: ${ext} (${err.message})`)
        }
      }
    }

    // Where this language's compiled data files are, searched in order.
    const dataRoots = isDefault ? [distDir, join(siteDir, 'public')] : [join(distDir, locale)]

    // The pages as authored, each parametric page its template: what the sitemap reads, with the
    // record pages written from it (`./site/seo-files.js`).
    const authoredPages = siteContent.pages

    // Expand dynamic pages (e.g., /blog/:slug → /blog/post-1, /blog/post-2)
    if (siteContent.pages?.some(p => p.isDynamic)) {
      onProgress('Expanding dynamic routes...')
      siteContent.pages = expandDynamicPages(siteContent.pages, fetched, onProgress, undefined, {
        siteFetch: siteContent.config?.fetch ?? null,
        queries: siteContent.config?.queries ?? null,
        foundations: [foundation, ...loadedExtensions],
        read: readerOf(dataRoots),
      })

      // ⭐ AN EXPANDED PAGE ASKS FOR WHAT ITS ROUTE BINDS — its branch's view, a `deferred:`
      // query's per-record file — and that is now asked for in the render loop below, by the
      // rule the render uses, per page (`loadPageData`). ⛔ It was worked out here from the
      // payload alone until 2026-09-20, which cannot build a record's own address from the
      // record: an `[id]` route over a `deferred:` query asked for `{slug}` unfilled.
    }

    // Determine whether to split content (after dynamic expansion, after data fetches)
    const splitContent = shouldSplitContent(
      siteContent.config?.build?.splitContent,
      siteContent.pages
    )

    // Emit per-page content files (after dynamic expansion so expanded pages get their own files)
    if (splitContent) {
      onProgress('Writing per-page content files...')
      const pagesBaseDir = routePrefix
        ? join(distDir, routePrefix.replace(/^\//, ''), '_pages')
        : join(distDir, '_pages')

      for (const page of siteContent.pages) {
        if (!page.sections?.length) continue  // Skip content-less pages
        if (page.isDynamic) continue           // Templates stay inline
        const routePath = page.route === '/' ? '/index' : page.route
        const outputPath = join(pagesBaseDir, `${routePath.replace(/^\//, '')}.json`)
        await mkdir(dirname(outputPath), { recursive: true })
        await writeFile(outputPath, JSON.stringify({ sections: page.sections }))
        onProgress(`  → _pages${routePath}.json`)
      }
    }

    // Load the HTML shell for this locale
    const shellPath = existsSync(htmlPath) ? htmlPath : join(distDir, 'index.html')
    const htmlShell = await readFile(shellPath, 'utf8')

    // Initialize the Uniweb runtime using the shared SSR module
    const uniweb = initPrerender(siteContent, foundation, loadedExtensions, { onProgress })

    // One renderer for this run: the Website is already built and the shell is
    // fixed, so it is created once and asked per page.
    const renderer = createPageRenderer({ website: uniweb.activeWebsite, shell: htmlShell })

    // What a render that stopped means for the build, the 404 page's included: left to the browser
    // when the error says it can render there, else reported once every page has had its turn.
    const notRendered = (route, page, { type, message }) => {
      if (type === 'hooks' || type === 'null-component') {
        console.warn(`  Skipped SSG for ${route} — ${message}. The page will render correctly client-side.`)
        skippedPages.push(route)
        return
      }
      // `?.`: a lockfile can hold an older runtime patch than this build's, and the report
      // shouldn't turn into its own failure then.
      const section = renderer.failingSection?.(page, message) ?? null
      failedPages.push({ route, message, section })
      onProgress(`  ✗ ${route}: ${message}`)
    }

    // ⭐ The data step's two halves for this lane: a transport over the files this build has
    // already produced, and one cache for the whole run so an address every page asks for is read
    // once rather than once per page.
    const fileTransport = createFileTransport({
      siteRoot: siteDir,
      distDir,
      base: siteContent.config?.base || '',
    })
    const buildDataCache = new DataStore()

    // Pre-fetch icons for SSR embedding
    for (const ref of await prefetchIcons(siteContent, uniweb, onProgress) ?? []) failedIcons.add(ref)

    // Pre-render each page
    const website = uniweb.activeWebsite
    icons ??= iconAsker(website.config?.icons?.base || DEFAULT_ICON_BASE, (message) => {
      console.warn(`[prerender] ${message}`)
      onProgress(`  ${message}`)
    })

    /**
     * ⭐ A PAGE RENDERS AGAINST WHAT IT CARRIES — the entries its HTML embeds, which are all the
     * browser's store holds when it boots on that page (`initUniweb` hydrates from them). The
     * browser renders over the prerendered page, so a render that reads more paints content the
     * browser does not have, and the browser replaces it with a loading state at boot. Each page
     * hands them to `renderer.render` as `fetchedData`, as a host's isolate does; the 404 page,
     * rendered on its own below, holds them the same way.
     *
     * ⛔ Until 2026-10-25 the store was hydrated once for the whole locale and then took every
     * page's answers in turn, so a page could render data that only other pages carried. A
     * section can read the store directly (kit's `useFetched`, `useWholeRecord`), beyond what its
     * page declares: a page showing records whole through `useWholeRecord` prerendered the ones
     * the record pages before it had fetched, carried none of them, and showed "loading…" at
     * boot (measured).
     */

    // The route of each page written, as its head states it (`Page#getNavRoute`).
    const written = new Set()
    // By a page's route, the records each of its sections showed: what its markdown carries.
    const shownRecords = new Map()
    for (const page of website.pages) {
      // Skip dynamic template pages — they exist in the content for runtime
      // route matching but can't be pre-rendered (no concrete route)
      if (isDynamicRoute(page.route)) continue

      // Build the output route with locale prefix
      // For non-default locales, translate route slugs (e.g., /about → /acerca-de)
      const translatedPageRoute = isDefault ? page.route : website.translateRoute(page.route, locale)
      const outputRoute = routePrefix + translatedPageRoute

      // Redirect pages: emit a redirect HTML instead of rendering content — to where the app sends
      // a visitor of this locale (`resolveRoute`): a page of the site in their language, anything
      // else as written. ⛔ Until 2026-09-30 the stub wrote the target raw, so a French reader was
      // sent to the English page and a relative target resolved against the stub's own URL.
      if (page.redirect) {
        const resolved = website.resolveRoute(page.route)
        const location = resolved.kind === 'redirect' ? resolved.location : page.redirect
        const target = location.startsWith('/') && !location.startsWith('//')
          ? (website.basePath || '') + location
          : location
        onProgress(`  Redirect ${outputRoute} → ${target}`)
        const redirectHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><link rel="canonical" href="${stubCanonical(target)}">${STUB_ICON}<title>Redirecting...</title></head><body><p>Redirecting to <a href="${target}">${target}</a></p></body></html>`
        const outputPath = getOutputPath(distDir, outputRoute)
        await mkdir(dirname(outputPath), { recursive: true })
        await writeFile(outputPath, redirectHtml)
        renderedFiles.push(outputPath)
        continue
      }

      // Rewrite pages: served by an external site, skip rendering entirely.
      // ⛔ NO FILE IS WRITTEN, ON ANY HOST — a rewrite is a PROXY (the URL stays,
      // the body comes from upstream), so it can only be served by a host with a
      // redirects layer: `_redirects` spells it `200`, not `302`. Where that layer
      // does not exist the route is ABSENT, not degraded — so the line says what
      // did not happen, which is the only signal an author gets here.
      if (page.rewrite) {
        onProgress(`  Rewrite ${outputRoute} → ${page.rewrite} (no page emitted — needs a host that proxies)`)
        continue
      }

      // Content-less containers: auto-redirect to first descendant with content —
      // `getNavigableRoute()`, which is `resolveRoute`'s landing rule
      // (`@uniweb/core/resolve-route`), so the stub goes where the app would.
      // A stub so the redirect works without JS (via <meta http-equiv="refresh">).
      if (!page.hasContent()) {
        const target = page.getNavigableRoute()
        if (target && target !== page.route) {
          const targetPath = localizeRedirectTarget(target, {
            website,
            locale,
            isDefault,
            routePrefix
          })
          onProgress(`  Auto-redirect ${outputRoute} → ${targetPath}`)
          const redirectHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${targetPath}"><link rel="canonical" href="${stubCanonical(targetPath)}">${STUB_ICON}<title>Redirecting...</title></head><body><p>Redirecting to <a href="${targetPath}">${targetPath}</a></p></body></html>`
          const outputPath = getOutputPath(distDir, outputRoute)
          await mkdir(dirname(outputPath), { recursive: true })
          await writeFile(outputPath, redirectHtml)
          renderedFiles.push(outputPath)
          continue
        }
      }

      // ⭐ WHAT THIS PAGE'S RENDER WILL READ — asked by the rule the render itself uses
      // (`loadPageData`, `@uniweb/runtime/ssr`) and answered from this build's own files. It walks
      // the page's blocks: its body, the layout areas it draws, child blocks and insets.
      //
      // ⛔ Until 2026-09-20 this lane worked the answer out its own way, and got two things wrong
      // that nothing else could see: a LAYOUT section's data was never fetched at all — the
      // executor walks the site, each page and each page's sections, and layout areas sit beside
      // the pages — and an expanded page's views came from the payload walk, which cannot build a
      // record's own address from the record. Both render empty in the HTML and fill in once the
      // SPA boots, so only a crawler ever saw them.
      //
      // One cache for the whole run, so an address every page asks for is read once; the author's
      // `prerender: false` is honoured, which is what `'author'` means and what a baking lane owes.
      const asked = await loadPageData({
        website,
        route: page,
        fetch: icons.forPage(fileTransport),
        prerender: 'author',
        cache: buildDataCache,
        // ⭐ The icons the site names for this page beyond the ones `prefetchIcons` already holds,
        // the image icons of the whole site's content: a link's icon, a param's, a tagged data
        // block's, a record's. One the graph holds is not asked again, and the transport keeps
        // the answer to every other (`iconAsker`), so a build asks for each icon once.
        // ⛔ Until 2026-11-04 this said `false`, and every such icon was a blank box in the built
        // page until the browser fetched it.
        icons: true,
      })
      // Filed under this page, the way a route-bound view always has been: `scopeFetchedData`
      // embeds it in this page's HTML and nowhere else, and one address embedded twice collapses.
      for (const entry of asked) {
        if (entry.outcome !== 'fetched') continue
        siteContent.fetchedData.push({ ...entry, _scope: page.route, _routeBound: true })
      }

      // scopeRoutes mirrors the runtime data cascade (page → page.parent → site)
      // so split-mode pages embed only the collection data their first render reads.
      // An expanded page's own fetch was read under its TEMPLATE's route — the
      // route it had when the fetches ran — so that route is in its cascade too.
      const scopeRoutes = new Set([page.route, page.parent?.route, page.dynamicContext?.templateRoute].filter(Boolean))
      // The same call `injectBuildData` makes below for this page's HTML, so the render holds what
      // the HTML embeds — the page's own data step's answers among them.
      const carried = scopeFetchedData(siteContent.fetchedData, splitContent ? scopeRoutes : null, page.route)

      onProgress(`Rendering ${outputRoute}...`)

      // ⭐ `renderer.render` IS the sequence this loop used to spell out —
      // renderPage → classify → injectPageContent. It was moved into
      // `@uniweb/runtime/ssr` because an SSR isolate assembles the same three steps
      // for the page a visit starts on, and two hand-written copies of one sequence
      // is how the two lanes drift. This lane passes the Page it already holds; the
      // isolate passes a route. See `runtime/src/page-renderer.js` for what it leaves
      // to the host.
      // ⭐ `sectionData`: and which records each section showed, which the page's markdown carries
      // after it (`writePageMarkdown`, below). An older runtime returns none, and the markdown stays
      // as the content alone makes it.
      const result = renderer.render(page, { fetchedData: carried, sectionData: true })

      if (result.outcome === 'failed') {
        notRendered(outputRoute, result.page || page, result.error)
        continue
      }

      // `notFound` means the URL names nothing, and there is no page to write for it:
      // written, a not-found page would be published as a real one. Two cases, said
      // apart. No route matched — which this loop, iterating pages it already has,
      // cannot produce, and is handled anyway so a selected page is never silently
      // dropped. Or the page's record does not exist (`result.page` is set) — which an
      // expanded page reaches only if its record is not in the set it was expanded from.
      if (result.outcome === 'notFound') {
        console.warn(
          `  Warning: ${outputRoute} ${result.page ? 'names a record that does not exist' : 'resolved to no page'}; skipped`
        )
        continue
      }

      let html = result.html

      // Build-specific: theme CSS, __SITE_CONTENT__, icon cache.
      html = injectBuildData(html, siteContent, {
        splitContent,
        currentRoute: page.route,
        scopeRoutes,
      })

      // Output to the locale-prefixed route
      const outputPath = getOutputPath(distDir, outputRoute)
      await mkdir(dirname(outputPath), { recursive: true })
      await writeFile(outputPath, html)

      renderedFiles.push(outputPath)
      onProgress(`  → ${outputPath.replace(distDir, 'dist')}`)
      // The page whose head was written — a content-less folder renders its index child.
      written.add((result.page || page).getNavRoute())
      if (Array.isArray(result.sections) && result.sections.length > 0) {
        shownRecords.set((result.page || page).route, result.sections)
      }
    }

    // ⭐ THE PAGES' MARKDOWN, WITH THE RECORDS THEIR SECTIONS SHOWED — only a page's render knows
    // those, so a page whose sections showed any has its markdown written again, now, by the one
    // writer every language's projections are made by (`./site/projections.js`).
    if (shownRecords.size > 0) {
      const count = await writePageMarkdown({
        content: { ...siteContent, pages: authoredPages },
        shownRecords,
        distDir,
        dataRoots,
        locale,
      })
      if (count > 0) {
        onProgress(`  Page markdown: ${count === 1 ? '1 page now carries' : `${count} pages now carry`} the records their sections show`)
      }
    }

    sitemapEntries.push(...sitemapEntriesOf({ ...siteContent, pages: authoredPages }, {
      locale,
      records: (siteContent.pages || []).filter((page) => page.dynamicContext),
      written,
    }))

    // Write 404.html — shared logic from @uniweb/runtime/ssr
    const fallbackBaseHtml = injectBuildData(htmlShell, siteContent, {
      splitContent,
      currentRoute: null,  // 404 has no current page — manifest only
      scopeRoutes: new Set(),  // SPA fallback carries site-level fetched data only
    })
    // The 404 page renders against what 404.html carries, as every page above does.
    website.forgetData()
    hydrateDataStore(website, scopeFetchedData(siteContent.fetchedData, splitContent ? new Set() : null, null))
    const { html: notFoundHtml, hasNotFoundPage, error: notFoundError } = generate404Html({
      baseHtml: fallbackBaseHtml,
      website,
      siteContent,
    })
    if (notFoundError) notRendered(`${routePrefix || ''}/404`, website.getNotFoundPage(), notFoundError)

    const fallbackDir = routePrefix ? join(distDir, routePrefix.replace(/^\//, '')) : distDir
    await mkdir(fallbackDir, { recursive: true })
    await writeFile(join(fallbackDir, '404.html'), notFoundHtml)
    const fallbackNote = hasNotFoundPage && !notFoundError ? '404 page + SPA fallback' : 'SPA fallback'
    onProgress(`  → ${routePrefix || ''}404.html (${fallbackNote})`)

    // Rewrite site-content.json as lightweight manifest (for shell/CF mode)
    // Must happen after all HTML files are written since some code re-reads it.
    if (splitContent) {
      const manifest = {
        ...siteContent,
        pages: siteContent.pages.map(page => {
          if (page.isDynamic) return page
          const { sections, ...metadata } = page
          return metadata
        })
      }
      // The manifest is a single (non-per-page) file, so it keeps all fetched
      // data — but the internal `_scope` tag must never leak into it, and a
      // route-bound entry belongs to its own page's HTML, not to every page.
      if (Array.isArray(manifest.fetchedData)) {
        manifest.fetchedData = dedupeByAddress(manifest.fetchedData.filter((e) => !e?._routeBound)).map(stripFetchScope)
      }
      await writeFile(localeContentPath, JSON.stringify(manifest))
      onProgress('Rewrote site-content.json as lightweight manifest')
    }
  }

  // ⛔ A page that didn't render fails the build. Until 2026-11-02 it was a warning, and the build
  // ended `Workspace build complete!` and exit 0 with the page missing from `dist/`, or an empty
  // shell at `/`, so `uniweb deploy` went on to ship that. Only a page left to the browser above is
  // allowed through, since it's written off by what the error says, not by this list.
  if (failedPages.length > 0) {
    const total = renderedFiles.length + skippedPages.length + failedPages.length
    throw new Error(describeFailedPages(failedPages, total))
  }

  // ⭐ The crawler files, from the pages just written (`./site/seo-files.js`). A site's own
  // `public/robots.txt` or `public/sitemap.xml` is its author's, and is left as it is.
  const crawl = crawlerFiles({ content: defaultSiteContent, entries: sitemapEntries })
  for (const [file, body] of [['sitemap.xml', crawl.sitemap], ['robots.txt', crawl.robots]]) {
    if (!body) continue
    if (existsSync(join(siteDir, 'public', file))) {
      onProgress(`  ${file}: the site's own public/${file} is served; none was generated.`)
      continue
    }
    await writeFile(join(distDir, file), body)
    onProgress(`  → ${file}${file === 'sitemap.xml' ? ` (${sitemapEntries.length} pages)` : ''}`)
  }
  for (const note of crawl.notes) onProgress(`  ${note}`)

  // Emit host-specific helper files via the selected host adapter.
  //
  // Resolution order:
  //   1) CLI --host flag (hostOverride)
  //   2) CI host detected from env vars (Vercel, CF Pages, Netlify)
  //   3) 'cloudflare-pages' default (preserves the historical
  //      `_redirects` output; same format also works on Netlify). This is a
  //      file format, not a host anyone chose, so the build names no adapter for it.
  //
  // The build does not read deploy.yml. When the orchestrator
  // (uniweb deploy) needs adapter-specific config (bucket,
  // distributionId, …) at deploy time, it passes deploy.yml's resolved
  // target to the adapter's deploy hook directly. postBuild consumes
  // only the host name and the ciContext (artifact provenance).
  const ciContext = detectCiContext()
  const hostName = hostOverride || ciContext?.host || 'cloudflare-pages'
  const adapter = getAdapter(hostName)
  if (ciContext?.runner) {
    onProgress(`CI runner: ${ciContext.runner}${ciContext.host ? '' : ' (host not implied)'}`)
  }
  if (hostOverride || ciContext?.host) onProgress(`Host adapter: ${adapter.name}`)
  await adapter.postBuild({
    distDir,
    siteContent: defaultSiteContent,
    localeConfigs,
    ciContext,
    onProgress,
  })

  // Every page is drawn: what the data step still waits on from the icon corpus is abandoned.
  icons?.done()
  onProgress(`\nPre-rendered ${renderedFiles.length} pages across ${localeConfigs.length} locale(s)`)
  if (failedIcons.size > 0) {
    console.warn(`[prerender] These icons could not be fetched and are missing from the pages: ${[...failedIcons].join(', ')}`)
  }

  return {
    pages: renderedFiles.length,
    files: renderedFiles,
    skipped: skippedPages,
  }
}

/** A compiled data file's JSON by its site path, from the first of `roots` that has it, else null. */
function readerOf(roots) {
  const readers = roots.map((root) => compiledData(root))
  return (path) => {
    for (const reader of readers) {
      const found = reader(path)
      if (found !== null && found !== undefined) return found
    }
    return null
  }
}

/**
 * Write again the markdown of each page whose sections showed records, carrying them (`agentFiles`,
 * fed what each page's render read). A record page's markdown is its record's as before, then its
 * sections' records (`recordProjections`). Every other page's markdown is left as the bundle step
 * wrote it, which is what this would write too.
 *
 * @param {Object} where
 * @param {Object} where.content - one language's site content, its pages as authored
 * @param {Map<string, Array<{ id: string, data: Object }>>} where.shownRecords - by page route
 * @param {string} where.distDir
 * @param {string[]} where.dataRoots - where the language's compiled data files are, searched in order
 * @param {string} where.locale
 * @returns {Promise<number>} the pages written
 */
async function writePageMarkdown({ content, shownRecords, distDir, dataRoots, locale }) {
  const records = await recordProjections(content, { read: readerOf(dataRoots), locale, sections: shownRecords })
  let count = 0
  for (const file of agentFiles(content, records, { sections: shownRecords })) {
    if (file.kind !== 'markdown' || !shownRecords.has(file.route)) continue
    const target = join(distDir, file.fileName)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.source)
    count++
  }
  return count
}

const BROWSER_ONLY = /\b(window|document|navigator|localStorage|sessionStorage) is not defined/

/**
 * What a build says about the pages it couldn't render: each thing that went wrong once, where it
 * happened, and on which pages. One broken section in a layout fails every page, and that's one
 * thing to fix, not 200 lines to read.
 *
 * @param {Array<{ route: string, message: string, section: string|null }>} failed
 * @param {number} total - The pages the build tried
 * @returns {string}
 */
function describeFailedPages(failed, total) {
  const groups = new Map()
  for (const { route, message, section } of failed) {
    const key = JSON.stringify([message, section])
    if (!groups.has(key)) groups.set(key, { message, section, routes: [] })
    groups.get(key).routes.push(route)
  }

  const lines = [`${failed.length} of ${total} page${total === 1 ? '' : 's'} didn't render, so this build isn't complete.`]
  for (const { message, section, routes } of groups.values()) {
    const shown = routes.slice(0, 3).join(', ')
    const more = routes.length > 3 ? ` and ${routes.length - 3} more` : ''
    lines.push('', `  ${message}`)
    lines.push(section ? `    in section type ${section}` : '    in the layout, or something every section shares')
    lines.push(`    on ${shown}${more}`)
    if (BROWSER_ONLY.test(message)) {
      lines.push("    A page is rendered at build time too, where there's no browser: read this inside useEffect.")
    }
  }
  return lines.join('\n')
}

export default prerenderSite

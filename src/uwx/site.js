// Map a file site project to one `@uniweb/site-content` entity, as the
// section-keyed `$`-document (docs/reference/entity-content.md), then to a
// `subtype: entity` .uwx on the SYNC lane.
//
// SOURCE LAYER: the content-collector's return is flattened and lossy for
// `mode` / `order` / the page tree, so we RE-WALK the source. We reuse
// content-collector's *pure* per-file helpers (markdown→ProseMirror via
// processMarkdownFile, ordering, mode detection) so those semantics stay
// identical to a normal build — only the directory/mode/order *walk* is ours.
//
// The document mirrors the @uniweb/site-content Model: `info` (brief) · `settings`
// · `pages` (self-nesting; each page carries its `page_sections` as an inline
// field) · `layout_sections` · `extensions` · `queries` · `services` · `secrets`.
// `settings` is emitted only when non-empty; `services` and `secrets` only when the
// backend being pushed to has that key in `sync.json` (absent is not empty — see
// below). `emit-surface.json` states which `site.yml` key lands in `info` and
// `settings`. `info.foundation`
// carries the verbatim `site.yml::foundation` string (the round-trip source of
// truth).
//
// IDENTITY. The ENTITY `$uuid` is a backend's, recorded per backend in `sync.json`
// (`backends.<origin>.site.uuid`): we read the one for the backend a document is
// produced FOR, send it, and record the minted value there. Nested pages/sections
// carry a `$id` handle AND a per-item `$uuid`. ⚠️ The entity `$uuid` lived in
// `site.yml` until 2026-09-20 — one value, with no way to say which backend minted it.
//
// The per-item uuid is NOT authored — author files never carry sync uuids. It is
// stamped at emit (`stampUnitUuids`) from that backend's `items` map in `sync.json`,
// written from whatever the backend last reported: a pull, or a push response's
// `finalized[].document`. (The map sat in the gitignored sync cache until 2026-09-20.)
// This is load-bearing, not bookkeeping: the backend matches records by uuid, and
// `pages` / `page_sections` / `layout_sections` are all `multi` sections, where a
// uuid-less record is read as NEW — inserted, with its stored counterpart deleted as
// host-only. Sending without it replaced every page and section row on every push,
// which silently invalidated the per-item handles the app holds for its own
// concurrency. (This note previously said the opposite and described the wholesale
// treatment as intended; it was neither intended nor harmless.)
//
// `@`-prefix child sections declared in `page.yml::nest:` ARE reconstructed —
// they ride under their parent section's `$children` (page_sections is
// self_nesting), via the same `processNesting` the normal build uses.
//
// v0 scope (stated, not silent): media/asset bytes (favicon/assets — carried out of band). Folder-mode `.md`-as-pages and
// `paths: { pages/<segment> }` mounts are carried since 2026-10-23, read by the
// build's own rules; a pull writes a folder-mode page back in place, and leaves a mount's alone
// (`page-files.js`).

import { readdir, readFile } from 'node:fs/promises'
import { dataBlockModels } from '../i18n/data-models.js'
import { ATOMIC, ATOMIC_PARENT, REGULAR } from './route-mode.js'
import { existsSync } from 'node:fs'
import { join, parse, relative } from 'node:path'
import {
  readYamlFile,
  readFolderConfig,
  isMarkdownFile,
  isChildSection,
  stripAtPrefix,
  isIgnoredFolder,
  parseNumericPrefix,
  compareFilenames,
  orderFolders,
  processMarkdownFile,
  processFileAsPage,
  declaredFetch,
  checkDeclaration,
  fetchFromQueryShorthand,
  assertRouteFolder,
  resolveMounts,
  layerMountedFolder,
  refusePageInFolderMode,
  folderModePageFiles,
  folderModeChildren,
  strictListNames,
  rootOrderConfig,
  composeLocalizedRoute,
  isValidSlugSegment,
  refuseUrlCharacters,
  refuseUrlCharactersInTranslations,
  authoredId,
} from '../site/content-collector.js'
import { collectSectionAssets } from '../site/assets.js'
import { carrySectionFile, rewriteFileLinks, sectionFileOf } from '../site/file-links.js'
import { refuseBinding, refuseUnder, refuseOutsideLanguage, warnDuplicateBindings } from '../site/data-fetcher.js'
import { readLayoutFolder, layoutAreaRoute } from '../site/layout-folder.js'
import { normalizeHideIn } from '../site/nav-visibility.js'
import { siteDefaultSectionType, foundationSchemaJson } from '../site/queries-config.js'
import { noteParamsNamedForContent } from '../site/params-named-for-content.js'
import { resolveDefaultLocale, validateLanguageConfig, queryDataUrl } from '@uniweb/core'
import { emitEntitySyncPackage } from './entity-document.js'
import { locateSectionMedia, siteTree } from './located-media.js'
import { mapPageRefs, pageRefIndex, pageRefPages, storedPageRef } from './page-refs.js'
import { warnOfDuplicatePageIds } from '../site/duplicate-page-ids.js'
import { readKept, restoreKept, contextKey, loadLocaleTranslations, localizeScalar, localizeScalarList, localizeContentDoc, localesDir, isLocalizedContent, isProseMirrorDoc, plainTextTargets } from './locale-sync.js'
import { unwrapLocalized } from './backfill.js'
import { loadFreeformTranslation } from '../i18n/freeform.js'
import { namedLanguages, resolveLocaleList } from '../i18n/locales.js'
import { translationContext, pageMetaContext, SITE_META_CONTEXT, blockElements, elementText, blockModels } from '../i18n/extract.js'
import { documentSourceLocale } from './source-locale.js'
import { splitOpenGraph, openGraphValue, seoBesideOpenGraph } from './open-graph.js'
import { isAuthoredPreview } from './authored-preview.js'
import { updateBackendState, readBackendState } from './sync-store.js'
import {
  readServicesRequest,
  statedServices,
  refuseRetiredServiceKeys,
  refuseUnreadableServices
} from './services-request.js'
import { readBlueprint, refuseUnreadableBlueprint, blueprintForWire } from './blueprint.js'
import { refuseUnreadableAddress } from '../site/site-address.js'
import { resolveQueriesConfig } from './queries-config.js'
import { qualifyRef } from '@uniweb/schemas/refs'
import { siteSelfScope, refuseOrgOption } from './self-scope.js'
import { siteContentDirs } from './site-dirs.js'

const SITE_ENTITY_KEY = 'site-content' // one content entity per site project

function setIf(obj, key, value) {
  if (value !== undefined) obj[key] = value
}

// page_sections and layout_sections share this content shape.
// processMarkdownFile takes only type/hidden/props/fetch/query/data/id out of the
// frontmatter (and drops preset/input), so `background:` and `theme:` stay
// inside section.params — and ride there on the wire too (`mapSectionData`).

const AUTHORED_SLUG = Symbol('authoredSlug')
const isPlainRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * Post-pass: a page's localized URL segments ride in its localized `slug`, beside the source one —
 * the slot the site-content Model declares for them. From the form the site keeps them in, read as
 * the build reads it (`buildRouteTranslations`): the pages' own `slug: { <locale>: <segment> }` when
 * any page declares one, else `site.yml`'s `i18n.routeTranslations`, a whole route per locale, taken
 * apart into each page's segment. ⛔ Until 2026-09-26 only the source slug was sent, so a clone lost
 * every localized URL — measured on the `international` template, whose `/acerca-de` came back as
 * `/about`.
 *
 * A route whose localized form is not its parent's plus one segment cannot be said per page, and is
 * named rather than dropped in silence. Mutates the records in place.
 */
function localizeRouteSlugs(pages, siteYml, sourceLocale) {
  const languages = Array.isArray(siteYml?.languages) ? new Set(siteYml.languages) : null
  const carried = (locale, segment) =>
    locale !== sourceLocale && (!languages || languages.has(locale)) && isValidSlugSegment(segment)
  // Each page with the route the build gives it (`buildRouteOf`).
  const visit = (records, parentRoute, fn) => {
    for (const record of records || []) {
      const route = buildRouteOf(record, parentRoute, sourceLocale)
      fn(record, route, parentRoute)
      visit(record.$children, route, fn)
    }
  }
  let ownForm = false
  visit(pages, '/', (record) => { if (record[AUTHORED_SLUG]) ownForm = true })
  if (ownForm) {
    visit(pages, '/', (record, route) => {
      for (const [locale, segment] of Object.entries(record[AUTHORED_SLUG] || {})) {
        refuseUrlCharacters(segment, `\`slug.${locale}\` of the page at ${route}, \`${segment}\`,`)
        if (carried(locale, segment)) record.slug[locale] = segment
      }
    })
    return
  }
  const map = siteYml?.i18n?.routeTranslations
  if (!isPlainRecord(map)) return
  refuseUrlCharactersInTranslations(map)
  const segments = new Map() // canonical route → { locale: segment }, as the build composes them
  visit(pages, '/', (record, route, parentRoute) => {
    if (record.is_dynamic || record.is_index) return
    for (const [locale, table] of Object.entries(map)) {
      const display = isPlainRecord(table) ? table[route] : undefined
      if (typeof display !== 'string') continue
      const parts = display.split('/').filter(Boolean)
      const segment = parts.pop()
      if (`/${parts.join('/')}` !== composeLocalizedRoute(parentRoute, locale, segments)) {
        console.warn(
          `uwx/site: \`i18n.routeTranslations\` gives ${route} the ${locale} URL ${display}, which is not ` +
            `its parent's plus one segment — it is not sent. Give the page \`slug: { ${locale}: … }\` instead.`
        )
        continue
      }
      if (!carried(locale, segment)) continue
      record.slug[locale] = segment
      segments.set(route, { ...(segments.get(route) || {}), [locale]: segment })
    }
  })
}

/**
 * The route the build gives a page record: an index page takes its parent's, a parametric one is
 * `:<param>` (`[...path]` is `:path*`), any other its slug under its parent. One rule, exported for the
 * pull (`site-project.js`), which must address a page as the push does.
 *
 * @param {object} record - a page record (`slug`, `is_index`, `is_dynamic`)
 * @param {string} parentRoute - its parent's route, `/` at the top
 * @param {string} sourceLocale
 * @returns {string}
 */
export function buildRouteOf(record, parentRoute, sourceLocale) {
  if (record?.is_index) return parentRoute
  const slug = unwrapLocalized(record?.slug, sourceLocale)
  // A parametric page's segment is its PARAM — the name the pull gives its folder, `[param_name]`
  // (`site-project.js::pageDirName`), which is the route the build then reads. A page pushed from
  // files has one word for both; a page made in an app may not (`slug: detail`, `param_name: id`).
  // ⛔ Until 2026-09-30 this used the slug, so such a page was addressed `/…/:detail` while its
  // folder built `/…/:id`, and its translated title and description were filed under a route no
  // build reads.
  const segment = record?.is_dynamic
    ? (slug === CATCH_ALL_MARKER ? ':path*' : `:${record.param_name || slug}`)
    : slug
  return parentRoute === '/' ? `/${segment}` : `${parentRoute}/${segment}`
}

// Post-pass: wrap every section's `content` (page sections + their `$children`,
// recursing into child pages, plus layout sections) into per-locale form. Mutates
// the records in place. Only called for multi-locale sites. Each target locale is
// either a STRUCTURAL map (from locales/{locale}.json, via localizeContentDoc) or,
// when a FREE-FORM override file exists for that section+locale, the full body
// (loadFreeformTranslation) — the override wins. Async because the free-form read
// hits the filesystem. A page in a branch `exclude` names (the site's `i18n.exclude`) takes only a
// translation written for its place, as the build gives it (`translationContext`).
//
// ⭐ A free-form body names a co-located file as the section's own does, `./team.svg`: it starts as a copy of it
// (`uniweb i18n init-freeform`), and a static build reads it so. `media` is a push's sink for it. ⛔ Until 2026-12-29
// the path went as it is written, so the language's page showed a broken picture on a site published with Uniweb.
async function localizeContentTree(pages, layoutSections, sourceLocale, targetLocales, translations, siteRoot, { exclude = null, media = null } = {}) {
  const freeformBase = localesDir(siteRoot)
  // What a pull kept for this push to send back (`readKept`).
  const kept = readKept(siteRoot)
  // What each section type declares its data blocks are, so a block is pushed as the build translates it.
  const dataModel = await dataBlockModels(siteRoot)

  const localizeSection = async (record, page, exclude = null) => {
    if (!record.content) return
    const stableId = record.stable_id || record.$id
    // Resolved in the section's context, as the build resolves it (`translationContext`): a
    // context-specific override applies here and nowhere else. ⛔ Until 2026-09-26 every section was
    // resolved with none, so an override never reached a backend.
    const context = translationContext({ stableId }, page?.route, exclude)
    let localized = localizeContentDoc(record.content, sourceLocale, targetLocales, translations, context, blockModels(dataModel, record.type))
    const freeform = new Set()
    if (page) {
      const section = { stableId }
      for (const locale of targetLocales) {
        const own = await loadFreeformTranslation(section, page, locale, freeformBase)
        const body = own?.content
        if (!body) continue
        const file = sectionFileOf(record)
        if (media && file) locateSectionMedia(collectSectionAssets({ content: body }, file, siteRoot), { siteRoot, filePath: own.filePath, sink: media })
        // Promote a bare source doc to the localized-map form before adding the
        // override (isLocalizedContent excludes a PM doc, which is also an object).
        if (!isLocalizedContent(localized)) localized = { [sourceLocale]: record.content }
        localized[locale] = body // free-form full body overrides the structural map
        freeform.add(locale)
      }
    }
    record.content = restoreKept(localized, kept[contextKey(context)], { sourceLocale, translations, context, freeform })
  }

  const visitSections = async (sections, page) => {
    for (const s of sections || []) {
      await localizeSection(s, page, exclude)
      if (Array.isArray(s.$children)) await visitSections(s.$children, page)
    }
  }
  // A page is addressed by the route the build gives it (`buildRouteOf`): a free-form translation is
  // looked up by it, and a translation's context names it. ⛔ Until 2026-09-26 this was the slug path,
  // so a homepage was `home` where the build reads `/`, and its sections' free-form files were never sent.
  const visitPages = async (pgs, parentRoute) => {
    for (const p of pgs || []) {
      const route = buildRouteOf(p, parentRoute, sourceLocale)
      const page = { route, id: p.stable_id }
      localizePageMeta(p, route, sourceLocale, translations, exclude)
      if (Array.isArray(p.page_sections)) await visitSections(p.page_sections, page)
      if (Array.isArray(p.$children)) await visitPages(p.$children, route)
    }
  }
  await visitPages(pages, '/')
  // A layout area's section has its free-form home at the area's route, as the build reads it
  // (`layoutAreaRoute`). ⛔ This said "layout sections have no free-form home" until 2026-09-26.
  for (const s of layoutSections || []) await localizeSection(s, { route: layoutAreaRoute(s.layout_name, s.area || s.stable_id) })
}

/**
 * Each section's rows in a site-content document, ours or a backend's, by the place its translations
 * apply (`translationContext`): the text of its block elements in the source language, as extraction
 * keys them. The walk `localizeContentTree` makes.
 *
 * @param {object} doc
 * @param {string} [sourceLocale]
 * @param {(record: object) => boolean} [only] - the sections to read
 * @param {object} [like] - a document that holds the same sections by `$uuid`: each is read by the place it has
 *   there. ⛔ Until 2026-12-29 a page renamed on one side only, in the files or in the app, had its rows at one
 *   route here and another there, so an edited one lost its translation.
 * @returns {{ [place: string]: string[] }}
 */
export function documentRows(doc, sourceLocale = documentSourceLocale(doc), only = () => true, like = null) {
  const rows = {}
  const places = new Map()
  if (like) eachSectionPlace(like, sourceLocale, (record, place) => record.$uuid && places.set(record.$uuid, place))
  const placed = new Set(places.values())
  eachSectionPlace(doc, sourceLocale, (record, here) => {
    const place = places.get(record.$uuid) ?? here
    if (!only(record) || (placed.has(place) && !places.has(record.$uuid))) return
    const source = isLocalizedContent(record.content) ? record.content[sourceLocale] : record.content
    if (!isProseMirrorDoc(source)) return
    const texts = blockElements(source).map((element) => elementText(element)).filter(Boolean)
    if (texts.length) rows[place] = texts
  })
  return rows
}

// Each section of a document, with the place its translations apply.
function eachSectionPlace(doc, sourceLocale, cb) {
  const add = (record, route) => cb(record, contextKey(translationContext({ stableId: record.stable_id || record.$id }, route)))
  const visitSections = (sections, route) => {
    for (const s of sections || []) {
      add(s, route)
      visitSections(s.$children, route)
    }
  }
  const visitPages = (pages, parentRoute) => {
    for (const p of pages || []) {
      const route = buildRouteOf(p, parentRoute, sourceLocale)
      visitSections(p.page_sections, route)
      visitPages(p.$children, route)
    }
  }
  visitPages(doc?.pages, '/')
  for (const s of doc?.layout_sections || []) add(s, layoutAreaRoute(s.layout_name, s.area || s.stable_id))
}

// ⭐ A page's title, label, description and keywords are resolved in the page's context, as the
// build translates them (`i18n/merge.js::translatePageMeta`, `<route>:_meta`): an override for one
// page applies there and nowhere else. ⛔ Until 2026-09-26 they were resolved with no page, so an
// override never reached a backend — nor, until the same day, an entry's default.
// ⭐ Each is a plain-text slot, so a translation reaches it as text, as the build renders it
// (`plainTextTargets`).
function localizePageMeta(page, route, sourceLocale, translations, exclude = null) {
  const context = pageMetaContext(route, exclude)
  const again = (value) =>
    value && typeof value === 'object' && typeof value[sourceLocale] === 'string'
      ? plainTextTargets(localizeScalar(value[sourceLocale], sourceLocale, translations, context), sourceLocale)
      : value
  for (const key of ['title', 'label', 'description', 'og_title', 'og_description']) {
    if (page[key] !== undefined) page[key] = again(page[key])
  }
  if (Array.isArray(page.keywords)) page.keywords = page.keywords.map(again)
}

function mapSectionData(section) {
  const params = { ...section.params }
  // ⭐ The section's own data rides in `params.fetch` [Diego, 2026-09-28] — nothing on a store's
  // side acts on it by name, and every reader looks there first: core since 0.34.0 (runtime
  // 0.28.1, the least a site publishes at), and an editor. ⛔ Until 2026-09-28 it was also sent as
  // the `fetch` field beside the params, equal; a pull still reads a stored field where `params`
  // has no `fetch` (`sectionRecordToFile`). uwx-format.md § A page section's fields.
  if (section.fetch) params.fetch = section.fetch
  // A section whose file names no type gets one once the tree is collected (`fillSectionTypes`).
  const data = { type: section.type }
  setIf(data, 'stable_id', section.stableId ?? undefined)
  // ⭐ A draft section — the store's own `hidden`, which an editor also writes [2026-09-28].
  if (section.hidden === true) data.hidden = true
  // No `preset` or `input`: nothing read either, and the collector drops them (2026-09-27).
  // ⭐ `background` and `theme` ride IN `params` [Diego, 2026-09-28] — where the runtime reads
  // them, and where a section stores them. ⛔ Not also as the `background` / `theme_override`
  // fields, as build 0.69 sent them: every reader of a stored section reads `params`, and the
  // site-content Model no longer has either field. uwx-format.md § A page section's fields.
  if (Object.keys(params).length > 0) data.params = params
  data.content = section.content // leaf insets in it as written — no `insets` field since 2026-09-27
  return data
}

function buildPageData(config, ctx) {
  const { slug, mode, isDynamic, paramName, isRoot, siteIndex, sourceLocale, translations, where, pageFields, unlisted, subroutesUntaken } =
    ctx
  // The page `slug` is the localized route source — a `{lang: slug}` map (the
  // site-content Model declares it localized; greenlit 2026-06-13). The source
  // entry is the folder name; the other locales' segments are added by
  // `localizeRouteSlugs`, once the whole tree is known. `mode` is the plain
  // delivery mode.
  const data = { slug: { [sourceLocale]: slug }, mode } // both required by the entity type
  // An authored id is a string (`authoredId`): `id: 404` reads as a number, which a store refuses.
  setIf(data, 'stable_id', authoredId(config.id) ?? undefined)
  setIf(data, 'title', localizeScalar(config.title, sourceLocale, translations))
  setIf(data, 'description', localizeScalar(config.description, sourceLocale, translations))
  setIf(data, 'label', localizeScalar(config.label, sourceLocale, translations))
  setIf(data, 'keywords', localizeScalarList(config.keywords, sourceLocale, translations))
  const indexed =
    config.index === true || (isRoot && siteIndex && siteIndex === slug)
  if (indexed) data.is_index = true
  setIf(data, 'hidden', config.hidden)
  const hideIn = normalizeHideIn(config)
  // ⭐ A page its level's strict `pages:` list leaves out is out of every menu, as the build has it
  // (`strictListNames`), and a published site and a clone know it by this. ⛔ Until 2026-12-06 the push
  // sent the order alone, and a published site showed those pages in its menus.
  if (unlisted && !hideIn.includes('*')) hideIn.push('*')
  if (hideIn.length) data.hide_in = hideIn
  // Agent-only content. Sent as authored — only the marked page carries it, and
  // the cascade to descendants is the CONSUMER's to compute (by route prefix, or
  // equivalently by walking the page tree). A reader that tests this field alone
  // honours the branch root and silently misses every child.
  setIf(data, 'knowledge', config.knowledge)
  // Per-page section instrumentation opt-in. ⭐ Authored camelCase → wire
  // snake_case, the same crossing `hideIn` → `hide_in` already makes; the
  // backend's field list is entirely snake_case and stays that way.
  // ⛔ It MUST cross: without this line the flag works on `--bundle`/`--link`
  // and is silently ignored on a backend-hosted site, where page config comes
  // from the backend's projection — i.e. it would fail on the one lane the
  // feature is sold on, with no instrument able to say why.
  // ⚠️ Declared backend-side FIRST (`track_sections`, generation 7) — an
  // undeclared field refuses the whole push, not the field.
  setIf(data, 'track_sections', config.trackSections)
  setIf(data, 'redirect', config.redirect)
  setIf(data, 'rewrite', config.rewrite)
  // ⭐ A page that owns the path below its address (`subroutes: true`): every address below it that
  // reaches no page below it is this page. Sent only to a deployment whose page Section takes the key
  // (`siteContent.pageFields`), as the Open Graph texts are, since one that does not refuses a push
  // carrying it. Elsewhere the files keep it, and the push says once that its published pages won't
  // answer those addresses (`subroutesUntaken`).
  if (config.subroutes === true) {
    if (Array.isArray(pageFields) && pageFields.includes('subroutes')) data.subroutes = true
    else subroutesUntaken?.push(where ?? 'page.yml')
  }
  setIf(data, 'layout', config.layout)
  // ⭐ Its Open Graph title and description per language, where the deployment's page takes them
  // (`uwx/open-graph.js`) — out of `seo`, which travels as one object. ⛔ Until 2026-09-26 they rode
  // inside `seo` only, in the source language, though the build translates them.
  const og = splitOpenGraph(config.seo, pageFields, sourceLocale, translations)
  setIf(data, 'og_title', og.og_title)
  setIf(data, 'og_description', og.og_description)
  setIf(data, 'seo', og.seo)
  // ⭐ A `query:` or `fetch:` LIST means "fetch each" — one declaration per entry. Before
  // 2026-09-02 this kept `[0]` and dropped the rest silently, so the wire
  // carried one dataset for a page that asked for several.
  // `fetch:`, or the `query:` shorthand, read and refused exactly as the build
  // reads them (`declaredFetch`) — a `folder.yml` as much as a `page.yml`.
  let fetch = declaredFetch(config, where ?? 'page.yml')
  // Refused here as the build refuses it (`refuseBinding`, the one list): a site
  // that cannot build must not sync either. A section's fetch is refused where the
  // collector parses it.
  for (const one of [fetch].flat()) refuseBinding(one, where ?? 'page.yml', { level: 'page' })
  warnDuplicateBindings([fetch].flat(), where ?? 'page.yml')
  // Resolve the authored `query:` shorthand to the runtime-fetchable
  // `path: /data/<name>.json` (the static convention the default-fetcher uses).
  // A shell/backend-hosted site renders client-side with NO prerender, so the
  // runtime fetches this decl directly — and `query:` is build-time-only, so
  // it would never resolve at render (the static build resolves it the same way
  // in site/data-fetcher.js parseFetchConfig). The gateway serves the collection
  // at `<base>/data/<name>.json`.
  // ⛔ **Mapped, not read.** A `query:`/`fetch:` LIST reaches here as an array, and
  // `fetch.query` on one is `undefined` — so a property test would skip the
  // resolution below and put bare `{ query }` entries on the wire with no
  // `path`, no `as` and no `schema`. That is the silent-empty class: a payload
  // that arrives, parses, and resolves to nothing.
  const resolveWireFetch = (one) => {
    // ⭐ A string is a query name — the wire carries the object form.
    if (typeof one === 'string') one = { query: one }
    if (!one || typeof one.query !== 'string') return one
    const { query, ...rest } = one
    // ⭐ BOTH, deliberately, and they are not redundant.
    //
    //   `query` — the author's named query, unresolved. A consumer that can ask
    //     a host where records live (`config.services.records`) resolves it there, which
    //     is the only way a live lane is reachable at all: a resolved path names
    //     one place and closes the question.
    //
    //   `path` — the compiled artifact, the answer when nobody declares a lane.
    //     Also what a consumer still reading `fetch.path` gets, so teaching the
    //     wire a new field does not break one that has not learned it.
    //
    // `@uniweb/core`'s resolveFetchConfigs gives the query precedence and drops
    // `path` once it has resolved an address — matching parseFetchConfig, which
    // has always returned early on the shorthand.
    //
    // `as` (the query name) is BOTH the content.data key and part of the
    // dataStore cache key (deriveCacheKey hashes {path,url,endpoint,as,…}; the
    // shorthand is ignored). Mirrors the static build's parseFetchConfig —
    // ⚠️ which it did NOT until 2026-09-02. This line emitted `query` and that
    // one did not, for the same declaration, so `resolveQuerySource` fired on a
    // published site and never on a `--link`-deployed one: same site, two verbs,
    // two data sources. The claim was here the whole time; the mirroring was not.
    // ⭐ `query`, END TO END — no crossing. An earlier version emitted `collection`
    // here on the belief that this field was the backend's to name. MEASURED
    // otherwise: framework was already shipping `transform`, `detailPage`, `merge` and
    // `prerender` inside this same `fetch` object, which no backend could be
    // validating — so `fetch` is a blob they carry and framework owns its
    // vocabulary. ⇒ There was nothing to coordinate, and inventing a coordination
    // is how a name stays wrong.
    // ⚠️ Owning the vocabulary is not the same as nobody reading it. A backend
    // that re-implements the render payload for a lane with no build step reads
    // ONE key out of this blob — `as`, to derive which record set a dynamic route
    // iterates — and that read went silently empty when the key moved on
    // 2026-09-02. So `fetch.as` is on the coupled surface even though `fetch`
    // is carried: a consumer that interprets a name is a reader of it, however
    // little of the object it looks at.
    // ⛔ `as`, the BINDING KEY — not to be confused with `schema` at
    // DECL_EMITTED_ABOVE / `setIf(data,'schema',d.schema)` below, which is a
    // queries decl's MODEL REF and keeps its name. One word meant both until
    // 2026-09-02; this is the half that moved, and the compatibility duplicate
    // that briefly rode alongside it was dropped 2026-09-02 once frontend and
    // hosting had dropped theirs. ⇒ A site synced before that must be re-pushed.
    return { query, path: queryDataUrl(query), as: query, ...rest }
  }
  fetch = Array.isArray(fetch) ? fetch.map(resolveWireFetch) : resolveWireFetch(fetch)
  setIf(data, 'fetch', fetch)
  if (isDynamic) {
    data.is_dynamic = true
    setIf(data, 'param_name', paramName)
  }
  return data
}

// A level's child folders, each with the config and mode the build reads it with. At the root,
// `mounts` adds every `paths: { pages/<segment>: … }` route, shaped by the build's own rule
// (`layerMountedFolder`): the mount's config under the local folder's, the mode the mount gives
// unless the local folder declares one, and the children read from the mount. ⛔ Until 2026-10-23
// this lane read no mount, so a mounted route was pushed as an empty container (a local stub) or
// not at all (none) — measured 2026-09-18 on a documentation site: 49 pages built, 2 pushed.
async function orderedSubfolders(dirPath, inheritedMode, parentConfig, mounts = null, siteRoot = dirPath) {
  const entries = await readdir(dirPath, { withFileTypes: true })
  const local = new Map()
  for (const e of entries) {
    if (e.isDirectory() && !isIgnoredFolder(e.name)) local.set(e.name, join(dirPath, e.name))
  }
  const folders = []
  for (const dirName of new Set([...local.keys(), ...(mounts?.keys() ?? [])])) {
    const localPath = local.get(dirName) ?? null
    const mountPath = mounts?.get(dirName) ?? null
    const localConfig = localPath ? await readFolderConfig(localPath, inheritedMode) : null
    const mountedConfig = mountPath ? await readFolderConfig(mountPath, 'pages') : null
    const { dirConfig, dirMode, childMode } = layerMountedFolder(dirName, localConfig, mountedConfig, inheritedMode)
    refusePageInFolderMode(inheritedMode, dirMode, relative(siteRoot, localPath ?? mountPath))
    folders.push({
      dirName,
      name: parseNumericPrefix(dirName).name,
      // Where the page's own sections are — the local folder, as the build reads them — and
      // where its child pages are: the mount's tree, when it has one.
      path: localPath ?? mountPath,
      childrenPath: mountPath ?? localPath,
      config: dirConfig,
      internalMode: dirMode,
      childMode,
      source: (localConfig ?? mountedConfig).source,
      order: typeof dirConfig.order === 'number' ? dirConfig.order : undefined,
    })
  }
  // Explicit order, then numeric-prefix filename order, then the parent's `pages:` wildcard —
  // one function, which the pull reproduces a level's order with too (`site-project.js`), on the
  // comparison the build sorts a level's folders with (`compareFolders`). A folder's number orders it
  // and is no part of its name (`2-about` is `about`, and `10-` sorts after `2-`), on every lane
  // [Diego, 2026-11-04]. ⛔ Until then the build kept the number in the route, `/2-about`.
  return orderFolders(folders, parentConfig?.pages)
}

const DYNAMIC_RE = /^\[(.+)\]$/
// The multi-segment route folder, one fixed spelling (`content-collector.js`).
// On the wire its page `slug` is the marker itself (`...path`) and its
// `param_name` is `slug`: the record is delivered by its handle, the last
// segment, exactly as under `[slug]`. ⚠️ What a consumer's projector emits as
// the page ROUTE for it is that consumer's; framework expects `/…/:path*`.
const CATCH_ALL_MARKER = '...path'

// ===========================================================================
// NESTED ($-document) lane — Phase 0 de-flatten (bidirectional-sync §8).
//
// The flat `siteProjectToEntity` above emits `items[]` with positional
// `parent_path` tuple-chains (the register lane, package.js). This lane emits the
// section-keyed `$`-document the backend's @uniweb/site-content Model actually
// declares (the backend's site-content system-model fixture) and that
// docs/reference/entity-content.md specifies:
//
//   - `page_sections` is a CHILD section of `pages` → it rides as an INLINE FIELD
//     on each page record (the spec's cross-section rule: "a subsection is an
//     inline field"), NOT a top-level array with a back-reference.
//   - genuine self-nesting uses `$children`: a folder's child pages (within
//     `pages`), and `@`-prefix child sections declared in `nest:` (within
//     `page_sections`). Cross-section parentage is pure structure, never `$parent`.
//   - `$id` (the stableId — the in-file handle) rides at every item level as the
//     wire-only closure handle. Per-item `$uuid` is NOT authored here: it is
//     stamped on by `stampUnitUuids` at emit, from the backend's `items` map in `sync.json`,
//     because the backend matches records by uuid and a uuid-less record in a
//     `multi` section is read as new (inserted, stored counterpart deleted). See
//     the IDENTITY note in the file header and `site-diff.js`.
//
// v0 deferral: media/asset bytes (favicon/assets, carried out of band). `@`-prefix `nest:` hierarchy, folder-mode `.md`-as-pages and
// `paths: { pages/<segment> }` mounts are NOT deferred — each is read here by the
// build's own rule (folder-mode pages and mounts since 2026-10-23).
// ===========================================================================

const SITE_MODEL_NAME = '@uniweb/site-content'

// `$id` (the handle), then the record's fields — the wire's canonical key order.
// `fields` already carries `stable_id` (the Model field); `$id` is the same value.
// Both are kept: `$id` is the sync handle, `stable_id` is the declared content field
// the editor/render reads. Per-item `$uuid` is added later by `stampUnitUuids` (it
// comes from `sync.json`, not from the authored files) — see the IDENTITY note in
// the file header.
function withIdentity(id, fields) {
  return Object.assign({ $id: id }, fields)
}

// ⭐ A SECTION WHOSE FILE NAMES NO TYPE IS SENT THE TYPE IT RENDERS WITH — the site's foundation's
// `defaultSection`, else `Section` (`siteDefaultSectionType`, by `@uniweb/core/section-type`, the
// rule the site's own render asks). The store requires a type, and a host renders what the store
// holds. ⛔ Until 2026-10-23 this sent `Content`, which no starter template's foundation has: every
// such section — every page of a mounted docs folder among them — read "Component not found:
// Content" on a hosted site while the files rendered `Section`.
function fillSectionTypes(records, type) {
  for (const record of records || []) {
    if (!record.type) record.type = type // the collector says `null` for a file that names none
    fillSectionTypes(record.$children, type)
  }
}

function fillPageSectionTypes(pages, type) {
  for (const page of pages || []) {
    fillSectionTypes(page.page_sections, type)
    fillPageSectionTypes(page.$children, type)
  }
}

// One collected section → its `$`-record, recursing `subsections` into `$children`
// (page_sections is self_nesting). `$id` is the section's stableId (rename-stable),
// falling back to a positional handle only for a truly anonymous section.
function sectionToRecord(section, index) {
  const secId = section.stableId || `s${index}`
  const rec = withIdentity(secId, mapSectionData(section))
  carrySectionFile(section, rec)
  if (Array.isArray(section.subsections) && section.subsections.length > 0) {
    rec.$children = section.subsections.map((c, j) => sectionToRecord(c, j))
  }
  return rec
}

// A section's file, read the build's way — and on a push, its co-located media located
// (`./located-media.js`) before a record is made of it, since the setters write into the section.
async function readSectionFile(filePath, id, siteRoot, stableId, media) {
  const read = await processMarkdownFile(filePath, id, siteRoot, stableId)
  locateSectionMedia(read.assetCollection, { siteRoot, filePath, sink: media })
  await noteSectionParams(read.section, filePath, siteRoot)
  return read
}

// The site's foundation's section types, read once per site in a process: its built or registered
// `schema.json` (`foundationSchemaJson`), never its source, whose read reports the foundation's own
// `meta.js` — a push of the site is not the time for that.
const sectionTypesOfSite = new Map()
function sectionTypesOf(siteRoot) {
  if (!sectionTypesOfSite.has(siteRoot)) {
    const read = readYamlFile(join(siteRoot, 'site.yml'))
      .then((yml) => foundationSchemaJson(siteRoot, yml))
      .catch(() => null)
    sectionTypesOfSite.set(siteRoot, read)
  }
  return sectionTypesOfSite.get(siteRoot)
}

// ⭐ What a section's frontmatter names like a field of its content, said on a push as the build says
// it (`../site/params-named-for-content.js`): a `title:` there is a param, never the section's title.
async function noteSectionParams(section, filePath, siteRoot) {
  if (!section) return
  noteParamsNamedForContent(section.params, section.type, await sectionTypesOf(siteRoot), {
    file: filePath,
    warn: (message) => console.warn(`[push] ${relative(siteRoot, filePath)}: ${message}`),
  })
}

// Resolve a section's logical name (`hero`, `card-a`) to its file in `mdFiles`, in the
// normal build's order (`content-collector.js::findSectionFile`): `name.md`, then
// `@name.md`, then the first file whose name is `name` once its `@` and `N-` prefixes
// are off. ⛔ Until 2026-10-08 this took the first match in file order, so a child
// `@booking-form.md` that `nest:` names beside a top-level `1-booking-form.md` resolved to
// the top-level file — already placed, so skipped — and the child was pushed as an
// orphan at the end of the page, where the build nests it.
function findSectionFileName(mdFiles, sectionName) {
  if (mdFiles.includes(`${sectionName}.md`)) return `${sectionName}.md`
  if (mdFiles.includes(`@${sectionName}.md`)) return `@${sectionName}.md`
  for (const file of mdFiles) {
    const bare = stripAtPrefix(parse(file).name)
    if (parseNumericPrefix(bare).name === sectionName) return file
  }
  return null
}

// The content sections under one page, as the inline `page_sections` field.
// Mirrors the normal build's processPage: `@`-prefixed files are children
// (excluded from the top level), `page.yml::nest:` attaches them to their parent
// (recursively), and the resulting subsection tree is emitted via `$children`.
//
// We reconstruct the parent→child tree ourselves (rather than the build's
// `processNesting`) so this stays a pure read of the source — no shared
// mutable-warning paths — and the nesting is keyed by the section's stableId.
// True when `page.yml::sections:` is a fully explicit array — strings and/or
// single-key nesting objects, with no `*`/`...` wildcard. In that form it is
// authoritative for BOTH order and nesting (the same contract the normal build
// honors via processExplicitSections), and section files need no numeric/`@`
// prefix. This is the form the pull projector emits, so reading it here closes
// the pull→push round trip — and aligns the producer with the build, which has
// always honored `sections:` (the producer previously ignored it, ordering by
// filename + nesting only via `nest:`). Wildcard or absent `sections:` falls
// through to the directory-order + `nest:` path below, unchanged.
function isFullyExplicitSections(sectionsConfig) {
  if (!Array.isArray(sectionsConfig) || sectionsConfig.length === 0) return false
  return sectionsConfig.every(
    (item) =>
      (typeof item === 'string' && item !== '...' && item !== '*') ||
      (item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 1)
  )
}

// The same list plus a `...` rest marker: the named entries still give order and
// nesting, and anything undiscovered is appended. `uniweb pull` writes exactly this
// shape, because a bare list would make the page STRICT and silently exclude every
// section added after the pull.
function isExplicitWithRest(sectionsConfig) {
  if (!Array.isArray(sectionsConfig) || sectionsConfig.length === 0) return false
  if (!sectionsConfig.includes('...')) return false
  return isFullyExplicitSections(sectionsConfig.filter((i) => i !== '...'))
}

// Build the page_sections tree from an explicit `sections:` array: each item is
// a section name (string) or `{ name: [children…] }`, resolved to its file by
// name (bare / `@` / numeric-prefix tolerant) and recursed. Order and nesting
// come from the array, not the directory.
async function collectPageSectionsExplicit(pageDir, siteRoot, sectionsConfig, { appendRest = false, nest = null, media = null } = {}) {
  const mdFiles = (await readdir(pageDir)).filter(isMarkdownFile).sort(compareFilenames)
  const seen = new Set()

  const buildItem = async (item) => {
    const name = typeof item === 'string' ? item : Object.keys(item)[0]
    const children = typeof item === 'string' ? null : item[name]
    const file = findSectionFileName(mdFiles, name)
    if (!file || seen.has(file)) return null // missing / already used → skip
    seen.add(file)
    const { section } = await readSectionFile(join(pageDir, file), String(seen.size), siteRoot, name, media)
    section.subsections = []
    if (Array.isArray(children)) {
      for (const child of children) {
        const sub = await buildItem(child)
        if (sub) section.subsections.push(sub)
      }
    }
    return section
  }

  const sections = []
  for (const item of sectionsConfig) {
    if (item === '...') continue // the rest marker itself names no section
    const s = await buildItem(item)
    if (s) sections.push(s)
  }

  // `...` — append any top-level file the list didn't claim, in filename order, so
  // a section added after a pull appears instead of being silently dropped.
  // `seen` already holds every file the list used, children included, so a nested
  // child is never also promoted to a sibling of its own parent.
  if (appendRest) {
    for (const file of mdFiles) {
      if (isChildSection(file) || seen.has(file)) continue
      seen.add(file)
      const stableDefault = parseNumericPrefix(stripAtPrefix(parse(file).name)).name
      const { section } = await readSectionFile(join(pageDir, file), String(seen.size), siteRoot, stableDefault, media)
      section.subsections = []
      sections.push(section)
    }
  }

  // ⭐ `nest:` OVER THE LIST, as the build applies it after one (`processNesting`,
  // `site/content-collector.js`): each top-level parent it names gets the children it lists, in
  // that order, replacing any the list nested — "`nest:` wins" (`docs/reference/page-configuration.md`).
  // ⛔ Until 2026-10-23 an explicit list ignored `nest:` here, so a page listing its sections and
  // nesting a figure under each pushed none of the figures, which the build renders — and a pull
  // then deleted their `@` files, absent from the document.
  if (nest && typeof nest === 'object') {
    for (const [parentName, childNames] of Object.entries(nest)) {
      if (!Array.isArray(childNames)) continue
      const parent = sections.find((s) => s.stableId === parentName)
      if (!parent) continue
      parent.subsections = []
      for (const childName of childNames) {
        const file = findSectionFileName(mdFiles, childName)
        if (!file) continue
        const { section } = await readSectionFile(join(pageDir, file), String(parent.subsections.length + 1), siteRoot, childName, media)
        section.subsections = []
        parent.subsections.push(section)
      }
    }
  }
  return sections.map((s, i) => sectionToRecord(s, i))
}

async function collectPageSectionsNested(pageDir, siteRoot, pageConfig, media = null) {
  if (isFullyExplicitSections(pageConfig?.sections)) {
    return collectPageSectionsExplicit(pageDir, siteRoot, pageConfig.sections, { nest: pageConfig.nest, media })
  }
  if (isExplicitWithRest(pageConfig?.sections)) {
    return collectPageSectionsExplicit(pageDir, siteRoot, pageConfig.sections, { appendRest: true, nest: pageConfig.nest, media })
  }
  const mdFiles = (await readdir(pageDir)).filter(isMarkdownFile).sort(compareFilenames)
  const nest = pageConfig?.nest && typeof pageConfig.nest === 'object' ? pageConfig.nest : {}

  // Process one markdown file into a section object (stableId from frontmatter
  // `id:` or the filename), recursing this section's `nest:` children into
  // `.subsections`. `seen` guards against a cycle in a hand-written `nest:`.
  const buildSection = async (file, seen) => {
    const stableDefault = parseNumericPrefix(stripAtPrefix(parse(file).name)).name
    const { section } = await readSectionFile(
      join(pageDir, file),
      String(seen.size),
      siteRoot,
      stableDefault,
      media
    )
    const childNames = Array.isArray(nest[section.stableId]) ? nest[section.stableId] : []
    section.subsections = []
    for (const childName of childNames) {
      const childFile = findSectionFileName(mdFiles, childName)
      if (!childFile || seen.has(childFile)) continue // missing / cycle → skip
      seen.add(childFile)
      section.subsections.push(await buildSection(childFile, seen))
    }
    return section
  }

  // Top-level sections: every NON-`@` markdown file, in order. `@`-prefixed files
  // are children, pulled in via their parent's `nest:` above.
  const seen = new Set()
  const sections = []
  for (const file of mdFiles) {
    if (isChildSection(file) || seen.has(file)) continue
    seen.add(file)
    sections.push(await buildSection(file, seen))
  }

  // An `@` file no `nest:` claimed is an ORPHAN, and the build keeps it — appended
  // as a top-level section, with a warning, "to avoid silent data loss" (`processPage`,
  // `site/content-collector.js`). Mirrored exactly: at the end, in file order, with no
  // children of its own. ⛔ This lane omitted it until 2026-09-19, and a pull of the
  // result then DELETED the file — on disk and absent from the document, it read as
  // something removed upstream.
  for (const file of mdFiles) {
    if (!isChildSection(file) || seen.has(file)) continue
    seen.add(file)
    const stableDefault = parseNumericPrefix(stripAtPrefix(parse(file).name)).name
    const { section } = await readSectionFile(join(pageDir, file), String(seen.size), siteRoot, stableDefault, media)
    section.subsections = []
    sections.push(section)
  }

  return sections.map((s, i) => sectionToRecord(s, i))
}

// A folder-mode folder's `.md` files, as the pages the build makes of them (`processFileAsPage`):
// each a page whose one section is the file, a draft when the file says `hidden: true`, slugged by
// the filename without its numeric prefix — and in the build's order (`folderModePageFiles`).
// ⭐ The page's settings are what its frontmatter gives the page (`page-settings.js`) — a `title:`
// else its first heading, a `description:`, a `label:` and the rest — sent as a `page.yml`'s are.
// ⛔ Until 2026-11-08 it sent the title alone, and those keys went as the section's params. Until
// 2026-10-23 this lane sent none of these pages and warned instead; a documentation site —
// folder-mode pages in a mounted repo — published 2 of its 49 pages.
//
// Each comes with the name a `pages:` list knows it by.
async function folderModePageRecords(ctx, dirPath, orderConfig, isRoot) {
  const { siteRoot, siteIndex, sourceLocale, translations, pageFields } = ctx
  const { files, strict } = folderModePageFiles(await readdir(dirPath), orderConfig)
  const records = []
  for (const { file, name } of files) {
    const filePath = join(dirPath, file)
    const { page, pageConfig, assetCollection } = await processFileAsPage(filePath, file, siteRoot, '/')
    locateSectionMedia(assetCollection, { siteRoot, filePath, sink: ctx.media })
    await noteSectionParams(page.sections?.[0], filePath, siteRoot)
    const config = { ...pageConfig, title: page.title }
    if (page.hidden) config.hidden = true
    const data = buildPageData(config, {
      where: relative(siteRoot, filePath),
      slug: name,
      // One `.md` file in folder mode: a page of exactly one section and no child page (`route-mode.js`).
      mode: ATOMIC,
      isDynamic: false,
      isRoot,
      siteIndex,
      sourceLocale,
      translations,
      pageFields,
      subroutesUntaken: ctx.subroutesUntaken,
      unlisted: strict ? !strict.has(name) : false,
    })
    const record = withIdentity(data.stable_id || name, data)
    // Its localized URL segments, as a folder's `slug:` gives them (`localizeRouteSlugs`).
    if (isPlainRecord(pageConfig.slug)) record[AUTHORED_SLUG] = pageConfig.slug
    record.page_sections = page.sections.map((s, i) => sectionToRecord(s, i))
    records.push({ name, record })
  }
  return records
}

// Recursively build the `pages` tree: each record carries its fields, its inline
// `page_sections` (page mode only), and its child pages under `$children`. A folder-mode level's
// own `.md` pages and its folders are sent in one order, as the build lists them
// (`folderModeChildren`).
async function walkPagesNested(ctx, dirPath, parentSlugPath, inheritedMode, parentConfig, isRoot, mounts = null) {
  const { siteRoot, siteIndex, sourceLocale, translations, pageFields } = ctx
  const files = inheritedMode === 'pages' ? await folderModePageRecords(ctx, dirPath, parentConfig, isRoot) : []
  const made = []
  const folders = await orderedSubfolders(dirPath, inheritedMode, parentConfig, mounts, siteRoot)
  // The names the level's strict `pages:` list gives, by the name it orders a page by (`f.name`): a
  // parametric page's is its directory's, `[slug]`.
  const listed = strictListNames(parentConfig)
  // A folder inside a `[...path]` folder can never be reached, and `[dir]` /
  // `[path]` would name a route variable — refused here as the collector refuses
  // them, so a site that cannot build cannot sync either (ruled 2026-09-11).
  const insideCatchAll = (parentSlugPath || '').split('/').includes(CATCH_ALL_MARKER)
  for (let i = 0; i < folders.length; i++) {
    const f = folders[i]
    assertRouteFolder(f.dirName, insideCatchAll ? '/:path*' : '/')
    const dyn = f.dirName.match(DYNAMIC_RE)
    const slug = dyn ? dyn[1] : f.name
    // ⭐ THE BUILD'S ANSWER, NOT A SECOND ONE. `readFolderConfig` has already resolved
    // this folder's mode — a `folder.yml` here, a `page.yml` here, or neither and
    // INHERITED from its parent — and that resolved mode is exactly what the build
    // reads (`site/content-collector.js`). ⛔ This line tested the config file's NAME
    // until 2026-09-19, so a folder with no config under a folder-mode parent — the
    // documented cascade, one `folder.yml` at the top of a docs tree — was pushed as
    // ONE page whose sections were its `.md` files while the build rendered each as a
    // page of its own. Nothing warned, and a pull then wrote a `page.yml` into the
    // folder, converting the author's own site to the wrong shape.
    // ⭐ THE PAGE'S OWN MODE (`route-mode.js`): `atomic-parent` for a directory in folder mode, which holds
    // no section and whose child pages are its `.md` files and directories; else `regular` — a page above
    // a mounted folder of `.md` pages included, since it holds sections of its own. Its `.md` pages are
    // `atomic` (`folderModePageRecords`). ⛔ Until 2026-11-05 this was what its pages may hold, read from the
    // mode they are read in (`childMode`): `single-section` here, and `page` on the pages under it.
    const mode = f.internalMode === 'pages' ? ATOMIC_PARENT : REGULAR
    const slugPath = parentSlugPath ? `${parentSlugPath}/${slug}` : slug

    const data = buildPageData(f.config, {
      where: relative(siteRoot, join(f.path, f.source)),
      slug,
      mode,
      isDynamic: !!dyn,
      paramName: dyn ? (dyn[1] === CATCH_ALL_MARKER ? 'slug' : dyn[1]) : undefined,
      isRoot,
      siteIndex,
      sourceLocale,
      translations,
      pageFields,
      subroutesUntaken: ctx.subroutesUntaken,
      unlisted: listed ? !listed.has(f.name) : false,
    })
    // `$id` is the stableId when authored (rename-stable), else the slug (the
    // natural handle — spec default). The path is NEVER the identity.
    const id = data.stable_id || slug
    const record = withIdentity(id, data)
    // A page's own localized URL segments, for `localizeRouteSlugs` — under a symbol, so they
    // are never serialized as a field of the record.
    if (!dyn && isPlainRecord(f.config?.slug)) record[AUTHORED_SLUG] = f.config.slug
    // A parametric page's OWN slug, where it is not its param — a page made in an app — is kept in
    // its page.yml by the pull as a plain string (`site-project.js::dynamicOwnSlug`), since its folder
    // is named by its param. The route, the folder and the page's identity stay the param's.
    if (dyn && dyn[1] !== CATCH_ALL_MARKER && typeof f.config?.slug === 'string' && f.config.slug) {
      record.slug = { ...record.slug, [sourceLocale]: f.config.slug }
    }

    // A folder-mode folder has no sections: its `.md` files are pages, sent among its children.
    if (f.internalMode !== 'pages') {
      const sections = await collectPageSectionsNested(f.path, siteRoot, f.config, ctx.media)
      if (sections.length > 0) record.page_sections = sections
    }

    const children = await walkPagesNested(ctx, f.childrenPath, slugPath, f.childMode, f.config, false)
    if (children.length > 0) record.$children = children

    made.push({ name: f.name, record })
  }
  return folderModeChildren(files, made, parentConfig).map((child) => child.record)
}

// layout_sections: top-level self-nesting, keyed by (layout_name, area) in data —
// one `$`-record per section, in area order and then section order.
//
// ⭐ Read through `readLayoutFolder` (`../site/layout-folder.js`), the ONE reader the
// build uses too, so the two cannot disagree about what `layout/` holds. ⛔ They did
// until 2026-09-13: this walk called every folder a named layout and read only the
// files directly inside it, while the build called a folder an area of the default
// layout unless the foundation declared a layout by that name.
async function collectLayoutNested(layoutDir, siteRoot, media = null) {
  const areas = await readLayoutFolder(layoutDir, { siteRoot })
  const items = []
  let order = 0
  for (const area of areas) {
    for (const file of area.files) {
      // A one-section area's stable id is the area's name, as it always was; a
      // section of a multi-section area is named the way a page's section is.
      const { name } = parse(file)
      const fallback = area.form === 'file' ? area.area : (parseNumericPrefix(name).name || name)
      const { section } = await readSectionFile(join(area.dir, file), String(order + 1), siteRoot, fallback, media)
      const stable = section.stableId || String(order)
      items.push(withIdentity(stable, { layout_name: area.layout, area: area.area, ...mapSectionData(section) }))
      order++
    }
  }
  return items
}

// An extension IS a foundation (same build, same output — it just contributes no
// Layout or theme vars), so it is DECLARED the same way the primary is: a catalog
// ref, a URL, or a local name the producer resolves. Ruling, 2026-08-04: "extensions
// should be delivered like any other foundation."
//
// The wire therefore carries whichever the author wrote, never a resolution:
//   `@org/name@1.2.3`  → { ref }   the host resolves it, exactly as for the primary
//   `https://…`        → { url }   an explicit URL, any origin
//   anything else      → { ref }   a local name; `publish` releases it and stamps
//                                  the pinned `@scope/name@version` over this entry
//                                  (see injectExtensions in sync-package.js)
//
// `$id` is the authored declaration, so an entry keeps its identity across a
// re-publish even when the ref it resolves to moves.
//
// ⚠️ A SITE-RELATIVE url (`/effects/entry.js`) is the self-hosted shape and does not
// work on a backend-hosted site: the site ships no JS, so nothing serves that path
// and the request falls through to the SPA shell — 200 with `text/html`, which
// `import()` then fails to parse. `publish` rejects it with a pointer to the ref
// form; `export` / `deploy --host` keep working, since there the site does serve
// its own files.
function extensionsNested(siteYml) {
  const ext = siteYml.extensions
  if (!Array.isArray(ext)) return []
  const out = []
  for (const entry of ext) {
    const decl = extensionDeclaration(entry)
    if (decl) out.push(withIdentity(decl.$id, decl.fields))
  }
  return out
}

/**
 * One authored `extensions:` entry → its wire fields, or null when unusable.
 * Exported for the publish-time validator, so "what counts as a URL" is decided
 * in exactly one place.
 *
 * @param {string|{url?: string, ref?: string, name?: string}} entry
 * @returns {{ $id: string, fields: { url: string } | { ref: string } } | null}
 */
export function extensionDeclaration(entry) {
  if (entry && typeof entry === 'object') {
    if (typeof entry.url === 'string' && entry.url)
      return { $id: entry.url, fields: { url: entry.url } }
    const named = entry.ref || entry.name
    return typeof named === 'string' && named
      ? { $id: named, fields: { ref: named } }
      : null
  }
  if (typeof entry !== 'string' || !entry) return null
  return isExtensionUrl(entry)
    ? { $id: entry, fields: { url: entry } }
    : { $id: entry, fields: { ref: entry } }
}

/** True for declarations that are URLs rather than names — absolute or site-relative. */
export function isExtensionUrl(decl) {
  return (
    typeof decl === 'string' &&
    (/^https?:\/\//.test(decl) || decl.startsWith('/'))
  )
}

/** True only for the site-relative form, which no backend-hosted site can serve. */
export function isSiteRelativeExtensionUrl(decl) {
  return typeof decl === 'string' && decl.startsWith('/')
}

// The collection DECLARATIONS carried inside site-content `info`-adjacent metadata.
// Merges the co-located `collections.yml` (the home for file-based decls) over the
// legacy `site.yml::collections` (kept for remote `url:` sources + back-compat).
/**
 * The site's collection DECLARATIONS as `$`-records.
 *
 * ⛔ IDENTITY IS KEYED BY `name`, AND IT HAS TO BE.
 *
 * Every other item on this entity gets its `$uuid` from a map keyed by the file it
 * was projected to — but a collection declaration has no file of its own: they all
 * come from one `collections/collections.yml`. So a path-keyed map has no shape a
 * declaration could occupy, nothing is ever recorded for one, and every push re-sent
 * this whole section uuid-less. The backend refuses that (an all-blank section over
 * stored items would delete every stored row), which is why `push` worked once and
 * every push after it was refused. Measured 2026-08-29; collab framework↔backend.
 *
 * ⭐ `name` is the right key and not merely the available one — the backend enforces
 * `unique_field(name, scope: section)` on this section, and it is the join key its
 * `resolve_collection_model` matches and the `/data/{name}.json` serve segment. An
 * author-facing rename is `label`, so the key does not move under either lane.
 *
 * ⛔ NOT `$id`, though it happens to hold the same string. `$id` is a payload-local
 * handle the backend skips on parse and never stores, correlated by submission index
 * rather than by value — keying on it would key on something that exists only inside
 * our own outgoing document.
 *
 * ⚠️ Because `name` IS the identity, renaming a collection is by design
 * indistinguishable from delete-plus-create. Rename one of two and the mix passes;
 * rename every collection at once and the section goes all-blank and is refused.
 * That is the semantics, not a defect.
 *
 * ⛔ DO NOT TRIM THE FIELDS BELOW, even the ones the backend never reads.
 *
 * The backend destructures exactly two — `name` and `schema` — and projects none of
 * this Section into a published payload, so the rest read as dead weight. ⛔ THEY ARE
 * OURS, AND THAT IS REASON ENOUGH: `excerpt` and `queryable`
 * are read across FRAMEWORK's own runtime, build and kit — `useQueryable`
 * is a public hook a foundation calls to render a filter UI. They drive the file
 * lane, where they work. "The backend does not read it" was never an argument that
 * nothing reads it.
 *
 * ⚠️ There may be a second reason, and it is NOT ours to assert. Backend states that
 * their decl type reaches the app lane verbatim and that their reconcile
 * replaces an item's `data` wholesale with no field-grain merge — from which an
 * omitted field the EDITOR set would be destroyed on the next push. The mechanism is
 * their code and theirs to state. **Whether the editor reads or writes this decl at
 * all is FRONTEND's, and neither framework nor backend has established it.** Treat it
 * as an open hypothesis, not a fact — see the doc below.
 *
 * ⚠️ Separately measured: framework does not emit `label` and has no such collection
 * field — ours belongs to a `folders:` BRANCH. Backend's fixture asserted we mirror a
 * `site.yml collections.<name>.label`; no such field has ever existed, and they have
 * corrected it.
 *
 *
 * @param {object} declarations resolved collection declarations, keyed by name
 * @param {Object<string,string>} [uuids] `name` → backend `$uuid`, from a push
 *        response or a pull. Absent on a first sync, where minting is correct.
 * @param {string} [org] the publish org. A foundation-relative `schema` (`@/x`)
 *        is qualified with it (`./self-scope.js`), exactly as the records' `$schema`
 *        is — see the note at the `schema` line below.
 */
// ⛔ KEYS THAT MUST NOT REACH THE WIRE. Everything else on an authored declaration
// is emitted, including fields this build does not model — see the note in
// `queriesNested`. Enumerated here rather than inverted into an allowlist
// because framework OWNS this vocabulary and can therefore enumerate it
// truthfully; it does not own the Model's, and cannot.
//
// Sources, both framework's own: `site/query-processor.js::parseQueryConfig`
// (the decl parser) and `site/queries-config.js` (normalization). Pinned by
// `tests/uwx-decl-unmodelled-fields.test.js`, which fails if either gains a field
// that is neither emitted nor listed here.
// Authored keys the explicit block in `queriesNested` already consumes. Kept
// separate from the framework-local set below because these DO reach the wire —
// some under a wire spelling. ⚠️ A key emitted under another name is the one that
// matters: a pass-through keyed on "is it already in `data`?" does not see it and
// the field rides TWICE (measured 2026-08-29 with `detailUrl` → `detail_url`, which
// was retired on 2026-09-13 — an external query's `record:` rides in `source`).
const DECL_EMITTED_ABOVE = new Set([
  'source',
  'schema',
  'sort',
  'where',
  'limit',
  'excerpt',
  'queryable',
  // Derived by the rule above, never taken from a file.
  'typed_by_data_key',
])

const DECL_NOT_ON_WIRE = new Set([
  // Identity — rides as the record's own `name`, not inside `data`.
  'name',
  // Folded into `source` above — an external query's whole source.
  'path',
  'url',
  'method',
  'body',
  'transform',
  'record',
  // Folded into `schema` above (the migration synonym).
  'model',
  // Build state: whether the AUTHOR asked for the schema or the subfolder-name
  // convention supplied it. Decides hard-error vs soft-skip during sync;
  // `collections-config.js::toConfigQueries` strips it downstream too.
  'schemaExplicit',
  // ⛔ RETIRED 2026-09-14, and kept here so a stale declaration never carries it.
  // `route:` was framework-local — `collectItems` baked each item's link as
  // `<route>/<slug>` — and the backend's Model has no slot for it. It is refused now
  // (`data-fetcher.js::refuseQueryRoute`): a record links to its query's page as
  // `$route`, filled at render time. Measured 2026-08-29: a first version of this list
  // passed unknown keys through blindly and would have sent `route` from every site
  // that declared one.
  'route',
  // ⛔ RETIRED 2026-10-06 — the build refuses it (`refuseQueryDeclaration`), so it is never sent.
  // ⚠️ This said it was "translated to the canonical `where` upstream"; nothing translated it.
  'filter',
  // ⛔ RETIRED 2026-09-27 — the build refuses it (`refuseQueryDeclaration`), so it is never sent.
  'deferred',
])

/** An external query's source, as it rides in the `queries` Section's `source`. */
function externalSource(d) {
  const source = { url: d.url }
  setIf(source, 'method', d.method)
  setIf(source, 'body', d.body)
  setIf(source, 'transform', d.transform)
  setIf(source, 'record', d.record)
  return source
}

function queriesNested(declarations, uuids = null, scope = null, keyTyped = null, queryFields = null) {
  const out = []
  for (const [name, d] of Object.entries(declarations)) {
    refuseUnder(d.where, `queries.${name}`)
    refuseOutsideLanguage(d.where, `queries.${name}`)
    const data = {}
    // ⭐ AN EXTERNAL QUERY'S SOURCE, WHOLE — `url`, `method`, `body`, `transform` and
    // `record` — so a host can put it on the payload's `config.queries[<name>]`, where
    // the runtime fetches it from (never the records service).
    const source = d.path ? { path: d.path } : d.url !== undefined ? externalSource(d) : d.source
    setIf(data, 'source', source)
    // ⛔ QUALIFIED, WITH THE SAME RULE AND THE SAME SCOPE AS THE RECORDS' `$schema`
    // (`records.js::buildRecordEntities`) — the site's foundation's. A consumer
    // answers a query by matching this name against the Models its records were
    // stored under, so a verbatim `@/member` beside records stored as `@acme/member`
    // names nothing: the query resolves no Model and the page that binds it renders
    // empty. The pull puts the author's `@/` back (`records-project.js::declarationsToQueriesYml`).
    // A query whose name-defaulted schema stands for the type of the data key of its name
    // names that type — the data schema its records are sent as (`data-key-types.js`).
    const typed = (!d.schemaExplicit && keyTyped?.get(d.schema)) || null
    const schema = typed || d.schema
    // ⭐ EVERY RECORD QUERY NAMES ITS MODEL. One whose schema resolves to nothing never reaches a
    // backend: the records lane refuses it (`records.js::noDataSchema`), since every record has a
    // data schema [Diego, 2026-11-11]. ⛔ Until then such a query was "schema-less" and went up
    // naming no `schema` here, while a publish uploaded its compiled files.
    setIf(data, 'schema', qualifyRef(schema, scope))
    // ⭐ …AND SAYS SO, so a pull can tell the author's form (`team:`, no schema) from an explicit
    // one — sent only where the deployment's `queries` Section declares the key (`GET /dev/config`
    // → `siteContent.queryFields`), since one that does not refuses a push carrying it.
    if (typed && Array.isArray(queryFields) && queryFields.includes('typed_by_data_key')) data.typed_by_data_key = true
    setIf(data, 'sort', d.sort)
    setIf(data, 'where', d.where)
    setIf(data, 'limit', d.limit)
    setIf(data, 'excerpt', d.excerpt)
    setIf(data, 'queryable', d.queryable)
    // ⛔ EMIT WHAT WE DO NOT MODEL. The decl's field set is the BACKEND's Model
    // (this document mirrors `@uniweb/site-content` — see the lane header), and
    // their reconcile replaces `data` WHOLESALE with no field-grain merge. So an
    // allowlist here does not merely fail to send an unmodelled field: it DESTROYS
    // whatever was stored under it, silently, on every push.
    //
    // ⚠️ Measured 2026-08-29: the Model declares ELEVEN decl fields and this emitter
    // knew ten. The eleventh is `label`, which framework has no authoring concept
    // for — `label` in framework is a `folders:` BRANCH field (`{segment, label,
    // entries}`), not a property of a collection.
    //
    // ⭐ `label` is the instance, not the defect. Any field the Model gains that we
    // have not taught this function repeats it, and nothing reports the loss. Hence
    // a DENY-list: framework can enumerate its own vocabulary truthfully and cannot
    // enumerate the Model's, so the safe inversion is "withhold what is ours".
    //
    // ⚖️ We do NOT warn on an unrecognized key. Framework cannot tell a valid Model
    // field from a typo — only the server can, and it validates every write against
    // the declared schema. Its rejection is the honest signal; a guess from here
    // would cry wolf on every legitimate new field. Same rule and same reasoning as
    // `site/fetch-shapes.js`: drop only what is DERIVABLE, never what is merely
    // unrecognized.
    for (const [key, value] of Object.entries(d)) {
      if (value === undefined) continue
      if (DECL_EMITTED_ABOVE.has(key) || DECL_NOT_ON_WIRE.has(key)) continue
      data[key] = value
    }
    const rec = withIdentity(name, { name, ...data })
    const uuid = uuids?.[name]
    if (typeof uuid === 'string' && uuid) rec.$uuid = uuid
    out.push(rec)
  }
  return out
}

// ── `services` + `secrets` — what a site asks of its host ─────────────────────────
//
// ⭐ THE `services` SECTION IS THE OWNER'S REQUEST, AUTHORED IN `site.yml::services` — a
// map from service name to `true`, `false` or the service's settings. A push STATES:
// every service the
// file lists, as it says it, and OFF for every service this copy holds that the file no
// longer lists (`statedServices`). The services it holds are named in that backend's
// entry in `sync.json`, `{ name: $uuid }`, written by pull and by a push that succeeded;
// one it never saw is not sent, and the site keeps it. The backend decides per service
// from the versions the push sends [Diego, 2026-10-07].
// ⛔ *Until then the Section went as a FULL LIST — the site's rows, read just before the
// push, with the file's changed asks applied — because the backend replaced the Section
// with what it was sent; and from 2026-09-20 to 2026-10-06 the rows lived only in
// `sync.json`, which left a CLI user nowhere to ask.*
//
// `secrets` stays in `sync.json`: an inventory of names a pull writes, whose values are
// set in the app — `#ref` marks one as set.
//
// ⚖️ WHAT THESE ARE NOT. A site's OWN service declarations — `search:`, `submit:`,
// `assistant:`, `tracking:` — ride the `settings` Section and are untouched here.
// Those are authored addresses and land at the SITE tier, `config.<name>`, which
// `@uniweb/core`'s `resolveService` reads for any service the host does not offer.
// A row here is read by the service's owner and reaches neither tier, so an address
// filed here would reach no page.
//
// The Section is emitted only when there is something to state: a file that lists no
// service, on a copy that holds none, sends no `services`.

/**
 * A backend's provisioned `services` / `secrets` (its `sync.json` entry) → Section
 * records, or undefined when the key is absent.
 *
 * ⭐ PASSTHROUGH, NOT AN ALLOWLIST — the same rule and the same reason as
 * `queriesNested` above. The field set belongs to the backend's Model, a service's
 * `config` is opaque and per-service, and reconcile replaces `data` wholesale — so
 * enumerating keys here would not merely fail to send a field we do not know, it
 * would DESTROY whatever is stored under it on every push. Framework can enumerate
 * its own vocabulary and cannot enumerate theirs; withhold ours, forward the rest.
 *
 * @param {*} declared - the raw `services` / `secrets` value from that backend's
 *        `sync.json` entry
 * @param {(entry: object) => string|null} identify - the record's stable `$id`
 * @param {string} label - the key name, for the one warning below
 * @returns {object[]|undefined}
 */
function serviceRecords(declared, identify, label) {
  if (declared === undefined || declared === null) return undefined
  if (!Array.isArray(declared)) {
    console.warn(
      `uwx/site: \`${label}:\` must be a list of entries — ignoring a ${typeof declared}.`
    )
    return undefined
  }
  const out = []
  for (const entry of declared) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const id = identify(entry)
    // ⚠️ `name` is OUR OWN declared-required field, so a warning here is honest —
    // unlike an unrecognized key, which only the server can judge. And the loss is
    // otherwise invisible: on a replaced Section a dropped entry reads as a
    // deliberate removal of its config row.
    if (!id) {
      console.warn(
        `uwx/site: \`${label}:\` has an entry with no \`name\` — skipping it. On a replaced ` +
          'section a dropped entry reads as a deliberate removal of its config.'
      )
      continue
    }
    const data = {}
    for (const [key, value] of Object.entries(entry)) {
      if (value === undefined) continue
      data[key] = value
    }
    out.push(withIdentity(id, data))
  }
  return out
}

/** One service per `name` — the same keyspace `config.services` uses at runtime. */
function servicesNested(rows) {
  return serviceRecords(
    rows,
    (e) => (typeof e.name === 'string' && e.name ? e.name : null),
    'services'
  )
}

/**
 * The `services` Section for this push — the file's services, and the held ones it no
 * longer lists stated off (`statedServices`) — or undefined when there is nothing to state.
 *
 * ⭐ `blueprint.yml` rides the `backend` row, as its `config.blueprint` (`./blueprint.js`),
 * whether the row is on or off. A blueprint beside a `site.yml` that names no `backend` was
 * refused before this (`refuseUnreadableBlueprint`).
 *
 * @param {object} siteYml
 * @param {object|null} provisioned - the backend's entry in `sync.json`; its `services`
 *   is `{ <name>: <$uuid> }`, the services this copy holds
 * @param {object} [blueprint] - the blueprint as it goes on the wire, types in full
 * @returns {object[]|undefined}
 */
function requestedServices(siteYml, provisioned, blueprint) {
  const held = provisioned?.services
  const asks = readServicesRequest(siteYml.services)
  const rows = statedServices(
    blueprint
      ? (asks || []).map((ask) => (ask.name === 'backend' ? { ...ask, config: { ...ask.config, blueprint } } : ask))
      : asks,
    held && typeof held === 'object' && !Array.isArray(held) ? held : {}
  )
  // `$uuid` rides beside the payload-local `$id`, as on a query's row.
  return rows.length ? servicesNested(rows) : undefined
}

/**
 * One secret per `(service, name)` — the pair the backend merges on. A site-level
 * secret belongs to no service, so `service` is optional and the handle degrades to
 * the bare name.
 *
 * ⛔ `value` IS FORWARDED VERBATIM, INCLUDING A LITERAL. A pulled secret carries the
 * marker `#ref` meaning "a secret is set", never the value, and pushing the marker
 * back means "leave it alone" — so the ordinary round trip sends nothing sensitive.
 * A literal typed into the file is refused by the server, which is where that
 * judgement belongs; framework does not strip it, because silently dropping a value
 * an author typed would leave them believing a secret was set.
 */
function secretsNested(provisioned) {
  return serviceRecords(
    provisioned?.secrets,
    (e) => {
      if (typeof e.name !== 'string' || !e.name) return null
      return typeof e.service === 'string' && e.service
        ? `${e.service}:${e.name}`
        : e.name
    },
    '$secrets'
  )
}

// ── `settings` — the site's authored configuration ────────────────────────────
//
// ⭐ THE LINE IS IDENTITY vs CONFIGURATION. `info` answers *"which site is this?"* —
// the name/label record a card or a select dropdown renders, and the set a listing
// can filter on. `settings` answers *"what does this site render with?"*.
//
// A `single` Section: one record, each block verbatim under its own key. Verbatim is
// the point — the authored shape is a nested map and it comes back as one, so
// nothing has to be flattened on push or rebuilt on pull.
//
// ⚠️ AUTHORS NEVER SEE THIS NAME. It is a wire and Model name; `site-project.js`
// writes each key back to its authored home (`site.yml`, `theme.yml`, `head.html`).
// So it is named flatly for what it holds, like `pages` / `queries` / `records`.
//
// ⛔ NEVER EMIT `{}`. On a `single` Section the value must be an object, so `{}` is
// ONE RECORD WITH NO FIELDS, not zero records — there is no `[]` analogue. With
// nineteen fields on it, `{}` means *clear all nineteen*. Emit only what the file
// declares; if an explicit clear is ever wanted, ask backend for a real form rather
// than inferring one from an empty object.
//
// ⛔ AND EVERY KEY HERE MUST ROUND-TRIP — an authored value that reaches the server
// and cannot come back is data loss with a delay on it (uwx-format.md § THE
// ROUND-TRIP LAW). `site-project.js::SETTINGS_TO_SITE_YML` plus its explicit
// branches is the other half, and `producer-list-drift.test.js` fails if a key
// emitted here has neither.
function settingsNested(siteYml, { headHtml, themeYml, sourceLocale, translations, languages = null, settingsFields = null } = {}) {
  const settings = {}

  // Site-wide values an author declares once and references from page content as
  // ordinary Loom variables (`{vendor.email}`). The Section's first field.
  setIf(settings, 'placeholders', siteYml.placeholders)

  // Verbatim authored blocks. ⭐ `theme` is `theme.yml` VERBATIM — the built theme
  // is computed (defaults filled, palettes generated), so comparing the two shows a
  // difference every time and a propagation check has to say which artifact it holds.
  if (themeYml && Object.keys(themeYml).length > 0) settings.theme = themeYml
  setIf(settings, 'head_html', headHtml)
  setIf(settings, 'fetcher', siteYml.fetcher)
  setIf(settings, 'build', siteYml.build)
  // ⛔ Not `paths`: where a project keeps its files is the project's, and a pull reads it from the
  // project's own `site.yml`. Sent until 2026-11-04, it reached a clone, which wrote its pages where
  // another copy kept them — outside itself, pruning what was there.
  setIf(settings, 'base', siteYml.base)

  // Locale configuration.
  //
  // ⚠️ THESE MOVED, WERE REVERTED, AND MOVED AGAIN IN ONE DAY — the history is here
  // so nobody re-litigates it from half of it. Backend refused the move on a measured
  // constraint: three call sites read these off `entity.brief`, and their
  // default-locale accessor falls back to `"en"` without erroring, so moving them
  // would have resolved every site to English silently. Framework reverted.
  //
  // ⭐ The constraint had already been LIFTED when the refusal was written. Backend
  // had reworked those readers to take the stored Item through a name-keyed accessor
  // rather than the brief, then made the move (generation 15) — and did not withdraw
  // the refusal. So framework reverted against a rule its author had personally
  // retired an hour earlier. **The fixture was current; the message was stale.**
  //
  // ⇒ `settings` is where they live. `publish_languages` rides VERBATIM, dangling
  // codes included: sync carries the full working set and only *publish* filters,
  // which preserves a locale's publish intent across a remove + re-add in `languages:`.
  // ⭐ A site that declares no `languages:` has the languages its translation files make — the build's
  // rule (`i18n/locales.js`) — and sends that list (`languages`, below): a host may serve a site in
  // the languages it declares and no others, and the site's
  // localized URLs with them. The pull does not write it back where the files already say it
  // (`siteContentDocumentToProject`). ⛔ Until 2026-09-26 only a declared list was sent, so the
  // `international` template, which declares none, sent no language but its source.
  setIf(settings, 'languages', namedLanguages(siteYml.languages) ?? languages ?? undefined)
  setIf(settings, 'default_language', siteYml.defaultLanguage)
  setIf(settings, 'publish_languages', namedLanguages(siteYml.publishLanguages))

  // SEO. ⛔ `seo` is SIX crawler/sitemap directives and one card field — `image`,
  // `ogTitle`, `ogDescription`, `noindex`, `canonical`, `changefreq`, `priority`
  // (`core/src/seo.js`). Two of those are literally sitemap.xml columns. It only
  // ever passed the card test because `image` was inside it; the card's picture is
  // `info.preview` now.
  // The site's Open Graph title and description per language, where the deployment's `settings`
  // takes them (`uwx/open-graph.js`), in the site's context (`SITE_META_CONTEXT`).
  // (Each read inline from `siteYml.seo`, so the emit surface names its source.)
  // Plain-text slots, each translation as text (`plainTextTargets`).
  setIf(settings, 'og_title', plainTextTargets(openGraphValue(siteYml.seo, 'og_title', settingsFields, sourceLocale, translations, SITE_META_CONTEXT), sourceLocale))
  setIf(settings, 'og_description', plainTextTargets(openGraphValue(siteYml.seo, 'og_description', settingsFields, sourceLocale, translations, SITE_META_CONTEXT), sourceLocale))
  setIf(settings, 'seo', seoBesideOpenGraph(siteYml.seo, settingsFields))
  // ⭐ `keywords` IS seo by function — it renders into `<meta name="keywords">`
  // (`runtime/src/ssr-renderer.js`). It is top-level in site.yml for authoring
  // convenience, not because it is a different kind of thing. Localized, so it
  // carries the translation collector with it.
  setIf(settings, 'keywords', plainTextTargets(localizeScalarList(siteYml.keywords, sourceLocale, translations), sourceLocale))

  // ⭐ The touch icon — `site.yml::touchIcon`, the PNG iOS puts on a home screen — where the
  // deployment's `settings` takes it (`touchIconValue`). A site path is media to the upload walk
  // (`sync-package.js::walkEntityAssets`), so it goes up with the site's other files and is sent
  // as its serve URL, which a pull puts back as the path (`asset-map.js::restoreAssetRefs`).
  setIf(settings, 'touch_icon', touchIconValue(siteYml.touchIcon, settingsFields))

  // ⛔ NO SERVICE IS HERE. A service's address and options ride its row in the
  // `services` Section, whole (`requestedServices`) [Diego, 2026-10-06: "If it's on and
  // has configuration, it can all be in the same place"]. *Until that evening
  // `settings.search` / `.submit` / `.assistant` / `.tracking` carried them beside the
  // row, and until that morning they were top-level `site.yml` keys.*

  // Projections opt-out + route exclusions. Carried because the app is a second
  // PUBLISHER of projections and derives them from stored content: without this it
  // cannot see `agents: false` or `agents.exclude`, so an author's opt-out is
  // silently reversed and an excluded branch becomes both discoverable AND
  // summarized.
  setIf(settings, 'agents', siteYml.agents)

  // ⭐ The site-level fetch, DESUGARED and under its real name. `query:` is the
  // authoring shorthand for `fetch:` and every other tier already calls the wire
  // field `fetch`; the site tier's wire field was `data` until 2026-09-09.
  // `query:` / `fetch:` checked as the build checks them, and `under` refused;
  // the `query:` shorthand carries no `where`. ⚠️ The desugaring stays inline in
  // `setIf`: `gen-emit-surface.mjs` reads the published key's sources off it.
  checkDeclaration(siteYml, 'site.yml')
  for (const one of [siteYml.fetch].flat()) refuseBinding(one, 'site.yml fetch', { level: 'site' })
  warnDuplicateBindings([siteYml.fetch ?? fetchFromQueryShorthand(siteYml.query)].flat(), 'site.yml')
  setIf(settings, 'fetch', siteYml.fetch ?? fetchFromQueryShorthand(siteYml.query))

  // ⭐ The SITE TIER of framework's own `{name, hide, params}` layout object, which
  // the page and folder tiers have always had. `hide` is a non-destructive per-area
  // disable the runtime honours (`core/src/page.js`). Framework read only `.name`
  // at this tier and emitted nothing at all until 2026-09-09; the app had been
  // editing the field on the server with framework unable to see or carry it.
  setIf(settings, 'layout', siteYml.layout)

  return Object.keys(settings).length > 0 ? settings : undefined
}

/**
 * `site.yml::touchIcon` as a push sends it: only to a deployment whose `settings` declares
 * `touch_icon`, since one that does not refuses a push carrying it (`deploymentFields`). Such a
 * site is told; with no list in hand, nothing optional is sent.
 */
function touchIconValue(named, settingsFields) {
  if (typeof named !== 'string' || !named.trim() || !Array.isArray(settingsFields)) return undefined
  if (settingsFields.includes('touch_icon')) return named
  console.warn(
    "uwx/site: `touchIcon:` is not sent — this backend's site settings take no touch icon, so " +
      'the pages it serves link none.'
  )
  return undefined
}

/**
 * Map a file site project to the nested `@uniweb/site-content` `$`-document
 * (see the lane header above). PURE — reads the project, never mints, never writes.
 * The entity `$uuid` is `opts.backend`'s, from `sync.json` (recorded after the first
 * sync to it); nested items carry `$id` only.
 *
 * @param {string} siteRoot - directory containing site.yml
 * @param {object} [opts]
 * @param {string} [opts.backend] - whose `$uuid` to put on the wire (sync.json)
 * @param {string} [opts.entityUuid] - override the entity `$uuid` (tests); default
 *        is `opts.backend`'s site uuid in `sync.json` (absent on a first sync to it,
 *        or with no backend — a `$id`-only document).
 * @param {string} [opts.sourceLocale] - localized-field wrap locale. Defaults to
 *        the site's effective default locale (`defaultLanguage || languages[0] ||
 *        'en'` — the shared `resolveDefaultLocale` rule), NOT a bare 'en'.
 * @param {string|null} [opts.scope] - the scope a query's foundation-relative `schema`
 *        resolves into (`@/x` → `@scope/x`): the site's foundation's. Defaults to
 *        `siteSelfScope`; pass the scope the records are emitted with. With none
 *        known, `@/x` ships as written.
 * @param {object} [opts.media] - a push's sink for the sections' co-located media
 *        (`located-media.js::locatedMediaSink`): each file to upload, and — where its upload
 *        map names the file — the reference replaced by the file's key. Absent, nothing is located.
 * @returns {Promise<object>} the section-keyed `$`-document:
 *        `{ $uuid?, $id, $schema, info, settings?, pages, layout_sections, extensions,
 *        queries, services?, secrets? }`
 */
export async function siteProjectToDocument(siteRoot, opts = {}) {
  refuseOrgOption(opts, 'uwx/site')
  const siteYml = await readYamlFile(join(siteRoot, 'site.yml'))
  refuseRetiredServiceKeys(siteYml)
  refuseUnreadableAddress(siteYml)
  refuseUnreadableServices(siteYml)
  // How a backend started from this site begins — its own file, checked before anything is read.
  const blueprint = readBlueprint(siteRoot)
  refuseUnreadableBlueprint(blueprint, { siteYml })
  const sourceLocale = opts.sourceLocale || resolveDefaultLocale(siteYml)
  if (!siteYml.name) {
    throw new Error('uwx/site: site.yml::name is required')
  }
  if (!siteYml.foundation || typeof siteYml.foundation !== 'string') {
    throw new Error(
      'uwx/site: site.yml::foundation (a reference string) is required — ' +
        'it maps to the required @uniweb/site-content info.foundation'
    )
  }
  // Language-config contract: warnings surface (dangling publish codes,
  // legacy entry shapes); errors — nothing publishable / default not
  // publishable — hard-error at push, same as the static build does at
  // build/deploy (uwx-format.md → "Per-locale publish readiness").
  const langValidation = validateLanguageConfig(siteYml)
  for (const { message } of langValidation.warnings) {
    console.warn(`uwx/site: ${message}`)
  }
  if (langValidation.errors.length > 0) {
    throw new Error(
      'uwx/site: invalid language configuration:\n' +
        langValidation.errors.map((e) => `  - ${e.message}`).join('\n')
    )
  }

  const themeYml = await readYamlFile(join(siteRoot, 'theme.yml'))
  let headHtml
  try {
    headHtml = await readFile(join(siteRoot, 'head.html'), 'utf8')
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }

  // Target-locale translations (locales/{locale}.json) for wrapping localized
  // scalars back into per-locale form. Source-locale-only when no target locales /
  // no locale files exist (single-locale sites are unaffected).
  // ⭐ The site's locales by the build's own rule (`i18n/locales.js`): an explicit
  // `languages:` list, else every translation file. ⛔ Until 2026-09-25 only an explicit list
  // counted, so a site with none — the `international` template — pushed no translations.
  const targetLocales = resolveLocaleList(siteYml.languages, localesDir(siteRoot)).filter(
    (l) => l !== sourceLocale
  )
  const translations = targetLocales.length > 0 ? loadLocaleTranslations(siteRoot, targetLocales) : null

  const info = {}
  // `name` is an identity LABEL (the author's own handle for the site, like a
  // filename) — single-language by nature, and it must ALWAYS render: under locale
  // projection a localized field with no entry for the requested locale is dropped,
  // so a `{en:…}`-only name would vanish. It therefore ships as a plain string, never
  // a localized `{lang:value}` map. Genuine content fields (`description` below, page
  // title/slug/label/keywords, the body) stay localized. (uwx-format.md → identity-label names.)
  info.name = siteYml.name
  setIf(info, 'description', plainTextTargets(localizeScalar(siteYml.description, sourceLocale, translations), sourceLocale))
  // Publish intent (site.yml `publishLanguages:`) rides VERBATIM — dangling
  // codes included. Sync carries the full working set; only *publish* filters
  // (backend projection / static-build filter). The verbatim carry is what
  // preserves a locale's publish intent across a remove + re-add in
  // `languages:` (uwx-format.md → "Per-locale publish readiness").
  // `foundation` (required) — the verbatim `site.yml::foundation` string
  // (registry ref / URL / local path), the round-trip source of truth.
  info.foundation = siteYml.foundation
  // favicon — a verbatim URL/path string. ⚠️ This comment claimed "the kit
  // resolves it, like other media refs" until 2026-08-17; measured, `favicon`
  // appears nowhere in `kit/src` or `runtime/src`. The real consumer is
  // `build/src/site/plugin.js`, which injects a `<link>` into `index.html` at
  // BUILD time — from `config.favicon` verbatim, else by auto-detecting
  // `public/favicon.{svg,ico,png}`. So it is a build-time injection, not a
  // runtime resolve, and anything giving the favicon a resolvable asset
  // reference has to act there rather than in the runtime.
  //
  // `assets` is a build-DERIVED upload manifest, not authored config, so it
  // is never produced from / projected to the site files.
  //
  // ⛔ AND `info.assets` IS GONE — deleted from the Model 2026-09-09 with `app`,
  // `data_bundle` and `foundation_schema`. Framework never stamped it; the only
  // deploy-derived `info` field framework sends is `foundation`, via `injectInfo`
  // in `publish`.
  //
  // ⚠️ The note stays because the COMMITTED local map from an author's asset path
  // to the backend's content-addressed id — each backend's `assets` in `sync.json`,
  // `assets.json` until 2026-09-20 — is a different thing with a similar name, and
  // it is very much alive.
  setIf(info, 'favicon', siteYml.favicon)
  // Site-level SEO/social metadata — the same shape as page.yml's `seo:` + the
  // top-level `keywords`, hoisted to the site root so the homepage social card
  // and default keywords exist for any share/SSR/crawler. `seo` rides verbatim
  // as authored config (round-trips like favicon); `keywords` is a localized
  // list (like page keywords).
  // `agents` — the projections opt-out + route exclusions. Carried because the
  // app is a second PUBLISHER of projections and derives them from stored
  // content: without this block it cannot see `agents: false` or
  // `agents.exclude`, so an author's opt-out is silently reversed and an
  // excluded branch becomes both discoverable AND summarized by the index.
  // (The CLI lane reads site.yml directly and honors it either way.)
  //
  // The services — `site.yml::services` — ride the `services` Section: one row per
  // entry, the whole entry in its `config` (`requestedServices`). ⚠️ An entry must
  // reach this lane whole because the bundle lane spreads it into the payload, and a
  // block that works on a static host and vanishes on the synced lane is the worst
  // shape a config bug can take — `intelligence.yml`, a separate file the assistant's
  // persona once lived in, reached only the bundle lane, so a persona never reached a
  // hosted site. ⛔ A credential is dropped (`readServicesRequest`) — but only as a
  // KEYED FIELD: one embedded in an endpoint URL (`https://collector/e?key=…`) is
  // invisible there and is disclosed. The host's secret store is the only right home.
  //
  // ⛔ `backend`'S ADDRESS IS THE HOST'S TO SUPPLY — `config.services.backend`, read by
  // `@uniweb/sdk` (`engineBase`). Asking for it is `services: { backend: true }`, or a
  // map of the host's settings; an address of the site's own asks the host to leave its
  // own off, and `readServicesRequest` says so, because `/_api` — where a local mock
  // used to answer — reads that way. In `uniweb dev`, `$devBackend` names the engine the
  // dev server forwards it to (`dev/api-mount.js`). *(The service was `api` until 2026-10-07; that name is
  // refused — `RENAMED_SERVICES`.)*
  // ⛔ THE CONFIGURATION KEYS ARE NOT HERE — they ride the `settings` Section
  // (`settingsNested` above). `info` is the BRIEF: what a card or a select dropdown
  // renders, plus what a listing can filter on. Eighteen keys moved off it on
  // 2026-09-09 because a brief was never meant to carry configuration.
  //
  // ⛔ AND THIS ALLOWLIST IS A KNOWN LIABILITY, not a design to copy. `info` is built
  // from a fixed list of keys framework knows, so any AUTHORED field on the Model that
  // framework does not model is dropped on pull and — on a Section that replaces
  // wholesale — destroyed on push, silently. That is what `queriesNested` uses a
  // DENY-list to avoid ("EMIT WHAT WE DO NOT MODEL"), and it is illegal under the
  // round-trip law (uwx-format.md). `info.layout` was the live instance and has now
  // moved to `settings`; the general defect is open.
  //
  // ⛔ `app` IS RETIRED — do not reintroduce it, in either direction. It carried an
  // opaque uuid naming a separate entity a host bound to the site; that entity is
  // gone, a site's services belong to the site itself, and NOTHING replaces the key.
  //
  // ⚠️ Removing the emit is the FIRST of two steps and the order is forced: a host
  // refuses a key it does not declare, so the producer stops sending before the
  // declaration is dropped. The reverse order fails every push in between.
  //
  // ✅ Unobservable, because nothing ever originated the key — no template writes
  // `site.yml::app`. The line round-tripped a value that was never set.
  // (uwx-format.md → info.app.)
  // `template: true` designates this site as a clonable SITE-TEMPLATE: on push the
  // backend applies a clonability designation to this site-content entity (it is
  // NOT a registry artifact). Verbatim; absent → a normal (non-template) site.
  setIf(info, 'template', siteYml.template)
  // ⭐ `template_name` — a template's card name of its own ("Law Firm"), so the site keeps its
  // business's name (`name`, "Harlow & Pine") in its pages' titles, its `llms.txt` and a site made
  // from it, while the gallery's card says what kind of site it is: the card's title reads it, else
  // `name` [backend, 2026-11-23]. One plain string, like `name`, sent only when written [Diego,
  // 2026-11-23: "we can use a separate name. that's fine"].
  if (siteYml.templateName !== undefined && (typeof siteYml.templateName !== 'string' || !siteYml.templateName.trim())) {
    throw new Error(
      "site.yml: 'templateName' is the name a template's card shows in the app's gallery — one plain string, " +
        "such as 'Law Firm'. The site's own name stays in 'name'."
    )
  }
  setIf(info, 'template_name', siteYml.templateName?.trim())
  // ⭐ `tags` — the filter facet for a list of site cards, chiefly the template
  // picker. An array of NON-LOCALIZED tokens (`[academic, portfolio]`); the site
  // never renders them and carries no labels for them, because the chip a user
  // reads belongs to the picker and is translated app-side from a vocabulary it
  // knows. Two filterings were being discussed as one: the picker filters in JS
  // over an already-fetched list and never asks the database, while a DB-filterable
  // facet is separately useful — only the second needs a predicable brief field.
  setIf(info, 'tags', siteYml.tags)
  // ⭐ `preview` — the site card's image, as an AUTHOR set it, typically a template site's
  // own picture: a URL, or a site-root path to an image in the project, which push uploads
  // like any content image and sends as its serve URL, and which pull puts back as the path
  // the author wrote (`restoreAssetRefs` recognizes the URL by the fingerprint recorded for it
  // in `sync.json`'s asset map).
  //
  // ⛔ Nothing else is sent (`isAuthoredPreview`). A card image the app generates is kept
  // apart from the site's content, so the token an older pull wrote here for one is no
  // author's value, and a pull removes it (`site-project.js`). Until 2026-10-29 the token
  // was carried verbatim: it was the only way to keep it, since `info` is replaced whole.
  setIf(info, 'preview', isAuthoredPreview(siteYml.preview) ? siteYml.preview : undefined)
  // ⛔ `url` IS RETIRED (2026-09-17) — do not reintroduce it, in either direction.
  // It carried where the site went live, read from `site.yml::$url` (which pull
  // wrote), so a site card could link to it. That is a fact about a DEPLOY, not
  // about the site: `publish` prints it and records it in `deploy.yml`, and a
  // derived value must not round-trip (the round-trip law, uwx-format.md). The host
  // no longer declares the field and refuses a push that carries it. A `$url` line
  // left in an old site.yml is inert — nothing reads it, so nothing sends it.
  // (uwx-format.md → info.url.)

  // `siteIndex` — the homepage — joins below, once the pages directory's own config is read.
  // …and the keys this deployment's page takes (`siteContent.pageFields`), for its Open Graph texts.
  // …and the pages owning the path below them it could not send there (`buildPageData`), said once below.
  const ctx = { siteRoot, sourceLocale, translations, pageFields: opts.pageFields, media: opts.media || null, subroutesUntaken: [] }
  // The same two directories the pull writes back to — see `siteContentDirs`.
  const { pagesDir: pagesPath, layoutDir } = siteContentDirs(siteRoot, siteYml)
  // The tree a push keys the site's media by (`located-media.js::siteTree`) — its mounts join it below.
  if (ctx.media) ctx.media.tree = siteTree(siteRoot, { pagesDir: pagesPath, layoutDir })
  let pages = []
  if (existsSync(pagesPath)) {
    // ⭐ SUB-MOUNTS, AS THE BUILD READS THEM — `paths: { pages/<segment>: <dir> }`, through its own
    // `resolveMounts`, and STRICT as a production build is: a mount with nothing in it (a git
    // submodule never fetched) stops the push. A push replaces the site's whole page tree, so a
    // mount read as empty would remove every page it holds from a published site.
    const mounts = resolveMounts(siteYml.paths, siteRoot, pagesPath, { strict: true })
    if (ctx.media) ctx.media.tree = siteTree(siteRoot, { pagesDir: pagesPath, layoutDir, mounts })
    // The root has a mode too, read as the build reads it (`rootContentMode`): `pages/folder.yml`
    // puts the whole site in folder mode, its `.md` files pages and every folder with no config of
    // its own in folder mode too.
    const { mode: rootMode, config: rootConfig } = await readFolderConfig(pagesPath, 'sections')
    // The top level's order and homepage, decided by the build's own function: the
    // site's `pages:` / `index:` over the pages directory's own. ⛔ The homepage read
    // `index:` alone until 2026-09-19, so a site naming it by its first `pages:` entry
    // — as the build does — pushed no homepage at all.
    const top = rootOrderConfig({ pages: siteYml.pages, index: siteYml.index }, rootConfig)
    pages = await walkPagesNested({ ...ctx, siteIndex: top.homepage }, pagesPath, '', rootMode, { pages: top.pages }, true, mounts)
    localizeRouteSlugs(pages, siteYml, sourceLocale)
  }

  const layoutSections = await collectLayoutNested(layoutDir, siteRoot, opts.media || null)
  // Before anything reads a section's type — localizing a data block asks it for the block's model.
  const sectionType = await siteDefaultSectionType(siteRoot, siteYml)
  fillPageSectionTypes(pages, sectionType)
  fillSectionTypes(layoutSections, sectionType)

  // Links written as files, now that every file has its page: the build's rule (`site/file-links.js`),
  // so a site reads the same pushed as built.
  const pagesWithRoutes = []
  const withRoutes = (list, parentRoute) => {
    for (const page of list || []) {
      const route = buildRouteOf(page, parentRoute, sourceLocale)
      pagesWithRoutes.push({ route, sections: page.page_sections })
      withRoutes(page.$children, route)
    }
  }
  withRoutes(pages, '/')
  rewriteFileLinks(pagesWithRoutes, { siteRoot, warn: (message) => console.warn(`[push] ${message}`) })

  if (ctx.subroutesUntaken.length > 0) {
    const list = ctx.subroutesUntaken.join(', ')
    console.warn(
      `[push] ${list}: \`subroutes: true\` stays in your files and is not sent, since this backend doesn't take it yet. ` +
        'The published site answers the addresses below these pages as not found until it does; `uniweb dev` and a static build answer them now.',
    )
  }

  // Wrap each section's content into its per-locale form (source doc + target
  // structural maps from locales/{locale}.json, or a free-form body override from
  // locales/freeform/**). A non-invasive post-pass over the built tree.
  //
  // Runs for EVERY site, including single-locale ones: `content` declares
  // `localized: true`, so it ships as `{ [sourceLocale]: doc }` whatever the
  // language count. Guarding this on `targetLocales.length` is what used to send
  // a bare doc from single-locale sites — see localizeContentDoc for why one
  // field with two shapes is a store that cannot validate its own declaration.
  await localizeContentTree(pages, layoutSections, sourceLocale, targetLocales, translations, siteRoot, { exclude: siteYml.i18n?.exclude, media: ctx.media })

  // ⭐ A link to a page is stored by the page's id where it has one (`page-refs.js`), so it
  // survives a rename in an editor, and a pull writes it back as the path a file shows.
  const refPages = pageRefPages(pages, sourceLocale, buildRouteOf)
  warnOfDuplicatePageIds(refPages)
  const refIndex = pageRefIndex(refPages)
  mapPageRefs({ pages, layoutSections }, (ref) => storedPageRef(ref, refIndex))

  // Collection DECLARATIONS — the merged collections.yml + site.yml::collections
  // config (the records themselves are separate entities; this is just the config).
  const colConfig = await resolveQueriesConfig(siteRoot, { siteYml })

  // `$uuid?` then `$id` `$schema`, then sections in Model-declared order.
  const doc = {}
  // ⭐ From `sync.json`, keyed by the backend this document is being produced FOR.
  // It was `site.yml::$uuid` — one scalar with no way to say which backend minted it.
  // A producer with no backend emits no `$uuid`, which is exactly right: the wire
  // value is that backend's name for this site, and there is no such name yet.
  const entityUuid =
    opts.entityUuid ||
    (opts.backend ? readBackendState(siteRoot, opts.backend).site?.uuid : undefined)
  if (entityUuid) doc.$uuid = entityUuid
  doc.$id = SITE_ENTITY_KEY // one site-content entity per project (stable handle)
  doc.$schema = SITE_MODEL_NAME
  doc.info = info
  // Emitted only when the file declares something — see `settingsNested`.
  // The languages the site's translation files make, for a site that declares none (`settingsNested`).
  const languages = targetLocales.length > 0 ? [sourceLocale, ...targetLocales] : null
  const settings = settingsNested(siteYml, { headHtml, themeYml, sourceLocale, translations, languages, settingsFields: opts.settingsFields })
  if (settings) doc.settings = settings
  doc.pages = pages
  doc.layout_sections = layoutSections
  doc.extensions = extensionsNested(siteYml)
  // ⭐ THE SECTION IS `queries`. Backend renamed it on `@uniweb/site-content`
  // (2026-08-29) and explains it as named queries — content that is RESOLVED AT
  // RUNTIME rather than rendered, which is framework's own model of it
  // (`records-model.md` §1: a query is second-order site content).
  //
  // ⚠️ `queriesNested` keeps its name. §2's rule: rename what an author or a
  // consumer sees, leave the identifier alone.
  const scope = opts.scope !== undefined ? opts.scope : await siteSelfScope(siteRoot)
  doc.queries = queriesNested(
    colConfig.declarations,
    opts.queryUuids,
    scope,
    opts.keyTyped,
    opts.queryFields
  )
  // Emitted only when there is something to state — see the header above
  // `serviceRecords`. ⭐ What this copy holds is per backend — a service is bought on
  // the backend that sold it — and the request is one, in `site.yml`. Push, publish,
  // `status` and a pull's re-bank all build it alike, from the file and `sync.json`.
  const provisioned = opts.backend ? readBackendState(siteRoot, opts.backend) : null
  // ⭐ The blueprint's types named in full by the scope the records and the queries take.
  const services = requestedServices(siteYml, provisioned, blueprint ? blueprintForWire(blueprint, scope) : undefined)
  if (services) doc.services = services
  const secrets = secretsNested(provisioned)
  if (secrets) doc.secrets = secrets
  return doc
}

/**
 * Site project -> a one-entity `@uniweb/site-content` `.uwx` Buffer on the SYNC
 * lane (the nested `$`-document; Model resolved BY NAME). Parallel to
 * `emitSitePackage` (the flat register lane) — both remain until the backend
 * confirms which lane site-content sync ingests (bidirectional-sync §8/§9).
 *
 * @param {string} siteRoot
 * @param {object} [opts] - same as siteProjectToDocument, plus `exporter`,
 *        `exportedAt`.
 * @returns {Promise<Buffer>}
 */
export async function emitSiteSyncPackage(siteRoot, opts = {}) {
  const document = await siteProjectToDocument(siteRoot, opts)
  return emitEntitySyncPackage({
    entities: [
      {
        id: document.$id,
        model: document.$schema,
        file: 'entities/site-content.json',
        document,
      },
    ],
    modelsRequired: [{ name_at_export: SITE_MODEL_NAME }],
    exporter: opts.exporter,
    exportedAt: opts.exportedAt,
  })
}

// ===========================================================================
// Identity back-fill.
//
// The ENTITY `$uuid` (the backend's identity for the whole site-content entity) is
// recorded after the first sync to a backend, in that backend's section of
// `sync.json`, beside the org the site was created under. Per-item uuids round-trip
// too, through the same section's `items` map — see the IDENTITY note in the file
// header. ⚠️ Until 2026-09-21 this note put the entity `$uuid` in `site.yml`, where it
// lived until 2026-09-20, and said nested items have no per-item uuid round-trip,
// which the file header says is not so.
// ===========================================================================

/**
 * Record the minted site-content entity `$uuid` as `backend`'s site, in `sync.json`
 * (`backends.<origin>.site.uuid`). Until 2026-09-20 it was back-filled into
 * `site.yml` as a top-level `$uuid`.
 * @param {string} siteRoot
 * @param {string} backend - the origin of the backend that minted it
 * @param {string} uuid - the entity uuid the backend minted/echoed
 * @returns {boolean} true if sync.json changed
 */
export function writeSiteEntityUuid(siteRoot, backend, uuid) {
  return updateBackendState(siteRoot, backend, { site: { uuid } })
}

// ⛔ `writeSiteOrg` is GONE (2026-09-23). The workspace a project's requests name is two
// keys of `site` now — `org` (a handle, bare) and `unit` (the uuid of a workspace with no
// handle), at most one set — and every site request names it, so it is no longer a note
// written once at the create. A writer of one key would leave the other stale; write
// both through `updateBackendState`. Why it lives here rather than in `deploy.yml`: a
// site has one workspace per backend, fixed by the create, while `deploy.yml` is per
// target and records the act of shipping, which `push` never does.

// ⛔ `writeSiteBackend` and `site.yml::$backend` are GONE (2026-09-20). The scope is
// no longer a value recorded beside the uuid — it is the KEY the identity is stored
// under (`sync.json::backends.<origin>`), so there is nothing to record and nothing
// that can disagree with it.


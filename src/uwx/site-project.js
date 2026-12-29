// Site-content projection — write a site-content document back to a site's
// config + content files. The inverse of site.js (siteProjectToDocument).
//
// The site-content document is one entity with an `info` brief plus `pages`,
// `layout_sections`, `extensions`, and `collections` sections. This module
// inverts it onto the file surface:
//
//   - `info`        → site.yml / theme.yml / head.html        (siteInfoToConfig)
//   - `extensions`  → site.yml::extensions                    (siteInfoToConfig)
//   - `pages`       → pages/**                                (siteContentDocumentToProject)
//   - `layout_sections` → layout/**                           (siteContentDocumentToProject)
//   - `collections` → collections.yml                         (collections-project)
//
// Authored files stay clean: section files are `<stableId>.md`; section order +
// nesting live in `page.yml::sections:` (the nested-array form); NO backend uuid
// is written into `page.yml` or the `.md` files. The stableId is user-facing (URL
// hash targets) and must survive round trips, so it is the filename and the
// primary match key. The backend's per-item uuids are in `sync.json`, by the path
// the files had each item at (`items`).
//
// Reconcile (opt-in `prune`): write the incoming set, then DELETE files/dirs that
// no longer correspond to any incoming item (git-pull-like). Before anything is
// written, what the app moved is moved: a page's directory (`page-moves.js`), and a
// section's file (`moveSectionFile`), each known by its uuid. An item with none is
// matched by its name alone.
//
// Localized fields (`name`, `description`) are wired as `{ <locale>: value }`;
// we unwrap to the source locale for the file surface (other locales stay in
// the i18n pipeline). Absent `info` keys are left untouched on disk, except a
// `preview` that is no author's address (`siteInfoToConfig`).

import { foldOpenGraph } from './open-graph.js'
import { isAuthoredPreview } from './authored-preview.js'
import { join, relative, extname, basename, dirname, parse, sep } from 'node:path'
import { restoreAssetRefs, sameStoredFile, keepAuthoredRefs } from './asset-map.js'
import { mapPageRefs, pageRefIndex, pageRefPages, writtenPageRef } from './page-refs.js'
import { assetsWhereTheyAre, keepShownFiles, siteFileKeys, siteTree, writtenRefs } from './located-media.js'
import { readBackendState, setBackendMap, updateBackendState } from './sync-store.js'
import { servicesFromDocument, heldServices } from './services-request.js'
import { liftBlueprint, writePulledBlueprint } from './blueprint.js'
import { ownSchemaNames } from './self-scope.js'
import { foundationDataSchemas } from '../site/queries-config.js'
import { parseCatalogRef } from '../site/foundation-ref.js'
import { readFileSync, existsSync, unlinkSync, renameSync, rmSync, readdirSync, statSync, mkdirSync } from 'node:fs'
import { isMarkdownFile, isIgnoredFolder } from '../utils/content-files.js'
import { createHash } from 'node:crypto'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { writeSiteConfig, writeSitePaths, writeThemeFile, writeIfChanged, writeSectionFile, writeMergedYaml } from './project-writer.js'
import { mountEntriesOf } from '../site/mount-entries.js'
import { declarationsToQueriesYml } from './records-project.js'
import { buildRouteOf } from './site.js'
import { ATOMIC_PARENT, knownMode } from './route-mode.js'
import { fileLinkTargets } from '../site/file-links.js'
import { DEFAULT_SECTION_TYPE } from '@uniweb/core/section-type'
import { translationContext, pageMetaContext, SITE_META_CONTEXT, blockModels } from '../i18n/extract.js'
import { authorableDeclaration, DECLARATION_KEYS } from '../site/fetch-shapes.js'
import { createTranslationCollector, writeLocaleTranslations, writeFreeformTranslations, writeKept, unwrapLocalizedContent, isProseMirrorDoc } from './locale-sync.js'
import { unwritableNodes } from '@uniweb/content-writer'
import { buildFreeformPath, freeformPathsFor } from '../i18n/freeform.js'
import { unwrapLocalized, unwrapLocalizedList } from './backfill.js'
import { LOCALIZED_FIELD_ASSUMPTION } from './localize.js'
import { documentLanguages, documentSourceLocale } from './source-locale.js'
import { siteContentDirs } from './site-dirs.js'
import { sitePageFiles, mdPageCannotHold, mdPageImpliedTitle, folderModeOf, pageDirName } from './page-files.js'
import { followPageMoves, pageUnits, routeOfUnit } from './page-moves.js'
import { ATOMIC_PAGE_KEYS, isAtomicPageKey } from '../site/page-settings.js'
import { isSectionKey } from '@uniweb/schemas/section'
import { layoutAreaRoute, readLayoutFolderSync, DEFAULT_LAYOUT } from '../site/layout-folder.js'
import { layoutNameKey } from '@uniweb/core/layout-name'
import { orderFolders, rootOrderConfig, parseNumericPrefix, parseWildcardArray, composeLocalizedRoute, stripAtPrefix, compareFilenames, folderModePageFiles, folderModeChildren, strictListNames, extractItemName } from '../site/content-collector.js'
import { normalizeHideIn } from '../site/nav-visibility.js'
import { parseFrontmatter } from '../utils/frontmatter.js'

// ⭐ A SECTION THE APP PUT ELSEWHERE TAKES ITS FILE: another page's, or another place in the layout, whose files
// are placed by how many sections an area has. Where the files keep it is what the sync state says of it
// (`ctx.sectionUnits`). One whose place is taken is written new, and its old file pruned; and a file this pull
// has written into is another section's by now.
function moveSectionFile(ctx, uuid, to) {
  const from = uuid ? sectionFileOf(ctx, uuid) : null
  if (!from || from === to || ctx.written.has(from) || existsSync(to)) return
  mkdirSync(dirname(to), { recursive: true })
  renameSync(from, to)
  ctx.report.renamed.push({ from, to })
}

// The file a section was in as this copy last synced it, where the files have it now, or null. An `.md` page's
// is the page's.
function sectionFileOf(ctx, uuid) {
  const unit = ctx?.sectionUnits?.get(uuid)
  if (!unit) return null
  if (unit.startsWith('layout/')) {
    const file = layoutUnitFile(ctx.layoutDir, unit.slice('layout/'.length))
    return existsSync(file) ? file : null
  }
  const place = ctx.files?.page(routeOfUnit(dirname(unit)))
  const name = basename(unit, '.md')
  return place?.kind === 'folder' ? existingSectionFile(place.dir, name, name, { child: true }) : null
}

// info field → site.yml key. The backend field names mirror the file keys, so
// most are identity; only `default_language` differs (the file key is camelCase
// `defaultLanguage`).
const INFO_TO_SITE_YML = {
  // ⛔ `foundation` is the one entry a caller may SUPPRESS (`keepAuthoredFoundation`),
  // and it is the same principle as restoring authored asset paths below: a round
  // trip must not mangle what the author wrote.
  //
  // The stored value is not always what they wrote. `publish` stamps the RELEASED,
  // version-pinned ref over it, because delivery is version-pinned end to end. Project
  // that straight back into a workspace project and `foundation: src` becomes
  // `@org/x@1.2.3` — which `detectFoundationType` REFUSES for a build (a build is
  // offline and does not guess where a foundation is served), so the project can no
  // longer `build`, `dev` or `export`. Measured 2026-08-19.
  //
  // ⚖️ It is NOT wrong everywhere, which is why this is a caller's decision and not a
  // deletion: a project from `uniweb clone` has no local foundation on disk, and there
  // the pinned ref is exactly what site.yml should say. Only the caller knows which
  // shape it is writing into — and it needs the build's own resolver to know, which is
  // why that check is not made here (it would drag the vite chain into `uwx/`).
  foundation: 'foundation',
  // Publish intent — verbatim both ways, dangling codes included (they carry
  // the preserved publish intent of a temporarily-undeclared language).
  favicon: 'favicon',
  // ⛔ `submit` / `assistant` / `tracking` are not `info` keys: they left it for the
  // `settings` Section on 2026-09-09, and on 2026-10-06 left that for each service's
  // row — a pull writes `site.yml::services` from the rows (`servicesFromDocument`).
  // Two behaviours measured while they were here still hold, now in
  // `keepCredentials`: a credential is stripped on push and a pull over an existing
  // file keeps the author's (a `clone` into a fresh directory has none to keep) — a
  // pull does not silently delete what the author typed, and the push already warned
  // them; and a host's endpoint never enters the record, so a pull cannot launder it
  // into authored config.
  // ⛔ The site's declaration is not verbatim — see the explicit `settings.fetch`
  // branch below: it projects to `site.yml::query` or `site.yml::fetch`.
  template: 'template',
  // ⭐ `template_name` — a template's card name of its own, one plain string, verbatim.
  template_name: 'templateName',
  // ⭐ `tags` — authored, non-localized tokens; the filter facet for a list of site
  // cards. Round-trips verbatim like any authored list.
  tags: 'tags',
  // ⭐ `preview` — the card image, verbatim: an author's URL, or the path an author
  // wrote for an image in the project, which `restoreAssetRefs` has already put back by
  // recognizing the serve URL the push recorded in `sync.json`'s asset map
  // (asset-map.js). A document that carries none removes the token an older pull wrote
  // here for a card image the app generated (`siteInfoToConfig`).
  preview: 'preview',
  // ⛔ `url` is RETIRED (2026-09-17) and must not come back: where a site went live
  // is a deploy fact, which `publish` records in `deploy.yml`, not site config. A
  // document that still carries `info.url` writes nothing — an unlisted key is
  // ignored — and a `$url` already on disk is left alone and never read.
}

// ── `settings` Section → site.yml ─────────────────────────────────────────────
//
// The `config` Section (see `site.js::configNested`) carries authored
// configuration that does not belong on `info`. Each key maps to a
// top-level `site.yml` key of the same name, verbatim, so the author's file
// round-trips unchanged.
//
// ⛔ THIS MAP IS THE HALF THAT GETS LEFT OUT. The push side tests green entirely
// on its own, so a missing entry here is invisible until someone pulls and finds
// their block gone from site.yml. Every key `configNested` emits needs a line.
//
// 📌 `theme` will belong here after the stage-2 move off `info` — it is projected
// to `theme.yml` (not site.yml) and so will need its own handling, not a row.
const SETTINGS_TO_SITE_YML = {
  placeholders: 'placeholders',
  // The locale keys — moved, reverted and moved again on 2026-09-09; see `site.js`
  // for why the middle step happened.
  languages: 'languages',
  default_language: 'defaultLanguage',
  // Publish intent — verbatim both ways, dangling codes included (they carry the
  // preserved publish intent of a temporarily-undeclared language).
  publish_languages: 'publishLanguages',
  base: 'base',
  fetcher: 'fetcher',
  build: 'build',
  // ⛔ Not `paths`: where this project keeps its files is its own `site.yml`'s to say, never a
  // document's. Mapped until 2026-11-04, a clone took another copy's `paths.pages`, wrote its pages
  // there — outside itself — and pruned what it found.
  seo: 'seo',
  layout: 'layout',
  // ⛔ `search` / `submit` / `assistant` / `tracking` are not here: each service rides
  // its row in the `services` Section, whole, and a pull writes it into
  // `site.yml::services` (`servicesFromDocument`, below). They were top-level keys
  // until 2026-10-06 and `settings` keys until that evening. A host's own address is
  // offered through `config.services` and resolved at render, never entering the
  // stored record, so a pull cannot launder it into authored config.
  agents: 'agents',
  // The touch icon, verbatim: the path the author wrote, which `restoreAssetRefs` has already put
  // back from the serve URL the push recorded (asset-map.js), else a URL.
  touch_icon: 'touchIcon',
}


// ⭐ THE SITE-WIDE VALUES ITS OWNER SETS AND CLEARS IN THE APP, by the item that holds them, in the wire's
// names. The app leaves a cleared value out of its item, so one a site's document lacks leaves `site.yml`,
// as a page's leaves its `page.yml` (`PAGE_YML_MANAGED_KEYS`), and a map among them is written whole
// (`SITE_CONFIG_WHOLE`, `project-writer.js`). `touch_icon` only where the deployment takes it, since a push
// sends it nowhere else. The other keys are how the project is built and served (`base`, `build`,
// `fetcher`, `layout`, `agents`): one the document lacks stays as the file has it.
// ⛔ Until 2026-12-28 every absent key stayed, so a description, a favicon or a site value the owner had
// removed went back up with the next push, `uniweb sync` included.
const OWNER_INFO = ['description', 'favicon', 'tags']
const OWNER_SETTINGS = ['placeholders', 'seo', 'keywords', 'touch_icon']

/** An authored YAML config as it stands, or null when there is none to read. */
function readAuthoredYaml(filePath) {
  try {
    const value = yaml.load(readFileSync(filePath, 'utf8'), YAML_OPTIONS)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/**
 * Project a site-content document's `info` (+ `extensions`) onto the site's
 * config files: `site.yml`, `theme.yml`, and `head.html`. Idempotent. A key the
 * document lacks is left as it is on disk, except the ones its owner clears in the
 * app (`OWNER_INFO`, `OWNER_SETTINGS`) and a `preview` that is no author's address,
 * each removed when the document has none.
 *
 * @param {object} params
 * @param {object} params.document - the `@uniweb/site-content` `$`-document
 *        (`{ info, extensions?, … }`)
 * @param {string} params.siteRoot
 * @param {string} [params.sourceLocale] - locale to unwrap localized fields to
 * @param {string|null} [params.scope] - the scope the push qualified the blueprint's types with, so
 *        they are written back as `@/x`; by default the pinned foundation's, as for the queries
 * @param {string[]|null} [params.settingsFields] - the keys the deployment's `settings` takes
 * @returns {{ siteConfig: string, theme?: string, headHtml?: string, blueprint?: { file: string|null, note?: string } }}
 *          per-file write status ('updated' | 'unchanged'); `blueprint` when the document has a
 *          `services` Section (`./blueprint.js`, `writePulledBlueprint`)
 */
export function siteInfoToConfig({ document, siteRoot, backend = null, sourceLocale = documentSourceLocale(document), collector, keepAuthoredFoundation = false, sameFile = null, scope, foundation = null, settingsFields = null }) {
  const info = document?.info || {}
  const settingsSection = document?.settings || {}

  const siteChanges = {}
  // Localized text fields → unwrapped to the source locale (the target locales are
  // captured into the locales/ collector when one is supplied).
  collector?.add(info.name)
  // A plain-text field: the push sends a translation's words (`plainTextTargets`).
  collector?.add(info.description, null, { plainText: true })
  const name = unwrapLocalized(info.name, sourceLocale)
  if (name !== undefined) siteChanges.name = name
  const description = unwrapLocalized(info.description, sourceLocale)
  if (description !== undefined) siteChanges.description = description

  // `keywords` is a localized list (mirrors page keywords) → unwrap to the
  // source locale; the target locales are captured into the locales/ collector.
  // (`keywords` moved to the `settings` Section on 2026-09-09 — it renders into
  // `<meta name="keywords">`, so it is seo by function. Handled with the rest of
  // that Section below.)

  // Verbatim fields (includes `seo` — the site-level social/SEO block).
  for (const [infoKey, ymlKey] of Object.entries(INFO_TO_SITE_YML)) {
    if (infoKey === 'foundation' && keepAuthoredFoundation) continue
    if (info[infoKey] !== undefined) siteChanges[ymlKey] = info[infoKey]
  }
  // ⭐ `preview` is an author's address or nothing. The token an older pull wrote here for a
  // card image the app generated is removed once the document carries no `preview`, as it
  // no longer does for such an image; an author's address stays as the absent-key rule keeps
  // it. ⛔ Until 2026-10-29 the document carried the token, and this wrote it.
  if (info.preview === undefined) {
    const held = readAuthoredYaml(join(siteRoot, 'site.yml'))?.preview
    if (held != null && !isAuthoredPreview(held)) siteChanges.preview = null
  }

  // ⭐ `settings.fetch` → `site.yml::query` or `site.yml::fetch` — the key the file
  // already uses, else `query:` when the declaration is nothing but query names
  // (`authorableDeclaration`). The wire carries the desugared form and cannot say
  // which was typed, and the round-trip law keeps the authored KEY as well as the
  // value (the sync format's round-trip law): the site lane once wrote the shorthand back verbatim,
  // so an author who typed `fetch:` pushed, pulled, and got the shorthand back.
  // The other declaration keys are removed, so the file never holds two (the
  // build refuses that) — a retired `data:` included.
  //
  // ⛔ The producer always desugars, so the wire carries a config or a list of them —
  // never a bare string. Nothing here accommodates an older shape.
  const wireFetch = settingsSection.fetch
  if (wireFetch !== undefined) {
    const { key, value } = authorableDeclaration(wireFetch, readAuthoredYaml(join(siteRoot, 'site.yml')))
    for (const k of DECLARATION_KEYS) siteChanges[k] = k === key ? value : null
  }

  // The `settings` Section — authored configuration that is not identity, so it is
  // not on the brief. Same verbatim treatment as the `info` block above; a Section
  // the document does not carry writes nothing, like every other absent key here.
  for (const [settingsKey, ymlKey] of Object.entries(SETTINGS_TO_SITE_YML)) {
    if (settingsSection[settingsKey] !== undefined) siteChanges[ymlKey] = settingsSection[settingsKey]
  }
  // ⭐ The site's Open Graph title and description, sent per language as `og_title` /
  // `og_description` where the deployment takes them: back inside `seo`, the source language's,
  // the others to the collector in the site's context (`uwx/open-graph.js`).
  const siteSeo = foldOpenGraph(settingsSection, siteChanges.seo, sourceLocale, collector, SITE_META_CONTEXT)
  if (siteSeo !== undefined) siteChanges.seo = siteSeo

  // `settings.keywords` is a LOCALIZED list (it renders into `<meta name="keywords">`)
  // → unwrap to the source locale; the target locales go to the collector.
  if (Array.isArray(settingsSection.keywords)) settingsSection.keywords.forEach((kw) => collector?.add(kw, null, { plainText: true }))
  const settingsKeywords = unwrapLocalizedList(settingsSection.keywords, sourceLocale)
  if (settingsKeywords !== undefined) siteChanges.keywords = settingsKeywords

  // What the owner cleared. A document with no `info` is not a whole site's, and says nothing of them.
  if (document?.info) {
    const takes = (key) => key !== 'touch_icon' || Boolean(settingsFields?.includes(key))
    for (const key of [...OWNER_INFO, ...OWNER_SETTINGS.filter(takes)]) {
      const ymlKey = SETTINGS_TO_SITE_YML[key] ?? key
      if (siteChanges[ymlKey] === undefined) siteChanges[ymlKey] = null
    }
  }

  // extensions[] → site.yml::extensions. Each entry carries EITHER `ref` (a
  // catalog ref or a local name — an extension is a foundation and is declared
  // like one) OR `url`. Project back whichever is present so a ref survives a
  // pull instead of being dropped or rewritten into a URL. `$id` is the authored
  // declaration and is deliberately NOT used here: after a publish that released
  // a local extension, `ref` is the pinned `@scope/name@version` and is the value
  // the site should now carry.
  const extensions = Array.isArray(document?.extensions)
    ? document.extensions
        .map((e) => (typeof e?.ref === 'string' ? e.ref : e?.url))
        .filter((u) => typeof u === 'string' && u)
    : []
  if (extensions.length > 0) siteChanges.extensions = extensions

  // services → site.yml::services, one entry per service; which services this copy
  // now holds → sync.json.
  //
  // ⭐ `site.yml` TAKES WHAT WAS DECIDED [Diego, 2026-10-06: "pull writes it"]. Each
  // entry is its row in the `services` Section — the whole entry in its `config`
  // (`servicesFromDocument`) — except an off service with no settings, written only
  // where the file already names it [Diego, 2026-10-07]. The map is written whole,
  // keeping only the credentials an author typed, which a push never sends; a document
  // with no Section writes nothing. The retired top-level keys go, so a pulled file
  // builds.
  //
  // ⭐ `sync.json` takes, under this backend, the services this copy now HOLDS —
  // `{ name: $uuid }`, every row the site has, written to the file or not
  // (`heldServices`). A push states each one the file does not list as off, so the site
  // keeps what it has. `secrets` is an inventory of names whose values are set in the
  // app, `$id` dropped. ⛔ *Until 2026-10-07 `services` held the rows themselves, the
  // record a push compared the file against, with `servicesNamed` beside it.*
  // ⛔ What is held needs a backend: with none there is nowhere coherent to file it.
  // ⭐ THE `backend` ROW'S BLUEPRINT GOES TO `blueprint.yml`, NEVER INTO `site.yml` (`./blueprint.js`,
  // written below). A row that carried one keeps its line in `site.yml` even when it is off, so the next
  // push has the row to send the file on.
  const lifted = Array.isArray(document?.services) ? liftBlueprint(document.services) : null
  if (lifted) {
    siteChanges.services = servicesFromDocument({
      rows: lifted.rows,
      local: readAuthoredYaml(join(siteRoot, 'site.yml'))?.services,
      named: lifted.blueprint !== undefined ? ['backend'] : []
    })
    for (const retired of ['search', 'submit', 'assistant', 'tracking', 'api']) siteChanges[retired] = null
  }
  if (backend) {
    const provisioned = {}
    if (Array.isArray(document?.services)) provisioned.services = heldServices({ written: document.services })
    if (Array.isArray(document?.secrets)) {
      provisioned.secrets = document.secrets.map(({ $id: _id, ...fields }) => fields)
    }
    if (Object.keys(provisioned).length) {
      updateBackendState(siteRoot, backend, provisioned)
    }
  }

  // ⭐ `languages` IS WRITTEN AS THE SITE HOLDS IT — one spelling per meaning [Diego, 2026-10-08]:
  // "It's definitely good for the case of languages." A site whose `site.yml` declared none sent the
  // list its translation files make (`uwx/site.js::settingsNested`), and that list comes back stated,
  // so a clone and the copy that pushed it say the same thing. ⛔ Until 2026-10-08 the list was held
  // back where the translation files the pull wrote made the same one, so a clone of a site that
  // declared `languages: [en, fr]` had no `languages:` at all — and followed its translation files
  // where the site it came from had a fixed list.
  // ⭐ A file of the same bytes as one `site.yml` names is that file (`asset-map.js::sameStoredFile`): a
  // favicon, a preview, a share image stays as the author wrote it.
  const siteYmlPath = join(siteRoot, 'site.yml')
  const authoredSite = sameFile ? readAuthoredYaml(siteYmlPath) : null
  const written = authoredSite ? keepAuthoredRefs(siteChanges, authoredSite, (a, b) => sameFile(a, b, siteYmlPath)) : siteChanges
  const result = { siteConfig: writeSiteConfig(siteRoot, written) }

  // `blueprint.yml` — the `backend` row's blueprint, its types of the foundation's own as `@/x` again, by
  // the scope the push qualified them with (`declarationsToQueriesYml` reads it the same way). A
  // document with no `services` Section says nothing of it, and the file is not touched.
  if (lifted) {
    const blueprintScope = scope !== undefined ? scope : (parseCatalogRef(document?.info?.foundation)?.scope ?? null)
    const siteYmlNow = readAuthoredYaml(siteYmlPath)
    result.blueprint = writePulledBlueprint({
      siteRoot,
      rows: document.services,
      scope: blueprintScope,
      own: foundation?.own ?? (siteYmlNow ? ownSchemaNames(foundationDataSchemas(siteRoot, siteYmlNow)) : null)
    })
  }

  // theme (whole object) → theme.yml; a whole site's document with none is a site whose owner cleared it.
  const theme = isPlainRecord(settingsSection.theme) ? settingsSection.theme : document?.info ? {} : null
  if (theme) result.theme = writeThemeFile(siteRoot, theme)

  // head_html → head.html (a raw file, not YAML).
  if (settingsSection.head_html != null) {
    result.headHtml = writeIfChanged(join(siteRoot, 'head.html'), settingsSection.head_html)
  }

  // `info.favicon` rides the verbatim INFO_TO_SITE_YML map above (→ site.yml).
  // ⛔ `info.assets` WAS DELETED FROM THE MODEL (2026-09-09), along with `app`,
  // `data_bundle` and `foundation_schema`. It had been a build-derived upload
  // manifest that a pull deliberately never wrote back; framework never populated
  // it. Nothing to project, and nothing here to remove — the note is kept because
  // the committed local path → id map (each backend's `assets` in `sync.json`;
  // `assets.json` until 2026-09-20) is a DIFFERENT thing and the two get confused.

  return result
}

// ---------------------------------------------------------------------------
// Section records → section .md files
// ---------------------------------------------------------------------------

/**
 * Project one section `$`-record (from `page_sections` / `layout_sections`) to a
 * section `.md` file — the inverse of site.js `mapSectionData`. Frontmatter is
 * `type` + `hidden` + the flat `params` (`background` and `theme` among them) +
 * the data declaration (`params.fetch`) + `id` (`stable_id`);
 * the body is the section's content serialized to markdown. Idempotent.
 *
 * Note: `$children` (a section's child sections) are NOT written here — the page
 * walk (`pageSectionsToFiles`) writes each to its own file and nests it under its
 * parent in `page.yml::sections:`, in stored order. This writes one section.
 *
 * @param {object} params
 * @param {string} params.filePath
 * @param {object} params.record - a section `$`-record
 * @param {string} [params.sourceLocale] - locale to unwrap a localized `content`
 *        field to (its source doc → the `.md` body)
 * @param {object} [params.collector] - translation collector; target-locale
 *        structural maps on a localized `content` field are captured into it
 * @param {string} [params.impliedType] - the type a section that names none renders with on this
 *        site (`siteDefaultSectionType`), which a file leaves out
 * @param {object} [params.page] - for a page that is this one file, its settings as its frontmatter
 *        says them (`atomicPageSettings`): each page key, `undefined` for one the page does not have
 * @returns {'updated'|'unchanged'}
 */
export function sectionRecordToFile({ filePath, record, sourceLocale = LOCALIZED_FIELD_ASSUMPTION.defaultSourceLocale, collector, freeformRelPath, freeformCandidates = null, writeId = true, context = null, dataModel = null, impliedType = DEFAULT_SECTION_TYPE, media = null, fileLinks = null, sameFile = null, page = null }) {
  // ⛔ A stored `preset` or `input` is not written back: neither has an effect, and the build
  // would only warn about it (2026-09-27).
  // ⛔ No `background` / `theme_override` / `insets` / `fetch`: the site-content Model dropped all
  // four from a section (2026-09-28), with a stored background, theme and data declaration copied
  // into `params`. Until then a field filled in where `params` lacked the key, and a stored
  // `insets[]` was re-inlined into the body. (A PAGE's `fetch` is its own field — `pageRecordToYml`.)
  const { type, stable_id, hidden } = record || {}
  // ⭐ A co-located file a push uploaded comes back as its key from the site root (`restoreAssetRefs`),
  // and is written as the author wrote it: relative to this file (`located-media.js`, `media`).
  const params = media ? writtenRefs(record?.params, { ...media, filePath }) : record?.params
  const content = media ? writtenRefs(record?.content, { ...media, filePath }) : record?.content

  // A localized `content` field unwraps to the source-locale doc for the body; its
  // target-locale structural maps are captured into the locales/ collector, and any
  // free-form target body is captured with `freeformRelPath` for writing under
  // locales/freeform/. A bare doc (source-only / pre-localization) passes through.
  // A data block is read back by what the section's type declares it is, as the push translated it.
  const sourceContent = unwrapLocalizedContent(content, sourceLocale, collector, freeformRelPath, freeformCandidates, context, blockModels(dataModel, type))

  const { hidden: paramHidden, fetch: paramFetch, ...paramsRest } = params && typeof params === 'object' ? params : {}
  // ⭐ A PARAM WHOSE NAME THE FILE GIVES SOMETHING ELSE IS WRITTEN UNDER `props:`, which the build merges
  // into the params (`SECTION_KEYS.props`): a section key's name, and in a page that is this one file a
  // page setting's (`site/page-settings.js`). So is a param the file already keeps there. ⛔ Until
  // 2026-11-08 every param went at the top, so one named `type` or `id` replaced the section's own.
  const kept = readFrontmatterQuietly(filePath)?.props
  const inProps = (key) =>
    isSectionKey(key) || (page !== null && isAtomicPageKey(key)) || (isPlainRecord(kept) && Object.prototype.hasOwnProperty.call(kept, key))
  const top = {}
  const props = {}
  for (const [key, value] of Object.entries(paramsRest)) (inProps(key) ? props : top)[key] = value
  // The page's settings first, where the file is the page (`writeMdPage`).
  const frontmatter = page ? { ...page } : {}
  if (type !== undefined) frontmatter.type = type
  // ⭐ `hidden:` says what the store says: written for a hidden section, and removed from the
  // file of a visible one — an editor toggles it [2026-09-28]. ⛔ Until then a pull dropped it,
  // and the next push un-hid the section. A push before that day sent a file's `hidden:` inside
  // `params`, so one stored there counts when the field is absent.
  frontmatter.hidden = (typeof hidden === 'boolean' ? hidden : paramHidden === true) ? true : undefined
  Object.assign(frontmatter, top)
  frontmatter.props = Object.keys(props).length ? props : undefined
  // `id:` only where the file's name does not already give it (`writeId`, `pageSectionsToFiles`).
  if (stable_id !== undefined && writeId) frontmatter.id = stable_id

  // ⭐ The data declaration, from `params.fetch` — where a section carries its data since
  // 2026-09-28 — is the backend's: written under the key the file already uses, else `query:`
  // for names alone (`authorableDeclaration`, the inverse of the build's resolution), and
  // removed from the file of a section that declares none. ⛔ Until 2026-10-16 a file's own
  // declaration was kept over the backend's, and the next edit to the section pushed it back.
  // ⛔ Not the implied type into a file that names no type: it is what the push sent for it, and
  // absent, the same type renders it (`siteDefaultSectionType`). Until 2026-09-26 a pull wrote it
  // back; until 2026-10-23 the type was `Content`, which the push sent and no foundation rendered.
  return writeSectionFile({
    filePath,
    content: sourceContent,
    params: frontmatter,
    declaration: paramFetch ?? null,
    implied: { type: impliedType },
    // The links the file writes as files, as the push reads them (`pageFileTargets`).
    fileLinks,
    // A file of the same bytes as one this file names is that file (`asset-map.js::sameStoredFile`).
    sameFile: sameFile ? (a, b) => sameFile(a, b, filePath) : null,
  })
}

// A file's frontmatter as written, or null where there is no file or it cannot be read.
function readFrontmatterQuietly(filePath) {
  try {
    return parseFrontmatter(readFileSync(filePath, 'utf8'), filePath).frontmatter || null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Pages tree → pages/**  (+ layout_sections → layout/**)
// ---------------------------------------------------------------------------

// A section/page record's durable handle: the `stable_id` content field (which
// survives the round trip), falling back to the `$id` transport handle.
export function recordStableId(record) {
  return record?.stable_id || record?.$id || null
}

// A section's `stable_id` doubles as its `.md` filename. The schema leaves it a
// free string, so an app-set value may carry filesystem-unsafe characters (spaces,
// `/`, …). We DECOUPLE: the file gets a safe name while the true stable_id is kept
// in the section frontmatter `id:` — which the producer reads in preference to the
// filename (content-collector: `stableId = frontmatterId || filenameDerived`), so
// the round trip recovers the real value. A safe stable_id is returned UNCHANGED
// (the common case — byte-for-byte backward compatible). An unsafe one is sanitized
// and given a short hash suffix of the original, so two distinct unsafe ids never
// collide on one filename (a collision would silently drop a section). The
// `page.yml::sections:` leaf uses this same safe base so file resolution matches.
const SAFE_STABLE_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/
export function safeStableIdFilename(stableId) {
  if (SAFE_STABLE_ID.test(stableId)) return stableId
  const base = stableId
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  const hash = createHash('sha256').update(stableId).digest('hex').slice(0, 6)
  return base ? `${base}-${hash}` : `s-${hash}`
}

/**
 * The `.md` file base of each section of a page, nested ones included, since they are written as
 * flat files in the same folder — the ONE rule the projector, the prune keep-set and the
 * push/pull unit walk (`site-diff.js::walkSiteUnits`) all use, so the path a pull harvests a
 * `$uuid` under is the path the next push stamps it back onto.
 *
 * `stable_id || $id` when the record has one (unchanged). ⛔ A section with neither — what the
 * app's editor creates: a `$uuid` and no stable id — used to be SKIPPED, silently, by all three.
 * A pull then left its file out, and a push after any local edit sent the page without it, which
 * the backend deletes (a package's absence of a stored `page_sections` item under a page it sends
 * is a delete). So such a section is named from its type, as a person would name it: `hero`, and
 * `hero-2` beside another. ⛔ Until 2026-10-30 it took the end of its `$uuid`, `hero-e09a1923`.
 *
 * The derived base is already filesystem-safe and starts with a letter, so the build reads it back
 * verbatim as the section's stable id (no numeric prefix to strip) and `safeStableIdFilename`
 * returns it unchanged — the push path equals the pull path. The first push after such a pull
 * therefore gives the item that stable id; the `$uuid` is re-stamped by path, so the item keeps its
 * identity, and the name stops depending on its neighbours.
 *
 * @param {object[]} pageSections - a page's section `$`-records
 * @returns {Map<object, string>} each record's base; a record with no stable id and no `$uuid` has none
 */
export function sectionFileBases(pageSections) {
  const records = []
  const collect = (list) => {
    for (const record of list || []) {
      records.push(record)
      collect(record?.$children)
    }
  }
  collect(pageSections)
  const bases = new Map()
  const taken = new Set()
  for (const record of records) {
    const id = recordStableId(record)
    if (!id) continue
    const base = safeStableIdFilename(id)
    bases.set(record, base)
    taken.add(base)
  }
  for (const record of records) {
    if (bases.has(record)) continue
    const hex = typeof record?.$uuid === 'string' ? record.$uuid.replace(/-/g, '').toLowerCase() : ''
    if (!/^[0-9a-f]{8,}$/.test(hex)) continue
    const kebab = String(record?.type || '')
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const stem = /^[a-z]/.test(kebab) ? kebab : 'section'
    let base = stem
    for (let n = 2; taken.has(base); n++) base = `${stem}-${n}`
    bases.set(record, base)
    taken.add(base)
  }
  return bases
}

/**
 * Write a page's `page_sections` tree to clean `<stableId>.md` files in `pageDir`
 * and return the `page.yml::sections:` array that captures order + nesting — the
 * verified nested form (`processExplicitSections`): a string per leaf section, a
 * single-key object `{ <stableId>: [children…] }` per nested one. No numeric or
 * `@` prefixes — `sections:` is the canonical projected form.
 *
 * @param {object} params
 * @param {string} params.pageDir
 * @param {object[]} params.pageSections - the page's section `$`-records
 * @param {object} [params.ctx] - the projection's context: with it, a section the app put on
 *        this page brings its file
 * @returns {{ sections: Array, written: string[] }}
 */
export function pageSectionsToFiles({ pageDir, pageSections, ctx, pageContext }) {
  const written = []
  const files = [] // the top level's file names, in the document's order
  const childFiles = [] // every nested section's file name
  let nested = false
  const fileBases = sectionFileBases(pageSections)
  const buildEntries = (records, top) => {
    const entries = []
    for (const record of records || []) {
      // Filesystem-safe filename (= stableId when already safe; derived from its type
      // for an app-created section with no stable id); the true stableId rides in
      // frontmatter `id:`. The sections: leaf uses the same base so the producer's
      // filename-based resolution matches.
      const fileBase = fileBases.get(record)
      if (!fileBase) continue // no stable id AND no `$uuid` → nothing to name it by
      const stableId = recordStableId(record) || fileBase
      // The file the author keeps it in, else a new `<fileBase>.md` (`existingSectionFile`).
      const filePath = existingSectionFile(pageDir, fileBase, stableId, { child: !top }) || join(pageDir, `${fileBase}.md`)
      if (top) files.push(basename(filePath))
      moveSectionFile(ctx, record.$uuid, filePath)
      // The free-form translation path for this section (locale-independent); a
      // target-locale free-form body is written under locales/freeform/{locale}/here.
      const freeformRelPath = pageContext
        ? buildFreeformPath({ stableId }, pageContext)
        : null
      // Every path the renderer would find it at, so one the author keeps is written back in place.
      const freeformCandidates = pageContext ? freeformPathsFor({ stableId }, pageContext) : null
      sectionRecordToFile({
        filePath,
        record,
        sourceLocale: ctx?.sourceLocale,
        collector: ctx?.collector,
        dataModel: ctx?.dataModel,
        impliedType: ctx?.sectionType,
        freeformRelPath,
        freeformCandidates,
        writeId: fileSectionName(filePath) !== stableId,
        context: pageContext ? translationContext({ stableId }, pageContext.route, ctx?.exclude) : null,
        media: ctx?.media ?? null,
        sameFile: ctx?.sameFile ?? null,
        fileLinks: ctx?.fileLinks ?? null,
      })
      written.push(filePath)
      ctx?.written?.add(filePath)
      if (!top) childFiles.push(basename(filePath))
      const children = Array.isArray(record.$children) ? record.$children : []
      if (children.length > 0) nested = true
      // Listed by the name the build finds the file by — which is not the id for a file found by its `id:`.
      const listed = fileSectionName(filePath)
      entries.push(children.length > 0 ? { [listed]: buildEntries(children, false) } : listed)
    }
    return entries
  }
  const sections = buildEntries(pageSections, true)
  // Kept for the prune, which must not take a file this pull wrote into for an orphan.
  ctx?.sectionFiles?.set(pageDir, new Set(written.map((f) => basename(f, extname(f)))))
  // ⭐ Whether the files give the document's order by themselves, as the build reads a page with no
  // `sections:` list — by name, numeric prefixes first — so the page needs no list to say it.
  const topInOrder = files.every((f) => !f.startsWith('@')) && [...files].sort(compareFilenames).join('\n') === files.join('\n')
  const filesGiveOrder = !nested && topInOrder
  // …and, for a nested page, whether they give its top level, every child being an `@` file — which
  // is all a `nest:` needs beside them (`pageRecordToYml`).
  const filesGiveTopOrder = nested && topInOrder && childFiles.every((f) => f.startsWith('@'))
  return { sections, written, filesGiveOrder, filesGiveTopOrder }
}

// The name the build reads a section file's section by: its file name without the `@` child mark and
// the numeric ordering prefix (`2-story.md` holds `story`) — unless its frontmatter names another.
function fileSectionName(filePath) {
  const base = stripAtPrefix(basename(filePath, extname(filePath)))
  return parseNumericPrefix(base).name || base
}

// A `sections:` list with each entry as that name — `1-hero` and `hero` find the same file.
function listedNames(list) {
  return list.map((entry) =>
    typeof entry === 'string'
      ? fileSectionName(entry)
      : entry && typeof entry === 'object'
        ? Object.fromEntries(Object.entries(entry).map(([k, v]) => [fileSectionName(k), Array.isArray(v) ? listedNames(v) : v]))
        : entry
  )
}

// ⭐ THE FILE THE AUTHOR KEEPS A SECTION IN — found by the name the build reads it by (`1-hero.md` holds
// `hero`), else by the `id:` in its frontmatter. ⛔ Until 2026-09-26 a pull wrote every section as
// `<id>.md` and pruned the author's `1-hero.md` as an orphan: a pull into the copy that pushed renamed
// every numbered section file, wrote its id into it, and added a `sections:` list to recover the order
// the numbers had given (measured on the `international` template).
//
// ⛔ A top-level section never takes an `@` file: that is a child's name, and the build renders an
// `@` file no `nest:` claims only as an orphan appended at the end — listed by name, it is not rendered.
export function existingSectionFile(pageDir, fileBase, stableId, { child = false } = {}) {
  if (!existsSync(pageDir)) return null
  const entries = readdirSync(pageDir).filter((e) => isMarkdownFile(e) && (child || !e.startsWith('@')))
  // A child is looked for as the build looks for a `nest:` child (`findSectionFile`): `name.md`, then
  // `@name.md`, then a numbered one. ⛔ Until 2026-10-08 a child went to the first file of its name in
  // directory order, so `@booking-form.md` came back into a top-level `1-booking-form.md` beside it.
  const found =
    entries.find((e) => basename(e, '.md') === fileBase) ||
    (child && entries.find((e) => e === `@${fileBase}.md`)) ||
    entries.find((e) => fileSectionName(e) === fileBase) ||
    entries.find((e) => {
      try {
        return parseFrontmatter(readFileSync(join(pageDir, e), 'utf8'), e).frontmatter?.id === stableId
      } catch {
        return false // unreadable — not this one
      }
    })
  return found ? join(pageDir, found) : null
}

// Every key pageRecordToYml can emit — the keys the projector OWNS in a
// page.yml/folder.yml. On a merge write these are replaced wholesale (a managed
// key the record no longer carries is dropped); any other key is author-authored
// and preserved. Keep in sync with pageRecordToYml below.
// ⚠️ `query` and `data` are managed with `fetch`: the declaration is written under
// ONE key (`authorableDeclaration`), so the other two — a retired `data:`
// included — are dropped rather than left beside it.
const PAGE_YML_MANAGED_KEYS = new Set([
  'id', 'title', 'description', 'label', 'keywords', 'index', 'hidden',
  'hideIn', 'knowledge', 'trackSections', 'redirect', 'rewrite', 'layout', 'seo',
  'query', 'fetch', 'data', 'sections', 'nest',
])

// Keys a pull WRITES and never removes — kept out of the managed set on purpose. ⭐ `slug`, a page's
// localized URL segments: a document pushed by a CLI from before 2026-09-26 carries none, and reading
// that as "none" would delete the author's (`pageSlugToYml`). The cost is that one removed in the
// backend stays in the file.
const PAGE_YML_KEPT_KEYS = new Set(['slug'])

// ⭐ `subroutes`, a page that owns the path below it, is managed only where the deployment's page
// Section takes the key (`siteContent.pageFields`). A push sends it nowhere else
// (`uwx/site.js::buildPageData`), so a backend that doesn't take it holds none, and a pull reading that
// as "removed" would delete it from the files. There it is written when the record holds it and never
// removed, as `slug` is.
const PAGE_YML_MANAGED_WITH_SUBROUTES = new Set([...PAGE_YML_MANAGED_KEYS, 'subroutes'])
const managedPageKeys = (ctx) => (ctx?.takesSubroutes ? PAGE_YML_MANAGED_WITH_SUBROUTES : PAGE_YML_MANAGED_KEYS)

// ⭐ A WRITABLE MOUNT'S OWN ROUTE IS SAID IN TWO FILES, layered as the push reads them
// (`layerMountedFolder`): the mounted folder's config says what its content is, the site's stub how
// this site presents it, and the stub's wins where both say one. A pull writes each setting the app
// changed in the file that says it — the stub's, where both do — and one neither says by what it is:
// one of these in the mounted folder, any other in the stub. A setting the app removed goes from each
// file that says it, and the title a route takes from its segment when no file gives one is not a
// setting, so it is never written.
const MOUNT_CONTENT_KEYS = new Set(['title', 'description', 'pages', 'sections', 'nest'])

/**
 * A writable mount's own route config (`mount`, `page-files.js`), read as the push layers it and
 * written key by key in the file that says each one.
 *
 * ⛔ A file is made only where making it moves nothing: in the mode the route is read in, and never a
 * stub for a route in page mode that has none — its sections are in the mounted folder, and a stub
 * would be where the build reads them from. There the mounted folder's config, the route's only one,
 * takes every setting.
 *
 * @param {object} mount
 * @returns {{ read: () => object, write: (patch: object) => string[] }} `write` takes each key to set,
 *   or `undefined` to remove it, and returns the files it changed
 */
function mountRouteConfig(mount) {
  const fileIn = (dir, read, mode) => join(dir, read && read.source !== 'inherited' ? read.source : mode === 'pages' ? 'folder.yml' : 'page.yml')
  const stubFile = fileIn(mount.stubDir, mount.stub, mount.mode)
  const mountedFile = fileIn(mount.dir, mount.mounted, mount.mounted.mode)
  const stubMayBe = Boolean(mount.stub) || mount.mode === 'pages'
  const said = () => ({ stub: (mount.stub || stubMayBe ? readAuthoredYaml(stubFile) : null) || {}, mounted: readAuthoredYaml(mountedFile) || {} })
  return {
    read() {
      const { stub, mounted } = said()
      return { title: mounted.title || mount.segment, ...mounted, ...stub }
    },
    write(patch) {
      const { stub, mounted } = said()
      const to = { stub: {}, mounted: {} }
      const off = { stub: [], mounted: [] }
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) {
          if (key in stub) off.stub.push(key)
          if (key in mounted) off.mounted.push(key)
          continue
        }
        const where = key in stub ? 'stub' : key in mounted || MOUNT_CONTENT_KEYS.has(key) || !stubMayBe ? 'mounted' : 'stub'
        to[where][key] = value
      }
      const wrote = []
      for (const [where, file] of [['stub', stubFile], ['mounted', mountedFile]]) {
        const keys = [...Object.keys(to[where]), ...off[where]]
        if (keys.length && writeMergedYaml(file, to[where], keys) === 'updated') wrote.push(file)
      }
      return wrote
    },
  }
}

// What of a page's config the app changed, against what the files say (`existing`): each managed or
// kept key whose value differs, and each managed key the record no longer carries, as `undefined`.
function changedSettings(existing, next, managed = PAGE_YML_MANAGED_KEYS) {
  const patch = {}
  for (const key of new Set([...managed, ...PAGE_YML_KEPT_KEYS, ...Object.keys(next)])) {
    const was = existing?.[key]
    const now = next[key]
    if (now === undefined) {
      if (was !== undefined && managed.has(key)) patch[key] = undefined
    } else if (stableJson(was) !== stableJson(now)) patch[key] = now
  }
  return patch
}

// Inverse of site.js buildPageData → the `page.yml` / `folder.yml` object.
// `mode`/`is_dynamic`/`param_name` are NOT keys here — they shape the directory
// (name, page.yml vs folder.yml, `[param]/`), not the config body. `slug`'s source
// entry names the directory; its other locales are the page's `slug:` map.
// Identity (the backend uuid) is NOT written here — it lives in the gitignored
// `.uniweb/` index so authored files stay clean.
function pageRecordToYml(record, sectionsArray, sourceLocale, existing = null, { isRoot = false, slug = null, filesGiveOrder = false, filesGiveTopOrder = false, listHides = false } = {}) {
  const y = {}
  if (record.stable_id !== undefined) y.id = record.stable_id
  // The page's localized URL segments, when the site keeps them here (`pageSlugToYml`).
  if (slug) y.slug = slug
  const title = unwrapLocalized(record.title, sourceLocale)
  if (title !== undefined) y.title = title
  const description = unwrapLocalized(record.description, sourceLocale)
  if (description !== undefined) y.description = description
  const label = unwrapLocalized(record.label, sourceLocale)
  if (label !== undefined) y.label = label
  if (record.keywords !== undefined) y.keywords = unwrapLocalizedList(record.keywords, sourceLocale)
  // A ROOT page's homepage mark is the site's to carry (`site.yml`, below); on its own page.yml only
  // where the author wrote it. ⛔ Until 2026-09-26 every pull added `index: true` to it, beside the site's.
  if (record.is_index && (!isRoot || existing?.index === true)) y.index = true
  if (record.hidden !== undefined) y.hidden = record.hidden
  if (record.hide_in !== undefined) {
    // The `*` a strict `pages:` list gives the page is the list's to say (`strictListPlan`), unless the
    // author wrote it here too.
    const own = listHides && !normalizeHideIn(existing ?? {}).includes('*')
    const hideIn = own ? record.hide_in.filter((area) => area !== '*') : record.hide_in
    if (!own || hideIn.length) y.hideIn = hideIn
  }
  if (record.knowledge !== undefined) y.knowledge = record.knowledge
  // Wire snake_case → authored camelCase, the same crossing `hide_in` → `hideIn`
  // makes two lines up. ⛔ Both directions or neither: a page prop that pushes
  // and does not pull is WORSE than one that does neither, because the author's
  // flag is silently removed from their `page.yml` the first time they run
  // `uniweb pull`.
  if (record.track_sections !== undefined) y.trackSections = record.track_sections
  if (record.redirect !== undefined) y.redirect = record.redirect
  if (record.rewrite !== undefined) y.rewrite = record.rewrite
  if (record.subroutes !== undefined) y.subroutes = record.subroutes
  if (record.layout !== undefined) y.layout = record.layout
  // Its Open Graph title and description, per language on the wire, back inside `seo`
  // (`uwx/open-graph.js`); their other languages are collected with the page's metadata.
  const seo = foldOpenGraph(record, record.seo, sourceLocale)
  if (seo !== undefined) y.seo = seo
  // Invert the build's resolution rather than copy it — see fetch-shapes.js. Under
  // the key the file already uses (`existing`), else `query:` for names alone.
  if (record.fetch !== undefined) {
    const { key, value } = authorableDeclaration(record.fetch, existing)
    y[key] = value
  }
  // `sections:` exists to preserve ORDER and NESTING, which the projected filenames
  // can't carry (they're `<stableId>.md`, with no numeric prefix). It must not also
  // decide MEMBERSHIP — and a bare list does: the collector reads a list without
  // `...` as strict, "only listed sections processed". So a pulled page silently
  // excluded any section added afterwards. You'd create the file, push, and be told
  // "nothing to push", with nothing anywhere explaining why.
  //
  // The trailing `...` makes it inclusive: listed sections keep their order and
  // their nesting, and anything new is discovered and appended as it would be in a
  // page that was never pulled.
  // ⭐ The author's own list is kept when it gives the same order — its `...` stays where they put it.
  // A page with no list gets none where its files' names give the order (`filesGiveOrder`) — nor where
  // they give the top level and the author's `nest:` the nesting, the form the docs lead with.
  if (sectionsArray && sectionsArray.length > 0) {
    const authored = existing?.sections
    if (Array.isArray(authored)) {
      // Compared by the names the files are found by, so a list naming `1-hero` keeps naming it —
      // and with the author's `nest:` applied, as the build reads the two together: a list beside a
      // `nest:` that gives the incoming nesting is kept, its `nest:` with it. ⛔ Until 2026-10-23 the
      // list was compared alone, so a page that lists its sections and nests with `nest:` had both
      // rewritten into one inclusive list on every pull.
      const said = withNest(listedNames(authored.filter((e) => e !== '...')), existing?.nest)
      const same = JSON.stringify(said) === JSON.stringify(sectionsArray)
      y.sections = same ? authored : [...sectionsArray, '...']
    } else if (filesGiveTopOrder && nestSays(existing?.nest, sectionsArray)) {
      // Nothing to list: the files and `nest:` say it, kept below.
    } else if (!filesGiveOrder) {
      y.sections = [...sectionsArray, '...']
    } else if (authored !== undefined) {
      y.sections = authored // `'*'`, which says what no list says
    }
  }
  // ⭐ `nest:` stays as the author wrote it — unless this pull writes a list that nests: `nest:` wins
  // over a list's nesting (`content-collector.js::processNesting`), so beside a new one it would put
  // back the nesting the list carries. ⛔ Until 2026-10-08 a pull added a list to every page that
  // nested with `nest:`, beside it, saying the same nesting twice — and a nesting changed in the app
  // came back in the list, where the stale `nest:` overrode it.
  const listed = y.sections !== undefined && y.sections !== existing?.sections && nestsIn(y.sections)
  if (existing?.nest !== undefined && !listed) y.nest = existing.nest
  return y
}

// A `sections:` list's entries with a page's `nest:` applied, as the build applies it after the list
// (`content-collector.js::processNesting`): a top-level parent `nest:` names takes the children it
// lists, in place of any the list gives it.
function withNest(list, nest) {
  if (!isPlainRecord(nest)) return list
  return list.map((entry) => {
    const name = typeof entry === 'string' ? entry : isPlainRecord(entry) ? Object.keys(entry)[0] : null
    return name && Array.isArray(nest[name]) ? { [name]: nest[name].map((c) => fileSectionName(String(c))) } : entry
  })
}

// Whether a `sections:` list nests: an entry that is a parent with its children.
function nestsIn(list) {
  return Array.isArray(list) && list.some((entry) => isPlainRecord(entry))
}

// Whether a page's `nest:` gives exactly the nesting of the sections the pull wrote — each parent the
// list nests, its children in order, one level down, as the build attaches them to top-level sections.
function nestSays(nest, list) {
  if (!isPlainRecord(nest)) return false
  const parents = list.filter((entry) => isPlainRecord(entry))
  if (parents.length !== Object.keys(nest).length) return false
  return parents.every((entry) => {
    const [parent, children] = Object.entries(entry)[0]
    return (
      Array.isArray(nest[parent]) &&
      children.every((child) => typeof child === 'string') &&
      JSON.stringify(nest[parent].map(String)) === JSON.stringify(children)
    )
  })
}

// ⛔ A PRUNE MAY ONLY DELETE WHAT A PUSH COULD HAVE SENT. An orphan is a file the
// incoming document no longer has — but a push reads the tree with the build's own
// rules (`isMarkdownFile`, `isIgnoredFolder`), so a `_draft.md`, a `README.md`, a
// `_partials/` folder or a `.git/` directory never reaches the backend and can never
// come back in a pulled document. Judged by "not in the incoming set" alone, every
// one of them was an orphan and a default pull DELETED it — the `.git/` of a pages
// directory that is its own clone included. The same two rules decide both sides
// now, which is also what the layout prune below already did.

// ⭐ AND WHERE THE DOCUMENT LEAVES NONE, ONLY WHAT THIS COPY HAS SEEN THE BACKEND HOLD THERE: a page's last
// section, the last page below another, the last layout section, each removed in the app. The item is in
// `sync.json`'s `items`, so it was on the site and is there no more. ⛔ Until 2026-12-28 a level left with
// none kept all its files, as a guard against a document that came back cut, and the next push sent them
// again: what the owner had removed came back, `uniweb sync` included.

// Delete the section files in `pageDir` whose stableId isn't in `keep` — of `only`, when it is given.
function pruneOrphanSectionFiles(pageDir, keep, report, kept = null, only = null) {
  if (!existsSync(pageDir)) return
  for (const entry of readdirSync(pageDir)) {
    if (!isMarkdownFile(entry)) continue
    if (keep.has(basename(entry, extname(entry)))) continue
    const p = join(pageDir, entry)
    if (kept?.has(p) || (only && !only.has(p)) || !statSync(p).isFile()) continue
    unlinkSync(p)
    report.deleted.push(p)
  }
}

// Delete a folder-mode level's `.md` pages that no incoming page is — each its own file — and only one
// this copy has seen the backend hold (`ctx.seen`, its unit in `sync.json`'s `items`). ⛔ A push before
// 2026-10-23 sent no folder-mode page, so a backend can lack one the files have always held: read as
// the app's deletion, it would go. A page folder, and a file the build reads as no page, are not this.
function pruneOrphanPageFiles(levelDir, keep, report, routePrefix, ctx) {
  let entries
  try {
    entries = readdirSync(levelDir)
  } catch {
    return
  }
  for (const { file, name } of folderModePageFiles(entries).files) {
    if (keep.has(file) || ctx?.kept?.has(join(levelDir, file))) continue
    const route = routePrefix ? `${routePrefix}/${name}` : name
    // A page the app moved out of this level as a page folder is its old form, seen or not (`leaveOldForm`).
    if (!ctx?.seen?.has(route) && !ctx?.formerly?.has(join(levelDir, file))) continue
    const p = join(levelDir, file)
    if (!statSync(p).isFile()) continue
    unlinkSync(p)
    report.deleted.push(p)
  }
}

// The files of `pageDir` that hold a section this copy has seen the backend hold on the page at `route`.
function seenSectionFiles(ctx, pageDir, route) {
  const names = ctx?.seenSections?.get(route) ?? []
  return new Set(names.map((name) => existingSectionFile(pageDir, name, name, { child: true })).filter(Boolean))
}

// The page folders directly below `route` this copy has seen the backend hold, where the files keep them.
function seenPageDirs(ctx, route) {
  const below = [...(ctx?.seen ?? [])].filter((r) => r.slice(0, Math.max(r.lastIndexOf('/'), 0)) === route)
  return new Set(below.map((r) => ctx.files?.page(r)).filter((place) => place?.kind === 'folder').map((place) => place.dir))
}

// Delete the page directories in `pagesDir` whose name isn't an incoming page dir — of `only`, when it is
// given, and never one that holds a page a prune must not take (`holds`, `page-files.js`), which would go
// with it.
function pruneOrphanPageDirs(pagesDir, keepDirs, report, holds = () => false, only = null) {
  if (!existsSync(pagesDir)) return
  for (const entry of readdirSync(pagesDir)) {
    if (isIgnoredFolder(entry) || keepDirs.has(entry)) continue
    const p = join(pagesDir, entry)
    if ((only && !only.has(p)) || !statSync(p).isDirectory() || holds(p)) continue
    rmSync(p, { recursive: true, force: true })
    report.deleted.push(p)
    report.pagesRemoved.push(p)
  }
}

// Project the pages tree, whose directories are where the site has each page by now
// (`page-moves.js`). TWO PASSES so a section moved across pages is a relocation, not
// a delete + recreate: pass 1 writes the WHOLE tree (no deletes), pass 2 prunes
// orphans. If pruning ran inline per page, page A's prune would delete a section's
// file before page B (its new home) got to take it (`moveSectionFile`).
//
// Matches incoming items to files by stableId-name (clean overwrite).
function projectPages(pages, pagesDir, sourceLocale, report, prune, ctx) {
  // The mode the build reads the pages directory in: `pages/folder.yml` puts the whole site in folder mode.
  const rootMode = ctx.files?.levelMode(pagesDir) ?? folderModeOf(pagesDir, 'sections')
  writePagesTree(pages, pagesDir, sourceLocale, report, ctx, '', rootOrderList(ctx.siteRoot, pagesDir), '/', rootMode)
  if (prune) prunePagesTree(pages, pagesDir, sourceLocale, report, ctx, '', rootMode)
}

// ⭐ WHERE A PAGE GOES: where the files keep it (`page-files.js`) — a numbered folder, a folder-mode
// `.md` file — else where the project's rules place a new one beside its siblings: in a folder-mode
// level an `.md` file when it can be one, else a page folder named by its slug. ⛔ A page a folder-mode
// level cannot hold as a file is not written there (`cannot`): a page folder below it, with nothing in
// its `page.yml`, is read in folder mode, its sections as pages. A folder-mode folder is a folder.
// ⛔ Until 2026-11-04 every page went to its slug's folder: `pages/2-about/` came back as `about/`.
//
// In a folder-mode level a page is a directory only when it is an atomic-parent: by its own mode, or,
// where its mode is none this framework knows, by the form the files kept it in where the app moved it
// from (`oldForm`). Any other page is an `.md` file there when it can be one. A page folder is no form
// there: a parametric page, or a page its file cannot hold, is `cannot`.
function placeOf(ctx, record, route, levelDir, levelMode, sourceLocale) {
  const found = ctx.files?.page(route)
  if (found) return found
  if (levelMode === 'pages') {
    if (record.is_dynamic) return { kind: 'cannot', what: ['a parametric page, which an atomic-parent holds none of'] }
    const mode = knownMode(record)
    const parent = mode ? mode === ATOMIC_PARENT : oldForm(ctx, record) === 'pages'
    if (!parent) {
      const name = unwrapLocalized(record.slug, sourceLocale)
      const what = mdPageCannotHold(record, { name, sourceLocale })
      return what.length ? { kind: 'cannot', what } : { kind: 'md', file: join(levelDir, `${name}.md`), dir: levelDir }
    }
  }
  return { kind: 'folder', dir: join(levelDir, pageDirName(record, sourceLocale)) }
}

// The form the files kept a page in before the app moved it: an `.md` page (`md`), or a folder read in
// folder mode (`pages`) or page mode (`sections`) where it was. Null for a page new to them.
function oldForm(ctx, record) {
  const old = oldPlace(ctx, record?.$uuid)
  if (!old || !existsSync(old)) return null
  if (!statSync(old).isDirectory()) return 'md'
  return folderModeOf(old, ctx.files?.levelMode(dirname(old)) ?? 'sections')
}

// Where the files keep a page, by what this copy last synced (`ctx.itemRoutes`): where it was, for one that
// did not go where the app put it, since it changes form there or its files can't hold it.
function oldPlace(ctx, uuid) {
  const route = uuid ? ctx?.itemRoutes?.get(uuid) : null
  const place = route == null ? null : ctx?.files?.page(route)
  return place?.kind === 'md' ? place.file : place?.dir ?? null
}

// A page written new where it lands, since it changes form there, leaves its old files behind for the prune to
// take, even from a level left with no page of its own.
function leaveOldForm(ctx, record, target) {
  const from = oldPlace(ctx, record?.$uuid)
  if (from && from !== target && existsSync(from)) ctx.formerly?.add(from)
}

// ⭐ A DIRECTORY'S FORM — folder mode (`pages`) or page mode (`sections`) — by the page's own mode: an
// atomic-parent's is folder mode, any other page's page mode (`route-mode.js`). Where the files hold the
// page, their form stands, but for the switch the app makes on an empty page, between atomic-parent and
// regular: there is nothing to convert, so the page's config follows. A mount's
// route is the mount's. Where its mode is none this framework knows, a page the app moved keeps the form
// the files kept it in where it was, and a page new to them is regular.
// ⛔ Until 2026-11-05 the form came from the files alone wherever they held the page, and a mode was read
// only for a page new to them, as `single-section` on its parent.
function formOf(ctx, record, route, place, levelMode) {
  if (place.mount) return place.mount.mode
  const mode = knownMode(record)
  const asked = mode === ATOMIC_PARENT ? 'pages' : mode ? 'sections' : null
  if (ctx.files?.page(route) === place) {
    const held = ctx.files.levelMode(place.dir) ?? folderModeOf(place.dir, levelMode)
    // A regular page has no place inside folder mode (`refusePageInFolderMode`), so there the files stand.
    const fits = asked === 'pages' || levelMode !== 'pages'
    return asked && asked !== held && fits && isEmptyPage(record, place.dir) ? asked : held
  }
  if (asked) return asked
  const was = oldForm(ctx, record)
  if (was === 'pages' || was === 'sections') return was
  return 'sections'
}

// A page with no section and no child page, on the site and in the files: the only one the app switches
// between atomic-parent and regular, and the only one a pull changes the form of in place.
function isEmptyPage(record, dir) {
  if ((record?.page_sections || []).length || (record?.$children || []).length) return false
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  return !entries.some((e) => (e.isFile() && isMarkdownFile(e.name)) || (e.isDirectory() && !isIgnoredFolder(e.name)))
}

// ⭐ A FOLDER-MODE `.md` PAGE, WRITTEN BACK IN PLACE: the file is the page and its one section, so the
// section is written into it as any section file is (`sectionRecordToFile`) — its text, its params —
// and its frontmatter says the page's settings (`atomicPageSettings`), `hidden:` among them. One the
// file cannot hold (`mdPageCannotHold`) is left as written, and said. ⛔ Until 2026-11-08 a page the app
// gave a description, a label or a title of its own was held. Until 2026-11-04 a pull left every such
// page alone, so an edit made to one in the app was undone by the next push. Returns whether it was
// written.
function writeMdPage({ record, place, route, ctx, report, pageContext, sourceLocale, listHides = false }) {
  const own = parse(place.file).name
  const name = parseNumericPrefix(own).name || own
  const what = mdPageCannotHold(record, { name, sourceLocale })
  if (what.length) {
    report.leftAlone?.push(route)
    report.held?.push({ route, uuids: subtreeUuids(record), what })
    return false
  }
  const section = record.page_sections[0]
  const stableId = recordStableId(section) || name
  leaveOldForm(ctx, record, place.file)
  const page = atomicPageSettings(record, { name, sourceLocale, existing: readFrontmatterQuietly(place.file), canon: pageContext.route, ctx, listHides })
  sectionRecordToFile({
    page,
    filePath: place.file,
    record: { ...section, hidden: record.hidden === true },
    sourceLocale: ctx?.sourceLocale,
    collector: ctx?.collector,
    dataModel: ctx?.dataModel,
    impliedType: ctx?.sectionType,
    freeformRelPath: buildFreeformPath({ stableId }, pageContext),
    freeformCandidates: freeformPathsFor({ stableId }, pageContext),
    writeId: stableId !== name,
    context: translationContext({ stableId }, pageContext.route, ctx?.exclude),
    media: ctx?.media ?? null,
    sameFile: ctx?.sameFile ?? null,
    fileLinks: ctx?.fileLinks ?? null,
  })
  report.sections.push(place.file)
  return true
}

/**
 * An atomic page's settings as its frontmatter says them (`site/page-settings.js`), by the inverse a
 * `page.yml` is written by (`pageRecordToYml`): each page key, `undefined` for one the page does not
 * have, so the file's is removed. Its localized URL segments are added and never removed, as a
 * `page.yml`'s are (`pageSlugToYml`).
 *
 * Its `title:` is kept as the author wrote it: a file that holds one keeps it, holding the page's
 * title, and a file that holds none gains one only where its first heading, else its name, does not
 * give the title. So a pull of what was pushed leaves the file as it was, and a title the author fixed
 * in the file stays fixed when the heading changes. ⛔ Until 2026-11-08 a `title:` equal to the
 * heading's was removed, a change nobody made, after which the heading named the page.
 *
 * @returns {object}
 */
function atomicPageSettings(record, { name, sourceLocale, existing, canon, ctx, listHides = false }) {
  const slug = pageSlugToYml(record, canon, existing, sourceLocale, ctx)
  const yml = pageRecordToYml(record, null, sourceLocale, existing, { slug, listHides })
  const out = {}
  for (const key of ATOMIC_PAGE_KEYS) out[key] = yml[key]
  if (existing?.title === undefined && out.title === mdPageImpliedTitle(record, { name, sourceLocale })) out.title = undefined
  if (out.slug === undefined && existing?.slug !== undefined) out.slug = existing.slug
  if (out.subroutes === undefined && existing?.subroutes !== undefined && !managedPageKeys(ctx).has('subroutes')) out.subroutes = existing.subroutes
  return out
}

export { pageDirName }

// Pass 1 — write + relocate every page dir, its page.yml/folder.yml, and its
// section files, recursing into children. No deletes happen here. `routePrefix`
// accumulates the slug-path route (for the free-form translation path; matches the
// producer's slugPath, normalizeRouteForPath strips any leading slash on both).
function writePagesTree(pages, pagesDir, sourceLocale, report, ctx, routePrefix = '', list = null, canonParent = '/', levelMode = 'sections') {
  // A route the files give two pages for, and the pages the app has here and the files do not.
  let twice = false
  const notHere = new Set()
  list = listAsNamed(list, ctx.names?.get(routePrefix))
  // What a strict `pages:` list keeps out of the menus stays the list's to say.
  const plan = strictListPlan({ pages, list, ctx, routePrefix, levelMode, sourceLocale, homepage: routePrefix ? null : ctx.homepage })
  for (const record of pages || []) {
    const listHides = plan?.out.has(record) ?? false
    const slug = unwrapLocalized(record.slug, sourceLocale) // localized {lang:value} → canonical
    const route = routePrefix ? `${routePrefix}/${slug}` : slug
    let place = placeOf(ctx, record, route, pagesDir, levelMode, sourceLocale)
    // A mount's own route the files cannot say where the app put it (`followMountRoutes`).
    if (ctx.heldMounts?.has(record.$uuid)) place = { kind: 'cannot', what: ['a mounted route where a mount cannot sit, or by a name another page holds'] }
    ctx.places?.set(record, place)
    // ⭐ A PAGE THE PULL MAY NOT OR CANNOT WRITE IS LEFT ALONE — a mount's, a route the files give two
    // pages for (`page-files.js`), a page its folder-mode level cannot hold as a file. Its children too:
    // a mount's are the mount's.
    if (place.kind === 'mounted' || place.kind === 'twice' || place.kind === 'cannot') {
      keepWhereTheFilesAre(ctx, subtreeUuids(record))
      report.leftAlone?.push(...subtreeRoutes(record, route, sourceLocale))
      // ⭐ Each with its items, for the pull to bank by its outcome: a mount's page lets the folder win, and
      // one the files cannot hold is held at the version this copy last agreed on.
      // A mount's are named page by page, each with its own items, so a pull can say which the app changed.
      if (place.kind === 'mounted') report.mountedPages?.push(...subtreePages(record, route, sourceLocale))
      else report.held?.push({ route, uuids: subtreeUuids(record), what: place.kind === 'twice' ? ['two pages on one route'] : place.what })
      if (place.kind === 'twice') twice = true
      if (place.kind === 'cannot') notHere.add(record)
      continue
    }
    // The route the build gives the page (`buildRouteOf`, the push's rule): an index page takes its
    // parent's, a parametric one is `:<param>`.
    const canon = buildRouteOf(record, canonParent, sourceLocale)

    // Capture target-locale translations of the page's localized scalars; the
    // source value goes inline into page.yml below (pageRecordToYml unwraps it). In the page's
    // context, as the build translates them (`<route>:_meta`), so an override for one page comes back.
    // Each a plain-text field: the push sends a translation's words (`site.js::localizePageMeta`).
    const meta = pageMetaContext(canon, ctx.exclude)
    const text = { plainText: true }
    ctx.collector?.add(record.title, meta, text)
    ctx.collector?.add(record.label, meta, text)
    ctx.collector?.add(record.description, meta, text)
    ctx.collector?.add(record.og_title, meta, text)
    ctx.collector?.add(record.og_description, meta, text)
    // keywords is a localized ARRAY — capture each element's target locales.
    if (Array.isArray(record.keywords)) record.keywords.forEach((kw) => ctx.collector?.add(kw, meta, text))
    else ctx.collector?.add(record.keywords, meta, text)

    // Addressed as the push addresses it: its free-form translations and its translations' contexts
    // are keyed by the build's route. ⛔ Until 2026-09-26 this was the slug path — `home` for a
    // homepage the build reads at `/`.
    const pageContext = { route: canon, id: record.stable_id }

    if (place.kind === 'md') {
      if (!writeMdPage({ record, place, route, ctx, report, pageContext, sourceLocale, listHides }) && !existsSync(place.file)) notHere.add(record)
      continue
    }
    const pageDir = place.dir
    // ⭐ A writable mount's own route is where the site's `paths:` puts it (`followMountRoutes`).
    const mount = place.mount ?? null
    const form = formOf(ctx, record, route, place, levelMode)
    ctx.forms?.set(record, form)
    if (!mount) leaveOldForm(ctx, record, pageDir)

    let sectionsArray = []
    let filesGiveOrder = false
    let filesGiveTopOrder = false
    if (form === 'sections' && Array.isArray(record.page_sections)) {
      const r = pageSectionsToFiles({ pageDir, pageSections: record.page_sections, ctx, pageContext })
      sectionsArray = r.sections
      filesGiveOrder = r.filesGiveOrder
      filesGiveTopOrder = r.filesGiveTopOrder
      report.sections.push(...r.written)
    } else if (Array.isArray(record.page_sections) && record.page_sections.length) {
      // ⛔ An atomic-parent holds no section: its directory's `.md` files are its child pages. One the app
      // gives it is held, and the page and its child pages are written as they are. Until 2026-11-04 it was
      // dropped, and the next push removed it from the site.
      const uuids = record.page_sections.flatMap((s) => subtreeUuids(s))
      keepWhereTheFilesAre(ctx, uuids)
      report.held?.push({ route, uuids, what: ['a section, which an atomic-parent holds none of'] })
      report.leftAlone?.push(route)
    }

    if (mount) {
      const config = mountRouteConfig(mount)
      const existing = config.read()
      const pageSlug = pageSlugToYml(record, canon, existing, sourceLocale, ctx)
      const yml = pageRecordToYml(record, sectionsArray, sourceLocale, existing, { isRoot: true, slug: pageSlug, filesGiveOrder, filesGiveTopOrder, listHides })
      report.pages.push(...config.write(changedSettings(existing, yml, managedPageKeys(ctx))))
      // Its pages are the mounted folder's, read in the mode the route gives them.
      const list = { pages: config.read().pages, write: (next) => config.write({ pages: next }) }
      writePagesTree(record.$children || [], mount.dir, sourceLocale, report, ctx, route, list, canon, mount.childMode)
      continue
    }

    const ymlName = form === 'pages' ? 'folder.yml' : 'page.yml'
    const ymlPath = join(pageDir, ymlName)
    // ⭐ THE APP'S SWITCH ON AN EMPTY PAGE (`formOf`): its config file takes the other name, as the author
    // wrote it, so the directory is read in the form the app made it — folder mode for an atomic-parent.
    const oldYmlPath = join(pageDir, ymlName === 'folder.yml' ? 'page.yml' : 'folder.yml')
    if (existsSync(oldYmlPath) && !existsSync(ymlPath)) {
      renameSync(oldYmlPath, ymlPath)
      report.deleted.push(oldYmlPath)
    }
    // Merge (not full-dump) so author-added keys survive a pull; the projector
    // owns only PAGE_YML_MANAGED_KEYS.
    const existing = readAuthoredYaml(ymlPath)
    const pageSlug = pageSlugToYml(record, canon, existing, sourceLocale, ctx)
    const yml = pageRecordToYml(record, sectionsArray, sourceLocale, existing, { isRoot: !routePrefix, slug: pageSlug, filesGiveOrder, filesGiveTopOrder, listHides })
    // ⭐ A `page.yml` with nothing to say is not created: the build reads an empty one as none
    // (`content-collector.js::readFolderConfig`). ⛔ Until 2026-10-08 a pull wrote `{}` into every page
    // whose folder had none. An empty `folder.yml` is written only where its presence is what puts the
    // folder in folder mode: not in a folder-mode level, where the folder is in folder mode without it.
    // ⛔ Until 2026-11-04 a pull of what was pushed wrote one into every such folder.
    if (Object.keys(yml).length === 0 && !existsSync(ymlPath) && (ymlName === 'page.yml' || levelMode === 'pages')) {
      writePagesTree(record.$children || [], pageDir, sourceLocale, report, ctx, route, parentOrderList(ymlPath), canon, folderModeOf(pageDir, levelMode))
      continue
    }
    writeMergedYaml(ymlPath, yml, managedPageKeys(ctx))
    report.pages.push(ymlPath)

    // Its children are read in the mode the build reads its folder in now, its config just written.
    writePagesTree(record.$children || [], pageDir, sourceLocale, report, ctx, route, parentOrderList(ymlPath), canon, folderModeOf(pageDir, levelMode))
  }
  // ⭐ A LEVEL IS IN THE APP'S ORDER WHATEVER OF ITS PAGES A PULL LEAVES ALONE. Where a page sits among the
  // others is the site's to say, a mounted folder's too, and it is said in the site's own files; a page the
  // files do not have here has no place in it. ⛔ Until 2026-12-28 one page left alone kept the whole level in
  // the order its files gave, so on a site with a mount the pull cannot write into, an order set in the app
  // never came back, and the next push undid it.
  //
  // Two levels still keep theirs: one with two pages for a route, which no order can tell apart, and a strict
  // list with a page of the app's its files do not have, which it would have to name. A page the app shows
  // joins such a list, which would otherwise keep it out of the menus.
  if (twice || (plan && notHere.size)) {
    if (plan?.joins.length) list.write([...list.pages, ...plan.joins])
  } else if (plan?.fallback) list.write(['...', ...plan.all])
  else if (plan) {
    if (plan.changed) list.write(plan.names)
  } else {
    const here = (pages || []).filter((record) => !notHere.has(record))
    reconcileLevelOrder({ pages: here, pagesDir, sourceLocale, list, homepage: routePrefix ? null : ctx.homepage, ctx, levelMode })
  }
}

// The items of a page and everything below it — its own, its sections', its pages' — by `$uuid`.
function subtreeUuids(record) {
  const out = []
  const walk = (r) => {
    if (typeof r?.$uuid === 'string') out.push(r.$uuid)
    for (const s of r?.page_sections || []) walk(s)
    for (const c of r?.$children || []) walk(c)
  }
  walk(record)
  return out
}

// ⭐ WHAT A PULL LEAVES ALONE STAYS WHERE THE FILES KEEP IT. A page the app moved where the files cannot
// hold it is not written there, so its files at the old place are the files' version of it, and the prune
// must keep them: found by where this copy's sync state has it. ⛔ Until 2026-11-04 the prune took them: a page
// of two sections moved into an atomic-parent was held there and deleted where it was.
function keepWhereTheFilesAre(ctx, uuids) {
  if (!ctx?.kept) return
  for (const uuid of uuids) {
    const path = oldPlace(ctx, uuid) ?? sectionFileOf(ctx, uuid)
    if (path) ctx.kept.add(path)
  }
}

// Whether a folder is, or holds, a path the prune must keep (`keepWhereTheFilesAre`).
function holdsKept(ctx, dir) {
  for (const path of ctx?.kept ?? []) if (path === dir || path.startsWith(dir + sep)) return true
  return false
}

// This copy's sync state with each mounted route renamed in this pull under its new name.
function itemsUnder(items, renamed) {
  if (!items || !renamed.size) return items
  return Object.fromEntries(Object.entries(items).map(([path, uuid]) => {
    const [top, segment, ...rest] = path.split('/')
    return [top === 'pages' && renamed.has(segment) ? [top, renamed.get(segment), ...rest].join('/') : path, uuid]
  }))
}

// A mount's segment, as `resolveMounts` takes one: a simple name, with no dot or underscore before it.
const MOUNT_SEGMENT = /^[^/._][^/]*$/

/**
 * ⭐ A MOUNT'S OWN ROUTE, RENAMED OR REMOVED IN THE APP, is said where the files say that route: its
 * key in `site.yml`'s `paths:`, and its local folder. Renamed, both follow; removed, the mount leaves
 * the site, its key and its local folder, where the pull prunes. The mounted folder is never touched:
 * nothing asked for its files to go, and `paths:` still points where it did. A route the files cannot
 * say — moved below another page, where a mount cannot sit, or renamed to a name another page holds —
 * is held whole. The route is known by its item, as the backend knows it (`sync.json`'s `items`), so
 * one this copy never saw is no mount's.
 * ⛔ Until 2026-11-04 a renamed one was written as a new page of the site's own: a copy of every
 * mounted page beside the mount, under the new name, which the next push sent too. A removed one was
 * left, and the next push put it back.
 *
 * @returns {{ siteYml: object, renamed: Map<string, string>, held: Set<string> }} the site config as it
 *   now stands, each mount's segment renamed to its new one, and the items of the routes held
 */
function followMountRoutes({ siteRoot, siteYml, pagesDir, document, items, sourceLocale, prune, report }) {
  const out = { siteYml, renamed: new Map(), held: new Set() }
  const declared = mountEntriesOf(siteYml?.paths)
  if (!declared.length || !Object.keys(items || {}).length) return out
  const roots = document?.pages || []
  const slugOf = (record) => unwrapLocalized(record?.slug, sourceLocale)
  const anywhere = (records, uuid) => (records || []).some((r) => r?.$uuid === uuid || anywhere(r?.$children, uuid))
  let paths = { ...siteYml.paths }
  let changed = false
  for (const [segment] of declared) {
    if (roots.some((r) => slugOf(r) === segment)) continue // where it was
    const uuid = items[`pages/${segment}/folder.yml`] ?? items[`pages/${segment}/page.yml`]
    if (typeof uuid !== 'string') continue
    const record = roots.find((r) => r?.$uuid === uuid)
    const stub = join(pagesDir, segment)
    if (record) {
      const to = slugOf(record)
      if (typeof to !== 'string' || !MOUNT_SEGMENT.test(to) || `pages/${to}` in paths || existsSync(join(pagesDir, to))) {
        out.held.add(uuid)
        continue
      }
      // The key renamed where it stands, its value as written.
      paths = Object.fromEntries(Object.entries(paths).map(([key, value]) => [key === `pages/${segment}` ? `pages/${to}` : key, value]))
      if (existsSync(stub)) {
        renameSync(stub, join(pagesDir, to))
        report.renamed.push({ from: stub, to: join(pagesDir, to) })
      }
      out.renamed.set(segment, to)
      report.mountRoutes.push({ from: segment, to })
      changed = true
    } else if (anywhere(roots, uuid)) {
      out.held.add(uuid)
    } else if (prune) {
      delete paths[`pages/${segment}`]
      if (existsSync(stub)) {
        rmSync(stub, { recursive: true, force: true })
        report.deleted.push(stub)
      }
      report.mountRoutes.push({ from: segment, to: null })
      changed = true
    }
  }
  if (!changed) return out
  writeSitePaths(siteRoot, paths)
  out.siteYml = readAuthoredYaml(join(siteRoot, 'site.yml'))
  return out
}

// ⭐ THE PAGES THE SITE'S FILES ARE, for the links a file writes as files (`site/file-links.js`): each page
// of the document at the files the file map keeps it in — an `.md` page's own, a page folder's section
// files as the writer finds them — so a pull reads a file's links as the push does, and writes them back
// as the file wrote them.
function pageFileTargets(ctx, pages, sourceLocale) {
  const out = []
  const contentOf = (section) => (isProseMirrorDoc(section?.content) ? section.content : unwrapLocalized(section?.content, sourceLocale))
  const walk = (records, prefix, parentCanon) => {
    for (const record of records || []) {
      const route = prefix ? `${prefix}/${unwrapLocalized(record.slug, sourceLocale)}` : unwrapLocalized(record.slug, sourceLocale)
      const canon = buildRouteOf(record, parentCanon, sourceLocale)
      const place = ctx.files?.page(route)
      const files = []
      if (place?.kind === 'md' && record.page_sections?.length === 1) {
        const section = record.page_sections[0]
        files.push({ file: place.file, id: recordStableId(section), content: contentOf(section), top: true })
      } else if (place?.kind === 'folder' && (place.mount ? place.mount.mode : ctx.files.levelMode(place.dir)) === 'sections') {
        const bases = sectionFileBases(record.page_sections || [])
        const visit = (list, child) => {
          for (const section of list || []) {
            const file = existingSectionFile(place.dir, bases.get(section), recordStableId(section), { child })
            if (file) files.push({ file, id: recordStableId(section), content: contentOf(section), top: !child })
            visit(section?.$children, true)
          }
        }
        visit(record.page_sections, false)
      }
      if (files.length) out.push({ route: canon, files })
      walk(record.$children, route, canon)
    }
  }
  walk(pages, '', '/')
  return fileLinkTargets(out)
}

// Each page of a subtree by its route, with its own items: the page's, and its sections' with theirs.
function subtreePages(record, route, sourceLocale) {
  const out = []
  const sectionUuids = (s) => [s?.$uuid, ...(s?.$children || []).flatMap(sectionUuids)]
  const walk = (r, at) => {
    out.push({ route: at, uuids: [r.$uuid, ...(r.page_sections || []).flatMap(sectionUuids)].filter((u) => typeof u === 'string') })
    for (const child of r.$children || []) walk(child, `${at}/${unwrapLocalized(child.slug, sourceLocale)}`)
  }
  walk(record, route)
  return out
}

// A page's route and each of its descendants', as `writePagesTree` composes them.
function subtreeRoutes(record, route, sourceLocale) {
  const out = [route]
  for (const child of record.$children || []) {
    out.push(...subtreeRoutes(child, `${route}/${unwrapLocalized(child.slug, sourceLocale)}`, sourceLocale))
  }
  return out
}

// ⭐ A PAGE'S LOCALIZED URL SEGMENTS — the other locales of its `slug` (`localizeRouteSlugs`, the push) —
// go back where the site keeps them: the page's own `slug:` map, or `site.yml`'s `i18n.routeTranslations`
// (`writeRouteTranslations`). A copy that keeps neither — a clone — gets the page's `slug:`, the form the
// docs lead with. ⛔ Until 2026-09-26 they did not travel, and a clone lost every localized URL.
//
// ⚖️ A pull adds and changes these, and never removes one: a page pushed by a CLI from before carries
// none, and reading that as "none" would delete what the author wrote.
function pageSlugToYml(record, canon, existing, sourceLocale, ctx) {
  if (record.is_dynamic) return dynamicOwnSlug(record, existing, sourceLocale)
  const targets = localizedTargets(record.slug, sourceLocale, ctx)
  const own = isPlainRecord(existing?.slug)
  if (!own && ctx.routes?.siteMap && !record.is_index) {
    if (Object.keys(targets).length) ctx.routes.slugs.set(canon, targets)
    return null
  }
  if (!Object.keys(targets).length) return null
  const next = { ...(own ? existing.slug : {}), ...targets }
  return own && stableJson(next) === stableJson(existing.slug) ? null : next
}

// A parametric page's folder is named by its param (`pageDirName`), so its OWN slug — where a page
// made in an app gives it one of its own (`slug: detail`, `param_name: id`) — has no other place on
// disk. It is kept in `page.yml` as a plain string, which the build never reads for a route (only a
// per-language map names URL segments) and the push sends back as the page's slug. A string written
// here before is rewritten to the stored slug, so it is never left stale.
// ⛔ Until 2026-09-30 a pull dropped it, and the next push sent the param in its place: an authored
// value lost on a round trip (`uwx-format.md` § THE ROUND-TRIP LAW).
function dynamicOwnSlug(record, existing, sourceLocale) {
  const own = unwrapLocalized(record.slug, sourceLocale)
  if (typeof own !== 'string' || !own || own === '...path') return null
  if (own !== (record.param_name || own)) return own
  return typeof existing?.slug === 'string' ? own : null
}

// The locales of a pulled localized `slug` other than the source one, in the languages the site has.
function localizedTargets(slug, sourceLocale, ctx) {
  if (!isPlainRecord(slug)) return {}
  return Object.fromEntries(
    Object.entries(slug).filter(([l, v]) => l !== sourceLocale && l !== '@' && !l.startsWith('$') && typeof v === 'string' && v && (ctx?.collector?.has(l) ?? true))
  )
}

// ⭐ WHAT `site.yml` SAYS OF A PAGE BY ITS ADDRESS FOLLOWS THE PAGE: in `i18n:`, its address in each language
// (`routeTranslations`) and a branch the site doesn't translate (`exclude`); in `agents:`, a branch it keeps from
// agents (`exclude`). A pull leaves both keys as the files have them, so nobody else would. ⛔ Until 2026-12-29 a
// page renamed in the app had its new address written beside its old one, both with the one French address, which a
// page made later at the old one would then take, and it was no longer kept from agents.
// ⚠️ `services.search.exclude.routes` names branches too and doesn't follow: a pull writes `services:` as the site
// has it, so the old address would be back with the next one, until a push.
function followAddresses(siteRoot, addressNow) {
  const { i18n, agents } = readAuthoredYaml(join(siteRoot, 'site.yml')) ?? {}
  const moved = (route) => addressNow(route) !== route
  // What is left with nothing goes, since an empty map can't be edited into the file (`editYamlText`).
  const without = (map) => (Object.values(map).some((value) => value !== undefined) ? map : undefined)
  // A list of branches, each by the address it has now; the same list where none moved.
  const branchesNow = (list) => {
    const branches = Array.isArray(list) ? list.map((branch) => [branch, `/${String(branch).replace(/^\/+|\/+$/g, '')}`]) : []
    if (!branches.some(([, route]) => moved(route))) return list
    const now = branches.map(([branch, route]) => (!moved(route) ? branch : String(branch).startsWith('/') ? addressNow(route) : addressNow(route)?.slice(1))).filter(Boolean)
    return now.length ? now : undefined
  }
  if (isPlainRecord(agents)) {
    const exclude = branchesNow(agents.exclude)
    if (exclude !== agents.exclude) writeSiteConfig(siteRoot, { agents: without({ ...agents, exclude }) ?? null })
  }
  if (!isPlainRecord(i18n)) return i18n
  const next = { ...i18n }
  const { routeTranslations } = i18n
  if (isPlainRecord(routeTranslations)) {
    const now = Object.entries(routeTranslations).map(([locale, routes]) => {
      if (!isPlainRecord(routes) || !Object.keys(routes).some(moved)) return [locale, routes]
      return [locale, without(Object.fromEntries(Object.entries(routes).map(([route, own]) => [addressNow(route), own]).filter(([route]) => route !== null)))]
    })
    if (now.some(([locale, routes]) => routes !== routeTranslations[locale])) next.routeTranslations = without(Object.fromEntries(now.filter(([, routes]) => routes !== undefined)))
  }
  if (i18n.exclude !== undefined) next.exclude = branchesNow(i18n.exclude)
  if (stableJson(next) !== stableJson(i18n)) writeSiteConfig(siteRoot, { i18n: without(next) ?? null })
  return next
}

// `site.yml`'s `i18n.routeTranslations`, from the segments the pages carried — each route composed
// as the build composes it. Written only when that changes it, since the write re-dumps `site.yml`.
function writeRouteTranslations(siteRoot, routes) {
  if (!routes?.siteMap || routes.slugs.size === 0) return
  const authored = routes.siteMap
  const next = JSON.parse(JSON.stringify(authored))
  for (const [route, targets] of routes.slugs) {
    for (const locale of Object.keys(targets)) {
      if (!isPlainRecord(next[locale])) next[locale] = {}
      next[locale][route] = composeLocalizedRoute(route, locale, routes.slugs)
    }
  }
  if (stableJson(next) !== stableJson(authored)) writeSiteConfig(siteRoot, { i18n: { routeTranslations: next } })
}

const isPlainRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const stableJson = (value) =>
  JSON.stringify(value, (_, v) => (isPlainRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v))

// ⭐ A STRICT `pages:` LIST KEEPS THE PAGES IT LEAVES OUT OUT OF THE MENUS, AND A PULL LEAVES IT THAT JOB.
// A list without `...` orders the pages it names and keeps the level's other pages routed and out of
// every menu (`strictListNames`), which a push sends as each such page's `hide_in: ['*']`. So a pull
// writes that `*` into the config of no page the list leaves out, unless the author wrote it there too,
// and names in the list what the files need to give the level as the app has it: a page the app shows,
// one it made or showed again, and a page it hides that sits among the pages the list names, or out of
// the order the files give the pages left out, which keeps its own `hideIn: ['*']`. A level the list
// leaves as it is keeps its list as written. ⛔ Until 2026-12-06 a pull wrote that `*` into every page
// the list left out, and a list it rewrote after an order changed in the app named every page, those
// pages included.
//
// ⭐ At the root a strict list's first name is the homepage (`declaredHomepage`). Where the app has put
// another page first, no strict list says the level: it opens with `...`, names every page, and each
// page says its own hiding, as a list of any other kind does (`reconcileLevelOrder`).
//
// Null for a level with no strict list; else the pages whose `*` the list gives (`out`), the names a
// page the app shows adds (`joins`), and the list to write: `names` when it `changed`, `all` when the
// root takes the other form (`fallback`).
function strictListPlan({ pages, list, ctx, routePrefix, levelMode, sourceLocale, homepage }) {
  const listed = strictListNames(list)
  if (!listed || !pages?.length) return null
  const level = pages.map((record) => {
    const slug = unwrapLocalized(record.slug, sourceLocale)
    const place = ctx.files?.page(routePrefix ? `${routePrefix}/${slug}` : slug)
    const found = place?.kind === 'md' || place?.kind === 'folder' || place?.config ? place : null
    // The name the list knows it by: a parametric page's is its directory's, `[slug]`.
    const name = pageDirName(record, sourceLocale)
    // ⭐ A page the list leaves out that the site shows, on a site no push has sent the list's hiding
    // (`ctx.listsHide`): its stored page never had it, so it is the list's to hide, not a page the app
    // showed. Read as the app's, the first pull of a site pushed before 2026-12-06 would name every such
    // page in its list, and the published site would go on showing them.
    // One the app put on this level is a page it shows here, too.
    const stale = !ctx.listsHide && found && !ctx.arrived?.has(record) && !listed.has(name)
    return { record, name, found, hidden: stale || normalizeHideIn({ hideIn: record.hide_in }).includes('*') }
  })
  const all = level.map((p) => p.name)
  const joins = level.filter((p) => !p.hidden && !listed.has(p.name)).map((p) => p.name)
  // The pages the list leaves out: the longest run at the end of the level that it already leaves out,
  // hidden in the app, where the files have them (so their order is the files'), in that order.
  const staysOut = (p) => p.hidden && !listed.has(p.name) && p.found
  let start = level.length
  while (start > 0 && staysOut(level[start - 1])) start--
  while (start < level.length && !inFilesOrder(level.slice(start))) start++
  const out = new Set(level.slice(start).map((p) => p.record))
  const names = all.slice(0, start)
  const raw = (list.pages || []).map(extractItemName).filter(Boolean)
  const homeAfter = (given) => !homepage || !list.homepageAfter || list.homepageAfter(given) === homepage
  // Every page left out: the list stays as written, so long as it still gives the homepage.
  if (names.length === 0) return homeAfter(raw) ? { out, joins, changed: false } : { out: new Set(), joins, all, fallback: true }
  if (!homeAfter(names)) return { out: new Set(), joins, all, fallback: true }
  const had = raw.filter((name) => all.includes(name))
  return { out, joins, names, changed: had.join('\n') !== names.join('\n') || !homeAfter(raw) }
}

// ⭐ A LEVEL'S `pages:` LIST CALLS EACH PAGE WHAT IT IS CALLED NOW (`names`, `page-moves.js`): one renamed in the
// app takes its name there, and one deleted or put elsewhere is no longer named, or the build would say at every
// run that the list names no page. A list that would be left with nothing stays, since it is what hides the rest.
function listAsNamed(list, names) {
  if (!names || !Array.isArray(list?.pages)) return list
  const next = list.pages.flatMap((entry) => {
    const name = extractItemName(entry)
    if (!names.has(name)) return [entry]
    const now = names.get(name)
    return now === null ? [] : [typeof entry === 'string' ? now : { [now]: entry[name] }]
  })
  if (!next.length || stableJson(next) === stableJson(list.pages)) return list
  list.write(next)
  return { ...list, pages: next }
}

// Whether the files give these pages, which a strict list leaves out, in this order: the `.md` pages
// first, by file name (`folderModeChildren`), then the folders by `order:`, number and name (`orderFolders`).
function inFilesOrder(run) {
  const entry = ({ found }) =>
    found.kind === 'md' ? basename(found.file) : found.mount ? found.mount.segment : found.kind === 'mounted' ? found.segment : basename(found.dir)
  const orderOf = ({ found }) => {
    const config = found.mount
      ? mountRouteConfig(found.mount).read()
      : found.config ?? readAuthoredYaml(join(found.dir, 'page.yml')) ?? readAuthoredYaml(join(found.dir, 'folder.yml'))
    return typeof config?.order === 'number' ? config.order : undefined
  }
  const md = run.filter((p) => p.found.kind === 'md').sort((a, b) => compareFilenames(entry(a), entry(b)))
  const folders = orderFolders(
    run.filter((p) => p.found.kind !== 'md').map((p) => ({ p, dirName: entry(p), order: orderOf(p) })),
    null
  ).map((f) => f.p)
  return [...md, ...folders].every((p, i) => p === run[i])
}

// ⭐ A LEVEL'S ORDER IS THE BACKEND'S — the order the pulled document gives its pages, which is the
// order a push read them in, or the one the app set since. A level whose own config already gives it
// is left as it is; otherwise it is said the way the level says it: its `pages:` list, in that order,
// or else `order:` on each page. ⛔ Until 2026-09-26 a pull wrote neither: a clone's menus came back in
// filename order (measured on the `international` and `marketing` templates), and an order changed in
// the app was undone by the next push.
//
// ⭐ `order:` goes on the fewest pages that give the order. The build puts the numbered pages first and
// the rest after them by filename (`orderFolders`), so the pages at the END that are already in
// filename order, and carry no `order:`, need none — the way `international` numbers four pages and
// leaves `404` and `home` to follow. ⛔ The first version of this numbered every page of the level.
function reconcileLevelOrder({ pages, pagesDir, sourceLocale, list, homepage = null, ctx = null, levelMode = 'sections' }) {
  // Each page by the entry the files keep it as (`places`): `2-about`, `1-install.md`, a writable
  // mount's route by its segment — each with how its `order:` is read and written.
  const level = (pages || []).map((r) => {
    const place = ctx?.places?.get(r)
    if (place?.kind === 'md') {
      const own = parse(place.file).name
      return { md: true, dirName: basename(place.file), name: parseNumericPrefix(own).name || own }
    }
    if (place?.mount) {
      const config = mountRouteConfig(place.mount)
      return { md: false, dirName: place.mount.segment, name: place.mount.segment, readOrder: () => config.read().order, writeOrder: (n) => config.write({ order: n }) }
    }
    // A read-only mount's says its order, and takes none: the level's list says it (`listed`, below).
    if (place?.kind === 'mounted') return { md: false, dirName: place.segment, name: place.segment, readOrder: () => place.config?.order, writeOrder: null }
    const dirName = place?.kind === 'folder' ? basename(place.dir) : pageDirName(r, sourceLocale)
    const yml = join(pagesDir, dirName, ctx?.forms?.get(r) === 'pages' ? 'folder.yml' : 'page.yml')
    return { md: false, dirName, name: parseNumericPrefix(dirName).name, readOrder: () => readAuthoredYaml(yml)?.order, writeOrder: (n) => writeMergedYaml(yml, { order: n }, ['order']) }
  })
  if (level.length < 2) return
  if (levelMode === 'pages') return reconcileFolderModeOrder({ level, pagesDir, list, homepage })
  const folders = level.map(({ dirName, name, readOrder }) => {
    const order = readOrder()
    return { dirName, name, order: typeof order === 'number' ? order : undefined }
  })
  const ordered = orderFolders(folders, list?.pages).map((f) => f.dirName)
  if (ordered.join('\n') === level.map((l) => l.dirName).join('\n')) return
  const parsed = Array.isArray(list?.pages) ? parseWildcardArray(list.pages) : null
  const listed = (parsed && parsed.mode !== 'all') || level.some(({ writeOrder }) => !writeOrder)
  if (listed) {
    const names = folders.map((f) => f.name)
    // A root list's first entry is the homepage; when the backend's order does not open with it, the
    // list opens with `...`, and `index:` names it (`siteContentDocumentToProject`).
    if (homepage && names[0] !== homepage) list.write(['...', ...names])
    else list.write(parsed?.mode === 'strict' ? names : [...names, '...'])
    return
  }
  // The unnumbered tail: the longest run at the end in filename order, none of it numbered.
  const inWire = level.map(({ dirName }) => folders.find((f) => f.dirName === dirName))
  let tail = inWire.length
  while (tail > 0) {
    const candidate = inWire.slice(tail - 1)
    if (candidate[0].order !== undefined) break
    const byName = orderFolders(candidate, null).map((f) => f.dirName)
    if (byName.join('\n') !== candidate.map((f) => f.dirName).join('\n')) break
    tail--
  }
  level.slice(0, tail).forEach(({ writeOrder }, i) => writeOrder(i + 1))
}

// ⭐ A FOLDER-MODE LEVEL'S ORDER IS ONE LIST over its `.md` pages and its folders, as the build orders
// them (`folderModeChildren`): when the files no longer give the backend's order, the level's `pages:`
// says it, in its own config. A page's `order:` cannot — an `.md` page has no config to hold one — and
// renaming numbered files would move every page's file for one change.
function reconcileFolderModeOrder({ level, pagesDir, list, homepage }) {
  let entries = []
  try {
    entries = readdirSync(pagesDir)
  } catch {
    return
  }
  const config = { pages: list?.pages }
  const mine = new Set(level.filter((l) => l.md).map((l) => l.dirName))
  const files = folderModePageFiles(entries, config).files.filter((f) => mine.has(f.file)).map((f) => ({ name: f.name, entry: f.file }))
  const folders = orderFolders(
    level.filter((l) => !l.md).map(({ dirName, name, readOrder }) => {
      const order = readOrder()
      return { dirName, name, order: typeof order === 'number' ? order : undefined, entry: dirName }
    }),
    list?.pages
  )
  const given = folderModeChildren(files, folders, config).map((c) => c.entry)
  if (given.join('\n') === level.map((l) => l.dirName).join('\n')) return
  const names = level.map((l) => l.name)
  const parsed = Array.isArray(list?.pages) ? parseWildcardArray(list.pages) : null
  // A root list's first entry is the homepage (`reconcileLevelOrder`), so one that does not open with it opens with `...`.
  if (homepage && names[0] !== homepage) list?.write(['...', ...names])
  else list?.write(parsed?.mode === 'strict' ? names : [...names, '...'])
}

// The `pages:` list a level is ordered by, and how to rewrite it. The root's is the site config's,
// else the pages directory's own (`rootOrderConfig`, the build's rule); any other level's is its
// parent page's.
function rootOrderList(siteRoot, pagesDir) {
  const site = readAuthoredYaml(join(siteRoot, 'site.yml')) || {}
  const dirConfig = ['folder.yml', 'page.yml'].map((f) => join(pagesDir, f)).find((f) => existsSync(f)) || null
  const { pages, homepage } = rootOrderConfig({ pages: site.pages, index: site.index }, (dirConfig && readAuthoredYaml(dirConfig)) || {})
  const inSite = Array.isArray(site.pages) && site.pages.length > 0
  return {
    pages,
    homepage,
    // The homepage the files give once a strict list names `names` (`rootOrderConfig`): its first, unless
    // the list is the pages directory's own and the site names one with `index:`.
    homepageAfter: (names) => (inSite || !site.index ? names[0] : site.index),
    write: (next) => (inSite || !dirConfig ? writeSiteConfig(siteRoot, { pages: next }) : writeMergedYaml(dirConfig, { pages: next }, ['pages'])),
  }
}
function parentOrderList(ymlPath) {
  return { pages: readAuthoredYaml(ymlPath)?.pages, write: (next) => writeMergedYaml(ymlPath, { pages: next }, ['pages']) }
}

// Every section FILE base in a page's section tree. Nested children are written as
// flat `<base>.md` files in the SAME page dir, so all are kept on prune. Uses the
// safe filename (= stableId when safe) so the keep-set matches the files on disk.
function collectSectionFileBases(pageSections) {
  return new Set(sectionFileBases(pageSections).values())
}

// Pass 2 — prune orphan section files (per page dir) and orphan page dirs (per
// level), AFTER every relocation in pass 1. A level left empty loses only what this copy has seen the
// backend hold there, and a document with no page at all takes none: a site has one, so that document
// is not the site's.
function prunePagesTree(pages, pagesDir, sourceLocale, report, ctx = null, routePrefix = '', levelMode = 'sections') {
  // Each incoming page by the entry the files keep it as (`places`): a folder's name, an `.md` page's file.
  const incomingDirs = new Set()
  const incomingFiles = new Set()
  for (const record of pages || []) {
    const slug = unwrapLocalized(record.slug, sourceLocale)
    const route = routePrefix ? `${routePrefix}/${slug}` : slug
    const place = ctx?.places?.get(record) ?? { kind: 'folder', dir: join(pagesDir, pageDirName(record, sourceLocale)) }
    if (place.kind === 'md') incomingFiles.add(basename(place.file))
    else if (place.kind === 'twice') {
      for (const dir of place.dirs) incomingDirs.add(basename(dir))
      for (const file of place.files) incomingFiles.add(basename(file))
    } else incomingDirs.add(place.mount ? place.mount.segment : place.kind === 'folder' ? basename(place.dir) : pageDirName(record, sourceLocale))
    // Left alone by pass 1 — and an `.md` page has nothing below it — so nothing of it is pruned.
    if (place.kind !== 'folder') continue
    const pageDir = place.dir
    if (ctx?.forms?.get(record) === 'sections') {
      // The files pass 1 wrote into — the author's own names among them — else the names it would give.
      const keep = ctx?.sectionFiles?.get(pageDir) || collectSectionFileBases(record.page_sections)
      const only = keep.size > 0 ? null : seenSectionFiles(ctx, pageDir, ctx?.itemRoutes?.get(record.$uuid) ?? route)
      pruneOrphanSectionFiles(pageDir, keep, report, ctx?.kept, only)
    }
    // A writable mount's pages are in the mounted folder (`page-files.js`).
    if (place.mount) prunePagesTree(record.$children || [], place.mount.dir, sourceLocale, report, ctx, route, place.mount.childMode)
    else prunePagesTree(record.$children || [], pageDir, sourceLocale, report, ctx, route, folderModeOf(pageDir, levelMode))
  }
  // A page the app moved that changed form, as this level kept it (`leaveOldForm`): it goes, even from a
  // level left with no page of its own, since the page itself was written where it lands. Unless another
  // page is there by now.
  const taken = new Set([...incomingDirs, ...incomingFiles].map((name) => join(pagesDir, name)))
  for (const p of ctx?.formerly ?? []) {
    if (dirname(p) !== pagesDir || taken.has(p) || !existsSync(p) || holdsKept(ctx, p) || ctx.files?.holds?.(p)) continue
    if (statSync(p).isDirectory()) report.pagesRemoved.push(p)
    rmSync(p, { recursive: true, force: true })
    report.deleted.push(p)
  }
  const noneLeft = incomingDirs.size === 0 && incomingFiles.size === 0
  if (noneLeft && !routePrefix) return
  if (levelMode === 'pages') pruneOrphanPageFiles(pagesDir, incomingFiles, report, routePrefix, ctx)
  // A mounted route's local folder is never an orphan, whatever the document holds: what it
  // presents is another repository's (`page-files.js`).
  if (!routePrefix) for (const segment of ctx?.files?.mounted ?? []) incomingDirs.add(segment)
  // ⛔ Nor is a folder that holds a folder-mode page, whatever the document holds: until 2026-11-04 a
  // document without that folder's own page removed it whole, its `.md` pages with it.
  const only = noneLeft ? seenPageDirs(ctx, routePrefix) : null
  pruneOrphanPageDirs(pagesDir, incomingDirs, report, (dir) => Boolean(ctx?.files?.holds?.(dir)) || holdsKept(ctx, dir), only)
}

/**
 * Where each layout section lives, relative to the layout folder — the ONE placement,
 * shared by the pull (`projectLayout`) and the site diff's unit keys (`site-diff.js`).
 *
 * The inverse of `readLayoutFolder` (`../site/layout-folder.js`): an area with one
 * section is a file — `<area>.md` in the default layout, `<layout>/<area>.md` in a
 * named one — and an area with several is a folder of prefixed files,
 * `<layout>/<area>/<n>-<id>.md`, with `default/<area>/` for the default layout.
 * A layout name is compared regardless of case, as the runtime matches it.
 *
 * @param {Array<object>} layoutSections - `layout_sections` records, in order
 * @returns {Array<{ record: object, relPath: string }>}
 */
export function layoutSectionPaths(layoutSections) {
  const groups = new Map()
  for (const record of layoutSections || []) {
    const area = record?.area || recordStableId(record)
    if (!area) continue
    const named = typeof record.layout_name === 'string' && record.layout_name && record.layout_name.toLowerCase() !== 'default'
    const layout = named ? record.layout_name : 'default'
    const key = `${layout.toLowerCase()}/${area}`
    if (!groups.has(key)) groups.set(key, { layout, area, records: [] })
    groups.get(key).records.push(record)
  }
  const out = []
  for (const { layout, area, records } of groups.values()) {
    if (records.length === 1) {
      out.push({ record: records[0], relPath: layout === 'default' ? `${area}.md` : `${layout}/${area}.md` })
      continue
    }
    records.forEach((record, i) => {
      const id = recordStableId(record) || `s${i + 1}`
      out.push({ record, relPath: `${layout}/${area}/${i + 1}-${safeStableIdFilename(id)}.md` })
    })
  }
  return out
}

// The key an area is held under on both sides: its layout's name as the runtime compares it.
const layoutAreaKey = (layout, area) => `${layoutNameKey(layout || DEFAULT_LAYOUT)}/${area}`

// The areas the author's layout folder holds, by key — read by the build's own reader, so found
// wherever the build finds them. None for a folder the build refuses.
function authoredLayoutAreas(layoutBaseDir) {
  let areas = []
  try {
    areas = readLayoutFolderSync(layoutBaseDir, { onWarning: () => {} })
  } catch {
    areas = []
  }
  return new Map(areas.map((area) => [layoutAreaKey(area.layout, area.area), area]))
}

// The layout and area a placement names, and the section's id where it names one.
function placementOf(relPath) {
  const parts = relPath.split('/')
  const name = (file) => basename(file, extname(file))
  if (parts.length === 1) return { layout: DEFAULT_LAYOUT, area: name(parts[0]), id: null }
  if (parts.length === 2) return { layout: parts[0], area: name(parts[1]), id: null }
  return { layout: parts[0], area: parts[1], id: fileSectionName(parts[2]) }
}

/**
 * ⭐ THE FILES THE AUTHOR KEEPS A LAYOUT'S SECTIONS IN — the area found by the build's own reader
 * (`readLayoutFolderSync`): one file, at the root or in its layout's folder (`default/footer.md`), or a
 * folder of section files numbered as the author numbers them. Each placed section → its file: the
 * author's where the area holds exactly the incoming sections, by name and in order; else the place
 * `layoutSectionPaths` gives it, as for a clone.
 * ⛔ Until 2026-10-08 every section went to that place, so a pull into the copy that pushed moved
 * `layout/default/footer.md` to `layout/footer.md` and renumbered `0-alert.md` and `1-header.md` as
 * `1-alert.md` and `2-header.md` — beside the old files, or, pruning, in place of them.
 */
function authoredLayoutFiles(layoutBaseDir, placed) {
  const areas = authoredLayoutAreas(layoutBaseDir)
  const byArea = new Map()
  for (const entry of placed) {
    const { layout, area } = placementOf(entry.relPath)
    const key = layoutAreaKey(layout, area)
    if (!byArea.has(key)) byArea.set(key, [])
    byArea.get(key).push(entry)
  }
  const fileOf = new Map()
  for (const [key, entries] of byArea) {
    const area = areas.get(key)
    let files = null
    if (area?.form === 'file' && entries.length === 1) files = [area.files[0]]
    else if (area?.form === 'folder' && area.files.length === entries.length) {
      const named = area.files.every((file, i) => fileSectionName(file) === recordStableId(entries[i].record))
      if (named) files = area.files
    }
    entries.forEach((entry, i) => fileOf.set(entry, files ? join(area.dir, files[i]) : join(layoutBaseDir, entry.relPath)))
  }
  return fileOf
}

/**
 * The file a layout unit — a `layoutSectionPaths` place, relative to the layout folder — is on disk:
 * that place, else the author's file for the same section (`authoredLayoutFiles`). For a reader that
 * maps a unit to the file a pull wrote it to (`uniweb`'s `unitFilesOf`).
 *
 * @param {string} layoutBaseDir - the site's layout folder
 * @param {string} relPath - the unit's place, as `layoutSectionPaths` gives it
 * @returns {string} an absolute path
 */
export function layoutUnitFile(layoutBaseDir, relPath) {
  const placed = join(layoutBaseDir, relPath)
  if (existsSync(placed)) return placed
  const { layout, area, id } = placementOf(relPath)
  const found = authoredLayoutAreas(layoutBaseDir).get(layoutAreaKey(layout, area))
  if (!found) return placed
  const file = found.form === 'file' || found.files.length === 1 ? found.files[0] : found.files.find((f) => fileSectionName(f) === id)
  return file ? join(found.dir, file) : placed
}

// Delete orphan layout section files not in `keep` — at every depth the layout
// folder reader reads (`<area>.md`, `<layout>/<area>.md`, `<layout>/<area>/*.md`) —
// and remove an area or layout folder left empty. Only files the reader treats as
// sections are touched: `_`-prefixed drafts, READMEs and `_`/`.` folders are left alone. Of `only`, when
// it is given.
function pruneOrphanLayout(layoutBaseDir, keep, report, only = null) {
  if (!existsSync(layoutBaseDir)) return
  const pruneSectionFiles = (dir) => {
    for (const f of readdirSync(dir)) {
      const fp = join(dir, f)
      if (isMarkdownFile(f) && statSync(fp).isFile() && !keep.has(fp) && (!only || only.has(fp))) {
        unlinkSync(fp)
        report.deleted.push(fp)
      }
    }
  }
  const removeIfEmpty = (dir) => {
    if (readdirSync(dir).length === 0) {
      rmSync(dir, { recursive: true, force: true })
      report.deleted.push(dir)
    }
  }
  pruneSectionFiles(layoutBaseDir)
  for (const entry of readdirSync(layoutBaseDir)) {
    const layoutDir = join(layoutBaseDir, entry)
    if (isIgnoredFolder(entry) || !statSync(layoutDir).isDirectory()) continue
    pruneSectionFiles(layoutDir)
    for (const sub of readdirSync(layoutDir)) {
      const areaDir = join(layoutDir, sub)
      if (isIgnoredFolder(sub) || !statSync(areaDir).isDirectory()) continue
      pruneSectionFiles(areaDir)
      removeIfEmpty(areaDir)
    }
    removeIfEmpty(layoutDir)
  }
}

// Project layout_sections → layout/**. TWO PASSES (like projectPages): pass 1
// writes + relocates each file (uuid-anchored, so an app-side (layout_name, area)
// change is a move, not delete + create); pass 2 prunes orphan files + emptied
// layout and area folders. With no section left, only those this copy has seen the backend hold go.
function projectLayout(layoutSections, layoutBaseDir, report, prune, ctx) {
  const written = []
  const placed = layoutSectionPaths(layoutSections)
  const fileOf = authoredLayoutFiles(layoutBaseDir, placed)
  for (const entry of placed) {
    const { record } = entry
    const filePath = fileOf.get(entry)
    // A relocation into a new area folder needs the folder first.
    mkdirSync(dirname(filePath), { recursive: true })
    moveSectionFile(ctx, record.$uuid, filePath)
    // Its free-form translation lives at the area's route, as the build reads it (`layoutAreaRoute`).
    const stableId = recordStableId(record)
    const page = { route: layoutAreaRoute(record.layout_name, record.area || stableId) }
    sectionRecordToFile({
      filePath,
      record,
      sourceLocale: ctx?.sourceLocale,
      collector: ctx?.collector,
      dataModel: ctx?.dataModel,
      impliedType: ctx?.sectionType,
      writeId: fileSectionName(filePath) !== stableId,
      freeformRelPath: stableId ? buildFreeformPath({ stableId }, page) : null,
      freeformCandidates: stableId ? freeformPathsFor({ stableId }, page) : null,
      context: translationContext({ stableId }, page.route),
      media: ctx?.media ?? null,
      sameFile: ctx?.sameFile ?? null,
    })
    report.layout.push(filePath)
    written.push(filePath)
    ctx?.written?.add(filePath)
  }
  if (!prune) return
  const only = written.length > 0 ? null : new Set((ctx?.seenLayout ?? []).map((unit) => layoutUnitFile(layoutBaseDir, unit)))
  pruneOrphanLayout(layoutBaseDir, new Set(written), report, only)
}

/**
 * ⛔ A PULL THAT WOULD DROP CONTENT WRITES NOTHING.
 *
 * A node a markdown file cannot hold is left out of the file it is written to,
 * and the push after the pull then deletes it from the site — with nobody told
 * but a log line. So every section document the projection would write is asked
 * first (`unwritableNodes`, `@uniweb/content-writer`), every locale's included,
 * and the pull stops, naming each section and what it holds.
 * ⛔ Until 2026-10-14 the writer logged one line per type and the pull went on:
 * measured with a button an editor saved as a node, which a pull and a push then
 * deleted.
 *
 * @param {object} document - the `@uniweb/site-content` document
 * @param {string} sourceLocale
 */
function refuseContentFilesCannotHold(document, sourceLocale) {
  const found = []
  const name = (record, where) => {
    const own = record?.slug !== undefined ? pageDirName(record, sourceLocale) : record?.stable_id || record?.$uuid
    return own ? (where ? `${where}/${own}` : String(own)) : where
  }
  const visit = (value, where) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, where)
      return
    }
    if (!value || typeof value !== 'object') return
    const here = name(value, where)
    for (const [key, field] of Object.entries(value)) {
      if (key === 'content') {
        const docs = isProseMirrorDoc(field)
          ? [field]
          : isPlainRecord(field)
            ? Object.values(field).filter(isProseMirrorDoc)
            : []
        const types = [...new Set(docs.flatMap((doc) => unwritableNodes(doc)))]
        if (types.length) found.push(`${here || 'a section'}: ${types.join(', ')}`)
        if (docs.length) continue
      }
      visit(field, here)
    }
  }
  visit(document?.pages, '')
  visit(document?.layout_sections, 'layout')
  if (found.length === 0) return
  throw new Error(
    'This pull would leave content out of your files — a file cannot hold it, so your next push would ' +
      'delete it from the site. Nothing was written.\n' +
      found.map((entry) => `  ${entry}`).join('\n') +
      '\nChange or remove it where it was made, then pull again.'
  )
}

// The routes of the pages a copy's `sync.json` names for a backend — each page unit, `pages/<route>/page.yml`
// or `folder.yml`, a parametric folder's segment by its parameter (`[slug]` → `slug`), as `page-files.js`
// names routes.
function seenPageRoutes(items) {
  const out = new Set()
  for (const key of Object.keys(items || {})) {
    const m = key.match(/^pages\/(.+)\/(?:page|folder)\.yml$/)
    if (m) out.add(m[1].split('/').map((seg) => seg.match(/^\[(.+)\]$/)?.[1] ?? seg).join('/'))
  }
  return out
}

// The names of the sections a copy's `sync.json` names for a backend, by their page's route — each
// section unit, `pages/<route>/<name>.md`, the route as `seenPageRoutes` reads it.
function seenPageSections(items) {
  const out = new Map()
  for (const key of Object.keys(items || {})) {
    const m = key.match(/^pages\/(.+)\/([^/]+)\.md$/)
    if (!m) continue
    const route = m[1].split('/').map((seg) => seg.match(/^\[(.+)\]$/)?.[1] ?? seg).join('/')
    out.set(route, [...(out.get(route) ?? []), m[2]])
  }
  return out
}

/**
 * Project a whole `@uniweb/site-content` document to a site's files: `info` →
 * config (siteInfoToConfig), `collections[]` declarations →
 * `collections.yml::collections` (declarationsToQueriesYml), `pages[]` →
 * `pages/**`, `layout_sections` → `layout/**`. Idempotent. Matches by
 * stableId-name (clean overwrite); orphan deletion + content-similarity matching
 * is the reconcile layer.
 *
 * The collection RECORDS are the separate collections lane (recordsToProject);
 * this writes only their config declarations.
 *
 * @param {object} params
 * @param {object} params.document - the `@uniweb/site-content` `$`-document
 * @param {string} params.siteRoot
 * @param {string} [params.sourceLocale] - the language the document is written in; by default its
 *        own `settings`, by the rule its push wrapped it with (`documentSourceLocale`)
 * @param {boolean} [params.prune=false] - delete orphaned pages/sections/layout
 *        files that have no corresponding incoming item (git-pull-like). Off by
 *        default; `uniweb pull` opts in. A level the document leaves empty loses only
 *        what this copy has seen the backend hold (`priorItems`).
 * @param {string|null} [params.scope] - the scope the push qualified a query's
 *        `@/x` schema with, so it is written back as `@/x` — see
 *        `declarationsToQueriesYml`, whose default it overrides.
 * @param {string} [params.sectionType] - the type a section that names none renders with on this
 *        site, which the push filled in and a section's file leaves out — `siteDefaultSectionType`,
 *        read by the caller since it reads the foundation's source
 * @param {string[]} [params.writableMounts] - the segments of the mounts the caller may write into: a
 *        pull names each one it can merge into, a folder of the site's repository or of a submodule.
 *        A caller that names none writes no mount
 * @param {Object<string,string>} [params.priorItems] - this copy's item identity (unit path → `$uuid`)
 *        as it stood before the pull merged the pulled document's in: where each page was. A pull
 *        passes it; without it the backend's state is read, which after that merge names a moved
 *        page at both its routes
 * @param {Object<string,string>} [params.priorQueries] - and its queries' identity then (name →
 *        `$uuid`): with `prune`, one of these the document no longer has was removed in the app, and
 *        leaves the file that declares it
 * @returns {{ config: object, collections: object, locales: object, pages: string[], sections: string[], layout: string[], deleted: string[], pagesRemoved: string[], renamed: object[], items: object }}
 *   `pagesRemoved`, of the deleted, each directory a page is no longer in; `items`, `$uuid` by unit path as the
 *   files have each item now
 */
export function siteContentDocumentToProject({ document, siteRoot, backend = null, sourceLocale = documentSourceLocale(document), prune = false, keepAuthoredFoundation = false, scope, dataModel = null, sectionType = DEFAULT_SECTION_TYPE, writableMounts = [], priorItems = null, priorQueries = null, foundation = null, pageFields = null, settingsFields = null }) {
  // Before anything is written: a pull that would leave content out of the files stops here.
  refuseContentFilesCannotHold(document, sourceLocale)

  const report = { config: null, collections: null, locales: null, assets: null, pages: [], sections: [], layout: [], deleted: [], pagesRemoved: [], renamed: [], leftAlone: [], held: [], mountedPages: [], mountRoutes: [] }

  // Where the tree goes is what this project's own `site.yml` says — the file the next push and the
  // build read, and one a document never writes `paths` into. See `siteContentDirs`.
  let siteYml = readAuthoredYaml(join(siteRoot, 'site.yml'))
  const { pagesDir, layoutDir } = siteContentDirs(siteRoot, siteYml)
  // Which page is which is read from this copy's sync state AS IT STOOD BEFORE THIS PULL (`priorItems`).
  // ⛔ Until 2026-11-05 it was read after the pull had merged the pulled document's in, so a page the app moved
  // had both routes, and the one kept was whichever sorted last: a held page's files were pruned from where
  // they were.
  const lastSynced = priorItems ?? (backend ? readBackendState(siteRoot, backend).items : null)
  // A mount's own route renamed or removed in the app, said in `paths:` before any page is placed.
  const mountRoutes = followMountRoutes({ siteRoot, siteYml, pagesDir, document, items: lastSynced, sourceLocale, prune, report })
  siteYml = mountRoutes.siteYml
  // A writable mount stays one under its new name.
  const writable = (writableMounts || []).map((segment) => mountRoutes.renamed.get(segment) ?? segment)

  // ⭐ WHERE EACH PAGE IS KEPT — found in the files by the build's rules (`page-files.js`), so a page
  // is written where it lives: a numbered folder, a folder-mode `.md` file, a writable mount's folder.
  // A read-only mount's pages, and a route the files give two pages for, are neither written nor
  // pruned. `seen`, the pages this copy has seen the backend hold, by route: a prune deletes an `.md` page only then.
  const synced = itemsUnder(lastSynced, mountRoutes.renamed)
  const keptAt = (items) => sitePageFiles(siteYml, pagesDir, { seen: seenPageRoutes(items), siteRoot, writable })
  const asSynced = keptAt(synced)
  // ⭐ AND WHAT THE APP MOVED IS MOVED BEFORE ANYTHING IS WRITTEN (`page-moves.js`): each page's directory, with
  // everything kept in it, is where the site has the page now.
  const follow = followPageMoves({ siteRoot, pagesDir, pages: document?.pages, files: asSynced, items: synced, sourceLocale, prune, held: mountRoutes.held, segments: mountRoutes.renamed })
  report.renamed.push(...follow.moved)
  report.deleted.push(...follow.removed)
  report.pagesRemoved.push(...follow.removed)
  // For each unit, where the files keep it now: for a page the pull holds, where a push reads it.
  const items = (report.items = follow.items)
  const files = follow.moved.length ? keptAt(items) : asSynced
  // The tree a key names its file by: pages and layout wherever `paths:` puts them, and each mount
  // the pull writes into. (A read-only mount's pages are never written.)
  const tree = siteTree(siteRoot, { pagesDir, layoutDir, mounts: files.writable })

  // Put the author's own asset paths back before anything is serialized. Stored
  // content carries an id and a serve URL; only the committed map knows the ref
  // the author wrote. Without this a push/pull cycle rewrites every image in a
  // developer's source to a backend route — a mangling of files they own, by a
  // round trip that changed nothing.
  // ⛔ `backend` is required to restore anything, and its absence is HONEST rather
  // than a default: asset ids are minted per backend (`sync.json`), so a projection
  // not tied to one has no known assets and restores nothing. Every caller that
  // pulls has an origin; the ones that do not are projecting a document in the
  // abstract.
  // ⭐ Two files of the same bytes are one asset, so `restoreAssetRefs` gives every reference to it the
  // first of their paths, and each writer keeps the one the files name (`sameStoredFile`).
  // ⭐ And each path is one its file is at once this pull is done: a file that moved with its page is listed
  // where it is, and one that goes with a page the app deleted, while the site still shows it, goes beside
  // the text that does (`located-media.js`).
  const recorded = backend ? readBackendState(siteRoot, backend).assets || {} : {}
  let assetMap
  try {
    const { assets, leaving } = assetsWhereTheyAre(recorded, { siteRoot, tree, mounted: files.mounted, segments: mountRoutes.renamed, fileNow: follow.fileNow, leaves: follow.leaves })
    report.assets = restoreAssetRefs(document, assets)
    const kept = keepShownFiles(document, leaving, { siteRoot, tree, homes: follow.homes, layoutDir })
    assetMap = Object.fromEntries(
      Object.entries(assets).filter(([ref]) => !leaving.has(ref) || kept.has(ref)).map(([ref, entry]) => [kept.get(ref) ?? ref, entry])
    )
  } finally {
    follow.done()
  }
  if (backend) setBackendMap(siteRoot, backend, 'assets', assetMap)

  // Collects target-locale translations of localized scalars as they're projected;
  // flushed to locales/{locale}.json at the end (the manifest stays derivable).
  const collector = createTranslationCollector(sourceLocale, { siteRoot, languages: documentLanguages(document, sourceLocale), sameFile: sameStoredFile(assetMap) })

  // ⭐ And each stored link to a page as the page's path (`page-refs.js`): what a file shows, where
  // the store keeps the id an editor links by.
  const refIndex = pageRefIndex(pageRefPages(document?.pages, sourceLocale, buildRouteOf))
  mapPageRefs({ pages: document?.pages, layoutSections: document?.layout_sections }, (ref) => writtenPageRef(ref, refIndex))
  // The keys among them that name a site file — a co-located file a push uploaded — for each
  // section's writer to make relative to its own file (`located-media.js`).
  const mediaKeys = siteFileKeys(assetMap)

  // What the site's foundation declares, as the caller read it from the foundation's source where it
  // is local (`readSiteFoundationDeclarations`): absent, each projection reads the built schema.
  report.config = siteInfoToConfig({ document, siteRoot, backend, sourceLocale, collector, keepAuthoredFoundation, sameFile: sameStoredFile(assetMap, { siteRoot }), scope, foundation, settingsFields })
  report.queries = declarationsToQueriesYml({ document, siteRoot, scope, foundation, synced: prune ? priorQueries : null })

  // `collector` rides along to capture localized scalars during the page walk.
  // `takesSubroutes`: the deployment's page Section takes `subroutes` (`managedPageKeys`).
  const ctx = { siteRoot, layoutDir, report, collector, sourceLocale, dataModel, sectionType, takesSubroutes: Array.isArray(pageFields) && pageFields.includes('subroutes') }
  ctx.media = mediaKeys.size ? { siteRoot, keys: mediaKeys, tree } : null
  ctx.sameFile = sameStoredFile(assetMap, { siteRoot, tree: () => tree })
  // Where the site keeps its localized URLs — `site.yml`'s map, when it has one (`pageSlugToYml`) — and the
  // branches it doesn't translate: a translation read there comes back for its place alone (`translationContext`).
  const i18n = followAddresses(siteRoot, follow.addressNow)
  const siteMap = i18n?.routeTranslations
  ctx.routes = { siteMap: isPlainRecord(siteMap) && Object.keys(siteMap).length ? siteMap : null, slugs: new Map() }
  ctx.exclude = i18n?.exclude ?? null
  // ⭐ Whether the site on this backend holds the hiding the project's strict `pages:` lists give, as
  // the first push that sent it recorded in `sync.json` (`strictListsHide`, `cli/src/backend/site-sync.js`),
  // which a teammate's copy gets with the rest of the file: only then is a page such a list leaves out
  // that the site shows one the app showed (`strictListPlan`). With no backend named, the document is
  // read as one pushed so.
  ctx.listsHide = backend ? readBackendState(siteRoot, backend).strictListsHide === true : true
  ctx.seen = seenPageRoutes(items)
  ctx.seenSections = seenPageSections(items)
  ctx.seenLayout = Object.keys(items || {}).filter((key) => key.startsWith('layout/')).map((key) => key.slice('layout/'.length))
  ctx.itemRoutes = new Map([...pageUnits(items)].map(([uuid, unit]) => [uuid, routeOfUnit(unit)]))
  ctx.sectionUnits = new Map(Object.entries(items || {}).filter(([path]) => path.endsWith('.md')).map(([path, uuid]) => [uuid, path]))
  ctx.heldMounts = mountRoutes.held
  ctx.names = follow.names
  ctx.arrived = follow.arrived
  ctx.files = files
  // Each record's place and form, once decided, is the one every pass below reads.
  ctx.places = new Map()
  ctx.forms = new Map()
  ctx.sectionFiles = new Map()
  ctx.written = new Set()
  ctx.kept = new Set()
  ctx.formerly = new Set()
  ctx.fileLinks = pageFileTargets(ctx, document?.pages, sourceLocale)
  // The root page the backend marks as the homepage, by the directory it is written to.
  const home = (document?.pages || []).find((p) => p?.is_index)
  ctx.homepage = home ? pageDirName(home, sourceLocale) : null
  projectPages(document?.pages, pagesDir, sourceLocale, report, prune, ctx)
  writeRouteTranslations(siteRoot, ctx.routes)
  // ⭐ THE HOMEPAGE IS THE ONE THE BACKEND MARKS, named where the site names it. ⛔ Until 2026-09-26 a
  // clone kept its scaffold's `index: home` whatever the site's homepage was — a page that may not
  // exist — and the homepage was marked on its own page.yml instead.
  if (ctx.homepage) {
    const root = rootOrderList(siteRoot, pagesDir)
    // A homepage marked `index: true` in its own config — where the push read it (`buildPageData`) —
    // is left marked there alone: a site.yml that names none is not given an `index:` it never had.
    const homePlace = ctx.places.get(home)
    const homeConfig = homePlace?.mount ? mountRouteConfig(homePlace.mount).read() : homePlace?.kind === 'folder' ? readAuthoredYaml(join(homePlace.dir, ctx.forms.get(home) === 'pages' ? 'folder.yml' : 'page.yml')) : null
    const marksItself = homeConfig?.index === true
    if (root.homepage !== ctx.homepage && !(marksItself && root.homepage === undefined)) {
      const listed = Array.isArray(root.pages) ? parseWildcardArray(root.pages) : null
      // A list that names the homepage first beats `index:`, so it opens with `...` instead.
      if (listed && listed.before.length > 0) root.write(['...', ...root.pages.filter((e) => e !== '...')])
      writeSiteConfig(siteRoot, { index: ctx.homepage })
    }
  }
  projectLayout(document?.layout_sections, layoutDir, report, prune, ctx)

  report.locales = writeLocaleTranslations(siteRoot, collector.byLocale, '', collector.says, collector.marks)
  // Target-locale FREE-FORM bodies → locales/freeform/{locale}/<relpath> + manifest.
  report.freeform = writeFreeformTranslations(siteRoot, collector.freeformPending)
  // What the files hold no place for, kept for the push to send back: this document is the whole site.
  report.kept = writeKept(siteRoot, collector.kept)
  report.outsideLanguages = [...collector.outside].sort()
  return report
}

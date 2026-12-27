/**
 * @uniweb/build i18n module
 *
 * Site content internationalization utilities.
 *
 * Usage:
 *   import { extractManifest, syncManifest, mergeLocale } from '@uniweb/build/i18n'
 */

import { readFile, writeFile, mkdir } from 'fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

import { computeHash, normalizeText } from './hash.js'
import { availableLocales, resolveLocaleList, localesToBuild } from './locales.js'
import { extractTranslatableContent } from './extract.js'
import { dataBlockModels } from './data-models.js'
import { syncManifests, formatSyncReport, formatKeptTranslations } from './sync.js'
import { keepEditedTranslations, rowsWantTranslation, manifestRows, settleFlags } from './outdated.js'
import { readKept, standingFlags } from '../uwx/locale-sync.js'
import { mergeTranslations, generateAllLocales, translationsHoldingHtml } from './merge.js'
import { auditLocale, cleanLocale, formatAuditReport } from './audit.js'
import { sectionsMissingWords, withWords } from './words.js'
import {
  extractRecordContent,
  buildLocalizedRecords,
  getRecordLocales,
  translateRecordData,
  recordBody,
  recordSourceHashes,
  RECORD_LOCALES_DIR
} from './records.js'
import { resolveDefaultLocale } from '@uniweb/core'
import { compiledData, recordProjections } from '../site/record-projections.js'
import { queryPreviews } from '../site/queries-config.js'
import { projectionFiles } from '../site/projections.js'

// Free-form translation support
import {
  loadFreeformTranslation,
  loadFreeformRecord,
  discoverFreeformTranslations,
  getFreeformFileMeta,
  parseFreeformPath,
  buildFreeformPath,
  freeformPathsFor,
  freeformSourceIndex,
  buildFreeformRecordPath,
  inPlacesReplaced,
  movedFreeformPath
} from './freeform.js'
import {
  computeSourceHash,
  loadManifest as loadFreeformManifest,
  saveManifest as saveFreeformManifest,
  recordHash,
  checkStaleness,
  updateHash,
  removeManifestEntries,
  renameManifestEntries,
  getStaleTranslations,
  getOrphanedTranslations,
  getUnregisteredTranslations
} from './freeform-manifest.js'

export {
  // Hash utilities
  computeHash,
  normalizeText,

  // Core functions
  extractTranslatableContent,
  syncManifests,
  formatSyncReport,
  formatKeptTranslations,
  keepEditedTranslations,
  rowsWantTranslation,
  mergeTranslations,
  generateAllLocales,

  // Audit functions
  auditLocale,
  cleanLocale,
  formatAuditReport,

  // A section type's own words a section doesn't hold
  sectionsMissingWords,
  withWords,

  // Collection functions
  extractRecordContent,
  buildLocalizedRecords,
  getRecordLocales,
  translateRecordData,
  recordBody,
  recordSourceHashes,
  RECORD_LOCALES_DIR,

  // Locale resolution
  getAvailableLocales,
  resolveLocales,
  localesToBuild,

  // Free-form translation functions
  loadFreeformTranslation,
  loadFreeformRecord,
  discoverFreeformTranslations,
  getFreeformFileMeta,
  parseFreeformPath,
  buildFreeformPath,
  freeformPathsFor,
  freeformSourceIndex,
  buildFreeformRecordPath,

  // Free-form manifest functions
  computeSourceHash,
  loadFreeformManifest,
  saveFreeformManifest,
  recordHash,
  checkStaleness,
  updateHash,
  removeManifestEntries,
  renameManifestEntries,
  getStaleTranslations,
  getOrphanedTranslations,
  getUnregisteredTranslations
}

/**
 * Default paths
 */
const DEFAULTS = {
  localesDir: 'locales',
  manifestFile: 'manifest.json',
  memoryFile: '_memory.json'
}

/**
 * Reserved files in the locales directory (not locale translation files)
 */

/**
 * Get available locales by scanning the locales directory for *.json files
 * @param {string} localesPath - Path to locales directory
 * @returns {Promise<string[]>} Array of locale codes found
 */
async function getAvailableLocales(localesPath) {
  return availableLocales(localesPath)
}

/**
 * Resolve locales configuration to actual locale list
 *
 * Handles:
 * - undefined → all available locales (from locales/*.json)
 * - '*' → explicitly all available locales
 * - ['es', 'fr'] → only those specific locales
 *
 * @param {string[]|string|undefined} configLocales - Locales from config
 * @param {string} localesPath - Path to locales directory
 * @returns {Promise<string[]>} Resolved array of locale codes
 */
async function resolveLocales(configLocales, localesPath) {
  // The one rule, shared with the push (`uwx/site.js`) — see `./locales.js`.
  return resolveLocaleList(configLocales, localesPath)
}

/**
 * Extract manifest from site content and write to file
 * @param {string} siteRoot - Site root directory
 * @param {Object} siteContent - Collected site content (from collectSiteContent)
 * @param {Object} options - Options
 * @returns {Object} { manifest, report }
 */
export async function extractManifest(siteRoot, siteContent, options = {}) {
  const {
    localesDir = DEFAULTS.localesDir,
    verbose = false,
    dryRun = false
  } = options

  // Extract translatable content — a data block by what its section type declares it is
  const manifest = extractTranslatableContent(siteContent, { dataModel: await dataBlockModels(siteRoot) })

  // Ensure locales directory exists
  const localesPath = join(siteRoot, localesDir)
  if (!existsSync(localesPath)) {
    await mkdir(localesPath, { recursive: true })
  }

  // Load previous manifest for comparison
  const manifestPath = join(localesPath, DEFAULTS.manifestFile)
  let previousManifest = null
  if (existsSync(manifestPath)) {
    const prevRaw = await readFile(manifestPath, 'utf-8')
    previousManifest = JSON.parse(prevRaw)
  }

  // Generate sync report
  const report = syncManifests(previousManifest, manifest)

  settleFlags(siteRoot, { sourceLocale: manifest.defaultLocale, dryRun })
  // What the manifest is about to forget says what an edited text's translation was made from.
  report.kept = keepEditedTranslations(siteRoot, manifestRows(previousManifest), manifestRows(manifest), {
    sourceLocale: manifest.defaultLocale,
    dryRun
  })

  // Write new manifest (skip in dry-run mode)
  if (!dryRun) {
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2))
  }

  if (verbose) {
    console.log(formatSyncReport(report))
    console.log(`\nManifest written to: ${manifestPath}`)
    console.log(`Total units: ${Object.keys(manifest.units).length}`)
  }

  return { manifest, report }
}

/**
 * Extract collection manifest from collection data and write to file
 * @param {string} siteRoot - Site root directory
 * @param {Object} options - Options
 * @returns {Promise<Object>} { manifest, report }
 */
export async function extractRecordManifest(siteRoot, options = {}) {
  const { localesDir = DEFAULTS.localesDir, dryRun = false } = options

  // The records' strings, compiled from their files (`extractRecordContent`)
  const manifest = await extractRecordContent(siteRoot)

  const recordLocalesDir = join(siteRoot, localesDir, RECORD_LOCALES_DIR)
  const manifestPath = join(recordLocalesDir, 'manifest.json')
  // A site with no record strings and no manifest yet gets none: nothing to translate, nothing to update.
  const nothing = Object.keys(manifest.units).length === 0 && !existsSync(manifestPath)
  if (nothing) return { manifest, report: null }

  if (!dryRun && !existsSync(recordLocalesDir)) {
    await mkdir(recordLocalesDir, { recursive: true })
  }

  // Load previous manifest for comparison
  let previousManifest = null
  if (existsSync(manifestPath)) {
    try {
      const prevRaw = await readFile(manifestPath, 'utf-8')
      previousManifest = JSON.parse(prevRaw)
    } catch {
      // Ignore parse errors
    }
  }

  // Generate sync report
  const report = syncManifests(previousManifest, manifest)

  // Write new manifest (skip in dry-run mode)
  if (!dryRun) {
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2))
  }

  return { manifest, report }
}

/**
 * Get translation status for all configured locales
 * @param {string} siteRoot - Site root directory
 * @param {Object} options - Options
 * @returns {Object} Status per locale
 */
/**
 * A language's words for a text, from its entry: the string, or an entry's `default`; an entry
 * that gives only context-specific `overrides` gives words too. '' for none.
 *
 * @param {*} entry
 * @returns {string}
 */
function entryWords(entry) {
  if (typeof entry === 'string') return entry
  if (!entry || typeof entry !== 'object') return ''
  if (typeof entry.default === 'string' && entry.default.trim()) return entry.default
  const overrides = entry.overrides && typeof entry.overrides === 'object' ? Object.values(entry.overrides) : []
  return overrides.find((value) => typeof value === 'string' && value.trim()) || ''
}

export async function getTranslationStatus(siteRoot, options = {}) {
  const {
    localesDir = DEFAULTS.localesDir,
    locales = [],
    // ⭐ Each language's places translated whole (`<route>:<section>`, `freeformSourceIndex`'s
    // `places`): a string shown only there is never shown in that language, so it is counted
    // neither missing nor translated. ⛔ Until 2026-12-07 it was missing, and `--missing` sent a
    // translator to it.
    replaced = null
  } = options

  const localesPath = join(siteRoot, localesDir)
  const manifestPath = join(localesPath, DEFAULTS.manifestFile)

  if (!existsSync(manifestPath)) {
    throw new Error('Manifest not found. Run extract first.')
  }

  const manifestRaw = await readFile(manifestPath, 'utf-8')
  const manifest = JSON.parse(manifestRaw)
  const totalUnits = Object.keys(manifest.units).length

  const status = {}
  const kept = readKept(siteRoot)

  for (const locale of locales) {
    const localePath = join(localesPath, `${locale}.json`)
    const shown = Object.entries(manifest.units).filter(([, unit]) => !inPlacesReplaced(unit, replaced?.[locale]))
    const replacedCount = totalUnits - shown.length
    const total = shown.length

    if (!existsSync(localePath)) {
      status[locale] = {
        exists: false,
        translated: 0,
        missing: total,
        ...(replacedCount ? { replaced: replacedCount, total } : {}),
        coverage: 0
      }
      continue
    }

    const localeRaw = await readFile(localePath, 'utf-8')
    const translations = JSON.parse(localeRaw)
    const translatedHashes = new Set(Object.keys(translations))

    let translated = 0
    let missing = 0
    let outdated = 0
    let unchanged = 0

    for (const [hash, unit] of shown) {
      // An entry flagged `outdated` still renders, and is not this text's translation.
      if (Object.keys(standingFlags(translations[hash], translations, locale, kept)).length) {
        outdated++
        continue
      }
      const words = translatedHashes.has(hash) ? entryWords(translations[hash]) : null
      // ⭐ An empty entry is none: the build shows the source for it. And an entry that is the
      // source's own text is what `uniweb i18n init` writes, so it is counted apart, not as a
      // translation, whether the language says it the same way or nobody has translated it yet.
      // ⛔ Until 2026-11-11 any entry counted, so a file `init` had just made read as all done.
      if (words === null || !words.trim()) missing++
      else if (words === unit.source || words === unit.markup) unchanged++
      else translated++
    }

    status[locale] = {
      exists: true,
      translated,
      missing,
      ...(outdated ? { outdated } : {}),
      ...(unchanged ? { unchanged } : {}),
      ...(replacedCount ? { replaced: replacedCount, total } : {}),
      coverage: total > 0 ? Math.round((translated / total) * 100) : 100
    }
  }

  return {
    totalUnits,
    locales: status
  }
}

/**
 * ⭐ THE LOCALE SET A PAYLOAD DECLARES — resolved here, because this is the only
 * place that knows it.
 *
 * ⛔ THE BUILD AND THE RUNTIME USED TO DISAGREE ABOUT WHERE LOCALES COME FROM, and
 * nothing failed when they did. The build derives them from the FILESYSTEM —
 * every `locales/*.json`, which is also what `languages: '*'` means — while
 * `Website.buildLocalesList` reads `config.languages` and nothing else. So a site
 * with locale files and no `languages:` in `site.yml` built a complete
 * `dist/<locale>/` tree whose Website reported `hasMultipleLocales() === false`.
 *
 * Everything gated on that answer then silently switched off, in the rendered
 * output, with no warning anywhere:
 *   - no link was locale-prefixed (`applyLocale`, @uniweb/kit/utils/href) — every
 *     internal link on a French page pointed into the English tree;
 *   - no route translation was applied, although the build had emitted the
 *     translated routes as directories (`/fr/a-propos/` existed; nothing linked
 *     to it);
 *   - any foundation UI gated on `hasMultipleLocales()` — the language switcher —
 *     vanished from the very pages that needed it.
 *
 * Measured 2026-09-18 on our own `international` template, which was in exactly
 * this state. ⇒ **The producer stamps what it resolved; the consumer reads it.**
 * Guessing the set twice, from two different sources, is what this replaces.
 *
 * Declared entries are kept as authored — a `{ code, label }` object carries a
 * label the filesystem cannot know — and resolved codes are appended.
 */
function declaredLanguages(config, defaultLocale, locales) {
  const authored = Array.isArray(config?.languages) ? config.languages : []
  const codeOf = (e) => (typeof e === 'string' ? e : e?.code)
  const seen = new Set(authored.map(codeOf).filter(Boolean))
  const out = authored.filter((e) => codeOf(e) && codeOf(e) !== '*')
  for (const code of [defaultLocale, ...locales]) {
    if (code && !seen.has(code)) {
      seen.add(code)
      out.push(code)
    }
  }
  return out
}

/**
 * ⭐ EVERY LANGUAGE OF A SITE BUT ITS DEFAULT, IN THE ORDER ITS FILES NEED: its records, then its
 * content, then — when `projections` asks — its search index, `llms.txt` and `.md` files, which are
 * made from both (`../site/projections.js`). The default language's are the bundle's
 * (`site/plugin.js`); this builds the rest.
 *
 * ⛔ Until 2026-10-25 a build ran content, then records — in two places, one per lane — and a
 * language's search index was written inside the content step, from its pages alone, before its
 * records were translated. So the French index of a site listed none of its record pages while the
 * default one listed all of them, and no language but the default got an `llms.txt` or a `.md`
 * (measured on a starter in three languages: 17 search entries against 20, and no `fr/llms.txt`).
 *
 * @param {string} siteRoot - Site root directory
 * @param {Object} options
 * @param {string[]} options.locales - the languages to build; the default is skipped
 *   (`buildLocalizedContent`)
 * @param {string} [options.localesDir='locales'] - where the translations are, from `siteRoot`
 * @param {string} [options.outputDir] - the built site, `<siteRoot>/dist` by default
 * @param {boolean} [options.projections=false] - write each language's projections. The bundle
 *   lane's: a static host serves them. The link lane builds for a host, which derives its own.
 * @param {boolean} [options.records=true] - translate each language's compiled records
 *   (`dist/<locale>/data/`). The bundle lane's: a static host serves them. The link lane compiles
 *   none — a push sends each record, in every language, to a host's records service.
 * @returns {Promise<{ content: Object, records: Object, projections: Object }>} what each step
 *   wrote, by language — `projections[locale]` the files (`projectionFiles`), each `fileName`
 *   from `outputDir`
 */
export async function buildLocalizedSite(siteRoot, options = {}) {
  const { localesDir = DEFAULTS.localesDir, outputDir = join(siteRoot, 'dist'), projections = false, records: withRecords = true } = options

  // The default language is the root tree, never a subdirectory — by the default the content step
  // reads (`buildLocalizedContent`), so the records step writes no `dist/<default>/data/` either.
  const source = JSON.parse(await readFile(join(outputDir, 'site-content.json'), 'utf-8'))
  const defaultLocale = resolveDefaultLocale(source.config)
  const locales = (options.locales || []).filter((locale) => locale !== defaultLocale)

  // Records first: a language's projections list its record pages, and translating them reads
  // the site's own files alone — never a translated page.
  const records = withRecords
    ? await buildLocalizedRecords(siteRoot, {
        locales,
        outputDir,
        recordLocalesDir: join(siteRoot, localesDir, RECORD_LOCALES_DIR),
        localesDir: join(siteRoot, localesDir)
      })
    : {}
  const content = await buildLocalizedContent(siteRoot, { localesDir, locales, outputDir, fallbackToSource: true })

  const written = {}
  if (projections) {
    const previews = await queryPreviews(siteRoot, source.config?.queries)
    for (const [locale, { content: contentPath }] of Object.entries(content)) {
      const translated = JSON.parse(await readFile(contentPath, 'utf-8'))
      // The language's own records, where `buildLocalizedRecords` wrote them: `dist/<locale>/data/`.
      const pages = await recordProjections(translated, { read: compiledData(join(outputDir, locale)), previews, locale })
      const files = projectionFiles(translated, pages)
      for (const { fileName, source } of files) {
        const target = join(outputDir, fileName)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, source)
      }
      written[locale] = files
    }
  }

  return { content, records, projections: written }
}

/**
 * Build translated site content for all locales
 * @param {string} siteRoot - Site root directory
 * @param {Object} options - Options
 * @param {boolean} [options.freeformEnabled=true] - Enable free-form translation support
 * @returns {Object} Map of locale to output paths
 */
export async function buildLocalizedContent(siteRoot, options = {}) {
  // ⛔ It wrote each language's search index until 2026-10-25, from its pages alone and before its
  // records were translated. A language's projections are `buildLocalizedSite`'s now.
  if ('generateSearchIndexes' in options) {
    throw new Error(
      'buildLocalizedContent writes no search index: a language\'s search index, llms.txt and .md files are ' +
        "written by buildLocalizedSite (`projections: true`), after the language's records are translated."
    )
  }
  const {
    localesDir = DEFAULTS.localesDir,
    locales = [],
    outputDir = join(siteRoot, 'dist'),
    fallbackToSource = true,
    freeformEnabled = true
  } = options

  const localesPath = join(siteRoot, localesDir)

  // Load source site content
  const siteContentPath = join(outputDir, 'site-content.json')
  const siteContentRaw = await readFile(siteContentPath, 'utf-8')
  const siteContent = JSON.parse(siteContentRaw)
  const defaultLocale = resolveDefaultLocale(siteContent.config)

  const outputs = {}
  // What each section type declares its data blocks are, so a block translates what extraction offered.
  const dataModel = await dataBlockModels(siteRoot)

  // ⭐ Where the bundle put each file a page names, a translation's among them (`site/plugin.js::
  // generateBundle`, `collectTranslatedAssets`): a language's page shows the build's copy of the
  // file its translation names, as the default language's page does. The bundle's note to this
  // step, taken out of the payload here, since no page reads it.
  const builtAssets = siteContent.builtAssets
  delete siteContent.builtAssets

  // ⭐ The DEFAULT locale's payload needs the same stamp. It is not written in
  // this loop — it is the source this function reads — but a visitor landing on
  // `/` gets a Website built from it, and without the set that page loses its
  // language switcher while every translated page has one.
  const stampedLanguages = declaredLanguages(siteContent.config, defaultLocale, locales)
  const restamp = JSON.stringify(siteContent.config?.languages) !== JSON.stringify(stampedLanguages)
  if (restamp) siteContent.config = { ...siteContent.config, languages: stampedLanguages }
  if (restamp || builtAssets) await writeFile(siteContentPath, JSON.stringify(siteContent, null, 2))

  // The paths the site's source holds a section at, drafts included — read once, and only
  // when a translation translates nothing this build publishes (`warnAboutFreeformIssues`).
  let sourcePaths
  const inSource = async (path) => {
    sourcePaths ??= freeformSourceIndex(await collectSourceQuietly(siteRoot)).validPaths
    return sourcePaths.has(path)
  }

  for (const locale of locales) {
    // ⛔ THE DEFAULT LOCALE IS THE ROOT TREE, NEVER A SUBDIRECTORY. Emitting
    // `dist/<default>/` mints a byte-identical duplicate of every page at a second
    // URL — duplicate content on any real domain, and the `hreflang` block already
    // points that locale at `/` (`locale.default`, site/plugin.js) so nothing links
    // to the copy.
    //
    // ⚠️ It was reachable only through the DECLARED form, which is the form the
    // contract tells authors to use: `resolveLocales` returns an explicit
    // `languages: [en, fr]` verbatim, default included, while the wildcard and
    // filesystem forms exclude it by accident (there is no `locales/en.json`). So
    // the documented spelling was the broken one. `uniweb i18n generate` has always
    // skipped the default explicitly; this is the same rule, one stage later.
    // Measured 2026-09-18: 47 pages duplicated under /en/.
    if (locale === defaultLocale) continue

    const localePath = join(localesPath, `${locale}.json`)

    // Load translations (or empty object if not exists)
    let translations = {}
    if (existsSync(localePath)) {
      const localeRaw = await readFile(localePath, 'utf-8')
      translations = JSON.parse(localeRaw)
    }

    // ⭐ HTML in a translation shows on the page as written. Pages and free-form translations say
    // so as they are read; a table's values are read one by one deep in the merge, with no file in
    // hand, so this says it once for the file. ⛔ Until 2026-10-31 nothing did: a site's headlines
    // showed `<span primary="true">` in ten languages through a build and two publishes.
    const holdingHtml = translationsHoldingHtml(translations)
    if (holdingHtml.length) {
      const n = holdingHtml.length
      const keys = holdingHtml.slice(0, 8).join(', ') + (n > 8 ? `, and ${n - 8} more` : '')
      console.warn(
        `[i18n] ${localesDir}/${locale}.json: ${n} translation${n === 1 ? ' holds' : 's hold'} HTML, which shows on the page as written: ${keys}. ` +
          'A translation is inline markdown: write a span as [text]{primary}.'
      )
    }

    // Check if free-form translations exist for this locale
    const freeformDir = join(localesPath, 'freeform', locale)
    const hasFreeform = freeformEnabled && existsSync(freeformDir)

    // Merge translations (with free-form support if enabled)
    let translated
    if (hasFreeform) {
      // Use async merge with free-form support
      translated = await mergeTranslations(siteContent, translations, {
        fallbackToSource,
        locale,
        localesDir: localesPath,
        freeformEnabled: true,
        dataModel
      })

      // Check for stale/orphaned free-form translations and warn
      await warnAboutFreeformIssues(locale, freeformDir, siteContent, inSource)
    } else {
      // Use sync merge (original behavior)
      translated = mergeTranslations(siteContent, translations, {
        fallbackToSource,
        dataModel
      })
    }

    if (builtAssets) translated = await builtCopies(translated, builtAssets)

    // Mark the active locale in the translated content, and stamp the resolved
    // locale set so the runtime does not have to re-derive it — see
    // `declaredLanguages`.
    translated.config = {
      ...translated.config,
      activeLocale: locale,
      languages: declaredLanguages(siteContent.config, defaultLocale, locales)
    }

    // Write to locale subdirectory
    const localeOutputDir = join(outputDir, locale)
    if (!existsSync(localeOutputDir)) {
      await mkdir(localeOutputDir, { recursive: true })
    }

    const contentOutputPath = join(localeOutputDir, 'site-content.json')
    await writeFile(contentOutputPath, JSON.stringify(translated, null, 2))

    outputs[locale] = { content: contentOutputPath }
  }

  return outputs
}

/**
 * A language's content with each file its translations name pointed at the build's copy
 * (`builtAssets`, `{ paths, files }` by the reference as written). The bundle's own rewrite, loaded
 * only on the lane that processed media, which is the one that left the note.
 */
async function builtCopies(content, builtAssets) {
  const { rewriteSiteContentPaths } = await import('../site/asset-processor.js')
  return rewriteSiteContentPaths(content, builtAssets.paths || {}, builtAssets.files || null)
}

/**
 * Check for stale/orphaned free-form translations and emit warnings
 * @param {string} locale - Locale code
 * @param {string} freeformDir - Path to locale's freeform directory
 * @param {Object} siteContent - Site content for building source hashes
 * @param {(path: string) => Promise<boolean>} inSource - whether the site's source holds a
 *   section at a translation's path
 */
async function warnAboutFreeformIssues(locale, freeformDir, siteContent, inSource) {
  try {
    // Every path the renderer reads a section's translation from, for every section it
    // translates, with the hash of each source — the index the CLI's free-form commands
    // judge by too (`freeformSourceIndex`).
    const { validPaths, sourceHashes, canJudge, readAt } = freeformSourceIndex(siteContent)

    // Where a translation no page reads where it is goes instead, when that can be told.
    const notRead = (path) => {
      // A parametric page's, at the path it had until 2026-12-09.
      const moved = movedFreeformPath(path)
      if (moved) {
        return `A page with a parameter in its route keeps its translations under its directory's name: move it to ${locale}/${moved}`
      }
      // One under the homepage's directory, or a number that orders a directory or a section.
      const at = readAt(path)
      if (at) {
        return (
          `A translation sits at its page's route, the homepage's directly under pages/, and a number ` +
          `that orders a directory or a section is no part of its name: move it to ${locale}/${at}`
        )
      }
      return null
    }

    // Check for stale translations
    const stale = await getStaleTranslations(freeformDir, sourceHashes)
    for (const item of stale) {
      console.warn(`[i18n] Free-form translation stale: ${locale}/${item.path} (source changed ${item.recordedDate})`)
    }

    // Check for orphaned translations — only those this content can judge: never a
    // record's (`records/…`), which is read from records the site content does not hold.
    // ⭐ AND ONLY ONE THE SITE'S SOURCE DOES NOT HOLD EITHER. A published build carries no
    // drafts, so a translation of a `hidden:` section or page translates nothing here while
    // its section is still in the site — the source says, as `uniweb i18n status --freeform`
    // judges. ⛔ Until 2026-10-27 each such translation was reported orphaned at every build.
    const orphaned = await getOrphanedTranslations(freeformDir, validPaths)
    for (const item of orphaned) {
      // Nothing reads it there: said with where it goes, and never called orphaned.
      const where = notRead(item.path)
      if (where) {
        console.warn(`[i18n] Free-form translation not read: ${locale}/${item.path}. ${where}`)
        continue
      }
      if (!canJudge(item.path)) continue
      if (await inSource(item.path)) continue
      console.warn(`[i18n] Free-form translation orphaned: ${locale}/${item.path}`)
    }

    // Check for unregistered translations (new files)
    const discovered = await discoverFreeformTranslations(locale, dirname(dirname(freeformDir)))
    const allPaths = [...discovered.pages, ...discovered.pageIds, ...discovered.records]
    const unregistered = await getUnregisteredTranslations(freeformDir, allPaths)
    for (const path of unregistered) {
      // Auto-register new free-form translations
      if (validPaths.has(path)) {
        if (sourceHashes[path]) {
          await recordHash(freeformDir, path, sourceHashes[path])
          console.log(`[i18n] Free-form translation registered: ${locale}/${path} (new file)`)
        }
        continue
      }
      // ⭐ A new file no page reads is said, as one in the manifest is. ⛔ Until 2026-12-20 it was
      // passed by: a homepage section's translation kept under the homepage's directory
      // (`pages/home/…`) showed in no language, and no build or command said why.
      const where = notRead(path)
      if (where) {
        console.warn(`[i18n] Free-form translation not read: ${locale}/${path}. ${where}`)
        continue
      }
      if (!canJudge(path)) continue
      if (await inSource(path)) continue
      console.warn(`[i18n] Free-form translation not read: ${locale}/${path}. No page has a section it translates there.`)
    }
  } catch (err) {
    // Non-fatal: just log and continue
    console.warn(`[i18n] Could not check free-form translation status for ${locale}: ${err.message}`)
  }
}

/**
 * The site's content as its source says it, drafts included — what `uniweb i18n` judges a
 * free-form translation by. This build collected the site and reported what it found, so
 * this second reading says nothing.
 */
async function collectSourceQuietly(siteRoot) {
  const { collectSiteContent } = await import('../site/content-collector.js')
  const { log, warn } = console
  console.log = console.warn = () => {}
  try {
    return await collectSiteContent(siteRoot)
  } finally {
    console.log = log
    console.warn = warn
  }
}

/**
 * Format translation status for console output
 * @param {Object} status - Status from getTranslationStatus
 * @returns {string} Formatted status
 */
export function formatTranslationStatus(status) {
  const lines = [`Translation status (${status.totalUnits} total strings):\n`]

  for (const [locale, info] of Object.entries(status.locales)) {
    if (!info.exists) {
      lines.push(`  ${locale}: No translation file`)
    } else {
      const bar = createProgressBar(info.coverage, 20)
      lines.push(`  ${locale}: ${bar} ${info.coverage}% (${info.translated}/${info.total ?? status.totalUnits})`)
      if (info.missing > 0) {
        lines.push(`       ${info.missing} strings missing`)
      }
      if (info.outdated > 0) {
        lines.push(`       ${info.outdated} outdated: the old translation still shows, and its source has changed`)
      }
      if (info.unchanged > 0) {
        lines.push(`       ${info.unchanged} the same as the source: what \`uniweb i18n init\` wrote, or words that stay the same in ${locale}`)
      }
      if (info.replaced > 0) {
        lines.push(`       ${info.replaced} not counted: shown only in sections a free-form translation replaces`)
      }
    }
  }

  return lines.join('\n')
}

/**
 * Create ASCII progress bar
 */
function createProgressBar(percent, width) {
  const filled = Math.round((percent / 100) * width)
  const empty = width - filled
  return '[' + '█'.repeat(filled) + '░'.repeat(empty) + ']'
}

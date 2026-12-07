/**
 * Audit translations for stale and missing entries
 *
 * Compares locale translation files against the manifest to identify:
 * - Valid: translations that match current manifest entries
 * - Missing: manifest entries without translations
 * - Stale: translations for content that no longer exists
 */

import { readFile, writeFile } from 'fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { translationKeepsMarkup } from './merge.js'
import { KEPT_FILE } from './locales.js'
import { jsonObjectText, standingFlags, topLevelKeyOrder } from '../uwx/locale-sync.js'
import { isInExcludedBranch } from '@uniweb/projections'
import { inPlacesReplaced } from './freeform.js'

/**
 * Audit a locale file against the manifest
 * @param {string} localesPath - Path to locales directory
 * @param {string} locale - Locale code (e.g., 'es')
 * @param {Object} [options]
 * @param {string[]} [options.exclude] - the site's `i18n.exclude`
 * @param {Set<string>} [options.replaced] - the places this language translates whole
 *   (`freeformSourceIndex`'s `places`): a string shown only there is never shown in it, so it is
 *   neither missing nor valid, and `total` leaves it out. ⛔ Until 2026-12-07 it was missing.
 * @returns {Promise<Object>} Audit result { locale, exists, total, valid, missing, stale, excluded, replaced }
 */
export async function auditLocale(localesPath, locale, { exclude = null, replaced = null } = {}) {
  const manifestPath = join(localesPath, 'manifest.json')
  const localePath = join(localesPath, `${locale}.json`)

  if (!existsSync(manifestPath)) {
    throw new Error('Manifest not found. Run "uniweb i18n extract" first.')
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'))
  const allHashes = new Set(Object.keys(manifest.units))
  const replacedHashes = [...allHashes].filter((hash) => inPlacesReplaced(manifest.units[hash], replaced))
  const replacedSet = new Set(replacedHashes)
  // What this language shows, and so what is missing or translated in it.
  const manifestHashes = new Set([...allHashes].filter((hash) => !replacedSet.has(hash)))

  // Handle missing locale file
  if (!existsSync(localePath)) {
    return {
      locale,
      exists: false,
      total: manifestHashes.size,
      valid: [],
      missing: [...manifestHashes],
      stale: [],
      replaced: replacedHashes
    }
  }

  const translations = JSON.parse(await readFile(localePath, 'utf-8'))
  const keptPath = join(localesPath, KEPT_FILE)
  const kept = existsSync(keptPath) ? JSON.parse(await readFile(keptPath, 'utf-8')) : {}
  const translationHashes = new Set(Object.keys(translations))

  const valid = []
  const missing = []
  const stale = []
  const excluded = []
  const losesMarkup = []
  const outdated = []

  // Check manifest entries
  for (const hash of manifestHashes) {
    if (translationHashes.has(hash)) {
      const unit = manifest.units[hash]
      const source = unit.source
      const translation = getTranslationText(translations[hash])
      // Made from an older source text (`locale-sync.js::settleEntry`). It still shows.
      const standing = standingFlags(translations[hash], translations, locale, kept)
      if (Object.keys(standing).length) {
        outdated.push({ hash, source, translation, was: [...new Set(Object.values(standing))] })
        continue
      }
      valid.push({ hash, source, translation })

      // ⭐ The source element carries inline markdown, and what the merge makes of
      // the translation does not — so this entry will render as flat prose and its
      // links will be gone. It still counts as translated, which is why coverage
      // cannot see it: the whole class scores 100%. The merge's own answer
      // (`translationKeepsMarkup`): a plain label for a button keeps its link there,
      // so it is no loss. ⛔ Until 2026-10-01 any plain value counted, when the merge
      // rebuilt every element from the value alone.
      // ⛔ REPLACES a `<N>`-tag check that could no longer fire. Those tags were the
      // pre-2026-06-24 keying scheme (`d12d594`); extraction has not emitted one
      // since, so the check was dead while looking like a live guard — and it was
      // the only thing in the pipeline that even gestured at mark fidelity.
      if (unit.markup && translation.length > 0 && dropsSourceMarkup(unit.markup, translation)) {
        losesMarkup.push({ hash, source, markup: unit.markup, translation })
      }
    } else {
      missing.push({
        hash,
        source: manifest.units[hash].source,
        field: manifest.units[hash].field,
        contexts: manifest.units[hash].contexts
      })
    }
  }

  // Check for stale entries (in translations but not in manifest). ⛔ The whole manifest: an entry
  // for a string shown only where a free-form translation replaces it is kept for when that goes.
  for (const hash of translationHashes) {
    if (!allHashes.has(hash)) {
      const entry = { hash, translation: getTranslationText(translations[hash]) }
      // ⭐ One written for a place on a page the site doesn't translate (`i18n.exclude`) applies there
      // (`extract.js::translationContext`), and the manifest, which takes no string from such a page,
      // can't judge it: it is listed apart, and `--clean` keeps it. ⛔ Until 2026-11-11 it was stale, and
      // `--clean` deleted what a pull had brought back of an author's translation on such a page.
      if (namesExcludedPlace(translations[hash], exclude)) excluded.push(entry)
      else stale.push(entry)
    }
  }

  return {
    locale,
    exists: true,
    total: manifestHashes.size,
    valid,
    missing,
    stale,
    excluded,
    losesMarkup,
    outdated,
    replaced: replacedHashes
  }
}

// Whether an entry's overrides name a place in a branch `exclude` names: `<route>:<section>`, whose
// route may hold a `:` of its own (`/blog/:slug:intro`).
function namesExcludedPlace(entry, exclude) {
  if (!exclude || !entry || typeof entry !== 'object') return false
  return Object.keys(entry.overrides || {}).some((place) => {
    const at = place.lastIndexOf(':')
    return at > 0 && isInExcludedBranch(place.slice(0, at), exclude)
  })
}

/**
 * Does the merge drop the inline markup this translation's source element carries?
 *
 * Asks the merge rather than a regex (`translationKeepsMarkup`), since what the
 * merge makes of a value is the only honest answer to "will this keep its link".
 */
function dropsSourceMarkup(markup, value) {
  try {
    return !translationKeepsMarkup(markup, value)
  } catch {
    return false
  }
}

/**
 * Get translation text (handles string or object with default/overrides)
 * @param {string|Object} translation - Translation value
 * @returns {string} The translation text
 */
function getTranslationText(translation) {
  if (typeof translation === 'string') return translation
  if (typeof translation === 'object' && translation !== null) {
    if (translation.default) return translation.default
  }
  return String(translation)
}

/**
 * Remove stale entries from a locale file
 * @param {string} localesPath - Path to locales directory
 * @param {string} locale - Locale code
 * @param {string[]} staleHashes - Hashes to remove
 * @returns {Promise<number>} Number of entries removed
 */
export async function cleanLocale(localesPath, locale, staleHashes) {
  const localePath = join(localesPath, `${locale}.json`)

  if (!existsSync(localePath)) {
    return 0
  }

  const text = await readFile(localePath, 'utf-8')
  const translations = JSON.parse(text)

  let removed = 0
  for (const hash of staleHashes) {
    if (hash in translations) {
      delete translations[hash]
      removed++
    }
  }

  // ⭐ What is left keeps its place: the file as written, less the stale entries, as a pull writes
  // one (`locale-sync.js::writeLocaleTranslations`). ⛔ Until 2026-12-07 it was rewritten through an
  // object, which puts every key of digits alone first, so a clean that removed seven entries moved
  // the other entries of a file sorted by hash too.
  if (removed > 0) {
    const order = [...new Set(topLevelKeyOrder(text))].filter((key) => key in translations)
    const rest = Object.keys(translations).filter((key) => !order.includes(key))
    await writeFile(localePath, jsonObjectText([...order, ...rest].map((key) => [key, translations[key]])))
  }

  return removed
}

/**
 * Format audit results for console output
 * @param {Object[]} results - Array of audit results from auditLocale
 * @param {Object} options - Formatting options
 * @param {boolean} [options.verbose=false] - Show stale entry details
 * @returns {string} Formatted report
 */
export function formatAuditReport(results, options = {}) {
  const { verbose = false } = options
  const lines = []

  for (const result of results) {
    lines.push(`\n${result.locale}:`)

    if (!result.exists) {
      lines.push(`  No translation file`)
      lines.push(`  ${result.total} strings need translation`)
      continue
    }

    const coverage = result.total > 0
      ? Math.round((result.valid.length / result.total) * 100)
      : 100

    lines.push(`  Valid:   ${result.valid.length} (${coverage}%)`)
    lines.push(`  Missing: ${result.missing.length}`)
    lines.push(`  Stale:   ${result.stale.length}`)
    if (result.excluded?.length > 0) {
      lines.push(`  For pages i18n.exclude names: ${result.excluded.length}  (each for one place there; --clean keeps them)`)
    }
    if (result.losesMarkup?.length > 0) {
      lines.push(`  Loses markup: ${result.losesMarkup.length}  (links/bold in the source, plain in the translation)`)
    }

    if (verbose && result.stale.length > 0) {
      lines.push(`\n  Stale entries:`)
      for (const entry of result.stale.slice(0, 10)) {
        const preview = truncate(entry.translation, 40)
        lines.push(`    - ${entry.hash}: "${preview}"`)
      }
      if (result.stale.length > 10) {
        lines.push(`    ... and ${result.stale.length - 10} more`)
      }
    }

    if (verbose && result.losesMarkup?.length > 0) {
      lines.push(`\n  Translations that drop the source's inline markup:`)
      lines.push(`  (a translation value is inline markdown — copy the links and marks across)`)
      for (const entry of result.losesMarkup.slice(0, 10)) {
        lines.push(`    - ${entry.hash}`)
        lines.push(`        source: "${truncate(entry.markup, 60)}"`)
        lines.push(`        yours:  "${truncate(entry.translation, 60)}"`)
      }
      if (result.losesMarkup.length > 10) {
        lines.push(`    ... and ${result.losesMarkup.length - 10} more`)
      }
    }
  }

  return lines.join('\n')
}

/**
 * Truncate string for display
 * @param {string} str - String to truncate
 * @param {number} maxLen - Maximum length
 * @returns {string} Truncated string
 */
function truncate(str, maxLen) {
  if (str.length <= maxLen) return str
  return str.slice(0, maxLen - 3) + '...'
}

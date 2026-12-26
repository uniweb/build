// ⭐ WHICH LOCALES A SITE HAS — one rule, for the build and for the push.
//
// An explicit `languages:` list is the set, as written. `'*'`, or no `languages:` at all, is every
// translation file in the locales directory. ⛔ Until 2026-09-25 the push read an explicit
// `languages:` alone, so a site whose set comes from its files — the `international` template,
// which has none — was pushed as a one-language site, and none of its translations left the
// machine, while the build of the same site produced every one of them.
//
// A leaf, with nothing but `node:fs` and core's locale rules (a leaf too) beneath it, so the sync
// lane can use it without pulling in the rest of the i18n module.

import { existsSync, readdirSync } from 'node:fs'
import { isWildcardLanguages, normalizeLanguageList, resolveDefaultLocale } from '@uniweb/core/locale-config'

// Files in the locales directory that are not a locale's translations.
export const KEPT_FILE = '_kept.json'
export const RESERVED_LOCALE_FILES = new Set(['manifest.json', '_memory.json', KEPT_FILE])

// Where record translations are kept, inside the locales directory: `locales/records/`.
export const RECORD_LOCALES_DIR = 'records'

// A free-form language's record of the source each of its bodies was translated from:
// `locales/freeform/{locale}/.manifest.json`.
export const FREEFORM_MANIFEST = '.manifest.json'

/**
 * The files in a site's translations directory that are its tools' own, never part of what a push
 * sends, as paths from the site (POSIX; `*` stands for a language): each reserved file but
 * `_kept.json`, which a push sends back, beside the site's translations and its records', and each
 * free-form language's manifest.
 *
 * ⭐ A CHANGE TO ONE IS NOT A CHANGE THE BACKEND LACKS. `i18n extract` refreshes `manifest.json`, and
 * a commit that only did that was taken for a records change: a pull's merge then started from an older
 * sync point than the one the backend named, and a teammate's own published work came back as the
 * app's, in conflict with itself (measured on a site's pull, 2026-11-12).
 *
 * @param {string} [dir] - the translations directory, from the site
 * @returns {string[]}
 */
export function unsentTranslationFiles(dir = 'locales') {
  const own = [...RESERVED_LOCALE_FILES].filter((f) => f !== KEPT_FILE)
  return [
    ...own.map((f) => `${dir}/${f}`),
    ...own.map((f) => `${dir}/${RECORD_LOCALES_DIR}/${f}`),
    `${dir}/freeform/*/${FREEFORM_MANIFEST}`,
  ]
}

/**
 * The locales a directory holds translations for — one per `<locale>.json` — sorted.
 *
 * @param {string} localesPath
 * @returns {string[]}
 */
export function availableLocales(localesPath) {
  if (!existsSync(localesPath)) return []
  try {
    return readdirSync(localesPath)
      .filter((f) => f.endsWith('.json') && !RESERVED_LOCALE_FILES.has(f))
      .map((f) => f.slice(0, -'.json'.length))
      .sort()
  } catch {
    return []
  }
}

/**
 * A site's locales, from its `languages:` and its locales directory.
 *
 * - `['es', 'fr']` → those, in that order (an entry may be `{ code, label }`), less any that names no
 *   language (`namedLanguages`)
 * - `'*'`, a list holding `'*'`, or one that names none → every locale the directory holds
 *
 * @param {string[]|string|undefined} configLocales - `site.yml::languages`
 * @param {string} localesPath
 * @returns {string[]}
 */
export function resolveLocaleList(configLocales, localesPath) {
  const named = normalizeLanguageList(configLocales)
  return named.length > 0 && !isWildcardLanguages(configLocales) ? named : availableLocales(localesPath)
}

/**
 * A list of languages as a payload or a push carries it: as written, less any entry that names no
 * language, an empty line in it say, which `validateLanguageConfig` warns is dropped. Anything that
 * isn't a list is returned as it is.
 *
 * ⛔ Until 2026-12-26 the warning came and the entry stayed: a page under `uniweb dev` failed to start
 * on it, and a build and a push stopped.
 *
 * @param {*} list - `site.yml::languages` or `publishLanguages`, as written
 * @returns {*}
 */
export function namedLanguages(list) {
  if (!Array.isArray(list)) return list
  return list.filter((entry) => entry === '*' || normalizeLanguageList([entry]).length > 0)
}

/**
 * The languages a build makes pages in besides its default: the site's locales
 * (`resolveLocaleList`), only those `publishLanguages:` lists when it lists any, never the default,
 * which is the root tree. One rule for `uniweb build`, which makes each one's pages, and for the
 * bundle, which processes the files their translations name (`site/plugin.js`), so the second
 * never processes for a language the first does not make, nor misses one it does.
 *
 * @param {Object} siteConfig - `site.yml`, as written
 * @param {string} localesPath - the locales directory
 * @returns {{ locales: string[], skipped: string[], defaultLocale: string }} the languages a build
 *   makes, and those `publishLanguages:` leaves out
 */
export function localesToBuild(siteConfig, localesPath) {
  const config = siteConfig || {}
  let locales = resolveLocaleList(config.languages, localesPath)
  let skipped = []
  if (config.publishLanguages != null) {
    const publish = new Set(normalizeLanguageList(config.publishLanguages))
    skipped = locales.filter((l) => !publish.has(l))
    locales = locales.filter((l) => publish.has(l))
  }
  const defaultLocale = resolveDefaultLocale(config)
  return { locales: locales.filter((l) => l !== defaultLocale), skipped, defaultLocale }
}

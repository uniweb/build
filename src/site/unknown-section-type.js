/**
 * Say, with the file in hand, when a section names a type its foundation doesn't have.
 *
 * The page still renders: where the section would be, the runtime shows the composing author a
 * box saying the type was not found, in `uniweb dev` and in the app's preview, which run the same
 * runtime. A build and a push say so too, for an author who didn't look, and never stop: publishing
 * is the author's. A site's extensions may offer types its foundation doesn't: a workspace
 * extension's are read from its source, as the foundation's are, and for one loaded from an
 * address, known only at runtime, the note says the type may be one of its.
 */
import { buildSchema } from '../schema.js'
import { resolveFoundationSrcPath } from '../utils/foundation-source-root.js'
import { extensionNameOf, findSiteExtension } from './workspace-extension.js'

/**
 * The section types a site's workspace extensions offer, and how many of its extensions are
 * loaded from an address, whose types only the runtime knows.
 *
 * @param {string} sitePath
 * @param {Object|null} siteConfig - its site.yml
 * @param {string} [base] - its deployment base
 * @returns {Promise<{ names: Set<string>, unread: number }>}
 */
export async function extensionSectionTypes(sitePath, siteConfig, base = '/') {
  const declared = Array.isArray(siteConfig?.extensions) ? siteConfig.extensions : siteConfig?.extensions ? [siteConfig.extensions] : []
  const names = new Set()
  let unread = 0
  for (const entry of declared) {
    const url = typeof entry === 'string' ? entry : entry?.url
    const name = typeof url === 'string' ? (extensionNameOf(url, base)?.name ?? (/^[a-z][a-z0-9-]*$/.test(url) ? url : null)) : null
    const dir = name ? findSiteExtension(name, sitePath) : null
    if (!dir) {
      unread++
      continue
    }
    try {
      const schema = await buildSchema(resolveFoundationSrcPath(dir), undefined, null, { strict: false })
      for (const type of Object.keys(schema || {})) if (!type.startsWith('_') && type !== 'dataSchemas') names.add(type)
    } catch {
      unread++
    }
  }
  return { names, unread }
}

/** Two names' edit distance, past `limit` reported as `limit + 1`. */
function distance(a, b, limit = 2) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = row
  }
  return prev[b.length]
}

/** The foundation's type a misspelled name most likely meant, or null. */
function closest(type, names) {
  const lower = type.toLowerCase()
  const same = names.find((name) => name.toLowerCase() === lower)
  if (same) return same
  let best = null
  let bestDistance = 3
  for (const name of names) {
    const d = distance(lower, name.toLowerCase())
    if (d < bestDistance) [best, bestDistance] = [name, d]
  }
  return best
}

/**
 * Note a section's `type:` that names none of the foundation's section types.
 *
 * @param {string|null} type - the section's `type:`; with none, the foundation's default applies
 * @param {Object|null} sectionTypes - the foundation's schema, each type's entry by name; null when
 *   it is not at hand, and then nothing is said
 * @param {Object} options
 * @param {Set<string>} [options.extensionTypes] - the types the site's workspace extensions offer
 * @param {boolean} [options.extensions] - whether the site loads an extension whose types aren't known
 * @param {(message: string) => void} options.warn - prints one message, prefixed with the file
 */
export function noteUnknownSectionType(type, sectionTypes, { extensionTypes = null, extensions = false, warn }) {
  if (typeof type !== 'string' || !type || !sectionTypes || typeof sectionTypes !== 'object') return
  if (Object.hasOwn(sectionTypes, type) && sectionTypes[type] && typeof sectionTypes[type] === 'object') return
  if (extensionTypes?.has(type)) return
  const names = Object.keys(sectionTypes).filter((name) => !name.startsWith('_') && name !== 'dataSchemas')
  if (names.length === 0) return
  const meant = closest(type, names)
  warn(
    `\`type: ${type}\` names no section type of the foundation${extensions ? ", unless one of the site's extensions offers it" : ''}: ` +
      `where this section would be, the page shows a box saying it was not found` +
      (meant ? ` — did you mean ${meant}?` : ''),
  )
}

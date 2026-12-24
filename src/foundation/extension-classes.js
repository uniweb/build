/**
 * Which part of a page an extension's Tailwind classes apply to.
 *
 * ⭐ A PAGE WITH AN EXTENSION HAS TWO STYLESHEETS, the site's foundation's and then the extension's. Both
 * name the same classes, and of two rules for one property the later wins. So an extension that has
 * `hidden`, and not `lg:block`, hides on a desktop the menu its site writes as `hidden lg:block`. Measured
 * 2026-12-24 with the `extensions` starter's: it changed every page of the six foundations tried.
 *
 * An extension keeps its classes to its own sections by nesting Tailwind's under a class, which each of its
 * section types gives its outermost element (`docs/development/extending-your-site.md` § *Extensions*):
 *
 *   @layer utilities { .ext-effects { @tailwind utilities; } }
 *
 * That is the form Tailwind has for it: its own tests hold "Utilities can be wrapped in a selector".
 * `uniweb add extension` writes it, and `add section` gives a new type the class.
 *
 * ⚖️ Asked of the author, not done for them by the build. Only they know what the extension draws outside
 * its sections, such as a dialog at the end of the page, which has to take the class too.
 *
 * @module @uniweb/build/foundation/extension-classes
 */

import { readFileSync } from 'node:fs'
import { withoutComments } from './stale-sources.js'

// Tailwind whole, or its utilities alone, outside any selector: an import can't be written inside one.
const IMPORTS_UTILITIES = /@import\s+["']tailwindcss(?:\/utilities(?:\.css)?)?["']/

/**
 * The selector a stylesheet nests Tailwind's classes under, `.ext-effects`, or null when they apply to the
 * whole page, or it has none.
 *
 * @param {string} stylesheet - its path
 * @returns {string|null}
 */
export function classesKeptTo(stylesheet) {
  let css
  try {
    css = withoutComments(readFileSync(stylesheet, 'utf8'))
  } catch {
    return null
  }
  if (IMPORTS_UTILITIES.test(css)) return null
  // Without its strings, since a glob has braces of its own.
  css = css.replace(/"[^"\n]*"|'[^'\n]*'/g, '""')
  const blocks = []
  let from = 0
  for (const { 0: mark, index } of css.matchAll(/[{};]|@tailwind\s+utilities\b/g)) {
    if (mark === '{') blocks.push(css.slice(from, index).trim())
    else if (mark === '}') blocks.pop()
    else if (mark !== ';') return blocks.find((opens) => !opens.startsWith('@')) ?? null
    from = index + mark.length
  }
  return null
}

/**
 * What an extension's build prints when its classes apply to the whole page.
 *
 * @param {string} name - the extension's own, without its scope
 */
export function pageWideClassesWarning(name) {
  return [
    "[uniweb] This extension's Tailwind classes apply to the whole page, after those of the site's own foundation, so they can undo them: its `hidden` hides a menu the site writes as `hidden lg:block`. To keep them to the extension's sections, put this in its styles.css in place of the Tailwind import:",
    '  @import "tailwindcss/theme.css" layer(theme);',
    `  @layer utilities { .ext-${name} { @tailwind utilities; } }`,
    `  Then give the outermost element of each section type that class: <div className="ext-${name}">`
  ].join('\n')
}

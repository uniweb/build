/**
 * How a dev server shows an edit to a foundation's own files: in place wherever it can, so what the
 * page holds stays (its scroll, an open menu, a form half filled), and by loading the page again
 * where it can't.
 *
 * Vite shows a component's edit in place, with React's refresh, and a stylesheet's too. Two things of
 * a foundation it can't show:
 *
 * - **Its entry**, which holds what the foundation offers: a section type added, a param's default in a
 *   `meta.js`. The entry is made again, and the page loads again when it changed (`entryRefresher`).
 * - **What a section type sets on its function**: its wrapper's classes and tag (`Hero.className`,
 *   `Header.as`). The runtime reads them off the function the page loaded first, and a refresh keeps
 *   that one. So under the dev server a section's module compares them each time it is edited,
 *   and has the page load again when one changed (`sectionRefreshPlugin`).
 */
import { realpathSync } from 'node:fs'
import { generateEntryPoint } from '../generate-entry.js'

/**
 * Make a foundation's entry again after a change, and tell the page what it needs to hear.
 *
 * Where the entry can't be made (a `meta.js` that doesn't load, a declaration the build can't use), the
 * last good one stays and the page shows why. Once it can be made the page loads again, changed or
 * not, since nothing else takes that message away.
 *
 * @param {Object} options
 * @param {string} options.srcDir - The foundation's source folder (absolute)
 * @param {string} options.entryPath - Its entry
 * @param {string} options.label - What the console's lines start with
 * @param {(message: Object) => void} options.send - Sends the page a message (Vite's `server.ws.send`)
 * @returns {() => Promise<void>}
 */
export function entryRefresher({ srcDir, entryPath, label, send }) {
  let failed = false
  return async () => {
    try {
      const { written } = await generateEntryPoint(srcDir, entryPath)
      if (written || failed) send({ type: 'full-reload' })
      failed = false
    } catch (err) {
      failed = true
      console.warn(`${label} Failed to regenerate the foundation's entry:`, err.message)
      send({ type: 'error', err: { message: err.message, stack: '' } })
    }
  }
}

/**
 * Whether a section type's function still sets what it set when the page loaded, asked by its module
 * each time it runs. Written into the module as text, so it uses nothing from outside itself.
 *
 * @param {Function|undefined} section - The module's default export
 * @param {Object} hot - Its `import.meta.hot`, whose `data` lasts from one version of it to the next
 */
export function compareWithFirst(section, hot) {
  const now = JSON.stringify([section?.className, section?.as])
  const first = (hot.data.uniwebSection ??= now)
  if (first !== now) hot.invalidate('className or as, set on the section’s function, changed')
}

const toPosix = (path) => path.replace(/\\/g, '/')

/**
 * Adds that question to each module of the `sections/` folders it is given, under a dev server only.
 *
 * @param {() => string[]} foldersOf - Their absolute paths, asked for once the server starts
 * @returns {import('vite').Plugin}
 */
export function sectionRefreshPlugin(foldersOf) {
  let inside = []
  return {
    name: 'uniweb:section-refresh',
    apply: 'serve',
    configResolved() {
      // Vite names a module by its real path, whatever link led to it.
      inside = foldersOf().map((folder) => {
        try {
          return `${toPosix(realpathSync(folder))}/`
        } catch {
          return `${toPosix(folder)}/`
        }
      })
    },
    transform(code, id, options) {
      const file = toPosix(id.split('?')[0])
      if (options?.ssr || !/\.(jsx|tsx|js|ts)$/.test(file) || file.endsWith('/meta.js')) return null
      if (!inside.some((folder) => file.startsWith(folder))) return null
      return {
        code: `${code}\n;if (import.meta.hot) import(/* @vite-ignore */ import.meta.url).then((module) => (${compareWithFirst})(module.default, import.meta.hot))\n`,
        map: null,
      }
    },
  }
}

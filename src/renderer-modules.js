/**
 * ⭐ A FOUNDATION IS PRERENDERED WITH THE RENDERER'S OWN REACT AND CORE, as a page gives it the site's.
 *
 * A foundation's build leaves them as bare imports (`DEFAULT_EXTERNALS`). In a browser the page's import map
 * answers those with the site's copies. Node answers them from where the importing file sits, so a
 * foundation kept in another workspace, or with another version of React installed, brought a second React:
 * every page whose sections call a hook was left out of the static site ("a hook call failed"), though it
 * rendered in the browser. A foundation that installs no `@uniweb/core` did not load at all.
 *
 * So, while a build renders, those imports are answered from the renderer's place, for the modules of the
 * directories it names. `react` is the one a host's isolate answers with too, whose `lazy` components the
 * browser draws (`@uniweb/runtime`'s `foundation-react.js`).
 */
import module, { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { DEFAULT_EXTERNALS } from './import-map-plugin.js'

const SHARED = new Set(DEFAULT_EXTERNALS)

/**
 * @returns {{ share: (dir: string) => void, end: () => void }} `share` names a directory of built
 *   modules, before they are imported; `end` gives the process back as it was
 */
export function rendererModules() {
  // From Node 22.15. Before it, each import is answered from its own file's place.
  if (!module.registerHooks) return { share() {}, end() {} }
  const renderer = pathToFileURL(createRequire(import.meta.url).resolve('@uniweb/runtime/ssr')).href
  const foundationReact = new URL('../src/foundation-react.js', renderer).href
  const dirs = []
  const hooks = module.registerHooks({
    resolve(specifier, context, next) {
      const shared = SHARED.has(specifier) && dirs.some((dir) => context.parentURL?.startsWith(dir))
      if (!shared) return next(specifier, context)
      return next(specifier === 'react' ? foundationReact : specifier, { ...context, parentURL: renderer })
    },
  })
  return {
    // By its real path, which is how Node names the modules it loads from it.
    share: (dir) => void dirs.push(`${pathToFileURL(realpathSync(dir)).href}/`),
    end: () => hooks.deregister(),
  }
}

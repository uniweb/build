/**
 * What it takes to bundle a foundation's source, for the builds made beside the one that ships: its
 * SSR twin (`vite-foundation-plugin.js::buildEntrySSR`), and the one that shows which files it bundles
 * (`bundled-classes.js`). Each adds what it leaves out of the bundle. The build that ships has these
 * and more (`foundation/config.js`).
 *
 * @module @uniweb/build/foundation/source-plugins
 */

import { libraryImports } from './library-imports.js'
import { nodeEnvDefine } from './node-env.js'
import { foundationScopeDefine } from './scope-define.js'

/**
 * A stylesheet that is only imported, read as empty: these builds give no CSS, and Tailwind would make
 * all of it. ⛔ Not one whose import is code: a CSS module's names, or the text of a `?inline`.
 */
function noStyles() {
  return {
    name: 'uniweb:no-styles',
    enforce: 'pre',
    load: {
      filter: { id: { include: /\.css$/, exclude: /\.module\.css$/ } },
      handler: () => ''
    }
  }
}

/**
 * @param {string} foundationDir - the foundation's folder
 * @returns {Promise<import('vite').PluginOption[]>}
 */
export async function sourcePlugins(foundationDir) {
  const plugins = [noStyles()]
  try {
    plugins.push((await import('@tailwindcss/vite')).default())
  } catch {
    // Not installed: a foundation with no Tailwind.
  }
  const react = (await import('@vitejs/plugin-react')).default
  const svgr = (await import('vite-plugin-svgr')).default
  return [...plugins, libraryImports({ foundationDir }), react(), svgr(), nodeEnvDefine(), foundationScopeDefine({ foundationDir })]
}

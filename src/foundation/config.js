/**
 * Foundation Vite Configuration
 *
 * Provides a zero-config or minimal-config Vite setup for Uniweb foundations.
 * Handles library mode, externals, and standard plugins.
 *
 * @module @uniweb/build/foundation/config
 *
 * @example
 * // Minimal vite.config.js (recommended)
 * import { defineFoundationConfig } from '@uniweb/build'
 *
 * export default defineFoundationConfig()
 *
 * @example
 * // With customization
 * import { defineFoundationConfig } from '@uniweb/build'
 *
 * export default defineFoundationConfig({
 *   entry: 'src/custom-entry.js',
 *   externals: ['lodash'],
 *   plugins: [myPlugin()],
 * })
 */

import { resolve } from 'node:path'
import { foundationPlugin } from '../vite-foundation-plugin.js'
import { requireVite } from '../vite-version.js'
import { jsxExtensionGuard } from '../jsx-extension.js'
import { nodeEnvDefine } from './node-env.js'
import { foundationScopeDefine } from './scope-define.js'
import { compactOutput } from './compact-output.js'
import { resolveFoundationSrcDir } from '../utils/foundation-source-root.js'
import { libraryImports } from './library-imports.js'
import { bundledClasses } from './bundled-classes.js'
import { refuseSectionPaths } from './sections-folder.js'
// The ONE definition. This list used to be re-typed here, and again in
// vite-foundation-plugin.js — three hand-synced copies of "what a foundation
// externalizes", with nothing binding them. The failure mode of a drift is not
// a build error: it is the same bare specifier resolving to two React
// instances at runtime, which breaks hooks with no signal at build time.
// `import-map-plugin.js` imports nothing, so this is a leaf import with no
// cycle risk.
import { DEFAULT_EXTERNALS } from '../import-map-plugin.js'

export { nodeEnvDefine }

/**
 * Create a complete Vite configuration for a Uniweb foundation
 *
 * @param {Object} [options={}] - Configuration options
 * @param {string} [options.entry] - Entry point path (default: 'src/_entry.generated.js')
 * @param {string} [options.fileName] - Output file name (default: 'entry')
 * @param {string[]} [options.externals] - Additional packages to externalize
 * @param {boolean} [options.includeDefaultExternals] - Include default externals (default: true)
 * @param {Array} [options.plugins] - Additional Vite plugins
 * @param {boolean} [options.tailwind] - Include Tailwind CSS v4 plugin (default: true)
 * @param {boolean|'hidden'} [options.sourcemap] - Generate sourcemaps (default: 'hidden', maps
 *                                       beside the code and no reference to them in it)
 * @param {Object} [options.build] - Additional build options, merged into these as Vite merges a config
 * @param {Object} [options.experimental] - Vite experimental options to merge
 * @returns {Promise<Object>} Vite configuration
 */
export async function defineFoundationConfig(options = {}) {
  // Determine foundation root (where vite.config.js is)
  const foundationRoot = process.cwd()

  // Source directory derived from package.json::main. `'src'` for legacy
  // nested layouts, `'.'` for flat layouts. The default `entry` follows.
  const srcDir = resolveFoundationSrcDir(foundationRoot)
  // Section types live in `sections/` alone, at any depth (`refuseSectionPaths`).
  refuseSectionPaths(options.sections, 'defineFoundationConfig() in vite.config.js', srcDir)
  const defaultEntry = srcDir === '.' ? '_entry.generated.js' : `${srcDir}/_entry.generated.js`

  const {
    entry = defaultEntry,
    fileName = 'entry',
    externals: additionalExternals = [],
    includeDefaultExternals = true,
    plugins: extraPlugins = [],
    tailwind = true,
    sourcemap = 'hidden',
    build: buildOverrides = {},
    experimental: experimentalOverrides = {},
    ...restOptions
  } = options

  // Build externals list
  const externals = includeDefaultExternals
    ? [...DEFAULT_EXTERNALS, ...additionalExternals]
    : additionalExternals

  const { esmExternalRequirePlugin, mergeConfig } = await requireVite()

  // Dynamic imports for optional peer dependencies
  const imports = [
    import('@vitejs/plugin-react'),
    import('vite-plugin-svgr')
  ]

  // Only import tailwind if enabled
  if (tailwind) {
    imports.unshift(import('@tailwindcss/vite'))
  }

  const modules = await Promise.all(imports)

  // Extract plugins based on what was imported
  let tailwindcss, react, svgr
  if (tailwind) {
    tailwindcss = modules[0].default
    react = modules[1].default
    svgr = modules[2].default
  } else {
    react = modules[0].default
    svgr = modules[1].default
  }

  // Build the plugins array
  // foundationPlugin handles entry generation and schema building
  const plugins = [
    foundationPlugin({ srcDir }),
    // A library outside the workspace's folder resolves what it imports as this foundation does
    // (`library-imports.js`).
    libraryImports({ foundationDir: foundationRoot }),
    // JSX compiles only in .jsx files: a .js file holding it fails with that said.
    jsxExtensionGuard(),
    nodeEnvDefine(),
    // `__FOUNDATION_SCOPE__` — the scope the foundation's own `@/x` names (`scope-define.js`).
    foundationScopeDefine({ foundationDir: foundationRoot }),
    compactOutput(),
    // ⭐ THE EXTERNALS ARE THIS PLUGIN'S, not `rolldownOptions.external`, which it must be the only
    // one to decide. The bundler leaves a `require()` of an external as it is, and a browser has no
    // `require`: a package that ships only CommonJS and asks for React, as React's own
    // `use-sync-external-store` does (under Tiptap, SWR, Recharts), would build cleanly and fail
    // on the page. The plugin makes it the import it stands for.
    esmExternalRequirePlugin({ external: externals }),
    // Of kit and of each library, Tailwind reads what this foundation bundles (`bundled-classes.js`).
    tailwind && bundledClasses({ foundationDir: foundationRoot }),
    tailwind && tailwindcss(),
    react(),
    svgr(),
    ...extraPlugins
  ].filter(Boolean)

  return {
    plugins,

    // ⭐ A FOUNDATION NAMES ITS OWN FILES FROM WHERE ITS CODE IS. A host serves it from an
    // address of its own, never the page's, so a file its code references — a worker; library
    // mode inlines every other asset — is found beside the code, not at the page's root.
    // ⛔ Until 2026-10-27 that URL was `/assets/<file>`, which a published site does not have.
    experimental: {
      renderBuiltUrl: (filename, { hostType }) => (hostType === 'js' ? { relative: true } : undefined),
      ...experimentalOverrides
    },

    // Merged the way Vite merges a config, so a project that sets one bundler option keeps the
    // rest of these, under either name Vite takes (`rolldownOptions`, `rollupOptions`).
    build: mergeConfig({
      build: {
        lib: {
          entry: resolve(foundationRoot, entry),
          formats: ['es'],
          fileName
        },
        rolldownOptions: {
          output: {
            // CSS bundled by Vite (cssCodeSplit: false) lands as
            // assets/style.css so the URL filename is stable across foundations.
            // Other assets (images, fonts) keep their source name.
            assetFileNames: (assetInfo) => {
              if (assetInfo.names?.some((name) => name.endsWith('.css'))) return 'assets/style[extname]'
              return 'assets/[name][extname]'
            }
          }
        },
        sourcemap,
        cssCodeSplit: false
      }
    }, { build: buildOverrides }).build,

    ...restOptions
  }
}

/**
 * Default export - an async function that can be used directly as vite.config.js
 *
 * @example
 * // vite.config.js - simplest form
 * export { default } from '@uniweb/build/foundation/config'
 */
export default function (overrides = {}) {
  return defineFoundationConfig(overrides)
}

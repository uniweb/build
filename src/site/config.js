/**
 * Site Vite Configuration
 *
 * Provides a zero-config or minimal-config Vite setup for Uniweb sites.
 * Reads configuration from site.yml and sets up all necessary plugins.
 *
 * @module @uniweb/build/site/config
 *
 * @example
 * // Minimal vite.config.js (recommended)
 * export { default } from '@uniweb/build/site/config'
 *
 * @example
 * // With customization
 * import { defineSiteConfig } from '@uniweb/build/site'
 *
 * export default defineSiteConfig({
 *   server: { port: 4000 },
 *   plugins: [myCustomPlugin()],
 * })
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve, dirname, join, sep } from 'node:path'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { unreadFolders, unreadFoldersWarning, unreadLibraries, unreadLibrariesWarning } from '../foundation/stale-sources.js'
import {
  generateEntryPoint,
  shouldRegenerateForFile,
  getStructuralWatchPaths
} from '../generate-entry.js'
import { importMapPlugin } from '../import-map-plugin.js'
import { jsxExtensionGuard } from '../jsx-extension.js'
import { foundationScopeDefine } from '../foundation/scope-define.js'
import { DEV_BACKEND_ADDRESS_MARKER } from '../foundation/dev-rebuild.js'
import { forwardsDevBackend } from '../dev/api-mount.js'
import { resolveModuleUrl, resolveExtensionUrls } from './extension-urls.js'
import { resolveFoundationSrcPath } from '../utils/foundation-source-root.js'
import { foundationImportsPlugin } from './foundation-imports.js'
import { detectFoundationType } from './foundation-ref.js'
import { librariesOf } from '../foundation/libraries.js'
import { mountEntriesOf } from './mount-entries.js'
import { libraryImports } from '../foundation/library-imports.js'
import { copiedLibraries, copiedLibrariesWarning } from '../foundation/libraries.js'
import { workspaceRootOf } from './workspace-extension.js'
import { readPreview, PREVIEW_ENV } from './preview.js'
import { PUBLISHED_ENV } from './published.js'
import { previewMediaPlugin } from './preview-media.js'
import { previewDirectoryIndexPlugin } from './preview-directory-index.js'
import { devServerRecordPlugin, requestedDevPort } from './dev-server.js'
import { refuseSearchOption } from './search-declared.js'

/** A folder's real path, or the path itself when it cannot be read. */
const realpathOr = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Normalize a base path for Vite compatibility
 *
 * Handles common user mistakes:
 * - Missing leading slash: "docs/" → "/docs/"
 * - Missing trailing slash: "/docs" → "/docs/"
 * - Extra slashes: "//docs///" → "/docs/"
 * - Just a slash: "/" → undefined (root, no base needed)
 *
 * @param {string} raw - Raw base path from site.yml, env, or option
 * @returns {string|undefined} Normalized path with leading+trailing slash, or undefined for root
 */
function normalizeBasePath(raw) {
  // Collapse repeated slashes and trim whitespace
  let path = raw.trim().replace(/\/{2,}/g, '/')

  // Ensure leading slash
  if (!path.startsWith('/')) path = '/' + path

  // Ensure trailing slash (Vite requirement)
  if (!path.endsWith('/')) path = path + '/'

  // Root path means no base needed
  if (path === '/') return undefined

  return path
}

// `detectFoundationType` moved to its own leaf so lanes that must not pull Vite
// can resolve a foundation declaration too — see that file's header. Imported as
// well as re-exported: this module calls it, and a bare re-export creates no local
// binding.
export { detectFoundationType }

/**
 * Read and parse site.yml configuration
 *
 * @param {string} siteRoot - Path to site directory
 * @returns {Object}
 */
export function readSiteConfig(siteRoot) {
  const configPath = resolve(siteRoot, 'site.yml')
  if (!existsSync(configPath)) {
    return {}
  }

  try {
    return yaml.load(readFileSync(configPath, 'utf8'), YAML_OPTIONS) || {}
  } catch (err) {
    console.warn('[site-config] Failed to read site.yml:', err.message)
    return {}
  }
}

/**
 * Create a complete Vite configuration for a Uniweb site
 *
 * @param {Object} [options={}] - Configuration overrides
 * @param {Object} [options.server] - Vite server options
 * @param {Array} [options.plugins] - Additional Vite plugins
 * @param {Object} [options.build] - Vite build options
 * @param {Object} [options.resolve] - Vite resolve options
 * @param {Object} [options.seo] - SEO OVERRIDES for siteContentPlugin, merged
 *   OVER the site's own `site.yml::seo` block. Omit it and `site.yml` decides —
 *   a site's `vite.config.js` is scaffolding, so nothing a site GETS may depend
 *   on what it passes here.
 * @param {Object} [options.assets] - Asset processing configuration
 * @param {boolean} [options.tailwind] - Include Tailwind CSS v4 Vite plugin (default: true)
 * @param {string} [options.base] - Base public path for deployment (e.g., '/demos/mysite/')
 * @returns {Promise<Object>} Vite configuration
 */
/** De-duplicate a list, keeping first-seen order. */
function unique(list) {
  return [...new Set(list)]
}

/**
 * The site's `@uniweb/runtime`, as a path to resolve its dependencies from — its REAL
 * directory, since under pnpm a package's dependencies sit beside its real location and
 * not beside the link to it. Null when the site has none installed.
 */
function runtimeAnchor(siteRoot) {
  for (let dir = siteRoot; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', '@uniweb', 'runtime')
    if (existsSync(join(candidate, 'package.json'))) {
      try {
        return join(realpathSync(candidate), 'package.json')
      } catch {
        return null
      }
    }
    if (dirname(dir) === dir) return null
  }
}

export async function defineSiteConfig(options = {}) {
  refuseSearchOption(options, 'defineSiteConfig')
  const {
    plugins: extraPlugins = [],
    server: serverOverrides = {},
    build: buildOverrides = {},
    resolve: resolveOverrides = {},
    optimizeDeps: optimizeDepsOverrides = {},
    seo = {},
    assets = {},
    tailwind = true,
    base: baseOption,
    ...restOptions
  } = options

  // Determine site root (where vite.config.js is)
  const siteRoot = process.cwd()
  // The port `uniweb dev --port <n>` asked for, if it did (`dev-server.js`).
  const devPort = requestedDevPort()

  // Read site.yml
  const siteConfig = readSiteConfig(siteRoot)

  // `site.yml` is the only place a site's foundation is declared. A
  // `UNIWEB_FOUNDATION_REF` env override lived here until 2026-08-04, silently
  // substituting a different foundation for the duration of a build. It served
  // the `uniweb deploy` auto-publish flow, which was removed; after that no
  // command set it, so what remained was an invisible way for a site to be
  // rendered by code its own config did not name. Removed rather than kept as a
  // manual escape hatch — which foundation renders a site is exactly the thing
  // that should never be true-but-unstated.

  // Determine base path for deployment (priority: option > env > site.yml)
  // Normalize: ensure leading slash, collapse repeated slashes, add trailing slash for Vite
  const rawBase = baseOption || process.env.UNIWEB_BASE || siteConfig.base
  const base = rawBase ? normalizeBasePath(String(rawBase)) : undefined

  // What `uniweb dev` read from the backend the site is on, for this dev server alone
  // (`./preview.js`) — null unless it was handed one.
  const preview = readPreview(process.env)

  // Detect foundation type. A catalog ref resolves only for a preview, which is handed where
  // the backend serves it.
  const foundationInfo = detectFoundationType(siteConfig.foundation, siteRoot, {
    served: preview?.foundation
  })

  // Check for runtime mode (env variable or URL-based foundation).
  // Runtime mode means the foundation is loaded by URL at runtime; the
  // site bundles only the runtime SPA + import-map bridges, not the
  // foundation itself.
  const isRuntimeMode =
    process.env.VITE_FOUNDATION_MODE === 'runtime' || foundationInfo.type === 'url'

  // Extensions are always runtime-loaded via import(), so they need import maps
  // to resolve bare specifiers (react, @uniweb/core) even in bundled mode
  const hasExtensions = siteConfig.extensions?.length > 0
  const needsImportMap = isRuntimeMode || hasExtensions

  // Dynamic imports for optional peer dependencies
  // These are imported dynamically to avoid requiring them when not needed
  const imports = [
    import('@vitejs/plugin-react'),
    import('vite-plugin-svgr'),
    import('./plugin.js'),
    import('../dev/plugin.js')
  ]

  // Only import Tailwind v4 Vite plugin if enabled
  if (tailwind) {
    imports.unshift(import('@tailwindcss/vite'))
  }

  const modules = await Promise.all(imports)

  // Extract plugins based on what was imported
  let tailwindcss, react, svgr, siteContentPlugin, foundationDevPlugin
  if (tailwind) {
    tailwindcss = modules[0].default
    react = modules[1].default
    svgr = modules[2].default
    siteContentPlugin = modules[3].siteContentPlugin
    foundationDevPlugin = modules[4].foundationDevPlugin
  } else {
    react = modules[0].default
    svgr = modules[1].default
    siteContentPlugin = modules[2].siteContentPlugin
    foundationDevPlugin = modules[3].foundationDevPlugin
  }

  // Plugin to ensure foundation entry file exists (for bundled mode with local foundation)
  const ensureFoundationEntryPlugin = !isRuntimeMode && foundationInfo.type === 'local' ? {
    name: 'uniweb:ensure-foundation-entry',
    async config(_config, env) {
      const srcDir = resolveFoundationSrcPath(foundationInfo.path)
      const entryPath = join(srcDir, '_entry.generated.js')

      // Always regenerate on dev start to ensure it's current
      // This handles new components being added
      if (existsSync(srcDir)) {
        console.log('[site] Ensuring foundation entry is up to date...')
        try {
          await generateEntryPoint(srcDir, entryPath)
        } catch (err) {
          // ⛔ **Swallowing this on a BUILD is how you get vite's opaque
          // `Failed to resolve entry for package "<name>"` 50ms later**: we
          // decline to write the entry, say so in a `console.warn` that scrolls
          // past, and hand vite a package whose `main` points at a file nobody
          // created. The message naming the actual cause is the one we printed
          // and discarded.
          //
          // ⚖️ **But only when there is no entry to fall back on.** If a previous
          // build left one, it is stale rather than absent and the build can
          // still complete — turning that into a hard failure would break a
          // build that works today, which is a worse trade than a loud warning.
          // Dev keeps warning either way: a transient error mid-session must not
          // kill a running server.
          const haveFallback = existsSync(entryPath)
          if (env?.command === 'build' && !haveFallback) {
            throw new Error(
              `[site] Could not generate the foundation entry for "${foundationInfo.name}".\n` +
                `  ${err.message}\n\n` +
                `  ${entryPath} does not exist, so the build cannot resolve the\n` +
                `  foundation. Fixing the error above is the fix; vite's next\n` +
                `  message about resolving package "${foundationInfo.name}" is a\n` +
                `  symptom of this one.`,
              { cause: err }
            )
          }
          console.warn(
            `[site] ⛔ Failed to generate foundation entry: ${err.message}` +
              (haveFallback
                ? `\n[site]    Continuing with the EXISTING ${entryPath}, which is now STALE.`
                : '')
          )
        }

        // Code the foundation's stylesheet names no `@source` for: here is where its classes go
        // missing, in a site build and under `uniweb dev`, while its own build has them all.
        const unread = unreadFolders(join(srcDir, 'styles.css'))
        if (unread.length) console.warn(unreadFoldersWarning(unread))
        // And a library it bundles that no `@source` reads, whose classes no CSS has, or one the
        // package manager copied, which a change to its folder doesn't reach.
        const libraries = unreadLibraries(join(srcDir, 'styles.css'), foundationInfo.path)
        if (libraries.length) console.warn(unreadLibrariesWarning(libraries))
        const copied = copiedLibraries(foundationInfo.path)
        if (copied.length) console.warn(copiedLibrariesWarning(copied, workspaceRootOf(foundationInfo.path)))
      }
    },

    configureServer(server) {
      // Watch foundation src for structural changes that affect the entry.
      // Add the structural paths individually rather than the source root:
      // under the flat layout that root is the foundation *package* root, so
      // adding it walks node_modules/, dist/ and .git/. Vite's default ignore
      // list filters those out today, but there is no reason to hand a package
      // root to a watcher and depend on the filter to undo it.
      const srcDir = resolveFoundationSrcPath(foundationInfo.path)
      const entryPath = join(srcDir, '_entry.generated.js')

      // And the libraries the foundation bundles, whose section types it may pass on.
      const libraryDirs = librariesOf(foundationInfo.path).map(({ dir }) => dir)
      server.watcher.add(getStructuralWatchPaths(srcDir, { libraryDirs }))

      server.watcher.on('all', async (event, path) => {
        const reason = shouldRegenerateForFile(path, srcDir, { libraryDirs })
        if (reason) {
          console.log(`[site] Foundation ${reason}, regenerating entry...`)
          try {
            await generateEntryPoint(srcDir, entryPath)
            server.ws.send({ type: 'full-reload' })
          } catch (err) {
            // The last good entry stays, and the page shows why it did not move: a `meta.js` that
            // does not load, or a declaration the build cannot use, stops the build (schema.js).
            console.warn('[site] Failed to regenerate foundation entry:', err.message)
            server.ws.send({ type: 'error', err: { message: err.message, stack: '' } })
          }
        }
      })
    }
  } : null

  // Build the plugins array
  // ⭐ A library of the bundled foundation outside the workspace's folder resolves what it imports as
  // the foundation does (`library-imports.js`).
  const bundledFoundation = !isRuntimeMode && foundationInfo.type === 'local' && foundationInfo.path ? foundationInfo.path : null

  const backendAddress = forwardsDevBackend(siteRoot)
  const plugins = [
    // Ensure foundation entry exists first (bundled mode only)
    ensureFoundationEntryPlugin,
    bundledFoundation && libraryImports({ foundationDir: bundledFoundation }),

    // Standard plugins
    // JSX compiles only in .jsx files — a bundled foundation's too.
    jsxExtensionGuard(),
    tailwind && tailwindcss(),
    react(),
    svgr(),

    // Site content collection and injection
    siteContentPlugin({
      sitePath: './',
      seo,
      assets,
      foundationPath: foundationInfo.path // For loading foundation theme vars
    }),

    // A bundled foundation is compiled here, so its `__FOUNDATION_SCOPE__` is set here: its
    // scope in a build, null under `uniweb dev` (`foundation/scope-define.js`). A foundation
    // loaded by URL carries its own, set by its build.
    !isRuntimeMode && foundationInfo.path && foundationScopeDefine({ foundationDir: foundationInfo.path }),
    // ...and stamped with its scope under `uniweb dev` too when the site's `$devBackend` is an
    // address: that copy talks to a real backend, which holds the types under their full names.
    backendAddress && { name: DEV_BACKEND_ADDRESS_MARKER },

    // Foundation dev server (only in runtime mode with local foundation)
    isRuntimeMode &&
      foundationInfo.type === 'local' &&
      foundationDevPlugin({
        name: foundationInfo.name,
        path: foundationInfo.path,
        serve: '/foundation',
        watch: true,
        backendAddress
      }),

    // The dev server says where it listens, for `uniweb dev` to read (`dev-server.js`).
    devServerRecordPlugin(siteRoot),

    // User-provided plugins
    ...extraPlugins
  ].filter(Boolean)

  // Build resolve.alias configuration
  const alias = {}

  if (isRuntimeMode) {
    // In runtime mode, foundation is loaded via URL at runtime.
    // main.js still imports #foundation so Vite can resolve it,
    // but start() ignores the import and uses the URL instead.
    // Point #foundation at a virtual noop module.
    alias['#foundation'] = '\0__foundation-noop__'
  } else if (foundationInfo.type !== 'url') {
    // Bundled mode: `#foundation` and `#foundation/<sub>` are read from the folder
    // `detectFoundationType` found, through that folder's own exports map
    // (`foundation-imports.js`), never through node_modules, where a package
    // manager may hold a stale copy of it.
    plugins.push(foundationImportsPlugin(foundationInfo.path))
  }

  // Virtual module plugin for the noop foundation stub
  const noopFoundationPlugin = isRuntimeMode ? {
    name: 'uniweb:foundation-noop',
    resolveId(id) {
      if (id === '\0__foundation-noop__' || id.startsWith('\0__foundation-noop__')) return id
    },
    load(id) {
      if (id === '\0__foundation-noop__') return 'export default {}'
      // Handle #foundation/styles → noop CSS
      if (id.startsWith('\0__foundation-noop__')) return ''
    }
  } : null

  if (noopFoundationPlugin) plugins.push(noopFoundationPlugin)

  // `vite preview` answers `/about` with `about/index.html`, as the hosts a build deploys to do.
  plugins.push(previewDirectoryIndexPlugin())

  // Import map plugin for runtime mode production builds.
  // Emits re-export modules for each externalized package (react, @uniweb/core, etc.)
  // so the browser can resolve bare specifiers in the dynamically-imported foundation.
  // In dev mode, Vite's transformRequest() handles bare specifier resolution instead.
  if (needsImportMap) {
    plugins.push(importMapPlugin({
      basePath: base || '/',
      // Under pnpm strict mode, the site may not have @uniweb/core in its own
      // node_modules. Resolve from the foundation directory where it's a direct dep —
      // or, with no local foundation, as the site's runtime resolves it: the runtime is
      // the host app whose instances a foundation must share.
      resolveFrom: foundationInfo.path
        ? resolve(foundationInfo.path, 'package.json')
        : runtimeAnchor(siteRoot) || resolve(siteRoot, 'main.js'),
      // A foundation served from a URL imports its externals by bare name, and in dev
      // nothing else resolves them: the foundation dev plugin rewrites a LOCAL
      // foundation's imports, and a served one is not ours to rewrite. So the dev server
      // answers the import map a build writes, bridging to the site's own copies.
      // ⭐ An extension is always loaded from a URL — a workspace one, served by the
      // site plugin from its build, as much as a remote one — so a site with any
      // extension gets the same bridge. ⛔ Until 2026-10-13 only a URL foundation did,
      // and in dev an extension's `import 'react'` had nothing to resolve against.
      serveInDev: foundationInfo.type === 'url' || hasExtensions
    }))
  }

  if (process.env[PUBLISHED_ENV]) {
    // ⛔ NOR DOES A PUBLISHED SITE'S. `uniweb dev --published` hands its dev server the
    // services a published page carries, for that server alone (`./published.js`).
    plugins.push({
      name: 'uniweb:published-only',
      config(_config, env) {
        if (env.command === 'build') {
          throw new Error(
            `[site] ${PUBLISHED_ENV} is what \`uniweb dev --published\` read from a published ` +
              'site, for one dev server, and a build does not take it. Unset it to build.'
          )
        }
      }
    })
  }

  if (preview) {
    // ⛔ A PREVIEW'S ANSWER NEVER REACHES A BUILT ARTIFACT. Where the backend serves a
    // version is decided at publish and read for one preview (`./preview.js`); written into
    // `dist/` it would outlive the answer.
    plugins.push({
      name: 'uniweb:preview-only',
      config(_config, env) {
        if (env.command === 'build') {
          throw new Error(
            `[site] ${PREVIEW_ENV} is what \`uniweb dev\` read from ${preview.backend} for one ` +
              `preview, and a build does not take it. Unset it to build.`
          )
        }
      }
    })
    // A media URL the site keeps from its backend is fetched from that backend.
    plugins.push(previewMediaPlugin({ backend: preview.backend, siteRoot }))
  }

  // Preload hints for runtime-loaded foundations and extensions.
  // In runtime mode, foundation JS is loaded via import() and CSS is injected
  // dynamically in JavaScript — the browser doesn't discover them until JS executes.
  // These <link> tags let the browser start fetching during HTML parsing.
  if (isRuntimeMode) {
    plugins.push({
      name: 'uniweb:foundation-preload',
      transformIndexHtml: {
        order: 'post',
        handler() {
          const tags = []

          // Foundation JS modulepreload
          if (foundationConfig.url) {
            tags.push({
              tag: 'link',
              attrs: { rel: 'modulepreload', href: foundationConfig.url },
              injectTo: 'head',
            })
          }

          // Foundation CSS — injected as a real <link> so the browser fetches it
          // during HTML parsing instead of waiting for loadFoundationCSS() in JS.
          // The runtime's dynamic <link> deduplicates (same URL, already cached).
          if (foundationConfig.cssUrl) {
            tags.push({
              tag: 'link',
              attrs: { rel: 'stylesheet', href: foundationConfig.cssUrl },
              injectTo: 'head',
            })
          }

          // Extension JS modulepreload (CSS left to runtime — we can't reliably
          // derive CSS URLs for all extension formats).
          //
          // Resolved through the SAME helper the payload uses, so the hint and
          // `config.extensions` cannot disagree. They did: the payload was
          // base-resolved at load time by the runtime while this emitted the
          // raw URL, so on a subdirectory deploy the browser preloaded one URL
          // and then requested another.
          const extensions = resolveExtensionUrls(siteConfig.extensions, base) || []
          for (const ext of extensions) {
            const url = typeof ext === 'string' ? ext : ext?.url
            if (url) {
              tags.push({
                tag: 'link',
                attrs: { rel: 'modulepreload', href: url },
                injectTo: 'head',
              })
            }
          }

          return tags
        },
      },
    })
  }

  // Build foundation config for runtime.
  //
  // URLs are resolved against the deployment base HERE, because what reaches
  // the runtime is final — the loader anchors a root-relative URL to the
  // document origin and applies no base of its own. That is what makes the
  // primary foundation and every extension follow one rule; they used to
  // differ. See site/extension-urls.js.
  const foundationConfig = resolveModuleUrl({
    mode: isRuntimeMode ? 'runtime' : 'bundled',
    url: foundationInfo.url || '/foundation/foundation.js',
    cssUrl: foundationInfo.cssUrl || '/foundation/assets/style.css'
  }, base)

  return {
    // Base public path for deployment (e.g., '/demos/mysite/')
    // Vite uses this to prefix all asset URLs and sets import.meta.env.BASE_URL
    ...(base && { base }),

    plugins,

    define: {
      __FOUNDATION_CONFIG__: JSON.stringify(foundationConfig)
    },

    resolve: {
      // Deduplicate React packages to prevent dual-instance issues
      // Foundation externalizes React; when site bundles it, CJS and ESM
      // copies can coexist without this, causing "useRef of null" errors
      dedupe: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
      alias: {
        ...alias,
        ...resolveOverrides?.alias
      }
    },

    server: {
      fs: {
        // Allow parent directory for foundation sibling access
        // Plus any external content paths from site.yml paths: group
        allow: (() => {
          const allowed = ['..']
          const parentDir = resolve(siteRoot, '..')
          const within = realpathOr(parentDir)
          const paths = siteConfig.paths || {}
          // ⭐ Each directory the site's content comes from, wherever it is: `pages`, `layout` and
          // `records` moved whole, and the directories mounted into them, `pages/<segment>`
          // (`mountEntriesOf`, the one rule for a mount's key) and `records/<type>`. ⛔ Until
          // 2026-11-22 only the three whole keys were here, so a page in a mount outside the site's
          // parent (`pages/docs: ../../docs`) had its own pictures refused under `uniweb dev`, 403
          // "outside of Vite serving allow list", while the build showed them.
          const contentDirs = [
            ...['pages', 'layout', 'records'].map((key) => paths[key]),
            ...mountEntriesOf(paths).map(([, dir]) => dir),
            ...Object.entries(paths).filter(([key]) => key.startsWith('records/')).map(([, dir]) => dir),
          ]
          for (const dir of contentDirs) {
            if (typeof dir !== 'string' || !dir) continue
            const resolved = realpathOr(resolve(siteRoot, dir))
            if (resolved !== within && !resolved.startsWith(within + sep) && !allowed.includes(resolved)) {
              allowed.push(resolved)
            }
          }
          // ⭐ And each library the bundled foundation imports, from wherever it is (`librariesOf`).
          // Vite serves what an import reaches anyway; this is for what only a stylesheet names.
          // ⛔ Until 2026-11-09 an image or font a library outside the workspace names in its CSS
          // was refused, "403 … outside of Vite serving allow list" (measured under npm, `file:`).
          if (!isRuntimeMode && foundationInfo.type === 'local' && foundationInfo.path) {
            for (const { dir } of librariesOf(foundationInfo.path)) {
              if (dir !== within && !dir.startsWith(within + sep)) allowed.push(dir)
            }
          }
          return allowed
        })()
      },
      ...(siteConfig.build?.port && { port: siteConfig.build.port }),
      ...serverOverrides,
      // `uniweb dev --port <n>` asks for that port and no other (`dev-server.js`). Asked on the
      // command line, it is the last word over the site's own settings.
      ...(devPort !== null && { port: devPort, strictPort: true })
    },

    build: {
      ...buildOverrides
    },

    // `include` and `exclude` are unioned with anything the site adds rather
    // than replaced by it. Every other key here is a value a caller can
    // reasonably want to override outright; these two are lists of things that
    // must be true, and the framework's entries are load-bearing — React has to
    // be prebundled or the site gets two copies of it. A site adding one
    // package to `exclude` is asking for one more exclusion, not volunteering
    // to restate the framework's list, and getting that wrong is silent: the
    // dev server starts, and the failure surfaces somewhere unrelated.
    optimizeDeps: {
      ...optimizeDepsOverrides,
      include: unique([
        'react', 'react-dom', 'react-dom/client', 'react-dom/server', 'react-router-dom',
        ...(optimizeDepsOverrides.include || [])
      ]),
      exclude: unique(['#foundation', ...(optimizeDepsOverrides.exclude || [])])
    },

    ...restOptions
  }
}

/**
 * Default export - an async function that can be used directly as vite.config.js
 *
 * @example
 * // vite.config.js - simplest form
 * export { default } from '@uniweb/build/site/config'
 */
export default function (overrides = {}) {
  return defineSiteConfig(overrides)
}

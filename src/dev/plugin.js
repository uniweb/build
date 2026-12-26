/**
 * Vite Plugin: Foundation Dev Server
 *
 * Builds and serves a foundation within the site's dev server.
 * This enables a single dev server for both site and foundation development.
 *
 * @module @uniweb/build/dev
 *
 * @example
 * import { foundationDevPlugin } from '@uniweb/build/dev'
 *
 * export default defineConfig({
 *   plugins: [
 *     foundationDevPlugin({
 *       name: 'my-foundation',
 *       path: '../my-foundation',  // Path to foundation package
 *       serve: '/foundation',      // URL path to serve from
 *     })
 *   ]
 * })
 */

import { resolve, join } from 'node:path'
import { watch } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { build } from 'vite'
import { resolveFoundationSrcPath } from '../utils/foundation-source-root.js'
import { DEV_REBUILD_MARKER, DEV_BACKEND_ADDRESS_MARKER } from '../foundation/dev-rebuild.js'
import { shouldRegenerateForFile } from '../generate-entry.js'
import { librariesOf } from '../foundation/libraries.js'
import { stripBasePath } from '../site/extension-urls.js'
import { asyncHandler } from './async-handler.js'

/** Directories that never hold foundation source and must never be walked. */
const UNWATCHABLE_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage'])

/**
 * Resolve what to watch for a foundation's source changes.
 *
 * Returns the source root as a NON-recursive target (root-level main.js,
 * styles.css, …) plus each source subdirectory as a recursive target.
 *
 * Enumerating subdirectories rather than naming them keeps this correct across
 * every foundation layout — `sections/`, `components/`, `utils/`, `layouts/`,
 * and whatever a given project happens to call its folders.
 *
 * Known limitation: a top-level directory created after the server starts is
 * not watched recursively until restart. The non-recursive root watch still
 * sees it appear, so a rebuild fires; only per-file events inside it are
 * missed. This matches the existing directory-rename limitation.
 *
 * Watching the source root recursively is not an option: under the flat layout
 * (`main: "./_entry.generated.js"`) that root is the foundation *package* root,
 * so a recursive watch descends into `node_modules/`. On Linux — including
 * WSL2 — Node implements recursive fs.watch as one inotify watch per
 * subdirectory, which exhausts `fs.inotify.max_user_watches` on startup and
 * fails with ENOSPC. macOS hides the bug entirely: FSEvents makes a recursive
 * watch a single handle regardless of tree size.
 *
 * @param {string} srcPath - Foundation source directory (absolute)
 * @returns {Array<{path: string, recursive: boolean}>}
 */
function resolveWatchTargets(srcPath) {
  const targets = [{ path: srcPath, recursive: false }]

  let entries = []
  try {
    entries = readdirSync(srcPath, { withFileTypes: true })
  } catch {
    return targets
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.') || UNWATCHABLE_DIRS.has(entry.name)) continue
    targets.push({ path: join(srcPath, entry.name), recursive: true })
  }

  return targets
}

/**
 * Create the foundation dev plugin
 *
 * @param {Object} options
 * @param {string} [options.name='foundation'] - Foundation name (for logging)
 * @param {string} [options.path='../foundation'] - Path to foundation package
 * @param {string} [options.serve='/foundation'] - URL path to serve from
 * @param {boolean} [options.watch=true] - Watch for source changes
 * @param {boolean} [options.buildOnStart=true] - Build on server start
 * @param {boolean} [options.backendAddress=false] - the site's `$devBackend` is an address
 */
export function foundationDevPlugin(options = {}) {
  const {
    name = 'foundation',
    path: foundationPath = '../foundation',
    serve: servePath = '/foundation',
    watch: shouldWatch = true,
    buildOnStart = true,
    // The site's `$devBackend` is an address: the rebuilt copy talks to a real backend and is
    // stamped with its scope (`foundation/dev-rebuild.js`).
    backendAddress = false
  } = options

  let resolvedFoundationPath = null
  let resolvedDistPath = null
  let server = null
  let watcher = null
  let isBuilding = false
  let lastBuildTime = 0

  /**
   * Build the foundation using Vite
   */
  async function buildFoundation() {
    if (isBuilding) return
    isBuilding = true

    const startTime = Date.now()
    console.log(`[foundation] Building ${name}...`)

    try {
      const configPath = join(resolvedFoundationPath, 'vite.config.js')

      // Temporarily change cwd to foundation directory so that
      // defineFoundationConfig() resolves the entry path correctly
      // (it uses process.cwd() as the foundation root)
      const originalCwd = process.cwd()
      process.chdir(resolvedFoundationPath)

      try {
        await build({
          root: resolvedFoundationPath,
          configFile: existsSync(configPath) ? configPath : false,
          logLevel: 'warn',
          // Marks this as a dev rebuild so the foundation plugin skips the
          // `entry-ssr.js` sub-build — a second full Vite pass, on every save,
          // producing something nothing in the dev loop reads. A marker plugin
          // rather than an option because the foundation's own vite.config.js
          // constructs the plugin, not us; and rather than `mode`/`command`,
          // which both say "build" here since this IS a real build.
          plugins: [{ name: DEV_REBUILD_MARKER }, backendAddress && { name: DEV_BACKEND_ADDRESS_MARKER }].filter(Boolean),
          build: {
            outDir: 'dist',
            emptyOutDir: true,
            watch: null // Don't use Vite's watch, we handle it ourselves
          }
        })
      } finally {
        process.chdir(originalCwd)
      }

      lastBuildTime = Date.now()
      console.log(`[foundation] Built ${name} in ${lastBuildTime - startTime}ms`)

      // Trigger HMR reload if server is running
      if (server) {
        server.ws.send({ type: 'full-reload' })
      }
    } catch (err) {
      console.error(`[foundation] Build failed:`, err.message)
    } finally {
      isBuilding = false
    }
  }

  return {
    name: 'uniweb:foundation-dev',
    // Run before other plugins to intercept foundation requests
    enforce: 'pre',

    configResolved(config) {
      resolvedFoundationPath = resolve(config.root, foundationPath)
      resolvedDistPath = join(resolvedFoundationPath, 'dist')
    },

    async buildStart() {
      if (buildOnStart) {
        await buildFoundation()
      }
    },

    configureServer(devServer) {
      server = devServer

      // Serve foundation files via middleware
      // For JS files, use Vite's transform pipeline to properly resolve imports
      devServer.middlewares.use(asyncHandler(async (req, res, next) => {
        // A site with a `base` asks under it, as its page was told to (`resolveModuleUrl`).
        const urlPath = stripBasePath(req.url.split('?')[0], devServer.config.base)

        if (!urlPath.startsWith(servePath)) {
          return next()
        }

        const filePath = urlPath.slice(servePath.length) || '/entry.js'
        const fullPath = join(resolvedDistPath, filePath)

        if (!existsSync(fullPath)) {
          return next()
        }

        try {
          let content = await readFile(fullPath, 'utf-8')
          let contentType = 'application/octet-stream'

          if (filePath.endsWith('.js')) {
            contentType = 'application/javascript'

            // Use Vite's transform pipeline to resolve bare imports
            // This properly handles React ESM/CJS interop
            const result = await devServer.transformRequest(`/@fs${fullPath}`, {
              html: false
            })

            if (result) {
              content = result.code
            }
          } else if (filePath.endsWith('.css')) {
            contentType = 'text/css'
          } else if (filePath.endsWith('.json')) {
            contentType = 'application/json'
          }

          res.setHeader('Content-Type', contentType)
          res.setHeader('Cache-Control', 'no-cache')
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.end(content)
        } catch (err) {
          next(err)
        }
      }))

      // Watch foundation source for changes
      if (shouldWatch) {
        const srcPath = resolveFoundationSrcPath(resolvedFoundationPath)

        // Debounce rebuilds
        let rebuildTimeout = null
        const scheduleRebuild = () => {
          if (rebuildTimeout) clearTimeout(rebuildTimeout)
          rebuildTimeout = setTimeout(() => {
            buildFoundation()
          }, 200)
        }

        // `filename` is relative to the watched target, so each target gets its own handler
        const onChange = (target) => (eventType, filename) => {
          // Ignore generated files (build output triggers entry regeneration)
          if (!filename || filename.includes('_entry.generated')) return

          // Rebuild for source file changes, and for the other structural files
          // (`shouldRegenerateForFile`) — a data schema under `schemas/`, `.yml` or `.json`
          // as often as `.js`, moves the rebuilt schema.json
          if (
            filename.endsWith('.js') ||
            filename.endsWith('.jsx') ||
            filename.endsWith('.ts') ||
            filename.endsWith('.tsx') ||
            filename.endsWith('.css') ||
            filename.endsWith('.svg') ||
            shouldRegenerateForFile(join(target.path, filename), srcPath)
          ) {
            console.log(`[foundation] ${filename} changed`)
            scheduleRebuild()
          }
        }

        const watchers = []
        // And each library the foundation bundles, wherever it is: its code is the foundation's.
        const libraryTargets = librariesOf(resolvedFoundationPath).flatMap(({ dir }) => resolveWatchTargets(dir))
        for (const target of [...resolveWatchTargets(srcPath), ...libraryTargets]) {
          try {
            watchers.push(watch(target.path, { recursive: target.recursive }, onChange(target)))
          } catch (err) {
            console.warn(`[foundation] Could not watch ${target.path}:`, err.message)
          }
        }

        if (watchers.length > 0) {
          watcher = { close: () => watchers.forEach(w => w.close()) }
          console.log(`[foundation] Watching ${srcPath}`)
        }
      }
    },

    closeBundle() {
      if (watcher) {
        watcher.close()
        watcher = null
      }
    }
  }
}

export default foundationDevPlugin

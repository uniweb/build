import { hasDevRebuildMarker } from './dev-rebuild.js'

/**
 * A foundation's built code has no whitespace or comments in it.
 *
 * Vite minifies a library's names and syntax but keeps its whitespace and comments, on purpose: a
 * library is read by the next bundler, which needs its `@__PURE__` annotations. A foundation has no
 * next bundler. A browser loads `entry.js` and a request-time host loads `entry-ssr.js` as they are,
 * and a site that bundles its foundation builds it from source. So all that text went to every
 * visitor: 130 KB of a 345 KB entry, on a real foundation (measured 2026-10-30).
 *
 * Legal comments stay: a foundation is handed to others with the code it bundles, and its packages'
 * licences ask for their notices. (Vite drops them from what it minifies.)
 *
 * ⭐ Said to the bundler, which prints each file once, as Vite resolved its output options. Not in
 * the config: `minify` there is also how an author turns minifying off, which this leaves alone.
 *
 * A dev rebuild (`dev-rebuild.js`) is left readable, and keeps the reference to its map for the
 * browser's devtools. A build that ships has no use for the reference: `register` uploads no maps,
 * so it would name a file that is not there.
 */
export function compactOutput() {
  let compact = false
  return {
    name: 'uniweb:foundation-compact-output',
    apply: 'build',
    config(config) {
      if (hasDevRebuildMarker(config) && config.build?.sourcemap === 'hidden') {
        return { build: { sourcemap: true } }
      }
    },
    configResolved(config) {
      compact = config.build.minify !== false && !hasDevRebuildMarker(config)
    },
    outputOptions(options) {
      if (!compact) return null
      const minify = typeof options.minify === 'object' ? options.minify : { compress: true, mangle: true }
      return {
        ...options,
        minify: { ...minify, codegen: { removeWhitespace: true } },
        comments: { legal: true, annotation: false, jsdoc: false },
      }
    },
  }
}

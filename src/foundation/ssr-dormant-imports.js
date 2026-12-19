/**
 * A package a foundation imports DYNAMICALLY stays a dynamic import in `dist/entry-ssr.js`.
 *
 * The SSR twin is one file (`codeSplitting: false`), so every dynamic import is folded into it. For
 * a client-only library imported where it is used — a map inside an effect, a highlighter on demand
 * — that puts code in the file a host loads and parses for every page, and no server render runs.
 *
 * Kept as the import it is, such a package stays dormant, as kit's Shiki always has
 * (`SSR_EXTERNALS`): server rendering never awaits it, and a host has nothing to supply for it.
 *
 * ⛔ Until 1.29.0 folding one in broke the foundation: the bundler then ran a folded-in module when
 * the file loaded, and Leaflet reaches for `window` there, so every page of a site using it was
 * served as the bare shell, with no prerendered body or head. Vite 8's runs it only when it is
 * asked for.
 *
 * Only a package. The foundation's own modules (`./chart.js`, `#components/x`) are folded in as
 * before, since a host that loads one file could not reach them otherwise.
 */
export function ssrDormantDynamicImports() {
  return {
    name: 'uniweb:ssr-dormant-dynamic-imports',
    resolveDynamicImport(specifier) {
      return typeof specifier === 'string' && isPackageSpecifier(specifier) ? { id: specifier, external: true } : null
    },
  }
}

/**
 * A bare package specifier — `leaflet`, `@scope/pkg/sub` — rather than a relative or absolute
 * path, a package-internal `#` import, a virtual module, or anything with a scheme.
 *
 * @param {string} specifier
 * @returns {boolean}
 */
export function isPackageSpecifier(specifier) {
  if (!specifier || /^[.#/\\\0]/.test(specifier)) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return false
  return true
}

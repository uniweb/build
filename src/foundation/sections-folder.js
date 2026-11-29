/**
 * Where a foundation's section types are: its `sections/` folder, the one place discovery looks
 * (`discoverComponents`, `schema.js`), and the refusal of the option that once named others.
 *
 * Not on the package's surface: `schema.js`, `generate-entry.js`, the foundation config and its
 * plugins read it.
 */

// Where a foundation's section types are (relative to srcDir), and the one place discovery looks.
// The build's watchers derive their watch surface from it, so they look where discovery does.
export const SECTIONS_PATH = 'sections'

/**
 * Refuse the folders a foundation once named for section types beside `sections/`
 * (`defineFoundationConfig({ sections })`, and the foundation plugin's option of that name).
 *
 * ⛔ RETIRED 2026-11-29. It was made for nested folders, when discovery looked one level deep, and
 * kept a foundation's old `components/` folder when that left the defaults. Since discovery searches
 * every folder inside `sections/` (a type below its root has a `meta.js`), all it still did was put
 * section types outside `sections/`, and only the foundation's own build read it: a site's build and
 * `uniweb dev` regenerate the entry from `sections/`, so such a type rendered on a hosted site and was
 * "not found" in `uniweb dev`, and the build's notes, data-key typing and i18n missed it.
 *
 * @param {*} paths - the option as written; undefined when it isn't
 * @param {string} where - what took it, for the message
 * @param {string} [srcDir] - the foundation's source root, as its `package.json::main` gives it
 * @throws {Error} naming the folders to move and where
 */
export function refuseSectionPaths(paths, where, srcDir = 'src') {
  if (paths === undefined) return
  const prefix = !srcDir || srcDir === '.' ? '' : `${srcDir.replace(/\/+$/, '')}/`
  const listed = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string')
  const outside = listed
    .map((p) => p.replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter((p) => p && p !== SECTIONS_PATH && !p.startsWith(`${SECTIONS_PATH}/`))
    .map((p) => `${prefix}${p}/`)
  const folders = outside.length > 1 ? `${outside.slice(0, -1).join(', ')} and ${outside.at(-1)}` : outside[0]
  throw new Error(
    `${where}: \`sections\` is retired. Section types live in ${prefix}${SECTIONS_PATH}/, where a folder at any depth ` +
      'holds one when it has a meta.js, so a group of them is a folder there. ' +
      (folders ? `Move ${folders} into ${prefix}${SECTIONS_PATH}/, then remove the option.` : 'Remove the option.'),
  )
}

/**
 * ⭐ A FOUNDATION'S CSS HAS THE CLASSES OF THE CODE IT BUNDLES, and of no other part of kit or of a
 * library. Neither can know what a foundation will take, so the stylesheet of each has Tailwind read
 * every file it holds, and Tailwind reads files, never the bundle. So the code a foundation didn't
 * import never reached a site, and its classes reached every one.
 *
 * ⇒ Before Tailwind reads the foundation's stylesheet, the foundation is bundled once with nothing
 * written, to see which files stay in it (`whatItBundles`), and the stylesheet is given a
 * `@source not` for each file of a package that doesn't. Measured 2026-12-24, gzipped: a foundation with
 * seven of a library's thirty section types went from 20.8 KB of CSS to 15.6, and one with kit alone from
 * 9.0 to 6.3. Of the 76 we had, the median lost 7%, and the smallest nearly half.
 *
 * What is read as before:
 *   - the foundation's own folder, whole: its files are its developer's to delete;
 *   - a file a `@source` names by itself, and what one gives with `inline()`;
 *   - what the foundation's `main.js` and each `meta.js` take from a package. The bundle holds what they
 *     say and not the file that says it, and a param's options, or a background's name, may be a class;
 *   - ⭐ a class the bundled code BUILDS FROM PARTS (`lg:grid-cols-${n}`), where a file left out spells
 *     it in full. Tailwind can't see such a name, and never promised it, but a foundation that writes
 *     one works for as long as kit or a library happens to hold it. Of those 76, three write one, and in
 *     one a footer given three columns would have lost its layout.
 *
 * ⚖️ It errs toward reading more. A file is left out only when a build has shown it isn't in the
 * bundle, and when that build can't be made (a foundation whose code needs a plugin of its own), all
 * of it is read, as it always was. One that the real bundle holds after all is said
 * (`missedClassesWarning`).
 *
 * ⚖️ In a build that ships, only: the foundation's, whose CSS a hosted site loads with it, and a
 * site's that bundles its foundation. `uniweb dev` reads everything, so that an import added while it
 * runs has its classes at once, whatever Tailwind keeps from one edit to the next.
 *
 * ⛔ And not an extension's whose classes apply to the whole page (`extension-classes.js`). Its stylesheet
 * comes after the site's foundation's, so what it has undoes what it lacks: with `sm:grid-cols-2` and no
 * `lg:grid-cols-3`, a list of the site's in three columns had two (1.29.11, found the day it was released).
 * Kit's classes are the ones a site is likeliest to use, so such an extension keeps them all.
 *
 * @module @uniweb/build/foundation/bundled-classes
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DEFAULT_EXTERNALS } from '../import-map-plugin.js'
import { isExtensionPackage } from '../utils/classify-package.js'
import { resolveFoundationSrcPath } from '../utils/foundation-source-root.js'
import { requireVite } from '../vite-version.js'
import { collectSurvivors, walk } from './derive-supports.js'
import { hasDevRebuildMarker } from './dev-rebuild.js'
import { classesKeptTo } from './extension-classes.js'
import { foundAt, installedPackagesOf, librariesOf } from './libraries.js'
import { sourcePlugins } from './source-plugins.js'
import { pathsRead, usesTailwind } from './stale-sources.js'

/** A path as the bundler writes it, forward slashes on every system: the form files are compared in. */
const toPosix = (path) => path.replace(/\\/g, '/')

/** The file a module's id names, without its query. */
const fileOf = (id) => toPosix(id.split('?')[0])

const real = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** `path` at or inside `dir`, with no `node_modules` on the way: Tailwind doesn't look in one it isn't told to. */
const holds = (dir, path) => {
  const rel = relative(dir, path)
  return !isAbsolute(rel) && !rel.split(sep).some((part) => part === '..' || part === 'node_modules')
}

/** Every file of code under a folder, its tests too: what Tailwind would read, not what a bundle would. */
function codeFiles(dir, found = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) codeFiles(path, found)
    else if (/\.[cm]?[jt]sx?$/.test(entry.name)) found.push(path)
  }
  return found
}

/**
 * The code a foundation's stylesheet has Tailwind read in the packages it depends on, kit and
 * libraries alike: each file, with every path Tailwind finds it by.
 *
 * ⛔ Every path, not the file alone. A stylesheet reaches kit through `node_modules`, a link under
 * pnpm, while kit's own names its files where they are, and Tailwind compares the paths as written
 * (measured on 4.3.5: a `@source not` to the real one left a file read through the link).
 *
 * @param {string} stylesheet - the foundation's, its real path
 * @param {string} foundationDir - the folder its package.json is in
 * @returns {Map<string, Set<string>>} by the file's real path, with forward slashes
 */
export function packageFilesRead(stylesheet, foundationDir) {
  const own = dirname(stylesheet)
  const packages = [
    ...librariesOf(foundationDir).map((lib) => ({ dir: lib.dir, at: foundAt(lib.from, lib.name) })),
    ...installedPackagesOf(foundationDir, { deep: true })
  ].filter(({ dir }) => !holds(own, dir))
  const files = new Map()
  const named = new Set()
  const add = (folder, as) => {
    for (const path of codeFiles(folder)) {
      const file = toPosix(path)
      if (!files.has(file)) files.set(file, new Set())
      files.get(file).add(join(as, relative(folder, path)))
    }
  }
  for (const path of new Set(pathsRead(stylesheet))) {
    const at = real(path)
    if (!at || holds(own, at)) continue
    if (statSync(at).isFile()) {
      named.add(toPosix(at))
      continue
    }
    for (const pkg of packages) {
      if (holds(pkg.dir, at)) add(at, path)
      else if (holds(at, pkg.dir)) add(pkg.dir, join(path, relative(at, pkg.dir)))
      else if (pkg.at && holds(path, pkg.at)) add(pkg.dir, pkg.at)
    }
  }
  for (const file of named) files.delete(file)
  return files
}

/**
 * What is written on each side of a part a name takes at run time: `lg:grid-cols-${n}` is
 * `lg:grid-cols-` and nothing, `${side}-4` nothing and `-4`. A space ends a name, so a whole one put
 * beside others (`${base} p-4`) gives none.
 *
 * ⛔ Only where a class name's parts meet, at `-`, `:`, `/` or `[`. Most text built in code is an
 * address, an id or a tag, and kit's `h${level}` alone would bring back every class that starts with h.
 */
function partsIn(ast, add) {
  const before = (text) => /\S*[-:/[]$/.exec(text)?.[0] ?? ''
  const after = (text) => /^[-/\]]\S*/.exec(text)?.[0] ?? ''
  const text = (node) => (typeof node?.value === 'string' ? node.value : '')
  const take = (left, right) => (left || right) && add(left, right)
  walk(ast, (node) => {
    if (node.type === 'TemplateLiteral') {
      node.expressions.forEach((_, i) => take(before(node.quasis[i].value.cooked ?? ''), after(node.quasis[i + 1].value.cooked ?? '')))
    } else if (node.type === 'BinaryExpression' && node.operator === '+') {
      take(before(text(node.left)), after(text(node.right)))
    }
  })
}

/** The files that say what a foundation offers: its `main.js`, and the `meta.js` of each section type and layout. */
function declarations(srcDir) {
  const metas = ['sections', 'layouts'].flatMap((folder) => codeFiles(join(srcDir, folder))).filter((file) => /[\\/]meta\.js$/.test(file))
  return [join(srcDir, 'main.js'), ...metas].filter((file) => existsSync(file))
}

/**
 * The files a foundation bundles, and the parts its code builds names from: one build of its source,
 * in memory. 0.1 to 0.2 seconds for the foundations measured, while the real one goes on.
 *
 * ⛔ AFTER TREE-SHAKING, as `derive-supports.js` reads its bundle. Kit is imported through one file that
 * names all of it, so 107 of its 118 files are in every foundation's graph, and 36 to 56 stay in.
 *
 * ⛔ `inlineConst: false`: the bundler copies a short constant into the code that uses it and drops the
 * file it came from. That file's classes are in the bundle, and it would be taken for one left out.
 *
 * @param {string} foundationDir
 * @param {(file: string) => boolean} writesClasses - whether a file's classes may be Tailwind's: the
 *   foundation's own, and those of the packages its stylesheet has Tailwind read
 * @returns {Promise<{ files: Set<string>, parts: Array<[string, string]> }>}
 */
export async function whatItBundles(foundationDir, writesClasses) {
  const srcDir = resolveFoundationSrcPath(foundationDir)
  const { build, esmExternalRequirePlugin } = await requireVite()
  const files = new Set()
  const parts = new Map()
  const look = () => ({
    name: 'uniweb:what-it-bundles',
    generateBundle(_options, bundle) {
      for (const [id, code] of collectSurvivors(bundle)) {
        files.add(fileOf(id))
        if (code && writesClasses(fileOf(id))) partsIn(this.parse(code), (before, after) => parts.set(`${before} ${after}`, [before, after]))
      }
    }
  })
  const rolldownOptions = { optimization: { inlineConst: false } }
  const entries = [join(srcDir, '_entry.generated.js'), ...declarations(srcDir)]
  await build({
    root: foundationDir,
    configFile: false,
    logLevel: 'silent',
    plugins: [
      ...(await sourcePlugins(foundationDir)),
      // Node's own modules too: a `meta.js` runs in Node, and may import one.
      esmExternalRequirePlugin({ external: [...DEFAULT_EXTERNALS, /^node:/] }),
      look()
    ],
    // A worker is a bundle of its own.
    worker: { plugins: () => [look()], rolldownOptions },
    build: {
      write: false,
      minify: false,
      sourcemap: false,
      lib: { entry: Object.fromEntries(entries.map((file, i) => [`entry-${i}`, file])), formats: ['es'], cssFileName: 'style' },
      rolldownOptions
    }
  })
  return { files, parts: [...parts.values()] }
}

// What may be a class, by how it starts and ends: not a path, a comment, a custom property (`--card`) or
// the first part of a name (`grid-cols-`). Tailwind drops the words that turn out to be none.
const MAY_BE_A_CLASS = /^[!-]?[a-z@*[](?!.*\/\/).*[\w\])%!]$/

/** The names in some files that the bundled code may build from its parts, each as it is written there. */
function namesBuilt(files, parts) {
  const words = new Set()
  // A quote, a brace or a backslash can't be written in `@source inline("…")`, and is in no plain class.
  for (const file of files) for (const word of readFileSync(file, 'utf8').split(/[\s"'`{}\\]+/)) words.add(word)
  return [...words].filter(
    (word) =>
      MAY_BE_A_CLASS.test(word) &&
      parts.some(([before, after]) => word.length >= before.length + after.length && word.startsWith(before) && word.endsWith(after))
  )
}

/**
 * The lines that have Tailwind leave some files unread, each path relative to the stylesheet, and the
 * names in them that the bundled code may build.
 *
 * ⛔ To go after the stylesheet's own lines: of two that name a file, Tailwind follows the later.
 */
function leaveOut(read, bundled, stylesheet) {
  const files = [...read.keys()].filter((file) => !bundled.files.has(file))
  const from = (path) => {
    const rel = toPosix(relative(dirname(stylesheet), path))
    return rel.startsWith('.') ? rel : `./${rel}`
  }
  const lines = files.flatMap((file) => [...read.get(file)].map((path) => `@source not ${JSON.stringify(from(path))};`))
  const names = namesBuilt(files, bundled.parts)
  if (names.length) lines.push(`@source inline("${names.join(' ')}");`)
  return { files, lines }
}

/**
 * What a foundation's stylesheet is to leave unread: the files of its packages that it doesn't bundle.
 *
 * Null where that can't be told, and everything is read: its code needs a plugin of its own, or has an
 * error, which the real build says better.
 *
 * @param {string} stylesheet - the foundation's, its real path
 * @param {string} foundationDir - the folder its package.json is in
 * @returns {Promise<{ files: string[], lines: string[] } | null>}
 */
export async function unbundledFiles(stylesheet, foundationDir) {
  try {
    const read = packageFilesRead(stylesheet, foundationDir)
    if (!read.size) return null
    const own = dirname(stylesheet)
    return leaveOut(read, await whatItBundles(foundationDir, (file) => read.has(file) || holds(own, file)), stylesheet)
  } catch {
    return null
  }
}

// Said once per process, as the build's other words about a stylesheet are.
const warned = new Set()

/** What a build prints when its bundle holds files it left unread. */
export function missedClassesWarning(files, stylesheet) {
  return [
    "[uniweb] The bundle holds code the build didn't see coming, as when a Vite plugin of the project's own adds an import, so the CSS may lack its classes. Add to the foundation's styles.css:",
    ...files.map((file) => `  @source "${toPosix(relative(dirname(stylesheet), file))}";`)
  ].join('\n')
}

/**
 * The Vite plugin, for a build that bundles a foundation's source: its own, or a site's.
 *
 * ⛔ Before Tailwind's in the list: both transform the stylesheet, in the order the list gives them.
 *
 * @param {{ foundationDir: string }} options
 * @returns {import('vite').Plugin}
 */
export function bundledClasses({ foundationDir }) {
  let on = true
  let stylesheet = null
  let unread = null
  let left = []

  return {
    name: 'uniweb:bundled-classes',
    apply: 'build',
    enforce: 'pre',

    configResolved(config) {
      // A dev rebuild reads everything, as `uniweb dev` does. So does a build that watches: the
      // stylesheet isn't made again when an import brings in a file nobody read.
      on = !config.build.watch && !hasDevRebuildMarker(config)
    },

    buildStart() {
      unread = null
      left = []
      if (!on) return
      const srcDir = resolveFoundationSrcPath(foundationDir)
      // The two names the entry imports a stylesheet by, in its order (`generate-entry.js`).
      stylesheet = real(join(srcDir, 'styles.css')) ?? real(join(srcDir, 'index.css'))
      if (!stylesheet || !usesTailwind(stylesheet)) return
      if (isExtensionPackage(foundationDir) && !classesKeptTo(stylesheet)) return
      unread = unbundledFiles(stylesheet, foundationDir)
    },

    transform: {
      filter: { id: /\.css$/ },
      async handler(code, id) {
        if (!unread || fileOf(id) !== toPosix(stylesheet)) return null
        const { files, lines } = (await unread) ?? { files: [], lines: [] }
        left = files
        return lines.length ? { code: `${code}\n${lines.join('\n')}\n`, map: null } : null
      }
    },

    generateBundle(_options, bundle) {
      if (!left.length || warned.has(stylesheet)) return
      const kept = new Set([...collectSurvivors(bundle).keys()].map(fileOf))
      const missed = left.filter((file) => kept.has(file))
      if (!missed.length) return
      warned.add(stylesheet)
      console.warn(missedClassesWarning(missed, stylesheet))
    }
  }
}

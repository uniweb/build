/**
 * A `@source` that finds nothing — the CSS loses what was behind it, and nothing says so.
 *
 * `@source` tells Tailwind where else to look for class names, relative to the stylesheet. A path
 * that leads nowhere is no error to Tailwind: the build succeeds, and every class found only
 * there is missing from the CSS. Measured 2026-10-31 on four foundations moved up a level with
 * `@source "../node_modules/@uniweb/kit/src/**"` left as it was: exit 0, and CSS of 128,255 bytes
 * down to 78,634, with only the foundation's digest to show it. And on a template installed with
 * npm, which hoists kit to the workspace's root, away from the `./node_modules/@uniweb/kit` the
 * template names: 39,183 bytes where pnpm gave 51,967, from the first build.
 *
 * ⚖️ Only a path that reaches outside the foundation's own source counts: one that climbs, or one
 * into `node_modules`. A starter's `./components/**` names a folder a foundation may not have
 * yet, and with no such folder there is nothing to lose.
 *
 * ⚖️ And only a line that loses something. A stylesheet the foundation imports can name a package's
 * source itself, relative to itself, which holds wherever the package manager put it. Kit's does,
 * so a template's line for kit that leads nowhere under npm costs nothing there, and saying the CSS
 * is missing classes would be false. With a kit from before that, the loss is real: its stylesheet
 * names nothing, so the line is still reported.
 *
 * A folder no `@source` names is the same loss from the other side: see `unreadFolders`, and
 * `unreadLibraries` for the libraries a foundation bundles.
 *
 * @module @uniweb/build/foundation/stale-sources
 */

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { installedPackagesOf, librariesOf } from './libraries.js'

// `@source not "…"` excludes a path and `@source inline("…")` names no path: neither has a quote
// right after the keyword.
const SOURCE = /@source\s+(["'])(.+?)\1/g

// `@import url(…)` is a font on another host, with no quote right after the keyword.
const IMPORT = /@import\s+(["'])(.+?)\1/g

/** The part of a glob with no pattern in it: the folder it starts from. */
function fixedPrefix(glob) {
  const at = glob.search(/[*?[{(!]/)
  return at < 0 ? glob : glob.slice(0, glob.lastIndexOf('/', at) + 1)
}

const reachesOut = (path) => path.startsWith('../') || /(^|\/)node_modules(\/|$)/.test(path)

// ⛔ Quoted strings are skipped, not searched: a glob's `/**/` reads exactly like a comment.
export const withoutComments = (css) =>
  css.replace(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\*[\s\S]*?\*\//g, (_, quoted) => quoted ?? '')

/**
 * The `@source` lines of a stylesheet that reach outside the foundation and find nothing.
 *
 * @param {string} stylesPath - the foundation's stylesheet; none there, none stale
 * @returns {Array<{ source: string, missing: string, foundAt: string|null }>} each path as written,
 *   the part of it that does not exist, and, for a package, where it is from the stylesheet
 */
export function staleSources(stylesPath) {
  let css
  try {
    css = readFileSync(stylesPath, 'utf8')
  } catch {
    return []
  }
  const dir = dirname(stylesPath)
  const stale = []
  for (const [, , source] of withoutComments(css).matchAll(SOURCE)) {
    const missing = fixedPrefix(source)
    if (missing && reachesOut(source) && !existsSync(resolve(dir, missing))) {
      const foundAt = foundAbove(dir, missing)
      if (!foundAt || !readByAnImport(css, stylesPath, resolve(dir, foundAt))) {
        stale.push({ source, missing, foundAt })
      }
    }
  }
  return stale
}

/**
 * Does a stylesheet this one imports read that folder already, by a `@source` of its own?
 *
 * ⛔ Only a `.css` specifier: `tailwindcss` resolves to the package's JavaScript here, with no
 * `style` condition to choose its stylesheet.
 */
function readByAnImport(css, stylesPath, folder) {
  const require = createRequire(resolve(stylesPath))
  // An import resolves to the file itself, and pnpm's copy of a package is behind a link.
  const real = realpathSync(folder)
  for (const [, , specifier] of withoutComments(css).matchAll(IMPORT)) {
    if (!specifier.endsWith('.css')) continue
    let file, imported
    try {
      file = require.resolve(specifier)
      imported = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const [, , source] of withoutComments(imported).matchAll(SOURCE)) {
      const rel = relative(resolve(dirname(file), fixedPrefix(source)), real)
      if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true
    }
  }
  return false
}

/**
 * Where a path into `node_modules` does lead, looking up from the stylesheet as a package is
 * resolved: relative to the stylesheet, or null when that package is nowhere above it.
 */
function foundAbove(dir, missing) {
  const tail = /(?:^|\/)(node_modules\/.*)$/.exec(missing)?.[1]
  if (!tail) return null
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, tail))) {
      const rel = relative(dir, join(at, tail))
      return rel.startsWith('.') ? rel : `./${rel}`
    }
    if (dirname(at) === at) return null
  }
}

// `@source not "…"` is the author's decision about that path, which is all `unreadFolders` asks.
const NOT_SOURCE = /@source\s+not\s+(["'])(.+?)\1/g

const USES_TAILWIND = /@import\s+["']tailwindcss/

/** Whether a stylesheet imports Tailwind by name. */
export const usesTailwind = (file) => USES_TAILWIND.test(withoutComments(readFileSync(file, 'utf8')))

// `source(…)` on the import sets Tailwind's root: "./" reads the foundation in every build, `none`
// in no build. Either way a site build and the foundation's own agree.
const SETS_ITS_ROOT = /@import\s+["']tailwindcss[^"']*["'][^;]*\bsource\(/
// …and the folder it names, which it reads.
const ROOT = /@import\s+["']tailwindcss[^"']*["'][^;]*\bsource\(\s*(["'])(.+?)\1\s*\)/g

// ⚖️ A class written here, not one passed along (`className={className}`), nor a param declared
// with that name (`className: { type: 'string' }`).
const WRITES_CLASSES = /\bclassName\s*(?:=\s*\{[^}]*["'`]|[=:]\s*["'`])|\bcn\(|\bclass=["']/

// Or classes kept in a string, for code that hands them out: a colour's classes in a map,
// `{ amber: 'text-amber-600 bg-amber-50' }`, which a component in another folder then writes.
// ⚖️ A string counts when a class in it has a shade (`text-amber-600`) or an arbitrary value
// (`w-[42px]`), or when two of its words are classes and one has a number in it (`rounded-xl p-6`) —
// not a word with hyphens, an icon's name (`lu-house`) or a status (`to-verify`).
// ⛔ Until 2026-11-06 only a class written in place counted, so a `utils/` folder holding such a map
// was never named, and a site's CSS was missing its classes: an amber icon came out grey.
const STRING = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g
const SHADE = /^!?(?:[\w-]+:)*-?(?:bg|text|border|ring|fill|stroke|from|via|to|outline|divide|accent|caret|decoration|shadow|placeholder)-[a-z]+-(?:50|[1-9]00|950)(?:\/\d+)?$/
const ARBITRARY = /^!?(?:[\w-]+:)*-?[a-z]+(?:-[a-z]+)*-\[[^\]\s]+\]$/
const UTILITY = /^!?(?:[\w-]+:)*-?[a-z]+(?:-[\w./[\]#%]+)+$/

/** Whether code writes a class, or keeps one in a string. */
function writesClasses(code) {
  if (WRITES_CLASSES.test(code)) return true
  for (const [, , text] of code.matchAll(STRING)) {
    const words = text.trim().split(/\s+/)
    if (words.some((word) => SHADE.test(word) || ARBITRARY.test(word))) return true
    const classes = words.filter((word) => UTILITY.test(word))
    if (classes.length >= 2 && classes.some((word) => /\d/.test(word))) return true
  }
  return false
}

const NOT_THE_FOUNDATIONS_CODE = new Set(['node_modules', 'dist', 'public', 'test', 'tests', '__tests__'])

function codeFiles(dir, found = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    // A folder it may not read is no code it writes: said by nothing, and stopping nothing.
    return found
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || NOT_THE_FOUNDATIONS_CODE.has(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) codeFiles(path, found)
    else if (/\.[jt]sx?$/.test(entry.name) && !/\.(?:test|spec|generated)\./.test(entry.name)) found.push(path)
  }
  return found
}

/**
 * The file a library's `exports` gives a subpath (`./styles.css`), or null when the map refuses it.
 * With no map, every file is reachable by its path. A string or an array, or a map of conditions
 * alone, exports `.` only.
 *
 * @param {string} libDir
 * @param {string} subpath
 * @returns {string|null} its path, whether or not the file is there
 */
export function exportedFile(libDir, subpath) {
  let pkg = null
  try {
    pkg = JSON.parse(readFileSync(join(libDir, 'package.json'), 'utf8'))
  } catch {
    // no manifest to refuse it
  }
  const exp = pkg?.exports
  if (exp === undefined || exp === null) return join(libDir, subpath)
  if (typeof exp !== 'object' || Array.isArray(exp) || !Object.keys(exp).some((k) => k.startsWith('.'))) return null
  const target = (value) =>
    typeof value === 'string' ? value : value && typeof value === 'object' && !Array.isArray(value) ? [value.style, value.default, value.import].find((v) => typeof v === 'string') ?? null : null
  if (subpath in exp) {
    const t = target(exp[subpath])
    return t ? join(libDir, t) : null
  }
  // A pattern: of the keys that match the subpath around their star, the one with the most before
  // it, as Node takes it. A match the map gives no file (`null`) is refused, as an exact key is.
  let best = null
  for (const [key, value] of Object.entries(exp)) {
    const star = key.indexOf('*')
    if (star === -1) continue
    const [before, after] = [key.slice(0, star), key.slice(star + 1)]
    if (subpath.length < key.length || !subpath.startsWith(before) || !subpath.endsWith(after)) continue
    if (!best || before.length > best.before.length) best = { before, after, t: target(value) }
  }
  if (!best?.t) return null
  return join(libDir, best.t.replaceAll('*', subpath.slice(best.before.length, subpath.length - best.after.length)))
}

/** The paths a stylesheet's `@source` lines start from, and those of the stylesheets it imports. */
export function pathsRead(file, seen = new Set(), libraries = []) {
  if (seen.has(file)) return []
  seen.add(file)
  let css
  try {
    css = withoutComments(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  const read = [...css.matchAll(SOURCE), ...css.matchAll(NOT_SOURCE), ...css.matchAll(ROOT)].map((m) => resolve(dirname(file), fixedPrefix(m[2])))
  const require = createRequire(file)
  for (const [, , specifier] of css.matchAll(IMPORT)) {
    // ⛔ Only a `.css` specifier, as in `readByAnImport`.
    if (!specifier.endsWith('.css')) continue
    // ⭐ A library's stylesheet is read from the library's folder, by its `exports`, so the answer
    // holds before an install too. ⛔ Until 2026-11-10 it was resolved through `node_modules` alone,
    // and in a fresh clone the import a foundation already had was the line it was told to add.
    const lib = libraries.find((l) => specifier.startsWith(`${l.name}/`))
    let imported = lib ? exportedFile(lib.dir, `.${specifier.slice(lib.name.length)}`) : null
    if (!imported || !existsSync(imported)) {
      try {
        imported = require.resolve(specifier)
      } catch {
        continue
      }
    }
    read.push(...pathsRead(imported, seen, libraries))
  }
  return read
}

/**
 * The code in a foundation that writes classes no `@source` reads.
 *
 * Tailwind reads everything under Vite's root, and whatever `@source` names. A foundation's own build
 * has the foundation for its root, so it finds every class. A site build and `uniweb dev` have the
 * site: there, `@source` is all that reaches the foundation. So a class only such code uses is in the
 * foundation's CSS and missing from the site's, with both builds exiting 0, and a page on a host
 * loading the foundation's own CSS looks right. Measured 2026-11-01 on the `dynamic` template, whose
 * stylesheet named `./sections` alone: its home page's weather card came out a blank white box, 27
 * classes short, under `uniweb dev` and in a site build.
 *
 * ⚖️ It errs toward saying nothing. Any `@source` starting at or above a file reads that file, whatever
 * its glob, and a foundation that doesn't import Tailwind by name is not looked at. A word here is a
 * line to add, whose only cost is a stylesheet naming one more folder.
 *
 * @param {string} stylesPath - the foundation's stylesheet; none there, nothing to say
 * @returns {Array<{ path: string, files: number, line: string }>} each folder (or file) beside the
 *   stylesheet, how many of its files write classes, and the line that reads it
 */
export function unreadFolders(stylesPath) {
  // ⛔ The real path: an import resolves to one, so a line it holds would never match a file reached
  // through a link (a macOS temp folder, a workspace dependency).
  let stylesheet, css
  try {
    stylesheet = realpathSync(stylesPath)
    css = withoutComments(readFileSync(stylesheet, 'utf8'))
  } catch {
    return []
  }
  if (!USES_TAILWIND.test(css) || SETS_ITS_ROOT.test(css)) return []

  const dir = dirname(stylesheet)
  const read = pathsRead(stylesheet)
  const unread = new Map()
  for (const file of codeFiles(dir)) {
    if (read.some((path) => file === path || file.startsWith(path + sep))) continue
    if (!writesClasses(withoutComments(readFileSync(file, 'utf8')))) continue
    const [top, ...below] = relative(dir, file).split(sep)
    const entry = unread.get(top) ?? { path: top, files: 0, isFolder: below.length > 0, typed: false }
    entry.files++
    entry.typed ||= /\.tsx?$/.test(file)
    unread.set(top, entry)
  }
  return [...unread.values()]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(({ path, files, isFolder, typed }) => ({
      path,
      files,
      line: `@source "./${path}${isFolder ? `/**/*.{js,jsx${typed ? ',ts,tsx' : ''}}` : ''}";`
    }))
}

/**
 * The one line that ends the problem, rather than a folder at a time: Tailwind then reads the whole
 * foundation in a site build too, and `unreadFolders` has nothing to look for. The scaffold and the
 * starter templates write it since 2026-11-06.
 */
export const READ_WHOLE_FOUNDATION = '@import "tailwindcss" source("./");'

/** What a site build and `uniweb dev` print when `unreadFolders` finds any: it is them that lose the classes. */
export function unreadFoldersWarning(unread) {
  return [
    "[uniweb] The foundation's styles.css names no @source for code that writes classes, so a site build and `uniweb dev` miss any class only that code uses, though the foundation's own build has it. Have Tailwind read the whole foundation, and no folder can be left out:",
    `  ${READ_WHOLE_FOUNDATION}`,
    '  Or add:',
    ...unread.map(({ line }) => `  ${line}`)
  ].join('\n')
}

/**
 * Whether one of the paths a stylesheet reads reads a library: at its folder, inside it, or above it.
 * ⛔ Above, only with no `node_modules` on the way: Tailwind skips that folder, except for what a path
 * names in it, a package or a scope, through a link too. Measured 2026-12-22 on 4.3.5: `@source ".."`
 * read no installed package, `@source "../node_modules/@acme"` read a folder there and a link.
 */
function reads(paths, lib) {
  // An installed package is compared as it is written too, through `node_modules`, and by its real folder.
  const places = lib.at ? [lib.dir, lib.at] : [lib.dir]
  return paths.some((path) =>
    places.some(
      (place) =>
        path === place ||
        path.startsWith(place + sep) ||
        (place.startsWith(path + sep) && !relative(path, place).split(sep).includes('node_modules'))
    )
  )
}

/** Paths as written, and where links lead: a store, or macOS's temp folder. */
const followed = (paths) =>
  paths.flatMap((path) => {
    try {
      const real = realpathSync(path)
      return real === path ? [path] : [path, real]
    } catch {
      return [path]
    }
  })

/**
 * A library's own stylesheet, when importing it reads the library, else null. ⛔ An `exports` map that
 * doesn't give `./styles.css` refuses the import, in Tailwind and in Node alike, and so does an
 * `exports` that is a string (until 2026-11-10 that one was read as no map at all).
 */
function ownStylesheet(lib) {
  const sheet = exportedFile(lib.dir, './styles.css')
  return sheet && existsSync(sheet) && reads(followed(pathsRead(sheet)), lib) ? sheet : null
}

/** A `@source` to a library's folder: a path, so it holds where the library's name resolves to nothing. */
function sourceLine(lib, stylesDir) {
  const rel = relative(stylesDir, lib.at ?? lib.dir).split(sep).join('/')
  return `@source "${rel.startsWith('.') ? rel : `./${rel}`}";`
}

/**
 * ⭐ THE LINE THAT HAS A FOUNDATION'S STYLESHEET READ A LIBRARY'S CLASSES: the library's own
 * stylesheet imported, when it reads the library's files and the library exports it, else a
 * `@source` to the library's folder. One rule, which `uniweb add library` writes and
 * `unreadLibraries` names.
 *
 * @param {{ name: string, dir: string }} lib
 * @param {string} stylesDir - the folder of the foundation's `styles.css`
 * @returns {string}
 */
export function libraryLine(lib, stylesDir) {
  return ownStylesheet(lib) ? `@import "${lib.name}/styles.css";` : sourceLine(lib, stylesDir)
}

/** Whether any code of the package at `dir` imports from the one it depends on as `name`. */
function importsFrom(dir, name) {
  const from = new RegExp(`\\b(?:from|import)\\s*\\(?\\s*(["'])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/[^"']*)?\\1`)
  return codeFiles(dir).some((file) => from.test(withoutComments(readFileSync(file, 'utf8'))))
}

/**
 * ⭐ The libraries a foundation bundles whose classes no `@source` reads: local packages it depends
 * on (`librariesOf`), outside the stylesheet's folder, that write classes, and packages installed from
 * a release whose own stylesheet reads them.
 *
 * Tailwind reads the folder it is rooted in and whatever `@source` names, and a library is outside
 * the foundation. So a class only a library uses is in no CSS at all: not the foundation's own,
 * which a hosted site loads with the foundation, and not a site build's. Measured 2026-11-09 on a
 * foundation whose sections render a library's component, with the library's stylesheet left out
 * of the foundation's: both builds exited 0, and `ring-primary-500`, `tracking-tight` and
 * `space-y-1`, used only in the library, were in neither CSS.
 *
 * ⚖️ It errs toward saying nothing, as `unreadFolders` does: any `@source` at, above or inside a
 * library reads it, and a library that writes no classes needs none. A library inside the
 * stylesheet's folder is the foundation's code to `unreadFolders`.
 *
 * ⚖️ One it depends on and imports nothing from is not bundled, such as a library installed for its
 * data types alone: there are no classes of it to miss, and its stylesheet would only add them all.
 *
 * ⭐ Of the packages installed from a release, only one that exports a `styles.css` with a `@source`
 * to its own files is spoken for: it says itself that its classes are for a foundation's Tailwind to
 * read. Any other may bring its own CSS, or write classes that aren't Tailwind's. Counted 2026-12-22
 * over the 1,675 packages our projects install: the libraries we made for foundations, and no other.
 * ⛔ Until then none was, and a foundation offering all 30 section types of an installed library built
 * with 27 KB of CSS instead of 92, with nothing said by either build or by `doctor`.
 *
 * ⭐ A library that another library depends on is read from that library's stylesheet, where its name
 * resolves, when the foundation's imports it; else by its path. ⛔ Until 2026-12-22 the line was always
 * an import in the foundation's, and there, under pnpm, it stopped the build: `Can't resolve
 * 'ui/styles.css'`.
 *
 * @param {string} stylesPath - the foundation's stylesheet; none there, nothing to say
 * @param {string} packageDir - the foundation's folder, the one its package.json is in
 * @returns {Array<{ name: string, files: number, line: string, to?: string }>} each library by the name
 *   it is depended on by, how many of its files write classes, the line that reads it, and, when the
 *   line goes in another library's `styles.css` rather than the foundation's, that library's name
 */
export function unreadLibraries(stylesPath, packageDir) {
  let stylesheet, css
  try {
    stylesheet = realpathSync(stylesPath)
    css = withoutComments(readFileSync(stylesheet, 'utf8'))
  } catch {
    return []
  }
  if (!USES_TAILWIND.test(css)) return []

  const dir = dirname(stylesheet)
  const local = librariesOf(packageDir)
  const installed = installedPackagesOf(packageDir).filter((lib) => ownStylesheet(lib))
  // The stylesheets this one is made of: those it imports and, as the lines below are named, those
  // it is told to. A library's is where a line for what that library depends on can go.
  const sheets = new Set()
  const read = followed(pathsRead(stylesheet, sheets, [...local, ...installed]))
  // The library that brings this one, when the foundation doesn't depend on it itself.
  const via = (lib) => local.find((l) => l.dir === lib.from)
  const bundled = (lib) => importsFrom(lib.from, lib.name) && (!via(lib) || bundled(via(lib)))
  const unread = []
  for (const lib of [...local, ...installed]) {
    if (!lib.at && (lib.dir === dir || lib.dir.startsWith(dir + sep))) continue
    if (reads(read, lib)) continue
    let files = 0
    for (const file of codeFiles(lib.dir)) {
      if (writesClasses(withoutComments(readFileSync(file, 'utf8')))) files++
    }
    // An installed one may ship its code built, where `codeFiles` doesn't look; its stylesheet said it.
    if ((!files && !lib.at) || !bundled(lib)) continue
    const through = via(lib)
    const theirs = through && ownStylesheet(through)
    const to = theirs && sheets.has(theirs) ? through.name : null
    // Its name resolves from the package that depends on it alone; from anywhere else, a path does.
    const byPath = through && !to
    if (!byPath) sheets.add(ownStylesheet(lib))
    unread.push({ name: lib.name, files, line: byPath ? sourceLine(lib, dir) : libraryLine(lib, to ? dirname(theirs) : dir), ...(to && { to }) })
  }
  return unread
}

/**
 * What a foundation build, a site build and `uniweb dev` print when `unreadLibraries` finds any,
 * each the CSS it makes: a site build of a stale foundation runs both builds, and says both.
 *
 * @param {Array<{ name: string, line: string, to?: string }>} unread
 * @param {{ build?: 'foundation'|'site' }} [options] - the build that prints it
 */
export function unreadLibrariesWarning(unread, { build = 'site' } = {}) {
  const named = unread.map(({ name }) => name).join(', ')
  const many = unread.length > 1
  const lost = build === 'foundation' ? "the foundation's CSS, which a hosted site loads with it" : "this site's CSS, and from the foundation's own"
  // The foundation's stylesheet first, then each library's that takes a line of its own. (`null`, not
  // `undefined`: a sort puts that one last, whatever its comparator says.)
  const stylesheets = [...new Set(unread.map(({ to }) => to ?? null))].sort((a, b) => Number(!!a) - Number(!!b))
  const add = stylesheets.map((to) =>
    [`Add to ${to ? `${to}'s` : "the foundation's"} styles.css:`, ...unread.filter((u) => (u.to ?? null) === to).map(({ line }) => `  ${line}`)].join('\n')
  )
  return (
    `[uniweb] The foundation bundles ${named}, and its styles.css reads no classes from ${many ? 'them' : 'it'}, so any class only ${many ? 'they write is' : 'it writes is'} missing from ${lost}. ` +
    add.join('\n')
  )
}

/** A stale line's note: what is missing, and where it is instead when that is known. */
export const staleSourceNote = ({ missing, foundAt }) => `no ${missing}${foundAt ? `; it is at ${foundAt}` : ''}`

/** What the foundation build prints when `staleSources` finds any. */
export function staleSourcesWarning(stale) {
  return [
    '[uniweb] styles.css has a @source that finds nothing, so the CSS is missing every class that was only there:',
    ...stale.map((line) => `  @source "${line.source}"  (${staleSourceNote(line)})`),
    'Paths are relative to styles.css.'
  ].join('\n')
}

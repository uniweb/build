/**
 * MEDIA BESIDE A PAGE, ON THE SYNC LANE — how a push uploads a co-located file (`./team.jpg`) and
 * a pull writes its reference back.
 *
 * A `/x` reference names one file wherever it is written, so a push uploads it under that name and
 * `sync.json`'s asset map remembers its identity by it. `./team.jpg` names a different file beside
 * every page, so the push keys it by the file's path in the site's tree — `pages/home/team.jpg` —
 * as a file record is keyed (`file-records.js`). The tree is the site's folder with its `paths:` laid
 * over it (`siteTree`): a folder mounted at `pages/docs` holds `pages/docs/…`, wherever it is on disk,
 * and a pages folder `paths:` moves elsewhere still holds `pages/…`. The key goes into the upload and into `sync.json`,
 * and into a document only where the emit was handed the upload that names it, which swaps it for
 * the served URL in the same pass (`rewriteEntityAssets`): a document no upload went with keeps the
 * reference as written. A pull writes the author's reference back, relative to the file the
 * section is written to (`writtenRefs`).
 *
 * ⛔ Until 2026-10-28 a push uploaded only `/x` media and skipped a co-located file with a warning,
 * so a site that showed its media under `uniweb dev` and in a static build lost it when published.
 *
 * ⚠️ A file outside both the site's folder and every folder its `paths:` names has no such key, and
 * stays warned and skipped. Two files with the same bytes are one asset. A pull keeps the path a
 * section, its translations and `site.yml` already name (`asset-map.js::sameStoredFile`). A reference
 * new to the files takes the first path `sync.json` lists that is there (`assetsWhereTheyAre`), and a
 * record's the first in `public/`.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'

/**
 * The site's tree, as its `paths:` lay it out: each folder mounted at `pages/<segment>`, the pages
 * folder and the layout folder, by the path they hold in the site — `[path in the tree, folder]`.
 * The site's own folder holds everything else.
 *
 * @param {string} siteRoot
 * @param {{ pagesDir?: string, layoutDir?: string, mounts?: Map<string,string>|null }} dirs -
 *   `site-dirs.js::siteContentDirs`'s folders, and the build's mounts (route segment → folder)
 * @returns {Array<[string, string]>}
 */
export function siteTree(siteRoot, { pagesDir, layoutDir, mounts = null } = {}) {
  const tree = []
  for (const [segment, dir] of mounts || []) tree.push([`pages/${segment}`, dir])
  if (pagesDir) tree.push(['pages', pagesDir])
  if (layoutDir) tree.push(['layout', layoutDir])
  return tree
}

/**
 * The key a push uploads a site's file under: its path in the site's tree — in the most specific
 * folder of `tree` that holds it, else in the site's own folder — or null for a file in neither.
 *
 * @param {string} siteRoot
 * @param {string} file - absolute
 * @param {Array<[string, string]>} [tree] - `siteTree`
 * @returns {string|null} `pages/home/team.jpg`
 */
export function siteFileKey(siteRoot, file, tree = []) {
  const holders = [...tree].sort((a, b) => b[1].length - a[1].length)
  for (const [prefix, dir] of holders) {
    const rel = pathBelow(dir, file)
    if (rel) return `${prefix}/${rel}`
  }
  return pathBelow(siteRoot, file)
}

/** The file a key names — the inverse of `siteFileKey`. */
export function siteFileOf(siteRoot, key, tree = []) {
  const prefixes = [...tree].sort((a, b) => b[0].length - a[0].length)
  for (const [prefix, dir] of prefixes) {
    if (key.startsWith(`${prefix}/`)) return join(dir, key.slice(prefix.length + 1))
  }
  return join(siteRoot, key)
}

/** `file`'s path below `dir`, `/`-separated, or null when it is not inside it. */
function pathBelow(dir, file) {
  const rel = relative(dir, file)
  if (!rel || isAbsolute(rel) || rel.split(sep)[0] === '..') return null
  return rel.split(sep).join('/')
}

/**
 * Collects what a push makes of a site's co-located media: each file to upload, by its key, and
 * one warning for each reference it cannot upload.
 *
 * @param {Object<string,string>|null} [uploaded] - the emit's upload map (`assetRewrite`): a
 *   reference whose key it names is replaced by the key, for the rewrite to swap
 */
export function locatedMediaSink(uploaded = null) {
  // `tree` is the site's, set where its folders are known (`site.js::siteProjectToDocument`).
  return { uploaded, tree: [], files: new Map(), refs: new Set(), warned: new Set(), warnings: [] }
}

/**
 * A section's co-located media, as a push takes it.
 *
 * @param {{ uses?: Array<{ ref: string, resolved: string, set: Function }> }} assetCollection -
 *   what the build's collection resolved, with a setter for where each reference is written
 *   (`site/assets.js::collectSectionAssets`)
 * @param {{ siteRoot: string, filePath: string, sink: ReturnType<typeof locatedMediaSink> }} where
 */
export function locateSectionMedia(assetCollection, { siteRoot, filePath, sink }) {
  if (!sink) return
  const named = siteFileKey(siteRoot, filePath, sink.tree) || relative(siteRoot, filePath).split(sep).join('/')
  for (const use of assetCollection?.uses || []) {
    const key = siteFileKey(siteRoot, use.resolved, sink.tree)
    if (!key || !existsSync(use.resolved)) {
      if (!sink.warned.has(use.ref)) {
        sink.warned.add(use.ref)
        sink.warnings.push(
          key
            ? `local-media: ${use.ref} (in ${named}) names no file — not uploaded`
            : `local-media: ${use.ref} (in ${named}) is outside the site and the folders it mounts, so a push ` +
                `does not upload it — put it in public/ and write it as /${use.ref.split('/').pop()}`
        )
      }
      continue
    }
    sink.files.set(key, use.resolved)
    sink.refs.add(use.ref)
    if (sink.uploaded?.[key]) use.set(key)
  }
}

/**
 * A section's references as a pull writes them: each key the restore put back that names a site
 * file (`keys` — `sync.json`'s keys that are not a `/x` path) made relative to the file the section
 * is written to. Anything else is returned as it is. Never mutates `value`.
 *
 * @param {*} value - a section's content or params
 * @param {{ siteRoot: string, filePath: string, keys: Set<string>, tree?: Array<[string, string]> }} where
 * @returns {*}
 */
export function writtenRefs(value, { siteRoot, filePath, keys, tree = [] }) {
  if (!keys?.size) return value
  const fromDir = dirname(filePath)
  const ref = (key) => {
    const rel = relative(fromDir, siteFileOf(siteRoot, key, tree)).split(sep).join('/')
    return rel.startsWith('../') ? rel : `./${rel}`
  }
  const map = (v) => {
    if (typeof v === 'string') return keys.has(v) ? ref(v) : v
    if (Array.isArray(v)) return v.map(map)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, map(x)]))
    return v
  }
  return map(value)
}

/** `sync.json`'s asset keys that name a site file — every key that is not a `/x` path. */
export function siteFileKeys(assetMap) {
  return new Set(Object.keys(assetMap || {}).filter((k) => !k.startsWith('/')))
}

/**
 * ⭐ A STORED FILE IS NAMED BY A PATH IT IS AT. `sync.json` lists each file by the path a push read it at, and a
 * push takes none out, so a file that moved with its page's directory is listed where it was too. The path it is
 * at now comes first, for a reference new to the files (`asset-map.js::restoreAssetRefs`), and one in a page's
 * directory that is gone goes. A path that names nothing here otherwise stays: the file may only be missing from
 * this copy, as media kept out of git are, or be in a mounted folder a pull doesn't write into.
 *
 * ⛔ Until 2026-12-29 a pull wrote the first path listed, so once a developer had renamed a page's directory and
 * pushed, an edit in the app to a text with a picture brought it back naming a file that was gone, and the next
 * push took the picture off the site.
 *
 * @param {Object<string, { id: string, served?: string }>} assetMap - `sync.json`'s, by path
 * @param {object} where
 * @param {string} where.siteRoot
 * @param {Array<[string, string]>} where.tree - `siteTree`, as the site has it now
 * @param {Set<string>} [where.mounted] - the segments `paths:` mounts a folder at
 * @param {Map<string, string>} [where.segments] - each mounted route renamed in this pull
 * @param {(path: string) => string} [where.fileNow] - where a file this pull has moved is
 * @param {(path: string) => boolean} [where.leaves] - whether a file goes with a page this pull takes out
 * @returns {{ assets: Object<string, object>, leaving: Map<string, string> }} `leaving`, the file of each path
 *   that names one which goes and is nowhere else
 */
export function assetsWhereTheyAre(assetMap, { siteRoot, tree, mounted = new Set(), segments = new Map(), fileNow = (path) => path, leaves = () => false }) {
  const byId = new Map()
  for (const [listed, entry] of Object.entries(assetMap || {})) {
    const segment = listed.match(/^pages\/([^/]+)\//)?.[1]
    const was = segments.has(segment) ? `pages/${segments.get(segment)}/${listed.slice(`pages/${segment}/`.length)}` : listed
    const file = was.startsWith('/') ? join(siteRoot, 'public', was) : siteFileOf(siteRoot, was, tree)
    const path = fileNow(file)
    const there = existsSync(path)
    const goes = there && leaves(file)
    const ref = path === file || goes ? was : (siteFileKey(siteRoot, path, tree) ?? was)
    const [top, page] = ref.split('/')
    const lost = !there && top === 'pages' && !mounted.has(page) && !existsSync(siteFileOf(siteRoot, `pages/${page}`, tree))
    const id = entry?.id ?? listed
    if (!byId.has(id)) byId.set(id, [])
    byId.get(id).push({ ref, path, entry, there, goes, lost })
  }
  const assets = {}
  const leaving = new Map()
  for (const paths of byId.values()) {
    const at = paths.filter((one) => one.there && !one.goes)
    if (!at.length) at.push(...paths.filter((one) => one.goes).slice(0, 1))
    for (const { ref, path, goes } of at) if (goes) leaving.set(ref, path)
    const elsewhere = paths.filter((one) => !one.there && !(one.lost && at.length))
    // What the push learned of the asset (`served`) is every path's.
    const served = paths.find(({ entry }) => entry?.served)?.entry.served
    for (const { ref, entry } of [...at, ...elsewhere]) assets[ref] = served && !entry.served ? { ...entry, served } : entry
  }
  return { assets, leaving }
}

/**
 * ⭐ A PICTURE THE SITE SHOWS KEEPS ITS FILE, WHATEVER BECOMES OF THE PAGE IT WAS BESIDE. One beside a page the
 * app deleted goes with the page's directory, and the site may still show it: a page pasted in the app and the
 * first one deleted, a section pasted on another page. It goes beside the first text that shows it, or into the
 * layout's folder, or `public/` for what is written in neither. Mutates `document`, whose references say the
 * paths they were restored to (`asset-map.js::restoreAssetRefs`).
 *
 * @param {object} document - the site-content document
 * @param {Map<string, string>} leaving - `assetsWhereTheyAre`'s
 * @param {{ siteRoot: string, tree: Array<[string, string]>, homes: Map<object, string>, layoutDir: string }} where -
 *   `homes`, the folder each page's text is written in; a page that has none is written nowhere
 * @returns {Map<string, string>} each path that named one of them, and the one it has now
 */
export function keepShownFiles(document, leaving, { siteRoot, tree, homes, layoutDir }) {
  const kept = new Map()
  if (!leaving.size) return kept
  const publicDir = join(siteRoot, 'public')
  const keep = (ref, dir) => {
    const from = leaving.get(ref)
    const { name, ext } = parse(from)
    let to = join(dir, name + ext)
    for (let n = 2; existsSync(to) && !readFileSync(to).equals(readFileSync(from)); n++) to = join(dir, `${name}-${n}${ext}`)
    if (!existsSync(to)) {
      mkdirSync(dir, { recursive: true })
      copyFileSync(from, to)
    }
    const key = dir === publicDir ? null : siteFileKey(siteRoot, to, tree)
    if (!key && dir !== publicDir) return keep(ref, publicDir)
    kept.set(ref, key ?? `/${basename(to)}`)
    return kept.get(ref)
  }
  // Every reference is a value of its own; words that spell a path, in a page about files, are a text node's.
  const follow = (node, dir) => {
    for (const [at, value] of Object.entries(node || {})) {
      if (typeof value === 'string') {
        if (leaving.has(value) && !(at === 'text' && node.type === 'text')) node[at] = kept.get(value) ?? keep(value, dir)
      } else if (value && typeof value === 'object') follow(value, dir)
    }
  }
  const settings = []
  const visit = (pages) => {
    for (const page of pages || []) {
      const { page_sections: sections, $children, ...own } = page
      if (homes.has(page)) {
        follow(sections, homes.get(page))
        settings.push([page, own])
      }
      visit($children)
    }
  }
  visit(document?.pages)
  follow(document?.layout_sections, layoutDir)
  // What a page or the site says of itself, in its config: no text of its own to stand beside.
  for (const [page, own] of settings) {
    follow(own, publicDir)
    Object.assign(page, own)
  }
  for (const [key, value] of Object.entries(document || {})) {
    if (!['pages', 'layout_sections'].includes(key) && value && typeof value === 'object') follow(value, publicDir)
  }
  return kept
}

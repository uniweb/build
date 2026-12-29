// Project writer — file-projection primitives for writing a site's canonical
// source files back from in-memory entity/section data.
//
// Projecting backend (sync) state to disk needs to resolve, merge, and
// idempotently write a site's source files: section `.md` files (frontmatter +
// markdown body), `theme.yml`, `site.yml`, and collection record files. These are
// the projection primitives only — file resolution, frontmatter-aware section
// writes, config merges, idempotent atomic writes. All sync, matching the uwx
// siblings (backfill.js, folder.js); the body serialization reuses
// @uniweb/content-writer and the frontmatter split reuses collection-source's
// parseFrontmatter — no new copies of either.

import { readFileSync, writeFileSync, renameSync, readdirSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { proseMirrorToMarkdown, serializeFrontmatter } from '@uniweb/content-writer'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { parseFrontmatter } from './entity-source.js'
import { cutFrontmatter } from '../utils/frontmatter.js'
import { canonicalJson, sameMarkdownDocument } from './same-content.js'
import { spliceBody } from './body-splice.js'
import { keepAuthoredRefs } from './asset-map.js'
import { fileLinksIn } from '../site/file-links.js'
import { parseNumericPrefix } from '../utils/numeric-prefix.js'
import { bodyText, entityToRecord, recordFileText } from './backfill.js'
import { queriesYmlPath } from './queries-config.js'
import { folderYmlPath } from '../site/records-config.js'
import { editYamlText, YAML_DUMP_OPTS } from './yaml-edit.js'
import { isSectionKey } from '@uniweb/schemas/section'
import { DECLARATION_KEYS, authorableDeclaration } from '../site/fetch-shapes.js'

// Frontmatter keys a section write keeps from the file when the file has them.
//
// ⛔ Not `type`, `query`, `fetch` or the retired `data`, kept here as the developer's own from
// the start (2026-05-30) until 2026-10-16. A pull is a checkout: a teammate's push changes
// them, and an editor changes a section's data declaration. A pull that kept the file's
// value still recorded the backend's version as taken, so the next edit to the section
// pushed the file's value back over the backend's, with no refusal (measured with a
// section's `fetch:`). The declaration is written by `writeSectionFile`'s `declaration`.
// ⛔ Not `hidden` either: an editor toggles it, so a pull must carry the store's value into
// the file (2026-09-28).
export const DEFAULT_RESERVED_FRONTMATTER = new Set([
  'preset',
  'input',
  'nest',
])

/**
 * Write `text` to `filePath` only when it differs from what's on disk, using a
 * tmp-file + rename so a reader never sees a half-written file. Creates the
 * parent directory if absent. Idempotent — a no-op re-write reports 'unchanged'.
 *
 * @param {string} filePath
 * @param {string} text
 * @returns {'updated'|'unchanged'}
 */
export function writeIfChanged(filePath, text) {
  let current = null
  try {
    current = readFileSync(filePath, 'utf8')
  } catch {
    // new file / unreadable → treat as a change
  }
  if (text === current) return 'unchanged'
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, filePath)
  return 'updated'
}

/**
 * Find the `.md` file in `dirPath` whose name matches `stableId`, tolerating the
 * `@`-child prefix and numeric ordering prefix (`hero.md`, `@hero.md`, `1-hero.md`,
 * `@1-hero.md`). Returns the absolute path, or null when no file matches.
 *
 * @param {string} dirPath
 * @param {string} stableId
 * @returns {string|null}
 */
export function resolveSectionFile(dirPath, stableId) {
  if (!existsSync(dirPath)) return null
  const target = stableId.toLowerCase()

  for (const entry of readdirSync(dirPath)) {
    if (!entry.endsWith('.md')) continue
    const base = entry.slice(0, -3)

    if (base.toLowerCase() === target) return join(dirPath, entry)

    let name = base.startsWith('@') ? base.slice(1) : base
    if (name.toLowerCase() === target) return join(dirPath, entry)

    // Its name with the number that orders it dropped, by the one rule: `2.5-setup.md` is `setup`.
    const numbered = parseNumericPrefix(name)
    if (numbered.prefix && numbered.name.toLowerCase() === target) return join(dirPath, entry)
  }
  return null
}

/**
 * Resolve the directory holding a page's (or layout area's) section files,
 * honoring `paths.pages` / `paths.layout` overrides and a page's `sourcePath`
 * (routes differ from directory names — route `/` maps to directory `home`).
 *
 * @param {string} siteRoot
 * @param {object} siteContent - `{ config?: { paths? }, pages?: [{ route, sourcePath }] }`
 * @param {string} pageRoute
 * @param {string|null} layoutArea
 * @returns {string} absolute directory path
 */
export function resolveSectionDir(siteRoot, siteContent, pageRoute, layoutArea) {
  const paths = siteContent?.config?.paths || {}

  if (layoutArea) {
    const layoutDir = paths.layout ? resolve(siteRoot, paths.layout) : join(siteRoot, 'layout')
    const areaDir = join(layoutDir, layoutArea)
    return existsSync(areaDir) ? areaDir : layoutDir
  }

  const pagesDir = paths.pages ? resolve(siteRoot, paths.pages) : join(siteRoot, 'pages')
  const page = siteContent?.pages?.find((p) => p.route === pageRoute)
  const sourcePath = page?.sourcePath
  if (sourcePath) return join(pagesDir, ...sourcePath.split('/').filter(Boolean))

  const routeParts = pageRoute === '/' ? [] : pageRoute.split('/').filter(Boolean)
  return join(pagesDir, ...routeParts)
}

/**
 * Resolve the absolute path of a section's `.md` file, or null when it doesn't
 * exist on disk yet (a new, externally-created section the caller must place).
 *
 * @param {string} siteRoot
 * @param {object} siteContent
 * @param {string} pageRoute
 * @param {string|null} layoutArea
 * @param {string} stableId
 * @returns {string|null}
 */
export function resolveSectionPath(siteRoot, siteContent, pageRoute, layoutArea, stableId) {
  return resolveSectionFile(resolveSectionDir(siteRoot, siteContent, pageRoute, layoutArea), stableId)
}

// Assemble a section file from frontmatter + a markdown body, matching
// @uniweb/content-writer's serializeSection layout exactly so files written here
// and there are byte-identical. `yaml`, the frontmatter's own text where the file has one.
function assembleSection(frontmatter, body, yaml = null) {
  const fm = yaml?.trim() ? `---\n${yaml.trimEnd()}\n---` : serializeFrontmatter(frontmatter)
  if (fm && body) return `${fm}\n\n${body}\n`
  if (fm) return `${fm}\n`
  // A `---` at the top of a file opens its frontmatter: over a divider, an empty block says it is one.
  if (body) return /^---[ \t]*\n/.test(body) ? `---\n---\n\n${body}\n` : `${body}\n`
  return ''
}

// The document a body reads to, or null where it reads to none.
function readsTo(body) {
  try {
    return markdownToProseMirror(body)
  } catch {
    return null
  }
}

/**
 * Write a section's `.md` file as the backend holds the section: its `params` and its
 * data `declaration` replace the file's, `content` (ProseMirror) becomes the markdown
 * body, and the file is written only when that changes it. When the file is new there
 * is no existing frontmatter/body to preserve. When `content` is omitted, the existing
 * body is kept (a params-only update).
 *
 * ⭐ `params` is the section's whole set: a param the file holds and `params` does not —
 * one a push would send (`isSectionKey`, the collector's own test) — is removed. ⛔ Until
 * 2026-10-16 incoming params were merged into the file's, so a param removed elsewhere
 * stayed in the file, and the next edit to the section pushed it back.
 *
 * @param {object} opts
 * @param {string} opts.filePath
 * @param {object} [opts.content] - ProseMirror document for the body
 * @param {object} [opts.params] - the section's frontmatter params as the backend holds them
 * @param {object|object[]|null} [opts.declaration] - the section's `fetch` off the wire, written
 *        under the declaration key the file uses (`authorableDeclaration`); `null` when the
 *        section declares none, which removes the file's. Left out, the file's declaration stays
 * @param {Set<string>} [opts.reserved] - keys preserved when already present
 * @param {object} [opts.implied] - `{ key: value }` a file means by leaving `key` out; an incoming
 *        value equal to it is not written into an existing file that leaves the key out
 * @param {(a: string, b: string) => boolean} [opts.sameFile] - whether two references name the same
 *        stored file, read from this file (`asset-map.js::sameStoredFile`)
 * @returns {'updated'|'unchanged'}
 */
export function writeSectionFile({ filePath, content, params, declaration, reserved = DEFAULT_RESERVED_FRONTMATTER, implied = null, fileLinks = null, sameFile = null }) {
  let existing = ''
  try {
    existing = readFileSync(filePath, 'utf8')
  } catch {
    // new file
  }
  const { frontmatter, body: existingBody, yaml: written } = parseFrontmatter(existing, filePath)
  // ⭐ A FILE OF THE SAME BYTES AS ONE THIS FILE NAMES IS THAT FILE (`sameFile`, `asset-map.js::sameStoredFile`):
  // a backend keeps both as one asset, and the pull reads it back as the first path it knows, so the
  // file keeps its own. ⛔ Until 2026-11-06 a pull wrote that first path over the author's.
  if (sameFile && existing) {
    if (params) params = keepAuthoredRefs(params, frontmatter, sameFile)
    if (content && existingBody) content = keepAuthoredRefs(content, authoredDocument(existingBody), sameFile)
  }

  const nextFrontmatter = { ...frontmatter }
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      // A reserved key is preserved only when it already exists locally. On a new file there is
      // nothing to protect, so the incoming value fills it.
      if (reserved.has(key) && key in frontmatter) continue
      // A value the file implies by leaving the key out (`implied`) is not written into a file that
      // exists — a new file has nothing to imply it with.
      if (implied && existing && !(key in frontmatter) && implied[key] === value) continue
      if (value === null || value === undefined) delete nextFrontmatter[key]
      else nextFrontmatter[key] = value
    }
    for (const key of Object.keys(frontmatter)) {
      if (key in params || reserved.has(key) || key === 'fetch' || isSectionKey(key)) continue
      delete nextFrontmatter[key]
    }
  }
  // ⭐ The declaration keys — `query`, `fetch`, and the retired `data` — are one group: exactly one
  // is written, under the key the file already uses where it can say the declaration, and the
  // others are removed (a file holding two is refused by the build).
  if (declaration !== undefined) {
    const incoming = declaration === null ? null : authorableDeclaration(declaration, frontmatter)
    for (const key of DECLARATION_KEYS) if (key !== incoming?.key) delete nextFrontmatter[key]
    if (incoming) nextFrontmatter[incoming.key] = incoming.value
  }

  // ⭐ AN UNCHANGED BODY KEEPS THE AUTHOR'S OWN TEXT. A body that parses to the document the pull brought
  // is not re-serialized: the writer's markdown differs from an author's in blank lines and line breaks,
  // and a pull that changed nothing reformatted every section it touched (measured 2026-09-26 on the
  // `marketing` template). A file with nothing to change is not written at all.
  // ⛔ An EMPTY body is one too: until 2026-09-26 it never compared as unchanged, so a section holding
  // only frontmatter — a parametric page's `type:` and `fetch:` — was re-serialized, and lost its
  // comments, on a pull that changed nothing. So is no document at all (a params-only update).
  const authoredBody = (existingBody || '').replace(/^\n+/, '').replace(/\s+$/, '')
  // Compared as a push reads it: the body as stored (`content-collector.js::processMarkdownFile`).
  // ⛔ Until 2026-10-08 the trimmed copy was compared, so a body whose last line ended in a space never
  // matched what a push had sent from it, and every pull rewrote it — trailing blank lines and all.
  // ⭐ Its links as the push reads them, and back (`fileLinks`, `site/file-links.js::fileLinksIn`): a link
  // the file writes as a file is the page link the backend holds for it, and stays as the file wrote it.
  const links = fileLinks && existingBody ? fileLinksIn(filePath, fileLinks, readsTo(existingBody)) : null
  const keepsBody = !content || sameMarkdownDocument(existingBody || '', content, { resolve: links?.resolve })
  if (existing && keepsBody && canonicalJson(nextFrontmatter) === canonicalJson(frontmatter)) return 'unchanged'
  // ⭐ A changed body is written block by block: what the change left keeps the author's text, and only
  // the blocks it changed take the writer's form (`body-splice.js`) — whole only when that cannot be said.
  const body = keepsBody ? authoredBody : (spliceBody(existingBody || '', content, { links }) ?? proseMirrorToMarkdown(links ? links.restore(content) : content))
  // ⭐ And its frontmatter is edited, as a config file and a record's are: its comments stay, and how it is
  // written. ⛔ Until 2026-12-29 it was dumped whole, so any edit made in the app, one to the text alone
  // included, took every comment out of it.
  return writeIfChanged(filePath, assembleSection(nextFrontmatter, body, written && editYamlText(written, frontmatter, nextFrontmatter, YAML_DUMP_OPTS)))
}


// A body as the push reads it, or null where it cannot be read.
function authoredDocument(body) {
  try {
    return markdownToProseMirror(body)
  } catch {
    return null
  }
}

// Shallow-merge `changes` into a YAML config file and write idempotently. A key
// whose value is null/undefined is deleted; an object value is shallow-merged one
// level deep (so partial `theme` / `build` updates don't drop sibling keys) unless
// the key is in `replace`; any other value replaces. The file is edited, not
// re-dumped: its comments and layout stay (`writeYamlIfChanged`).
function mergeYamlConfig(filePath, changes, { replace = [] } = {}) {
  const prior = loadYamlFile(filePath)
  const existing = isPlainObject(prior.value) ? { ...prior.value } : {}
  for (const [key, value] of Object.entries(changes)) {
    if (value === null || value === undefined) {
      delete existing[key]
    } else if (typeof value === 'object' && !Array.isArray(value) && !replace.includes(key)) {
      // ⛔ Merged only INTO AN OBJECT. Spread, a string becomes its characters: a
      // pull wrote `events: '@/event'` back as `events: { '0': '@', '1': '/', …,
      // schema: '@/event' }` (measured 2026-09-23). Anything else that is not an
      // object has nothing to keep, so the incoming value replaces it.
      const current = existing[key]
      existing[key] = isPlainObject(current) ? { ...current, ...value } : { ...value }
      for (const [name, one] of Object.entries(existing[key])) if (one === undefined) delete existing[key][name]
    } else {
      existing[key] = value
    }
  }
  return writeYamlIfChanged(filePath, existing, prior)
}

// A YAML file, parsed, with its text — and whether there was one: a missing file is never "unchanged".
// ⛔ One that EXISTS and does not parse is refused, never read as missing: read as missing, the writer
// replaced the author's whole file with only the keys it was writing (until 2026-10-07).
function loadYamlFile(filePath) {
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return { value: {}, read: false, text: null }
  }
  try {
    return { value: yaml.load(text, YAML_OPTIONS) ?? {}, read: true, text }
  } catch (err) {
    throw new Error(`${filePath} is not YAML that can be read, so it was not written: ${err.message.split('\n')[0]}`)
  }
}

// ⭐ A FILE WHOSE MEANING WOULD NOT CHANGE IS LEFT AS ITS AUTHOR WROTE IT. ⛔ Until 2026-09-26 a pull into
// the copy that pushed it re-dumped `site.yml`, `theme.yml` and every `page.yml` (measured on the
// `international` template: every comment in its `site.yml` gone, and nothing had changed).
//
// ⭐ AND ONE THAT CHANGES IS EDITED, NOT RE-DUMPED (2026-10-07): only the entries that differ are
// rewritten, and every comment, blank line and list the author wrote stays (`editYamlText`). ⛔ Until then
// every writer here dumped the whole file — a pull that changed one key of `site.yml` left the Starter
// template's 93 lines as 10, and a `pull --merge` conflicted on the whole commented header. The whole dump
// remains for a file with nothing to keep (none yet, unreadable) and one the editor declines (a `<<` merge
// key in the file's own map, or a result that would read differently). An anchor and its aliases no longer
// stop an edit (2026-11-16).
function writeYamlIfChanged(filePath, value, prior) {
  if (prior.read && canonicalJson(value) === canonicalJson(prior.value)) return 'unchanged'
  const edited = prior.read ? editYamlText(prior.text, prior.value, value, YAML_DUMP_OPTS) : null
  return writeIfChanged(filePath, edited ?? yaml.dump(value, YAML_DUMP_OPTS))
}

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/**
 * Write `site.yml`'s `paths:` whole, its comments and layout kept; with no entry left it goes. A
 * mounted route renamed or removed in the app renames or removes its key (`site-project.js`).
 * @returns {'updated'|'unchanged'}
 */
export function writeSitePaths(siteRoot, paths) {
  return mergeYamlConfig(join(siteRoot, 'site.yml'), { paths: paths && Object.keys(paths).length ? paths : null }, { replace: ['paths'] })
}

/**
 * Merge `config` into `site.yml` (shallow). Preserves keys not present in the
 * update (foundation, base, paths, …). A key given as `null` is removed, and one inside a block as `undefined`.
 *
 * ⛔ The declaration keys (`query` / `fetch` / `data`) are written WHOLE, never
 * merged: a declaration is one value, and merging an incoming `fetch:` into the
 * local one kept whatever key the remote no longer has — a stale `limit` survived
 * every pull. So is `services`: it is the site's settled request, and a service
 * merged in from the old map would be an ask nobody made. And `placeholders` and
 * `seo`, whose entries the owner removes one at a time in the app.
 * @returns {'updated'|'unchanged'}
 */
export function writeSiteConfig(siteRoot, config) {
  return mergeYamlConfig(join(siteRoot, 'site.yml'), config, { replace: SITE_CONFIG_WHOLE })
}

/** `site.yml` keys a writer replaces whole rather than merging into. */
const SITE_CONFIG_WHOLE = Object.freeze([...DECLARATION_KEYS, 'services', 'placeholders', 'seo'])

/**
 * Write a YAML object to a file (idempotent) — for machine-owned
 * config the projector authors wholesale, e.g. a projected `page.yml`/`folder.yml`.
 * An existing file is edited, not re-dumped — its comments stay (`writeYamlIfChanged`);
 * `site.yml` and `queries.yml` use the merging writers.
 * @returns {'updated'|'unchanged'}
 */
export function writeYamlFile(filePath, obj) {
  return writeYamlIfChanged(filePath, obj || {}, loadYamlFile(filePath))
}

/**
 * Write a YAML config file, replacing the projector-MANAGED keys with `projected`
 * while preserving any OTHER (author-authored) keys already on disk. A managed key
 * absent from `projected` is removed (the projector owns the managed set
 * wholesale); unknown keys keep their value and relative order. Idempotent.
 *
 * Same key- and comment-preserving bar as `writeSiteConfig` — for the
 * hand-authored `page.yml`/`folder.yml`, whose author-added keys must survive a
 * pull rather than being clobbered by a full re-dump.
 *
 * @param {string} filePath
 * @param {object} projected   - the managed keys + values to write (only keys the
 *                               record carries; absent managed keys are dropped)
 * @param {Set<string>|string[]} managedKeys - every key the projector owns
 * @returns {'updated'|'unchanged'}
 */
export function writeMergedYaml(filePath, projected, managedKeys) {
  const prior = loadYamlFile(filePath)
  const existing = isPlainObject(prior.value) ? prior.value : {}
  const managed = new Set(managedKeys)
  // Each key where the file has it — a value the pull changes stays in its place — then the new ones.
  const out = {}
  for (const [key, value] of Object.entries(existing)) {
    if (key in projected) out[key] = projected[key]
    else if (!managed.has(key)) out[key] = value
  }
  for (const [key, value] of Object.entries(projected)) if (!(key in out)) out[key] = value
  return writeYamlIfChanged(filePath, out, prior)
}

/**
 * Merge `queries` into `queries.yml` (shallow). Preserves queries not in the
 * incoming set; each incoming one is replaced wholesale. Same key-preserving
 * (and comment-preserving) bar as `writeSiteConfig`.
 *
 * ⛔ `queries.yml` IS THE MAP — there is no root key, so `queries` is passed bare.
 * The predecessor wrote `{ collections: {...} }` into `collections.yml`; handing
 * that same wrapper to this file would produce a query NAMED `collections`, which
 * is a silent corruption rather than an error. The one caller was updated with it.
 *
 * @param {string} siteRoot
 * @param {object} queries - `{ [name]: decl }`, bare
 * @param {{ gone?: string[] }} [opts] - `gone`: the names removed in the app, each taken out of
 *   wherever it is declared; `site.yml` keeps no `queries:` block left with none
 * @returns {'updated'|'unchanged'}
 */
export function writeQueriesConfig(siteRoot, queries, { gone = [] } = {}) {
  const filePath = queriesYmlPath(siteRoot)
  let authored = {}
  try {
    authored = yaml.load(readFileSync(filePath, 'utf8'), YAML_OPTIONS) || {}
  } catch {
    // missing / invalid → nothing authored to keep
  }
  // ⭐ A query the file already states is left as the author wrote it — in the same
  // words, or in a shorthand (`team: '@/person'` is `{ schema: '@/person' }`, a bare
  // `events:` is `{}`), which a pull brings back in its long form. And a pull that
  // restates every query writes nothing: the file is re-dumped whole otherwise, which
  // rewrites a bare `events:` as `events: null` and flow style as block style.
  //
  // ⭐ WHEREVER THE AUTHOR DECLARED IT — `queries.yml`, or `site.yml`'s `queries:` block, which the
  // build reads too, under it. ⛔ Until 2026-09-26 only `queries.yml` was consulted, so a site whose
  // queries live in `site.yml` (the `international` template) got a `queries.yml` repeating every one
  // of them on each pull, in the long form. A query that changed is written back where it lives.
  let site = {}
  try {
    site = yaml.load(readFileSync(join(siteRoot, 'site.yml'), 'utf8'), YAML_OPTIONS) || {}
  } catch {
    // missing / invalid → nothing declared there
  }
  const inSite = isPlainObject(site.queries) ? site.queries : {}
  const changes = {}
  const siteChanges = {}
  for (const [name, decl] of Object.entries(queries)) {
    const inFile = isPlainObject(authored) && name in authored
    if (!inFile && name in inSite) {
      if (!restates(inSite[name], decl)) siteChanges[name] = decl
      continue
    }
    if (restates(authored?.[name], decl)) continue
    changes[name] = decl
  }
  // Out of both files, or the one `queries.yml` was read over would take its place.
  for (const name of gone) if (isPlainObject(authored) && name in authored) changes[name] = null
  const goneInSite = gone.filter((name) => name in inSite)
  if (Object.keys(siteChanges).length || goneInSite.length) {
    const next = { ...inSite, ...siteChanges }
    for (const name of goneInSite) delete next[name]
    mergeYamlConfig(join(siteRoot, 'site.yml'), { queries: Object.keys(next).length ? next : null }, { replace: ['queries'] })
  }
  if (Object.keys(changes).length === 0) return Object.keys(siteChanges).length || goneInSite.length ? 'updated' : 'unchanged'
  // ⛔ Each query WHOLE (`replace`), as this function's header always said. Merged into
  // the local one — what the call did until 2026-09-23 — a key the backend's
  // declaration no longer has survived every pull: the defect `writeSiteConfig`
  // records for the declaration keys ("a stale `limit` survived every pull").
  return mergeYamlConfig(filePath, changes, { replace: Object.keys(changes) })
}

// Whether a pulled declaration says only what the author's entry already says.
function restates(authored, decl) {
  const keys = Object.keys(decl || {})
  if (typeof authored === 'string') return keys.length === 1 && decl.schema === authored
  if (authored === null) return keys.length === 0
  return isPlainObject(authored) && canonicalJson(authored) === canonicalJson(decl)
}


/**
 * Write the records folder's organization — `folder.yml` in the records directory
 * (`records/`, or wherever `site.yml::paths.records` puts it), as a LIST.
 *
 * ⛔ A FULL WRITE, NOT A MERGE, and that is the one place this differs from every
 * other projected config: the file is a sequence, and merging two lists either
 * duplicates entries or silently drops them.
 *
 * The caller decides whether there is anything to write: a file that already says
 * what the pulled folder says — its patterns included — is left alone
 * (`records-project.js::organizesAlike`), and a folder with no sub-folders is no file
 * at all (`folderToFolderYml` removes it), since missing and empty mean the same.
 * ⛔ *Until 2026-10-17 this called the file a mirror — "concrete refs on both sides,
 * nothing to invert" — and every pull wrote the folder's paths over a developer's
 * patterns.* ⚠️ *Until 2026-09-21 this said an empty file was destructive
 * on the next push; that stopped being true when the directory, not this file,
 * became what decides which records the folder holds.*
 *
 * @returns {'updated'|'unchanged'}
 */
export function writeRecordsConfig(siteRoot, entries) {
  return writeYamlFile(folderYmlPath(siteRoot).abs, entries)
}

/**
 * Write `theme.yml` as `theme`, whole, its comments and layout kept: a push sends the file verbatim, so
 * what the site's theme lacks was cleared in the app. No file is made for a theme with nothing in it.
 * ⛔ Until 2026-12-28 it was merged, one level deep, so a colour or a context the owner had put back to
 * its default went up again with the next push.
 * @returns {'updated'|'unchanged'}
 */
export function writeThemeFile(siteRoot, theme) {
  const filePath = join(siteRoot, 'theme.yml')
  const prior = loadYamlFile(filePath)
  return prior.read || Object.keys(theme).length ? writeYamlIfChanged(filePath, theme, prior) : 'unchanged'
}

/**
 * Write a record a pull brought back into its source file: what the entity says
 * (`backfill.js::entityToRecord`), with everything the pull did not change left as the
 * author wrote it.
 *
 * @param {object} opts
 * @param {string} opts.filePath
 * @param {object} opts.document    - pulled `{ $uuid, $schema, <brief>: {…} }`
 * @param {object} opts.declaration - the record's data-schema declaration
 * @param {'yaml'|'json'|'md'} opts.format
 * @param {string} [opts.sourceLocale]
 * @param {object} [opts.collector] - translation collector for localized scalar fields
 * @param {string} [opts.freeformRelPath] - free-form path for this record's content
 *        body (so a target-locale full-doc body is captured for locales/freeform/)
 * @param {(model: string, uuid: string) => string|null} [opts.refName] - the name a
 *        referenced record goes by, so a reference is written as that name
 * @param {{ key: string }} [opts.context] - the record's identity, `<pool>/<handle>`, which
 *        its translations are kept under — an entry that differs from record to record
 *        comes back as `{ default, overrides }`
 * @returns {'updated'|'unchanged'}
 */
export function writeRecordFile({ filePath, document, declaration, format, sourceLocale = 'en', collector, freeformRelPath, refName, context = null }) {
  // ⭐ A RECORD'S FILE KEEPS WHAT THE PULL DID NOT CHANGE, as a section's and a config file's do: each
  // rich text that reads as what is stored, and, in one that changed, every key, comment and paragraph
  // around the change. ⛔ Until 2026-12-20 the file was rendered whole from the entity and compared with
  // that rendering, so a text our writer writes otherwise than its author — a list line that ends in two
  // spaces — was never unchanged, and one word changed in the app reformatted the whole file.
  const prior = readRecordText(filePath, format)
  const authored = prior && ((key, doc) => textsUnder(prior.data, key).find((text) => sameMarkdownDocument(text, doc)))
  const said = entityToRecord({ document, declaration, format, sourceLocale, collector, freeformRelPath, refName, context, authored })
  if (!prior) return writeIfChanged(filePath, recordFileText(said, format))
  const { record, body, bodyDoc } = said
  const keepsBody = format !== 'md' || saysBody(prior.body, body, bodyDoc)
  const keepsData = canonicalJson(record) === canonicalJson(prior.data)
  if (keepsBody && keepsData) return 'unchanged'
  if (format === 'json') return writeIfChanged(filePath, recordFileText(said, format))
  const data = keepsData ? prior.yaml : (editYamlText(prior.yaml, prior.data, record, YAML_DUMP_OPTS) ?? yaml.dump(record))
  if (format !== 'md') return writeIfChanged(filePath, data)
  const text = keepsBody ? prior.body : bodyText((bodyDoc && spliceBody(prior.body, bodyDoc)) ?? body)
  return writeIfChanged(filePath, `${prior.open}${data}${prior.close}${text}`)
}

// A record's file as its author left it: its data, the YAML it is written in, and a markdown one's body
// with the fences around its front matter. Null for a file that is not there, or whose data cannot be
// read: there is nothing to keep.
function readRecordText(filePath, format) {
  try {
    const text = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
    if (format === 'json') return { data: JSON.parse(text) }
    if (format !== 'md') return { data: yaml.load(text, YAML_OPTIONS), yaml: text }
    const cut = cutFrontmatter(text, filePath) ?? { open: '---\n', yaml: '', close: '---\n', body: `\n${text.replace(/^\n+/, '')}` }
    return { data: cut.value ?? {}, yaml: cut.yaml, open: cut.open, close: cut.close.replace(/\n?$/, '\n'), body: cut.body }
  } catch {
    return null
  }
}

// Each text a record holds under `key`, at any depth: the same field of a list's items, too.
function textsUnder(value, key) {
  if (Array.isArray(value)) return value.flatMap((v) => textsUnder(v, key))
  if (!isPlainObject(value)) return []
  return Object.entries(value).flatMap(([k, v]) => (k === key && typeof v === 'string' ? [v] : textsUnder(v, key)))
}

// Whether a markdown record's body says what the entity holds: the text itself, or one that reads to the
// same document — the stored one, or the one our writer's text reads to.
function saysBody(authored, body, doc) {
  if (authored.trim() === body.trim()) return true
  return Boolean(doc && sameMarkdownDocument(authored, doc)) || sameMarkdownDocument(authored, markdownToProseMirror(body))
}

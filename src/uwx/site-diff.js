// File-level diff of two `@uniweb/site-content` documents.
//
// The push staleness gate is ENTITY-grained: a site's whole page tree is one
// entity, so a refusal can only say "the document moved". That leaves the user
// with "pull and lose yours, or force and lose theirs" and no way to judge either.
// This turns the refusal into an account of which units diverged and which side
// moved them.
//
// THE UNIT IS THE FILE, NOT THE PAGE. A site's content is already split one
// section per file, so two people editing different sections — even of the SAME
// page — have not conflicted. Diffing at page granularity reports that as a
// conflict, and a false conflict is not a harmless imprecision: the only moves it
// leaves are pulling (loses their work) or forcing (loses the other side's), so it
// actively pushes people toward the destructive one. Three unit kinds, matching
// exactly what someone would open:
//
//   site.yml                      site info (name, theme, foundation ref)
//   pages/<route>/page.yml        page metadata (title, slug, section order, …)
//   pages/<route>/<section>.md    one section — including nested `$children`,
//                                 which the projector also writes flat here
//   layout/<section>.md           a layout section
//
// Units are DISJOINT: a page's hash excludes its sections, a section's excludes its
// children, so a change lands in exactly one unit and is never double-reported.
// Naming comes from the projector's own helpers (`pageDirName`,
// `sectionFileBases`) rather than a local copy, so a label always names a file
// that really exists.
//
// It needs TWO bases, and that is the non-obvious part.
//
// Our document and the backend's are not byte-comparable renderings of the same
// unit: the backend's copy carries fields we don't emit (its own `$uuid`, for
// one) and serializes in its own key order. So a hash
// taken on our side and one taken on theirs differ for a unit NEITHER side touched.
// A single base therefore validates exactly one comparison and silently corrupts
// the other — with a local-representation base every unit looks "changed
// upstream", which is worse than saying nothing.
//
// So each side is compared only against a base in its OWN representation:
//   local  vs localBase   → did WE change it
//   remote vs remoteBase  → did THEY change it
// and local-vs-remote is never compared directly. Both bases are captured at the
// same two moments (a successful push, a pull) from sources already to hand: our
// emitted document, and the backend's `finalized[].document` / the pulled document.
//
// Either base may be missing; the affected side degrades to "unknown" and is
// reported as unattributed rather than guessed at.

import { entityContentHash } from './records.js'
import { sectionFileBases, pageDirName, layoutSectionPaths } from './site-project.js'
import { documentSourceLocale } from './source-locale.js'
import { ATOMIC_PARENT } from './route-mode.js'

// A unit's own content, with the nested collections that are their own units
// removed — so editing a section never also marks its page (or its parent
// section) as changed.
const ownContent = (record, ...childKeys) => {
  const copy = { ...record }
  for (const k of childKeys) delete copy[k]
  return copy
}

/**
 * Every diffable unit of a site-content document, keyed by the repo-relative path
 * the projector would write it to.
 *
 * Paths use the conventional `pages/` and `layout/` roots. A site that relocates
 * them via `site.yml::paths` (`settings.paths` on the wire) still gets stable, unique
 * keys — only the displayed prefix would differ from disk, which is a labelling
 * nicety, not a correctness issue.
 *
 * @returns {Map<string, object>} path → the unit's own record
 */
export function collectSiteUnits(doc, sourceLocale = documentSourceLocale(doc)) {
  const units = new Map()
  walkSiteUnits(doc, (path, record, kind) => {
    units.set(
      path,
      kind === 'page' ? ownContent(record, 'page_sections', '$children')
        : kind === 'info' ? ownContent(record)
          : ownContent(record, '$children')
    )
  }, sourceLocale)
  return units
}

/**
 * Walk every unit of a site-content document, handing the callback the path and the
 * LIVE record (not a copy — mutating it mutates the document).
 *
 * The single traversal behind hashing, uuid harvesting, and uuid stamping, so those
 * three can never disagree about what a unit is or where it lives. A path that
 * differs between them would silently mis-key a cache.
 *
 * @param {(path: string, record: object, kind: 'info'|'page'|'section') => void} cb
 */
export function walkSiteUnits(doc, cb, sourceLocale = documentSourceLocale(doc)) {
  const walkSections = (sections, dir, bases = sectionFileBases(sections)) => {
    for (const record of sections || []) {
      // The projector's own file rule — including an app-created section named from its
      // type. ⚠️ The path NAMES the unit by its id; it is not always the author's file:
      // a pull writes into an existing `1-about.md` or `@about.md` in place
      // (`existingSectionFile`), so a reader mapping a unit to disk looks it up there.
      // (This said "a unit's path here is the file it is written to" until 2026-10-07,
      // and a push recorded no file for a numbered section.)
      const base = bases.get(record)
      if (base) cb(`${dir}/${base}.md`, record, 'section')
      walkSections(record.$children, dir, bases)
    }
  }
  const walkPages = (pages, parentDir) => {
    for (const record of pages || []) {
      const dirName = pageDirName(record, sourceLocale)
      if (!dirName) continue
      const dir = `${parentDir}/${dirName}`
      // An atomic-parent is its `folder.yml`; every other page its `page.yml`, an atomic page's `.md` file
      // included, as these keys have always named them. ⛔ Until 2026-11-05 the parent's `single-section`,
      // or `folder` before it, named the `folder.yml`.
      cb(`${dir}/${record.mode === ATOMIC_PARENT ? 'folder.yml' : 'page.yml'}`, record, 'page')
      walkSections(record.page_sections, dir)
      walkPages(record.$children, dir)
    }
  }
  // `info` is an item too — it carries its own `$uuid` and its own per-item token,
  // and it holds the site's name, theme and foundation ref. Omitting it left those
  // ungated (an upstream theme change would not be caught) and invisible in the
  // diff. It projects to several files (site.yml, theme.yml, head.html); `site.yml`
  // is the label, since that is where its identity-bearing fields live.
  if (doc?.info && typeof doc.info === 'object') cb('site.yml', doc.info, 'info')
  walkPages(doc?.pages, 'pages')
  // ⭐ A layout section is keyed by the path the pull writes it to (`layoutSectionPaths`),
  // which names its layout and area. ⛔ It was `layout/<stable id>.md` until 2026-09-13,
  // so a named layout's `footer` and the default layout's `footer` shared one key.
  for (const { record, relPath } of layoutSectionPaths(doc?.layout_sections)) {
    cb(`layout/${relPath}`, record, 'section')
  }
}

/**
 * The sections of a document that differ from a base in its own representation: this copy's edits since
 * the last sync, read against `unitBases.local`. A section the base does not name counts as changed.
 *
 * @param {object} doc
 * @param {Object<string,string>} [base] - per-unit hashes (`computeUnitHashes`)
 * @param {string} [sourceLocale]
 * @returns {Set<object>} the section records of `doc`
 */
export function sectionsChangedSince(doc, base = {}, sourceLocale = documentSourceLocale(doc)) {
  const changed = new Set()
  walkSiteUnits(doc, (path, record, kind) => {
    if (kind === 'section' && entityContentHash(ownContent(record, '$children')) !== base[path]) changed.add(record)
  }, sourceLocale)
  return changed
}

/** Per-unit content hashes: `{ <path>: <sha256> }`. */
export function computeUnitHashes(doc, sourceLocale) {
  const out = {}
  for (const [path, record] of collectSiteUnits(doc, sourceLocale)) out[path] = entityContentHash(record)
  return out
}

/**
 * Harvest per-item identity from a document the BACKEND produced (a pull, or a push
 * response's `finalized[].document`): `{ <path>: <$uuid> }`.
 *
 * This is the map that has to be echoed back on the next push. Without it the
 * backend cannot match our items — a uuid-less record in a `multi` section (which
 * `pages`, `page_sections` and `layout_sections` all are) is read as new, so it is
 * inserted and its stored counterpart is deleted. That silently replaces every
 * page and section identity on every push, which in turn destroys the per-item
 * handles the app holds for its own concurrency. Identity is not decoration here.
 */
export function collectUnitUuids(doc, sourceLocale) {
  const out = {}
  walkSiteUnits(doc, (path, record) => {
    if (typeof record?.$uuid === 'string' && record.$uuid) out[path] = record.$uuid
  }, sourceLocale)
  return out
}

/**
 * Stamp known `$uuid`s onto a document we are about to push, so the backend matches
 * our items instead of re-minting them.
 *
 * A unit the map doesn't know is left alone: that is genuinely new content on its
 * first push, and minting is the only coherent reading. The map's absence entirely
 * is the dangerous case — see `collectUnitUuids` — and the caller is responsible for
 * not pushing blind (the backend also refuses an all-blank `multi` section).
 *
 * ⭐ One directory is one page, whichever of its two files declares it, so a page moved between
 * `page.yml` and `folder.yml` keeps its identity. ⛔ Until 2026-11-01 the map was read by the file's
 * name alone, so the move pushed a new page beside the stored one, under its slug, and the backend
 * refused it (409, `unique_field`) after the publish had already released the foundation.
 *
 * @returns {{ stamped: number, unknown: number }}
 */
export function stampUnitUuids(doc, pathToUuid = {}, sourceLocale) {
  let stamped = 0
  let unknown = 0
  const seen = new Set()
  const collisions = []
  const otherPageFile = (path) =>
    path.endsWith('/page.yml')
      ? `${path.slice(0, -'page.yml'.length)}folder.yml`
      : `${path.slice(0, -'folder.yml'.length)}page.yml`
  walkSiteUnits(doc, (path, record, kind) => {
    // Two records can resolve to ONE path when their stable ids collide — most
    // easily `1-hero.md` and `hero.md` in the same page dir, since the numeric
    // prefix is stripped. Stamping both with the same uuid produces a package the
    // backend rejects outright ("a `$uuid` must be unique within the entity"), so
    // only the first occurrence takes the identity; the rest push as new. The
    // collision is reported because it is an authoring problem either way — the
    // projector writes `<stableId>.md`, so a pull would collapse the two files
    // into one.
    if (seen.has(path)) {
      collisions.push(path)
      unknown++
      return
    }
    seen.add(path)
    const uuid = pathToUuid[path] || (kind === 'page' ? pathToUuid[otherPageFile(path)] : undefined)
    if (uuid) {
      record.$uuid = uuid
      stamped++
    } else {
      unknown++
    }
  }, sourceLocale)
  return { stamped, unknown, collisions }
}

/**
 * Compare the local and remote site-content documents unit by unit, attributing
 * each side's changes against a base in that side's own representation.
 *
 * @param {object} localDoc  - the document we were about to push
 * @param {object} remoteDoc - the backend's current document
 * @param {object} [bases]
 * @param {Object<string,string>} [bases.local]  - unit hashes of OUR document as of
 *        the last sync. Enables "did we change it".
 * @param {Object<string,string>} [bases.remote] - unit hashes of THEIR document as
 *        of the last sync. Enables "did they change it". Never compare this against
 *        a locally-derived hash.
 * @returns {{
 *   knowsLocal: boolean, knowsRemote: boolean,
 *   changedUpstream: string[], changedLocally: string[], changedBoth: string[],
 *   changedUnattributed: string[],
 *   addedUpstream: string[], addedLocally: string[], identical: string[],
 *   removedUpstream: string[], removedUpstreamChangedHere: string[],
 * }} each list holding repo-relative paths, sorted.
 */
export function diffSiteUnits(localDoc, remoteDoc, bases = {}) {
  const localBase = bases.local || {}
  const remoteBase = bases.remote || {}
  const knowsLocal = Object.keys(localBase).length > 0
  const knowsRemote = Object.keys(remoteBase).length > 0

  const local = collectSiteUnits(localDoc)
  const remote = collectSiteUnits(remoteDoc)

  const out = {
    knowsLocal, knowsRemote,
    changedUpstream: [], changedLocally: [], changedBoth: [], changedUnattributed: [],
    addedUpstream: [], addedLocally: [], identical: [],
    removedUpstream: [], removedUpstreamChangedHere: [],
  }

  for (const path of new Set([...local.keys(), ...remote.keys()])) {
    const l = local.get(path)
    const r = remote.get(path)
    // Present on one side only. Set membership is representation-independent, so
    // these are sound even with no bases at all — and `addedUpstream` is the
    // dangerous one: forcing does not revert it, it deletes it.
    //
    // One the backend held at the last sync and holds no more was removed there, and nobody
    // here added it. ⛔ Until 2026-12-28 it was listed as "Added by you".
    if (l && !r) {
      if (!remoteBase[path]) out.addedLocally.push(path)
      else if (localBase[path] && entityContentHash(l) !== localBase[path]) out.removedUpstreamChangedHere.push(path)
      else out.removedUpstream.push(path)
      continue
    }
    if (r && !l) { out.addedUpstream.push(path); continue }

    // Each side against its OWN base. A missing base entry is UNKNOWN, not unchanged.
    const weChanged = knowsLocal && localBase[path] ? entityContentHash(l) !== localBase[path] : null
    const theyChanged = knowsRemote && remoteBase[path] ? entityContentHash(r) !== remoteBase[path] : null

    // An UNKNOWN side is only worth reporting when the other side doesn't already
    // settle the question. If the remote is known to sit at its base, this unit is
    // not contested no matter what we did to it — pushing our version is the whole
    // point — so "differs, side unknown" would be both untrue and noise. That
    // combination is the normal state when a copy has no local base, which is exactly
    // when a refusal is most likely, so getting it wrong
    // buried the one contested file under a list of perfectly fine ones.
    if (weChanged === true && theyChanged === true) out.changedBoth.push(path)
    else if (theyChanged === true) out.changedUpstream.push(path)
    else if (weChanged === true) out.changedLocally.push(path)
    else if (weChanged === null && theyChanged === null) out.changedUnattributed.push(path)
    else out.identical.push(path)
  }

  for (const k of Object.keys(out)) if (Array.isArray(out[k])) out[k].sort()
  return out
}

/**
 * Render a diff as the lines a CLI shows after a staleness refusal, ordered by the
 * cost of getting each one wrong. Returns `[]` when there is nothing to say.
 *
 * `label` says a unit as the reader knows it: a unit's path names it by its id, and the
 * author's file may be `1-hero.md`.
 */
export function describeSiteDiff(diff, { limit = 8, label = (path) => path } = {}) {
  const lines = []
  // Never let a long list silently truncate into something that reads complete.
  const list = (paths) => {
    const xs = paths.map(label)
    return xs.length > limit ? `${xs.slice(0, limit).join(', ')} … and ${xs.length - limit} more` : xs.join(', ')
  }

  if (diff.addedUpstream.length) lines.push(`Added upstream — forcing DELETES these: ${list(diff.addedUpstream)}`)
  if (diff.changedBoth.length) lines.push(`Changed on both sides: ${list(diff.changedBoth)}`)
  if (diff.changedUpstream.length) lines.push(`Changed upstream — forcing discards these: ${list(diff.changedUpstream)}`)
  if (diff.removedUpstreamChangedHere?.length) lines.push(`Removed upstream, and changed by you: ${list(diff.removedUpstreamChangedHere)}`)
  if (diff.removedUpstream?.length) lines.push(`Removed upstream, still in your files: ${list(diff.removedUpstream)}`)
  if (diff.changedLocally.length) lines.push(`Changed by you: ${list(diff.changedLocally)}`)
  if (diff.changedUnattributed.length) lines.push(`Differs, side unknown: ${list(diff.changedUnattributed)}`)
  if (diff.addedLocally.length) lines.push(`Added by you (not upstream yet): ${list(diff.addedLocally)}`)

  // The good news is worth saying — but only when BOTH sides are actually known.
  // Without the local base we cannot see our own edits, so "nothing was changed on
  // both sides" would be a claim about evidence we don't have: the user could pull
  // on the strength of it and lose the very edit they were trying to push. A
  // reassurance that can't be backed is worse than no reassurance.
  if (
    lines.length && diff.knowsLocal && diff.knowsRemote &&
    !diff.changedBoth.length && !diff.changedUnattributed.length && !diff.removedUpstreamChangedHere?.length
  ) {
    lines.push('No unit was changed on both sides — pulling should merge cleanly.')
  }
  // Say which half of the attribution is missing rather than under-reporting silently.
  if (lines.length && !diff.knowsRemote) {
    lines.push("No record of the backend's last state, so upstream edits to existing units are not listed.")
  }
  if (lines.length && !diff.knowsLocal) {
    lines.push('No record of your last sync, so your own edits are not listed.')
  }
  return lines
}


/**
 * Query-declaration identity from a document the BACKEND produced (a pull, or a
 * push response's `finalized[].document`): `{ <query name>: <$uuid> }`.
 *
 * ⛔ The sibling of collectFolderItemUuids, and it exists for the same reason: these
 * items have no file of their own, so nothing in a path-keyed map can hold their
 * identity, and a push that omits it re-sends the whole section uuid-less. The
 * backend refuses that rather than deleting every stored row — see queriesNested.
 *
 * Keyed by `name`, which the backend enforces unique within the section. `$id` is
 * deliberately not consulted: it is a payload-local handle the backend never stores.
 */
export function collectQueryUuids(doc) {
  const out = {}
  for (const item of doc?.queries || []) {
    const name = item?.name
    const uuid = item?.$uuid
    if (typeof name === 'string' && typeof uuid === 'string' && name && uuid) out[name] = uuid
  }
  return out
}

// The Sections whose items are matched by a field of their own, and that field — how
// the backend matches them too. `extensions` has no declared key yet; its `ref` or
// `url` is what the file names it by.
const KEYED_SECTIONS = {
  queries: (item) => item?.name,
  services: (item) => item?.name,
  extensions: (item) => item?.ref || item?.url
}

/**
 * Every item of a site-content document, under a key that names it the same way in OUR
 * document and in the BACKEND's, so the two can be paired item by item.
 *
 * - units — `site.yml` (the `info` item), pages, page sections and layout sections —
 *   by the path the projector writes them to (`unit:<path>`), each its OWN content, as
 *   `collectSiteUnits` keys them;
 * - `settings`, one item, by its Section;
 * - `queries`, `services` and `extensions` by the field each is matched by
 *   (`queries:<name>`, …).
 *
 * ⛔ `secrets` is left out on purpose: a push never deletes a secret by leaving it out,
 * and its values are set in the app, so no version of one is ever kept or sent.
 * A Section this does not know is left out too — an item that cannot be paired is
 * never taken as seen.
 *
 * @returns {Map<string, { uuid: string|null, record: object }>}
 */
export function siteItemsByKey(doc, sourceLocale = documentSourceLocale(doc)) {
  const out = new Map()
  const uuidOf = (record) => (typeof record?.$uuid === 'string' && record.$uuid ? record.$uuid : null)
  const units = collectSiteUnits(doc, sourceLocale)
  walkSiteUnits(doc, (path, record) => {
    if (!out.has(`unit:${path}`)) out.set(`unit:${path}`, { uuid: uuidOf(record), record: units.get(path) })
  }, sourceLocale)
  if (doc?.settings && typeof doc.settings === 'object' && !Array.isArray(doc.settings)) {
    out.set('settings', { uuid: uuidOf(doc.settings), record: doc.settings })
  }
  for (const [section, keyOf] of Object.entries(KEYED_SECTIONS)) {
    for (const item of Array.isArray(doc?.[section]) ? doc[section] : []) {
      const key = keyOf(item)
      if (typeof key !== 'string' || !key || out.has(`${section}:${key}`)) continue
      out.set(`${section}:${key}`, { uuid: uuidOf(item), record: item })
    }
  }
  return out
}

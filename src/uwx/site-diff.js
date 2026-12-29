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
//
// ⭐ AND A UNIT'S PATH SAYS WHERE IT SITS, so it names the same unit on both sides only while
// neither moved it. A page the app put under another is at another path in the backend's document,
// with everything below it. So the two documents are paired by `$uuid` (`pairedPaths`), and where a
// unit sits is compared apart from what it says (`arrangementOf`, `movesBetween`).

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

const uuidOf = (record) => (typeof record?.$uuid === 'string' && record.$uuid ? record.$uuid : null)

// What a document is arranged in, at its top and below an item: a page's sections, and the pages or
// sections under one.
const TOP_LISTS = ['pages', 'layout_sections']
const LISTS_BELOW = ['page_sections', '$children']

/**
 * ⭐ WHERE EACH PAGE AND SECTION SITS, and nothing of what any says: the document's own shape, with
 * each item's `$uuid` alone.
 *
 * This is what lets a push tell a page the developer moved from one the app moved. A copy keeps the
 * arrangement its files had at its last sync (`unitBases.arrangement`, cli): while they still have it,
 * nobody here moved anything, and wherever the app has put a page since is the app's [Diego, 2026-12-28:
 * a push moves a page or a section only if the developer moved it].
 *
 * An item with no `$uuid` is new, and is left out with what is below it: the caller that has just
 * learned it stamps it first (`stampUnitUuids`).
 *
 * @param {object} doc
 * @returns {{ pages?: object[], layout_sections?: object[] }} each item `{ $uuid, page_sections?, $children? }`
 */
export function arrangementOf(doc) {
  const items = (list) =>
    (Array.isArray(list) ? list : []).flatMap((record) => {
      const uuid = uuidOf(record)
      if (!uuid) return []
      const item = { $uuid: uuid }
      for (const key of LISTS_BELOW) {
        const below = items(record[key])
        if (below.length) item[key] = below
      }
      return [item]
    })
  const out = {}
  for (const key of TOP_LISTS) {
    const list = items(doc?.[key])
    if (list.length) out[key] = list
  }
  return out
}

// Each list of an arrangement, by a key that names it on both sides: the `$uuid` it is under, and which of
// that item's lists it is. `{ <key>: { under, list, items: [<$uuid>] } }`
function arrangedLists(arrangement) {
  const out = new Map()
  const add = (items, under, list) => {
    if (!Array.isArray(items)) return
    out.set(`${under ?? ''}/${list}`, { under, list, items: items.map(uuidOf).filter(Boolean) })
    for (const item of items) for (const key of LISTS_BELOW) add(item?.[key], uuidOf(item), key)
  }
  for (const key of TOP_LISTS) add(arrangement?.[key], null, key)
  return out
}

/**
 * What sits elsewhere in one arrangement than in another, over what both hold: each item under another
 * parent, and each list whose items are in another order. What only one side holds was added or removed,
 * and moved nothing.
 *
 * @param {object} was - an arrangement (`arrangementOf`)
 * @param {object} now
 * @returns {Array<{ item: string, under: string|null, list: string } | { order: true, under: string|null, list: string }>}
 *   `under`, the `$uuid` it is under in `now`, or null at the top; `list`, which list there
 */
export function movesBetween(was, now) {
  const before = arrangedLists(was)
  const after = arrangedLists(now)
  const listOf = (lists) => new Map([...lists].flatMap(([key, { items }]) => items.map((uuid) => [uuid, key])))
  const wasIn = listOf(before)
  const nowIn = listOf(after)
  const out = []
  for (const [key, { under, list, items }] of after) {
    for (const uuid of items) if (wasIn.has(uuid) && wasIn.get(uuid) !== key) out.push({ item: uuid, under, list })
    const stayed = (before.get(key)?.items || []).filter((uuid) => nowIn.get(uuid) === key)
    if (items.filter((uuid) => wasIn.get(uuid) === key).join() !== stayed.join()) out.push({ order: true, under, list })
  }
  return out
}

const moveKey = (move) => (move.order ? `order:${move.under ?? ''}/${move.list}` : `item:${move.item}`)

/**
 * ⭐ THE BACKEND'S UNITS UNDER THE PATHS OUR FILES GIVE THEM: `<their path>` → `<our path>`, for each unit
 * of ours the backend's document holds.
 *
 * Paired by `$uuid`, whatever either side calls it: a page moved or renamed in the app is at another path
 * there, and so is every section and page below it. One we sent as new has no `$uuid` of ours, and is found
 * where it was sent: under the page it was sent under, wherever that page is now.
 *
 * ⛔ Until 2026-12-28 the two were paired path by path, so everything of a page the app had renamed read as
 * one thing added there and another of ours gone.
 *
 * @param {object} ours - the document we sent, or would send
 * @param {object} theirs - the backend's
 * @returns {Map<string, string>}
 */
export function pairedPaths(ours, theirs) {
  const theirPath = new Map()
  const theirPaths = new Set()
  walkSiteUnits(theirs, (path, record) => {
    theirPaths.add(path)
    const uuid = uuidOf(record)
    if (uuid && !theirPath.has(uuid)) theirPath.set(uuid, path)
  })
  const folder = (path) => path.slice(0, path.lastIndexOf('/'))
  const theirFolder = new Map()
  const out = new Map()
  const mine = []
  walkSiteUnits(ours, (path, record, kind) => mine.push({ path, uuid: uuidOf(record), kind }))
  const known = new Set(mine.map(({ uuid }) => theirPath.get(uuid)).filter(Boolean))
  for (const { path, uuid, kind } of mine) {
    let there = uuid ? theirPath.get(uuid) : undefined
    if (!uuid) {
      // A page's own folder is new with it, so what it sits under is one level up.
      const own = folder(path)
      const under = kind === 'page' ? folder(own) : own
      const at = kind === 'info' ? path : `${theirFolder.get(under) ?? under}${path.slice(under.length)}`
      if (theirPaths.has(at) && !known.has(at)) there = at
    }
    if (there === undefined || out.has(there)) continue
    out.set(there, path)
    if (kind === 'page') theirFolder.set(folder(path), folder(there))
  }
  return out
}

/**
 * What is keyed by the backend's unit paths, under ours where we have the unit (`pairedPaths`). Where the
 * app moved a page away and put another at its path, that path is ours: the one our files have there.
 */
export function underOurPaths(byPath, paths) {
  const entries = Object.entries(byPath)
  return Object.fromEntries([
    ...entries.filter(([path]) => !paths.has(path)),
    ...entries.filter(([path]) => paths.has(path)).map(([path, value]) => [paths.get(path), value])
  ])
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
 * @param {object} [bases.arrangement] - where each page and section sat in our files at the
 *        last sync (`arrangementOf`). Enables "who moved it".
 * @param {Object<string,string>} [bases.uuids] - the `$uuid` of each unit by the path our files
 *        had it at then, by which one they dropped is known in the backend's document.
 * @returns {{
 *   knowsLocal: boolean, knowsRemote: boolean,
 *   changedUpstream: string[], changedLocally: string[], changedBoth: string[],
 *   changedUnattributed: string[],
 *   addedUpstream: string[], addedLocally: string[], identical: string[],
 *   removedUpstream: string[], removedUpstreamChangedHere: string[],
 *   removedLocally: string[], removedLocallyChangedUpstream: string[],
 *   movedUpstream: object[], movedLocally: object[], movedBoth: object[], movedUnattributed: object[],
 *   removedLocallyMovedUpstream: object[],
 * }} each list of units holding repo-relative paths, sorted, and ours for a unit both sides hold; each
 *   `moved…` list holding what `describeMoves` says
 */
export function diffSiteUnits(localDoc, remoteDoc, bases = {}) {
  const localBase = bases.local || {}
  const remoteBase = bases.remote || {}
  const knowsLocal = Object.keys(localBase).length > 0
  const knowsRemote = Object.keys(remoteBase).length > 0

  // One our files dropped is named as they had it: the app may hold it at another path by now.
  const paths = pairedPaths(localDoc, remoteDoc)
  const ourOwn = new Set(Object.values(collectUnitUuids(localDoc)))
  const had = new Map(Object.entries(bases.uuids || {}).filter(([, uuid]) => !ourOwn.has(uuid)).map(([path, uuid]) => [uuid, path]))
  for (const [path, uuid] of Object.entries(collectUnitUuids(remoteDoc))) if (had.has(uuid) && !paths.has(path)) paths.set(path, had.get(uuid))
  const local = collectSiteUnits(localDoc)
  const remote = new Map(Object.entries(underOurPaths(Object.fromEntries(collectSiteUnits(remoteDoc)), paths)))

  const out = {
    knowsLocal, knowsRemote,
    changedUpstream: [], changedLocally: [], changedBoth: [], changedUnattributed: [],
    addedUpstream: [], addedLocally: [], identical: [],
    removedUpstream: [], removedUpstreamChangedHere: [],
    removedLocally: [], removedLocallyChangedUpstream: [],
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
    //
    // And one both sides had at the last sync, which our files dropped, is our own removal.
    // ⛔ Until 2026-12-28 it was listed as "Added upstream".
    if (r && !l) {
      if (!localBase[path] || !remoteBase[path]) out.addedUpstream.push(path)
      else if (entityContentHash(r) !== remoteBase[path]) out.removedLocallyChangedUpstream.push(path)
      else out.removedLocally.push(path)
      continue
    }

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
  return { ...out, ...diffMoves(localDoc, remoteDoc, bases) }
}

// Who moved what: where the two documents hold a page or a section apart, against where our files had
// it at the last sync. With no such base the side is unknown, and said so.
function diffMoves(localDoc, remoteDoc, { arrangement: base, uuids }) {
  const here = arrangementOf(localDoc)
  const there = arrangementOf(remoteDoc)
  const byKey = (moves) => new Map(moves.map((move) => [moveKey(move), move]))
  const weMoved = base ? byKey(movesBetween(base, here)) : null
  const theyMoved = base ? byKey(movesBetween(base, there)) : null
  const names = unitNames(localDoc, remoteDoc, uuids)
  const name = (move) => nameMoves([move], names)[0]
  const out = { movedUpstream: [], movedLocally: [], movedBoth: [], movedUnattributed: [], removedLocallyMovedUpstream: [] }
  for (const move of movesBetween(here, there)) {
    const key = moveKey(move)
    const ours = weMoved?.get(key)
    if (!base) out.movedUnattributed.push(name(move))
    else if (ours && theyMoved.has(key)) out.movedBoth.push({ ...name(move), ...(ours.item ? { here: name(ours) } : {}) })
    else if (ours) out.movedLocally.push(name(ours))
    else out.movedUpstream.push(name(move))
  }
  // One our files dropped and someone put elsewhere there since: named by neither line above.
  const ourOwn = new Set(Object.values(collectUnitUuids(localDoc)))
  for (const move of theyMoved?.values() ?? []) if (move.item && !ourOwn.has(move.item)) out.removedLocallyMovedUpstream.push(name(move))
  return out
}

/**
 * Each unit's path by its `$uuid`: ours where our document holds it, else where our files had it at the last
 * sync (`uuids`, path → `$uuid`), else the backend's.
 */
export function unitNames(ours, theirs, uuids = {}) {
  const names = {}
  for (const paths of [collectUnitUuids(theirs), uuids, collectUnitUuids(ours)]) {
    for (const [path, uuid] of Object.entries(paths)) names[uuid] = path
  }
  return names
}

/**
 * Moves (`movesBetween`) with a unit's path in the place of each `$uuid`, as `describeMoves` says them.
 *
 * @param {object[]} moves
 * @param {Object<string,string>} names - path by `$uuid` (`unitNames`)
 * @returns {Array<{ unit?: string, order?: true, under: string|null, list: string }>}
 */
export function nameMoves(moves, names) {
  const pathOf = (uuid) => (uuid ? names[uuid] ?? uuid : null)
  return moves.map(({ item, order, under, list }) => ({ ...(order ? { order } : { unit: pathOf(item) }), under: pathOf(under), list }))
}

/**
 * Moves in words, for a line that lists them: `the order of the top-level pages`, `pages/pricing, now
 * under pages/about`. `label` says a section's unit as the file it is in, as in `describeSiteDiff`.
 *
 * @param {object[]} moves - from `nameMoves`, or a `moved…` list of `diffSiteUnits`
 * @returns {string[]}
 */
export function describeMoves(moves, { label = (path) => path } = {}) {
  const { said, place, what } = placesInWords(label)
  return (moves || []).map((move) =>
    move.order
      ? `the order of ${what(move)}`
      : move.here
        ? `${said(move.unit)}, ${place(move)} there and ${place(move.here)} here`
        : `${said(move.unit)}, now ${place(move)}`
  )
}

const isPageUnit = (path) => /\/(page|folder)\.yml$/.test(path)

// A page by its directory, a section by the file it is in; where one sits; and a list by whose it is.
function placesInWords(label) {
  const said = (path) => (isPageUnit(path) ? path.slice(0, path.lastIndexOf('/')) : label(path))
  const place = ({ under, list }) =>
    under === null ? 'at the top level' : list === 'page_sections' ? `on ${said(under)}` : `under ${said(under)}`
  const what = ({ under, list }) => {
    if (list === 'layout_sections') return 'the layout sections'
    if (under === null) return 'the top-level pages'
    return list === 'page_sections' ? `the sections of ${said(under)}` : `the ${isPageUnit(under) ? 'pages' : 'sections'} under ${said(under)}`
  }
  return { said, place, what }
}

/**
 * Why a push was refused over where something sits: the refusal's `stale_places`, one
 * `{ why, section, parent, items }` for each clash, each as a sentence.
 *
 * @param {*} places
 * @param {object} docs
 * @param {object} docs.ours - the document the push sent
 * @param {object|null} docs.theirs - the backend's, for what our files do not hold
 * @param {Object<string,string>} [docs.uuids] - as in `diffSiteUnits`' bases
 * @param {{ label?: Function }} [opts] - as in `describeSiteDiff`
 * @returns {string[]}
 */
export function describeStalePlaces(places, { ours, theirs, uuids }, { label = (path) => path } = {}) {
  const names = unitNames(ours, theirs, uuids)
  const inOurs = new Set(Object.values(collectUnitUuids(ours)))
  const { said, place, what } = placesInWords(label)
  const name = (uuid) => (names[uuid] ? said(names[uuid]) : 'an item')
  const both = (uuids) => uuids.map(name).join(' and ')
  // The backend names a child's list by its Section, the parent's own; a document, by `$children`.
  const listAt = ({ section, parent }) => {
    const under = parent ? names[parent] ?? null : null
    const nested = under && (section === 'pages' || !isPageUnit(under))
    return { under, list: nested ? '$children' : section }
  }
  const ourPlace = new Map([...arrangedLists(arrangementOf(ours)).values()].flatMap(({ under, list, items }) =>
    items.map((uuid) => [uuid, { under: under ? names[under] ?? null : null, list }])
  ))
  const lines = []
  for (const clash of Array.isArray(places) ? places : []) {
    const items = Array.isArray(clash?.items) ? clash.items : []
    const [first] = items
    if (clash?.why === 'order') {
      // Said without saying who: a page that came with a teammate's commit is refused where the site has it
      // elsewhere, and then nobody here moved anything. The diff's own lines tell whose each move is.
      const list = what(listAt(clash))
      lines.push(`${list[0].toUpperCase()}${list.slice(1)} are in one order on the site, and in another in your files.`)
    } else if (clash?.why === 'cycle' && items.length) lines.push(`${both(items)} were each put under the other.`)
    else if (clash?.why === 'moved' && first) {
      lines.push(
        inOurs.has(first)
          ? `${name(first)} was put in two places: ${place(listAt(clash))} on the site, and ${place(ourPlace.get(first))} in your files.`
          : `${name(first)} is no longer in your files, and someone else has put it ${place(listAt(clash))}.`
      )
    } else if (clash?.why === 'deleted') {
      // `items` leaves out what the push creates, which has no `$uuid` yet: with nothing else there, it is empty.
      const [were, sit] = items.length > 1 ? ['were', 'sit'] : ['was', 'sits']
      const gone = name(clash.parent)
      if (inOurs.has(clash.parent)) lines.push(`${first ? both(items) : 'Something new'} ${sit} under ${gone} in your files, and someone else has removed ${gone}.`)
      else if (first) lines.push(`${both(items)} ${were} put under ${gone} on the site, and ${gone} is no longer in your files.`)
    }
  }
  return lines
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
  const listed = (xs, between = ', ') =>
    xs.length > limit ? `${xs.slice(0, limit).join(between)} … and ${xs.length - limit} more` : xs.join(between)
  const list = (paths) => listed(paths.map(label))

  const moves = (entries) => listed(describeMoves(entries, { label }), '; ')

  if (diff.addedUpstream.length) lines.push(`Added upstream — forcing DELETES these: ${list(diff.addedUpstream)}`)
  if (diff.changedBoth.length) lines.push(`Changed on both sides: ${list(diff.changedBoth)}`)
  if (diff.movedBoth?.length) lines.push(`Moved on both sides: ${moves(diff.movedBoth)}`)
  if (diff.changedUpstream.length) lines.push(`Changed upstream — forcing discards these: ${list(diff.changedUpstream)}`)
  if (diff.movedUpstream?.length) lines.push(`Moved upstream — forcing undoes these: ${moves(diff.movedUpstream)}`)
  if (diff.removedUpstreamChangedHere?.length) lines.push(`Removed upstream, and changed by you: ${list(diff.removedUpstreamChangedHere)}`)
  if (diff.removedLocallyMovedUpstream?.length) lines.push(`Removed by you, and moved upstream: ${moves(diff.removedLocallyMovedUpstream)}`)
  if (diff.removedLocallyChangedUpstream?.length) lines.push(`Removed by you, and changed upstream: ${list(diff.removedLocallyChangedUpstream)}`)
  if (diff.removedUpstream?.length) lines.push(`Removed upstream, still in your files: ${list(diff.removedUpstream)}`)
  if (diff.changedLocally.length) lines.push(`Changed by you: ${list(diff.changedLocally)}`)
  if (diff.movedLocally?.length) lines.push(`Moved by you: ${moves(diff.movedLocally)}`)
  if (diff.removedLocally?.length) lines.push(`Removed by you: ${list(diff.removedLocally)}`)
  if (diff.changedUnattributed.length) lines.push(`Differs, side unknown: ${list(diff.changedUnattributed)}`)
  if (diff.movedUnattributed?.length) lines.push(`Placed differently, side unknown: ${moves(diff.movedUnattributed)}`)
  if (diff.addedLocally.length) lines.push(`Added by you (not upstream yet): ${list(diff.addedLocally)}`)

  // The good news is worth saying — but only when BOTH sides are actually known.
  // Without the local base we cannot see our own edits, so "nothing was changed on
  // both sides" would be a claim about evidence we don't have: the user could pull
  // on the strength of it and lose the very edit they were trying to push. A
  // reassurance that can't be backed is worse than no reassurance.
  if (
    lines.length && diff.knowsLocal && diff.knowsRemote &&
    !diff.changedBoth.length && !diff.changedUnattributed.length && !diff.removedUpstreamChangedHere?.length &&
    !diff.removedLocallyChangedUpstream?.length && !diff.removedLocallyMovedUpstream?.length &&
    !diff.movedBoth?.length && !diff.movedUnattributed?.length &&
    // A page moved there into one moved or removed here is on neither side's list twice, and has no place.
    !(diff.movedUpstream?.length && (diff.movedLocally?.length || diff.removedLocally?.length))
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

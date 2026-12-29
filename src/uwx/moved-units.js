/**
 * ⭐ WHICH OF THE SITE'S PAGES A RENAMED DIRECTORY IS.
 *
 * A copy knows each page and section of the site by the path its files have it at (`sync.json`'s `items`).
 * One the developer has renamed, or put under another page, is at a path the copy doesn't know. Sent as it is,
 * it goes up as a new page and the one it was is deleted, and whoever has that page open in the app is editing
 * something that no longer exists. So before a push goes, what has gone from the files is compared with what
 * is new in them, as git tells a rename, and each one recognized is sent as the page it is.
 *
 * ⭐ Only what THESE FILES had at the last sync can have been moved in them (`local`). `items` alone won't do:
 * a push names there what the site's owner has added in the app too, and a new page of the developer's that
 * reads like one of those isn't it.
 *
 * What says that two are one, the surest first:
 *
 *   1. the site has it at the new path already, since its owner made the same move;
 *   2. the page's `id:`. A different one says nothing: people name it after the directory, and rename both;
 *   3. its words, at least half of them the same, each the other's closest. The pages that stay count as well:
 *      a copy of a page is most like the one it was copied from, which hasn't gone anywhere;
 *   4. what it is made of: at least half of its sections and of the pages under it the same, or with none, its
 *      `page.yml`.
 *
 * ⭐ A section whose file says what it said at the last sync is that section, whatever the owner has done to it
 * since: rewritten it, or deleted it with its page. What the site says is the owner's by then, and by that
 * alone a short page would be taken for a new one while its owner edits it.
 *
 * What was in a page and keeps its name goes with it. Anything else is new.
 *
 * ⛔ A page still at its path is that page, whatever it says now. So one that leaves a redirect at its old
 * address is a new page, holding the sections it had: the backend refuses, in one push, a page that takes
 * another address and a new one at the address it leaves (409, `unique_field`, measured 2026-12-29).
 *
 * Measured on each page that went in a commit where others came, over the history of nine repositories
 * (2026-12-29): 45 of the 85 are the same page. By their words, 43 of those are 92% alike or more, and none of
 * the others is over 43% like a new one but for one, which is more like a page that stays. With options and
 * section types counted among the words, eight of the others would be about half alike, or more.
 */

import { entityContentHash } from './records.js'
import { collectSiteUnits, collectUnitUuids, walkSiteUnits } from './site-diff.js'
import { documentSourceLocale } from './source-locale.js'
import { ATOMIC } from './route-mode.js'

const ALIKE = 0.5
// What a record holds that isn't something it says: where it is, and what it is drawn with.
const NOT_WORDS = new Set(['slug', 'stable_id', 'mode', 'type', 'params', 'hide_in', 'param_name'])

const parentOf = (path) => path.slice(0, path.lastIndexOf('/'))
const isPage = (path) => /\/(page|folder)\.yml$/.test(path)
// A page is where its directory is, whichever of its two files declares it, and a section where its file is.
const placeOf = (path) => (isPage(path) ? parentOf(path) : path)
const nameOf = (at) => at.slice(at.lastIndexOf('/') + 1).replace(/\.md$/, '')
// A layout's section is never a page's: the site keeps them apart.
const kindOf = (path) => (isPage(path) ? 'page' : path.startsWith('layout/') ? 'layout' : 'section')

function addWords(value, locale, out) {
  if (typeof value === 'string') for (const word of value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []) out.add(word)
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) value.forEach((v) => addWords(v, locale, out))
  else if (locale in value) addWords(value[locale], locale, out)
  else for (const [key, v] of Object.entries(value)) if (!key.startsWith('$') && !NOT_WORDS.has(key)) addWords(v, locale, out)
}

/** How much of what two say is the same: twice the words they share, over the words of both. */
function alike(a, b) {
  const [few, many] = a.size < b.size ? [a, b] : [b, a]
  let both = 0
  for (const word of few) if (many.has(word)) both++
  return few.size ? (2 * both) / (a.size + b.size) : 0
}

/** Each page and section of a document: where it is, the page it is in, and what it says, a page's sections included. */
function unitsOf(doc, locale) {
  const own = collectSiteUnits(doc, locale)
  const pages = new Map()
  const units = []
  walkSiteUnits(doc, (path, record) => {
    if (path === 'site.yml') return
    const at = placeOf(path)
    const kind = kindOf(path)
    const unit = { path, at, kind, uuid: record.$uuid ?? null, record: own.get(path), in: pages.get(parentOf(at)) ?? null, words: new Set() }
    addWords(unit.record, locale, unit.words)
    unit.says = unit.words.size > 0
    if (kind === 'page') pages.set(at, unit)
    else for (const word of unit.words) unit.in?.words.add(word)
    units.push(unit)
  }, locale)
  return units
}

/** A function of one or two units, worked out once for each. */
function memo(fn) {
  const known = new Map()
  return (a, b) => {
    if (!known.has(a)) known.set(a, new Map())
    const of = known.get(a)
    if (!of.has(b)) of.set(b, fn(a, b))
    return of.get(b)
  }
}

/** The one of `list` with the highest score, when it is high enough and no other has the same. */
function closest(list, scoreOf) {
  let best = null
  for (const unit of list) {
    const score = scoreOf(unit)
    if (score >= ALIKE && score >= (best?.score ?? 0)) best = score === best?.score ? { score } : { unit, score }
  }
  return best?.unit ? best : null
}

/**
 * @param {object} ours - the document a push would send, each unit this copy knows stamped with its `$uuid`
 * @param {object} theirs - the site's own
 * @param {object} known - this copy's last sync
 * @param {Object<string,string>} known.items - `$uuid` by the path the files had each unit at
 * @param {Object<string,string>} known.local - its hash there (`computeUnitHashes`)
 * @param {Object<string,string>} known.remote - and the hash of the site's copy
 * @returns {{ uuids: Object<string,string>, moved: Array<{ from: string, to: string }> }} `uuids`: the `$uuid`
 *   of each unit recognized, by its path in `ours`; `moved`: what to say of them, a page by its directory, and
 *   nothing of what only went along with its page
 */
export function movedUnits(ours, theirs, { items = {}, local = {}, remote = {} } = {}) {
  const stated = new Set(Object.values(collectUnitUuids(ours)))
  const gone = new Map()
  for (const [path, uuid] of Object.entries(items)) {
    if (path in local && path !== 'site.yml' && !stated.has(uuid)) gone.set(placeOf(path), { path, at: placeOf(path), kind: kindOf(path), uuid })
  }
  if (!gone.size) return { uuids: {}, moved: [] }

  const goneBy = new Map([...gone.values()].map((g) => [g.uuid, g]))
  const pageAt = new Map(Object.entries(items).filter(([path]) => isPage(path)).map(([path, uuid]) => [parentOf(path), uuid]))
  const onSite = new Set()
  const siteAt = new Map()
  const stays = []
  for (const unit of unitsOf(theirs, documentSourceLocale(theirs))) {
    const g = goneBy.get(unit.uuid)
    onSite.add(unit.uuid)
    siteAt.set(unit.at, g ?? null)
    if (!g) stays.push(unit)
    else Object.assign(g, { site: unit, asSynced: entityContentHash(unit.record) === remote[g.path] })
  }
  const locale = documentSourceLocale(ours)
  // One at a path where the site has something else is that one, by its path.
  const came = unitsOf(ours, locale).filter((c) => !c.uuid && !(c.path in local) && siteAt.get(c.at) !== null)

  const is = new Map()
  const taken = new Set()
  const goneStill = (kind) => [...gone.values()].filter((g) => g.kind === kind && !taken.has(g))
  const cameStill = (kind) => came.filter((c) => c.kind === kind && !is.has(c))
  const wereIn = (at, kinds = ['section', 'page']) => [...gone.values()].filter((g) => parentOf(g.at) === at && kinds.includes(g.kind))
  const same = (g, c) => {
    if (g.kind !== c.kind || taken.has(g) || is.has(c)) return
    is.set(c, g)
    taken.add(g)
    // What is in a page went with it, and what was beside a section, with the section.
    const [from, to] = g.kind === 'page' ? [g.at, c.at] : [parentOf(g.at), parentOf(c.at)]
    for (const x of came) {
      const was = parentOf(x.at) === to ? gone.get(from + x.at.slice(to.length)) : null
      if (was) same(was, x)
    }
    // A page in one file has one section, which takes the file's name as the page does.
    if (c.record.mode === ATOMIC) {
      const [then, now] = [wereIn(g.at, ['section']), cameStill('section').filter((x) => x.in === c)]
      if (then.length === 1 && now.length === 1) same(then[0], now[0])
    }
  }

  // Whether its file says, under the name it had, exactly what it said at the last sync.
  const unchanged = memo((g, c) => {
    const { record } = c
    const named = c.kind === 'page' ? { ...record, slug: { ...record.slug, [locale]: nameOf(g.at) } } : { ...record, stable_id: nameOf(g.at) }
    return c.says && entityContentHash(named) === local[g.path]
  })
  // How alike two are, by their words on the site while it has them as they were at the last sync.
  const likeness = memo((g, c) => (c.kind !== 'page' && !g.asSynced && unchanged(g, c) ? 1 : g.site ? alike(g.site.words, c.words) : 0))
  const nearestThatStays = memo((c) => Math.max(0, ...stays.filter((s) => s.kind === c.kind).map((s) => alike(s.words, c.words))))
  // Each with the one it is closest to, when that one is closest to it. The deepest first.
  const pair = (kind, score, accept = () => true) => {
    for (const c of cameStill(kind).sort((a, b) => b.at.length - a.at.length)) {
      const best = is.has(c) ? null : closest(goneStill(kind), (g) => score(g, c))
      if (best && closest(cameStill(kind), (x) => score(best.unit, x))?.unit === c && accept(best.unit, c, best.score)) same(best.unit, c)
    }
  }
  // A section put on another page has to be the only one of the site's to say this: a call to action that
  // stands on ten pages isn't one that moved.
  const putElsewhere = (g, c, score) => {
    const wasIn = c.in ? (is.get(c.in)?.at ?? c.in.at) : null
    return wasIn === parentOf(g.at) || nearestThatStays(c) < score
  }
  const madeOf = (g, c) => {
    const [then, now] = [wereIn(g.at), came.filter((x) => x.in === c)]
    if (!then.length && !now.length) return unchanged(g, c) ? 1 : 0
    return (2 * now.filter((x) => then.includes(is.get(x))).length) / (then.length + now.length)
  }

  for (const c of came) if (siteAt.get(c.at)) same(siteAt.get(c.at), c)
  for (const c of cameStill('page')) {
    const g = c.record.stable_id && goneStill('page').find((x) => x.site?.record.stable_id === c.record.stable_id)
    if (g) same(g, c)
  }
  pair('page', likeness, (g, c, score) => nearestThatStays(c) <= score)
  pair('section', likeness, putElsewhere)
  pair('layout', likeness)
  pair('page', madeOf)

  // Of a page its owner deleted, a section the files now have on another page is that page's, and new: the
  // owner took out the page, and nobody has said a word against its text being elsewhere.
  for (const [c, g] of is) {
    const page = g.kind !== 'section' || g.site ? null : pageAt.get(parentOf(g.at))
    if (page && !onSite.has(page) && is.get(c.in)?.uuid !== page) is.delete(c)
  }

  const wentAlong = (c, g) => {
    const page = is.get(c.in)
    return Boolean(page) && parentOf(g.at) === page.at && (nameOf(g.at) === nameOf(c.at) || (c.kind === 'section' && c.in.record.mode === ATOMIC))
  }
  return {
    uuids: Object.fromEntries([...is].map(([c, g]) => [c.path, g.uuid])),
    moved: [...is].filter(([c, g]) => !wentAlong(c, g)).map(([c, g]) => ({ from: g.at, to: c.at }))
  }
}

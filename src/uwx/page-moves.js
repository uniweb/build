/**
 * ⭐ A PAGE ITS OWNER RENAMES OR MOVES IN THE APP TAKES ITS FILES WITH IT, as a record given another identifier
 * there does (`record-names.js`).
 *
 * A page's directory holds more than a push sends: its pictures, a draft, a readme, the comments and the keys of
 * the author's own in its `page.yml`, the number that orders it, the pages under it by the names they have. So
 * before a pull writes anything, each page the app has put elsewhere, or named anew, has its directory moved to
 * where the page is now, as it stands. Then the pull writes into it what the app changed.
 *
 * Which page is which is what this copy's sync state says (`items`: `sync.json`'s, a page's `$uuid` by where its
 * files had it), and where its files are is what the build's rules say (`page-files.js`). A page this copy never
 * synced is known by its place alone, and stays the page that is there.
 *
 *   · A number orders a directory among the ones beside it. It is kept by a page renamed where it is, and left
 *     behind by one put under another.
 *   · An address another page has here is free where that page leaves it too, or was deleted in the app: so two
 *     pages can trade names, and a new version can take the address of the one it replaces. A page whose address
 *     isn't free is written there as the pull writes any page.
 *   · A page its files can't hold where the app put it stays where it is, with what is under it
 *     (`page-files.js::mdPageCannotHold`). One that changes form, an `.md` page to a directory or back, is
 *     written new.
 *
 * ⛔ Until 2026-12-29 a pull in a repository moved nothing: it wrote such a page as a new one, and deleted the
 * directory it was in. What only the directory held was gone from the files, the text named a picture that was
 * no longer there, and the next push of that text took the picture off the site (measured with the app and the
 * released CLI). Outside a repository a pull went by an index it kept of its own (`.uniweb/pull-index.json`),
 * which a push never brought up to date; `sync.json` says the same, for every copy.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, parse, sep } from 'node:path'
import { parseNumericPrefix } from '../site/content-collector.js'
import { folderModeOf, mdPageCannotHold, pageDirName } from './page-files.js'
import { localesDir } from './locale-sync.js'
import { fileKey, moveWholeTranslations, renameTranslatedPlaces } from './followed-translations.js'
import { ATOMIC_PARENT, knownMode } from './route-mode.js'
import { unwrapLocalized } from './backfill.js'

// Where files step aside: a directory of its own beside the pages, which the build doesn't read (`isIgnoredFolder`).
const ASIDE = '.uniweb-moving-'

const isName = (name) => typeof name === 'string' && name !== '.' && name !== '..' && /^[^/\\\0]+$/.test(name)
const isIn = (path, dir) => path === dir || path.startsWith(dir + '/')
const isInside = (path, dir) => path === dir || path.startsWith(dir + sep)
const pathOf = (place) => (place.kind === 'md' ? place.file : place.dir)
// A unit's directory, `pages/blog/[slug]`, as `page-files.js` names the page there: `blog/slug`.
export const routeOfUnit = (unit) => unit.split('/').slice(1).map((seg) => seg.match(/^\[(.+)\]$/)?.[1] ?? seg).join('/')

/** Each page a copy has synced, by its `$uuid`: the directory its unit names, `pages/blog/[slug]`. */
export function pageUnits(items) {
  const out = new Map()
  for (const [path, uuid] of Object.entries(items || {})) {
    const m = path.match(/^(pages\/.+)\/(?:page|folder)\.yml$/)
    if (m && typeof uuid === 'string') out.set(uuid, m[1])
  }
  return out
}

/**
 * @param {object} site
 * @param {string} site.siteRoot
 * @param {string} site.pagesDir
 * @param {object[]} site.pages - the pulled document's
 * @param {ReturnType<typeof import('./page-files.js').sitePageFiles>} site.files - where each page is kept
 * @param {Object<string,string>|null} site.items - `$uuid` by unit path, as this copy last synced
 * @param {string} site.sourceLocale
 * @param {boolean} [site.prune] - whether the pull removes what the app deleted
 * @param {Set<string>} [site.held] - the pages held where they are, by `$uuid` (a mount's own route)
 * @param {Map<string, string>} [site.segments] - each mounted route already renamed in this pull, which `items`
 *   names by its new name
 * @returns {{
 *   moved: Array<{ from: string, to: string }>,
 *   removed: string[],
 *   items: Object<string,string>,
 *   names: Map<string, Map<string, string|null>>,
 *   arrived: Set<object>,
 *   homes: Map<object, string>,
 *   addressNow: (address: string) => string|null,
 *   fileNow: (path: string) => string,
 *   leaves: (path: string) => boolean,
 *   done: () => void,
 * }} `moved`, each directory or `.md` file that moved; `removed`, those of a deleted page whose address another
 *   takes; `items`, by where the files have each unit now; `names`,
 *   for each level by its route, what a page listed there by a name is called now, or null for one that left;
 *   `arrived`, the pages put on a level they weren't on; `homes`, the directory each page's text is written in;
 *   `addressNow`, the address (`/about`, `/blog/:slug`) of the page that was at one, or null where it was
 *   deleted; `fileNow`, where a file is now; `leaves`, whether a file goes with a page this pull takes out;
 *   `done`, to call last, which removes what stepped aside for good
 */
export function followPageMoves({ siteRoot, pagesDir, pages, files, items, sourceLocale, prune = false, held = new Set(), segments = new Map() }) {
  const units = pageUnits(items)
  const pageAt = new Map([...units].map(([uuid, unit]) => [unit, uuid]))
  const known = new Map([...units].map(([uuid, unit]) => [routeOfUnit(unit), uuid]))
  const placeOf = (unit) => files.page(routeOfUnit(unit))
  const live = new Set()
  const note = (records) => {
    for (const record of records || []) {
      if (record?.$uuid) live.add(record.$uuid)
      note(record?.$children)
    }
  }
  note(pages)
  // A document with no page at all is no site's, and says nothing of what was deleted.
  const deleted = (uuid) => prune && live.size > 0 && Boolean(uuid) && !live.has(uuid)

  // ── Where each page goes ─────────────────────────────────────────────────
  // From the root down, since where a page is depends on the ones it is under. A level is where its pages go
  // (`dir`, read in `mode`), the address they are at now (`unit`, `route`), and the one they were at (`was`,
  // null for a page new to the files, under which none was).
  const stuck = new Set() // the pages whose address isn't free, each written there as any pull writes a page
  const plan = () => {
    const out = { moves: new Map(), homes: new Map(), addresses: [], levels: [], modes: [] }
    const walk = (records, level) => {
      out.levels.push({ ...level, records })
      for (const record of records || []) {
        const uuid = record?.$uuid
        const dirName = pageDirName(record, sourceLocale)
        if (!isName(dirName) || held.has(uuid)) continue
        const slug = unwrapLocalized(record.slug, sourceLocale)
        const unit = `${level.unit}/${dirName}`
        const below = { unit, route: level.route ? `${level.route}/${slug}` : slug }
        // Where it was, and where it would be had nobody moved it: a page this copy doesn't know is the one
        // that is there, unless that is another's.
        const here = level.was && `${level.was}/${dirName}`
        let was = stuck.has(uuid) ? null : units.get(uuid) ?? null
        let place = was && placeOf(was)
        const other = here && pageAt.get(here)
        if (!place && here && (stuck.has(uuid) || !other || other === uuid || !live.has(other))) [was, place] = [here, placeOf(here)]
        if (place?.kind === 'mounted' || place?.kind === 'twice') continue
        if (place?.mount) {
          if (was !== here) continue // where a mount sits is `paths:`' to say
          out.homes.set(record, place.dir)
          walk(record.$children, { ...below, dir: place.mount.dir, mode: place.mount.childMode, was })
          continue
        }

        // What it is there: a directory, an `.md` page, or nothing its files can be (`site-project.js::placeOf`).
        const stays = place && was === here
        const form = place?.kind === 'folder' ? (files.levelMode(place.dir) ?? 'sections') : null
        const asked = knownMode(record)
        const isParent = asked ? asked === ATOMIC_PARENT : form === 'pages'
        const name = dirName.match(/^\[(.+)\]$/)?.[1] ?? dirName
        let kind = 'folder'
        if (stays) kind = place.kind
        else if (level.mode === 'pages' && (record.is_dynamic || !isParent)) {
          if (record.is_dynamic || mdPageCannotHold(record, { name, sourceLocale }).length) continue
          kind = 'md'
        }

        // Its number is its place among its siblings: it stays with it there, and goes with it nowhere else.
        let as = kind === 'md' ? `${name}.md` : dirName
        if (stays) as = basename(pathOf(place))
        else if (place?.kind === kind && level.was && dirname(was) === level.was) {
          const own = kind === 'md' ? parse(place.file).name : basename(place.dir)
          as = own.slice(0, own.length - parseNumericPrefix(own).name.length) + as
        }
        const to = join(level.dir, as)
        out.homes.set(record, kind === 'md' ? level.dir : to)
        if (units.has(uuid) && units.get(uuid) !== unit) out.addresses.push({ from: units.get(uuid), to: unit })
        // One that changes form there is written new, and its old files pruned (`leaveOldForm`).
        if (place?.kind === kind && !stays) {
          out.moves.set(uuid, { uuid, record, from: pathOf(place), to, was, here, now: unit, arrives: !level.was || dirname(was) !== level.was })
        }
        if (kind === 'md') continue
        const mode = form ?? (asked === ATOMIC_PARENT ? 'pages' : 'sections')
        if (mode === 'pages' && level.mode !== 'pages') out.modes.push(to)
        walk(record.$children, { ...below, dir: to, mode, was: place ? was : null })
      }
    }
    walk(pages, { unit: 'pages', route: '', was: 'pages', dir: pagesDir, mode: files.levelMode(pagesDir) ?? folderModeOf(pagesDir, 'sections') })
    return out
  }

  // The pages deleted in the app whose address one of these takes, each going whole: every page under it goes
  // too. ⛔ Never a directory the backend hasn't heard of, nor one holding a page a pull must not take.
  const goesFor = (moves) => {
    const out = new Set()
    for (const { here } of moves.values()) {
      const uuid = here && pageAt.get(here)
      const place = deleted(uuid) && placeOf(here)
      if (!place || place.kind === 'twice' || files.holds(pathOf(place))) continue
      const under = files.routes().filter((route) => isIn(route, routeOfUnit(here))).map((route) => known.get(route))
      if (under.every((one) => moves.has(one) || deleted(one))) out.add(uuid)
    }
    return out
  }
  // Those whose address isn't free: a page that stays has it, or something that is no page is at the path.
  const blocked = (moves) => {
    const goes = goesFor(moves)
    const leaving = new Set([...moves.values()].map(({ from }) => from).concat([...goes].map((uuid) => pathOf(placeOf(units.get(uuid))))).map(fileKey))
    const isLeft = (path) => leaving.has(fileKey(path)) || (dirname(path) !== path && isLeft(dirname(path)))
    const given = new Set()
    return [...moves.values()].filter(({ here, from, to }) => {
      const there = here && placeOf(here)
      const other = here && pageAt.get(here)
      const taken = there && pathOf(there) !== from && !moves.has(other) && !goes.has(other)
      const twice = given.has(to.toLowerCase()) // one directory, on a disk that tells no case apart
      given.add(to.toLowerCase())
      return taken || twice || (existsSync(to) && !isLeft(to))
    })
  }
  // One that can't go keeps the address it has, so look again until each that is left can.
  let next = plan()
  for (let left = blocked(next.moves); left.length; left = blocked(next.moves)) {
    for (const { uuid } of left) stuck.add(uuid)
    next = plan()
  }

  // ── And there it goes ────────────────────────────────────────────────────
  const moves = [...next.moves.values()].filter((move) => move.from !== move.to)
  const gone = moves.length ? [...goesFor(next.moves)].map((uuid) => ({ from: pathOf(placeOf(units.get(uuid))), was: units.get(uuid) })) : []
  const asides = new Map()
  const taken = []
  const go = (from, to) => {
    take(from, to)
    taken.push([from, to])
  }
  const done = () => {
    for (const aside of asides.values()) rmSync(aside, { recursive: true, force: true })
  }
  try {
    // Each steps aside first, the deepest before what holds it, so none is ever in another's way.
    const roots = [pagesDir, ...files.writable.values()].sort((a, b) => b.length - a.length)
    const leaving = [...moves, ...gone].sort((a, b) => b.from.length - a.from.length)
    leaving.forEach((one, i) => {
      const root = roots.find((dir) => isInside(one.from, dir))
      if (!asides.has(root)) asides.set(root, mkdtempSync(join(root, ASIDE)))
      one.aside = join(asides.get(root), String(i), basename(one.from))
      go(one.from, one.aside)
    })
    for (const move of moves) go(move.aside, move.to)
  } catch (err) {
    // The system won't let go of a file: every directory goes back where it was.
    for (const [from, to] of taken.reverse()) take(to, from)
    done()
    throw new Error(`Could not move a page's files to where the site has the page now: ${err.message}. They are where they were; close what has them open, and pull again.`)
  }
  // A directory in folder mode by the page it was under says so itself where it is not.
  for (const dir of next.modes) {
    if (existsSync(dir) && !existsSync(join(dir, 'folder.yml')) && folderModeOf(dir, 'sections') !== 'pages') writeFileSync(join(dir, 'folder.yml'), '')
  }
  // ⭐ A page's translations are kept by its address, so they follow it whatever becomes of its files.
  const mounts = [...segments].map(([from, to]) => ({ from: `pages/${from}`, to: `pages/${to}` }))
  const addresses = addressBook({ pages, units, moved: [...mounts, ...next.addresses], deleted: [...units].filter(([uuid]) => deleted(uuid)).map(([, unit]) => unit), sourceLocale })
  if (addresses.changed) {
    moveWholeTranslations(siteRoot, addresses.unitNow)
    // `/blog/:slug:hero`: the address, then the section.
    renameTranslatedPlaces(localesDir(siteRoot), (place) => {
      const at = place.startsWith('/') ? place.lastIndexOf(':') : -1
      return at > 0 ? (addresses.addressNow(place.slice(0, at)) ?? place.slice(0, at)) + place.slice(at) : place
    })
  }

  const unitNow = follower(moves.map(({ was, now }) => ({ from: was, to: now })), '/')
  const fileNow = follower([...moves, ...gone.map(({ from, aside }) => ({ from, to: aside }))], sep)
  // Each page's directory as the files had it, and the page: a file is with the nearest one it is in. It goes
  // where the pull takes that directory out (`site-project.js::prunePagesTree`): the page was deleted, or is
  // written elsewhere, or is none of the site's. A page held keeps its files, and so does what is under it.
  const pageOf = new Map(files.routes().filter((route) => files.page(route)?.kind === 'folder').map((route) => [files.page(route).dir, known.get(route)]))
  const nearest = (dir) => (pageOf.has(dir) ? dir : dirname(dir) === dir ? null : nearest(dirname(dir)))
  const kept = new Set(next.homes.values())
  const written = new Set([...next.homes.keys()].map((record) => record.$uuid))
  const goes = (dir) => {
    if (files.holds(dir) || kept.has(fileNow(dir))) return false
    const uuid = pageOf.get(dir)
    if (uuid) return deleted(uuid) || written.has(uuid)
    const above = nearest(dirname(dir))
    return !above || kept.has(fileNow(above)) || goes(above)
  }
  return {
    moved: moves.map(({ from, to }) => ({ from, to })),
    removed: gone.map(({ from }) => from),
    items: itemsNow(items, unitNow, gone),
    names: listNames(next, { units, live, deleted, sourceLocale, segments }),
    arrived: new Set([...next.moves.values()].filter(({ arrives }) => arrives).map(({ record }) => record)),
    homes: next.homes,
    addressNow: addresses.addressNow,
    fileNow,
    leaves: (path) => {
      const dir = prune && live.size > 0 ? nearest(dirname(path)) : null
      return dir !== null && goes(dir)
    },
    done,
  }
}

// Where a path is after these moves: the deepest one that holds it says.
function follower(moves, slash) {
  return (path) => {
    let last = null
    for (const move of moves) {
      if ((path === move.from || path.startsWith(move.from + slash)) && !(last?.from.length > move.from.length)) last = move
    }
    return last ? last.to + path.slice(last.from.length) : path
  }
}

// A directory or a file to another path, which may be on another disk: a mounted folder's.
function take(from, to) {
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch (err) {
    if (err.code !== 'EXDEV') throw err
    cpSync(from, to, { recursive: true })
    rmSync(from, { recursive: true })
  }
}

// What this copy last synced, by where its files have each unit now. A page that took another's address has it.
function itemsNow(items, unitNow, gone) {
  const stays = []
  const moved = []
  for (const [path, uuid] of Object.entries(items || {})) {
    const now = unitNow(path)
    if (now !== path) moved.push([now, uuid])
    else if (!gone.some(({ was }) => isIn(path, was))) stays.push([path, uuid])
  }
  return Object.fromEntries([...stays, ...moved])
}

// What each level's `pages:` list called a page that is called something else now, or is no longer there. The name
// of one that left stays for a page that came in its place.
function listNames({ levels, homes }, { units, live, deleted, sourceLocale, segments }) {
  const placed = new Set([...homes.keys()].map((record) => record.$uuid))
  const out = new Map()
  for (const { route, was, records } of levels) {
    if (!was) continue
    const here = new Map((records || []).map((record) => [record?.$uuid, pageDirName(record, sourceLocale)]))
    const came = new Set([...here].filter(([uuid]) => !units.has(uuid) || dirname(units.get(uuid)) !== was).map(([, name]) => name))
    const names = new Map(route ? [] : segments)
    for (const [uuid, unit] of units) {
      if (dirname(unit) !== was) continue
      const had = basename(unit)
      if (here.has(uuid)) {
        if (here.get(uuid) !== had) names.set(had, here.get(uuid))
      } else if (!came.has(had) && (deleted(uuid) || (live.has(uuid) && placed.has(uuid)))) names.set(had, null)
    }
    if (names.size) out.set(route, names)
  }
  return out
}

// Each page's address as the build gives it, `/about` or `/blog/:slug`, and `/` for the homepage: the one a page
// has now, by the one it had. In the files a translation is under it as directories, `pages/blog/[slug]`.
function addressBook({ pages, units, moved, deleted, sourceLocale }) {
  const home = (pages || []).find((page) => page?.is_index)
  const homeNow = home && `pages/${pageDirName(home, sourceLocale)}`
  const homeWas = units.get(home?.$uuid) ?? homeNow
  const served = (unit, homeUnit) => (homeUnit && isIn(unit, homeUnit) ? `pages${unit.slice(homeUnit.length)}` : unit)
  const moves = moved.map(({ from, to }) => ({ from: served(from, homeWas), to: served(to, homeNow) })).filter(({ from, to }) => from !== to && from !== 'pages')
  const unitNow = follower(moves, '/')
  const asUnit = (address) => `pages${address === '/' ? '' : address}`.replace(/\/:path\*/g, '/[...path]').replace(/\/:([^/]+)/g, '/[$1]')
  const asAddress = (unit) => unit.slice('pages'.length).replace(/\/\[\.\.\.path\]/g, '/:path*').replace(/\/\[([^\]]+)\]/g, '/:$1') || '/'
  return {
    changed: moves.length > 0,
    unitNow,
    addressNow: (address) => {
      const unit = asUnit(address)
      const now = unitNow(unit)
      if (now !== unit) return asAddress(now)
      return deleted.some((one) => isIn(unit, one)) ? null : address
    },
  }
}

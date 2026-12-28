// ⭐ A RECORD GIVEN ANOTHER IDENTIFIER IN THE APP TAKES IT IN THE FILES TOO: its file, and what its
// translations are kept under, as a page renamed there moves its file (`site-project.js::placeByUuid`).
//
// A record is named by its entry in the site's folder. A project keeps that name as its file's
// (`site/record-file.js`), and a push states it, so a file left with the name it had sends that name
// back: the owner's rename is undone on the live site, and the address their page has there with it.
//
// ⛔ Until 2026-12-28 a pull gave a new record's file its name and never moved one it already held. It
// said "Your files already hold what the backend has", and the next push of any record put the old
// address back (measured on a local backend, a day after the owner changed it). It also wrote every
// reference to that record by its new name, which no file here had.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, sep } from 'node:path'
import { FREEFORM_MANIFEST } from '../i18n/locales.js'
import { buildFreeformRecordPath } from '../i18n/freeform.js'
import { schemaForPoolDirs } from '../site/entity-pool.js'
import { jsonObjectText, localesDir, topLevelKeyOrder } from './locale-sync.js'

const RECORD_EXTENSIONS = ['.md', '.yml', '.yaml', '.json']

/**
 * Whether a name can be a record's file: one the records directory reads back as that name. A name
 * holding a slash is a path, and the directory leaves out what starts with `_` or `.`.
 *
 * @param {*} name
 * @returns {boolean}
 */
export function isRecordFileName(name) {
  return typeof name === 'string' && name.trim() !== '' && !/[/\\\0]/.test(name) && !/^[._]/.test(name)
}

/**
 * Give each record's file the name the site's folder gives the record.
 *
 * A name is free unless a record's file beside it has it and keeps it, whatever that file's format, so
 * two records can trade names. A file whose name is taken, or that no file can have, stays as it is
 * and is returned in `left`, with the file that has the name.
 *
 * @param {object} params
 * @param {string} params.siteRoot
 * @param {string} params.recordsRoot - the records directory, absolute
 * @param {Array<{ path: string, name: string }>} params.wanted - each record's file, and its name
 * @returns {{ renamed: Array<{ from: string, to: string }>, left: Array<{ path: string, name: string, by: string|null }> }}
 */
export function followRecordNames({ siteRoot, recordsRoot, wanted }) {
  const left = []
  let moves = []
  for (const { path, name } of wanted) {
    const ext = extname(path)
    // A disk may keep an accented name decomposed: the same name.
    if (basename(path, ext).normalize('NFC') === String(name).normalize('NFC')) continue
    if (isRecordFileName(name)) moves.push({ from: path, to: join(dirname(path), name + ext) })
    else left.push({ path, name, by: null })
  }

  // One left where it is keeps its own name taken, so look again until nothing more is.
  for (let again = true; again; ) {
    const leaving = new Set(moves.map((m) => fileKey(m.from)))
    const given = new Map()
    const free = moves.filter((m) => {
      const stem = stemOf(m.to)
      const by = given.get(stem.toLowerCase()) ?? holderOf(stem, leaving)
      if (by) left.push({ path: m.from, name: basename(stem), by })
      else given.set(stem.toLowerCase(), m.from)
      return !by
    })
    again = free.length !== moves.length
    moves = free
  }

  moveFiles(moves)
  if (moves.length) followTranslations({ siteRoot, recordsRoot, moves })
  return { renamed: moves, left }
}

const stemOf = (path) => join(dirname(path), basename(path, extname(path)))

function fileKey(path) {
  const { dev, ino } = statSync(path)
  return `${dev}:${ino}`
}

/** The record files there with this name, whatever their format: `stem` is the path without its extension. */
export const recordFilesNamed = (stem) => RECORD_EXTENSIONS.map((ext) => stem + ext).filter((path) => existsSync(path))

// The file of a record that has this name and is not leaving it.
const holderOf = (stem, leaving) => recordFilesNamed(stem).find((path) => !leaving.has(fileKey(path))) ?? null

// Each file steps aside first where a name is still held by one that is leaving it: two records that
// trade names, or one whose name changes only in case, on a disk that tells no case apart.
function moveFiles(moves) {
  const crowded = moves.some((m) => existsSync(m.to))
  const from = moves.map((m, i) => {
    if (!crowded) return m.from
    const aside = join(dirname(m.from), `.${i}-${basename(m.from)}`)
    renameSync(m.from, aside)
    return aside
  })
  moves.forEach((m, i) => renameSync(from[i], m.to))
}

// A record's translations are kept under its place, `<directory>/<name>`: an entry's override for one
// record (`locales/records/{locale}.json`), what a pull keeps for the push to send back
// (`locales/records/_kept.json`), and a text translated as a whole, in a file of its own
// (`locales/freeform/{locale}/records/…`) with the source it was made from (`.manifest.json`).
function followTranslations({ siteRoot, recordsRoot, moves }) {
  const places = new Map()
  const bodies = new Map()
  for (const { from, to } of moves) {
    const dirs = relative(recordsRoot, dirname(from)).split(sep).filter(Boolean)
    const [was, now] = [from, to].map((p) => basename(p, extname(p)))
    places.set([...dirs, was].join('/'), [...dirs, now].join('/'))
    const schema = schemaForPoolDirs(dirs)
    const [bodyWas, bodyNow] = [was, now].map((name) => buildFreeformRecordPath(schema, name))
    if (bodyWas && bodyNow) bodies.set(bodyWas, bodyNow)
  }

  const recordsDir = localesDir(siteRoot, 'records')
  for (const name of filesIn(recordsDir)) {
    if (name.endsWith('.json')) editJson(join(recordsDir, name), (key, value) => [places.get(key) ?? key, atPlaces(value, places)])
  }

  const freeform = join(localesDir(siteRoot), 'freeform')
  for (const locale of filesIn(freeform)) {
    const dir = join(freeform, locale)
    const held = [...bodies].filter(([was]) => existsSync(join(dir, was)))
    const leaving = new Set(held.map(([was]) => fileKey(join(dir, was))))
    // One that a file of another record is in the way of stays: the pull writes that place itself.
    const moved = held.filter(([, now]) => !existsSync(join(dir, now)) || leaving.has(fileKey(join(dir, now))))
    if (!moved.length) continue
    for (const [, now] of moved) mkdirSync(dirname(join(dir, now)), { recursive: true })
    moveFiles(moved.map(([was, now]) => ({ from: join(dir, was), to: join(dir, now) })))
    const names = new Map(moved)
    editJson(join(dir, FREEFORM_MANIFEST), (key, value) => [names.get(key) ?? key, value])
  }
}

// A translation entry with the places it names moved: an override's, and an outdated row's.
function atPlaces(entry, places) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
  const out = { ...entry }
  for (const part of ['overrides', 'outdated']) {
    const map = entry[part]
    if (map && typeof map === 'object' && Object.keys(map).some((key) => places.has(key))) {
      out[part] = Object.fromEntries(Object.entries(map).map(([key, value]) => [places.get(key) ?? key, value]))
    }
  }
  return out
}

function filesIn(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

// Rewrite a JSON object's entries in their order, only where one changed.
function editJson(path, edit) {
  let text
  let data
  try {
    text = readFileSync(path, 'utf8')
    data = JSON.parse(text)
  } catch {
    return // absent, or not ours to repair
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  const order = topLevelKeyOrder(text).filter((key) => key in data)
  const next = order.map((key) => edit(key, data[key]))
  const same = next.every(([key, value], i) => key === order[i] && JSON.stringify(value) === JSON.stringify(data[key]))
  if (!same) writeFileSync(path, jsonObjectText(next))
}

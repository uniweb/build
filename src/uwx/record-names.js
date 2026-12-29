// ⭐ A RECORD GIVEN ANOTHER IDENTIFIER IN THE APP TAKES IT IN THE FILES TOO: its file, and what its
// translations are kept under, as a page renamed there takes its directory with it (`page-moves.js`).
//
// A record is named by its entry in the site's folder. A project keeps that name as its file's
// (`site/record-file.js`), and a push states it, so a file left with the name it had sends that name
// back: the owner's rename is undone on the live site, and the address their page has there with it.
//
// ⛔ Until 2026-12-28 a pull gave a new record's file its name and never moved one it already held. It
// said "Your files already hold what the backend has", and the next push of any record put the old
// address back (measured on a local backend, a day after the owner changed it). It also wrote every
// reference to that record by its new name, which no file here had.

import { existsSync } from 'node:fs'
import { basename, dirname, extname, join, relative, sep } from 'node:path'
import { buildFreeformRecordPath } from '../i18n/freeform.js'
import { schemaForPoolDirs } from '../site/entity-pool.js'
import { localesDir } from './locale-sync.js'
import { fileKey, moveFiles, moveWholeTranslations, renameTranslatedPlaces } from './followed-translations.js'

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

/** The record files there with this name, whatever their format: `stem` is the path without its extension. */
export const recordFilesNamed = (stem) => RECORD_EXTENSIONS.map((ext) => stem + ext).filter((path) => existsSync(path))

// The file of a record that has this name and is not leaving it.
const holderOf = (stem, leaving) => recordFilesNamed(stem).find((path) => !leaving.has(fileKey(path))) ?? null

// A record's translations are kept under its place, `<directory>/<name>`: an entry's override for one
// record (`locales/records/{locale}.json`), what a pull keeps for the push to send back
// (`locales/records/_kept.json`), and a text translated as a whole (`locales/freeform/{locale}/records/…`).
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

  renameTranslatedPlaces(localesDir(siteRoot, 'records'), (place) => places.get(place))
  moveWholeTranslations(siteRoot, (body) => bodies.get(body))
}

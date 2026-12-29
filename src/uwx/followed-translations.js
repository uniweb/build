// ⭐ WHAT IS TRANSLATED AT A PLACE FOLLOWS IT when a page or a record takes another in the app
// (`page-moves.js`, `record-names.js`). Two things name one:
//
//   · a text translated as a whole, in a file of its own (`locales/freeform/{locale}/…`), with the source it
//     was made from (`.manifest.json`);
//   · an entry's words for one place alone (its `overrides`, and its `outdated` rows), and what a pull keeps
//     for the push to send back (`_kept.json`).
//
// Left where they were, the first would translate nothing, and the second would be read by no one.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { FREEFORM_MANIFEST } from '../i18n/locales.js'
import { jsonObjectText, localesDir, topLevelKeyOrder } from './locale-sync.js'

/** A file by what it is on disk: one name in two spellings, where the disk tells no case apart, is one file. */
export function fileKey(path) {
  const { dev, ino } = statSync(path)
  return `${dev}:${ino}`
}

/**
 * Give files other names. Each steps aside first where a name is still held by one that is leaving it: two
 * that trade names, or one whose name changes only in case.
 *
 * @param {Array<{ from: string, to: string }>} moves
 */
export function moveFiles(moves) {
  const crowded = moves.some((m) => existsSync(m.to))
  const from = moves.map((m, i) => {
    if (!crowded) return m.from
    const aside = join(dirname(m.from), `.${i}-${basename(m.from)}`)
    renameSync(m.from, aside)
    return aside
  })
  moves.forEach((m, i) => renameSync(from[i], m.to))
}

/**
 * Move each text translated as a whole to where it is now, in every language.
 *
 * @param {string} siteRoot
 * @param {(path: string) => string|undefined} now - where the text at a path of a language's folder is now
 *   (`pages/about/hero.md`), or nothing for one that stays
 */
export function moveWholeTranslations(siteRoot, now) {
  const freeform = join(localesDir(siteRoot), 'freeform')
  for (const locale of entriesOf(freeform)) {
    const dir = join(freeform, locale)
    const names = filesBelow(dir).map((was) => [was, now(was)]).filter(([was, is]) => is && is !== was)
    const leaving = new Set(names.map(([was]) => fileKey(join(dir, was))))
    // One that another text is in the way of stays: the pull writes that place itself.
    const moved = names.filter(([, is]) => !existsSync(join(dir, is)) || leaving.has(fileKey(join(dir, is))))
    if (!moved.length) continue
    for (const [, is] of moved) mkdirSync(dirname(join(dir, is)), { recursive: true })
    moveFiles(moved.map(([was, is]) => ({ from: join(dir, was), to: join(dir, is) })))
    const given = new Map(moved)
    editJson(join(dir, FREEFORM_MANIFEST), (key, value) => [given.get(key) ?? key, value])
  }
}

/**
 * Name each place as it is now in the translations a folder of `locales/` holds.
 *
 * @param {string} dir
 * @param {(place: string) => string|undefined} now - what a place is called now, or nothing for one that stays
 */
export function renameTranslatedPlaces(dir, now) {
  for (const name of entriesOf(dir)) {
    if (name.endsWith('.json')) editJson(join(dir, name), (key, value) => [now(key) ?? key, atPlaces(value, now)])
  }
}

// A translation entry with the places it names renamed: an override's, and an outdated row's.
function atPlaces(entry, now) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
  const out = { ...entry }
  for (const part of ['overrides', 'outdated']) {
    const map = entry[part]
    if (map && typeof map === 'object' && Object.keys(map).some((key) => now(key))) {
      out[part] = Object.fromEntries(Object.entries(map).map(([key, value]) => [now(key) ?? key, value]))
    }
  }
  return out
}

function entriesOf(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

// Every file below a folder, by its path from it. `.manifest.json` is not one of them.
function filesBelow(top, dir = top) {
  return entriesOf(dir).filter((name) => !name.startsWith('.')).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesBelow(top, path) : [relative(top, path).split(sep).join('/')]
  })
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

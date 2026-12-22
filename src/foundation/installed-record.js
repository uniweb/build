/**
 * ⭐ WHETHER WHAT IS INSTALLED FOR A FOUNDATION IS WHAT IT WAS BUILT WITH. A foundation bundles kit and
 * every other package it imports, so an update inside a declared range (`pnpm update`, or `uniweb
 * update` moving the lockfile alone) makes its `dist/` old with no file of its own changed. ⛔ Until
 * 2026-12-22 nothing saw that: a site build prerendered pages with the old kit's markup beside
 * JavaScript with the new one's, and `uniweb register` uploaded the old bundle.
 *
 * The package manager keeps its own record of what the last install put in place. A build keeps the
 * digest of that record in `dist/meta/installed.json`, which nothing uploads or fingerprints (`meta/`
 * is left out of both), and the two differ once an install has changed something. Measured on pnpm
 * 10.30 and npm 10.9: the record is the same bytes after an install that changes nothing, and after
 * `node_modules` is deleted and installed again.
 *
 * ⚖️ THE WHOLE INSTALL, not the packages this foundation bundles: one that changes anything has each
 * foundation of the workspace rebuilt once, when it is next used. ⛔ The times in `node_modules` are no
 * way to tell which moved, though each package put in place gets a new one: npm may take away the copy
 * a foundation had to itself, and leave it the workspace's, put there long before. A kit update went
 * unseen that way.
 *
 * @module @uniweb/build/foundation/installed-record
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

// What each package manager writes of an install, in the `node_modules` of the workspace's root: pnpm a
// copy of the lockfile it installed from, npm its hidden lockfile.
const RECORDS = ['node_modules/.pnpm/lock.yaml', 'node_modules/.package-lock.json']

const keptAt = (distDir) => join(distDir, 'meta', 'installed.json')

const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** The record of the install a package gets its dependencies from: the nearest, up the folders, or null. */
function recordFor(packageDir) {
  for (let dir = resolve(packageDir); ; dir = dirname(dir)) {
    const found = RECORDS.map((record) => join(dir, record)).find((file) => existsSync(file))
    if (found || dirname(dir) === dir) return found ?? null
  }
}

/**
 * Keep, in a foundation's `dist/`, what is installed as it is built.
 *
 * @param {string} packageDir - the foundation's folder, the one its package.json is in
 * @param {string} distDir
 */
export function recordInstalled(packageDir, distDir) {
  const file = recordFor(packageDir)
  if (!file) {
    rmSync(keptAt(distDir), { force: true })
    return
  }
  mkdirSync(dirname(keptAt(distDir)), { recursive: true })
  const record = relative(resolve(packageDir), file).split(sep).join('/')
  writeFileSync(keptAt(distDir), `${JSON.stringify({ record, sha256: digest(file) }, null, 2)}\n`)
}

/**
 * Whether an install has changed something since a foundation was built.
 *
 * It asks after the file the build named, so a build and a CLI of two versions never disagree on which
 * one to read, which would rebuild the foundation every time.
 *
 * @param {string} packageDir - the foundation's folder, the one its package.json is in
 * @param {string} distDir
 * @returns {boolean} false too for a build that kept nothing: there is nothing to compare
 */
export function installedChanged(packageDir, distDir) {
  let kept
  try {
    kept = JSON.parse(readFileSync(keptAt(distDir), 'utf8'))
  } catch {
    return false
  }
  if (typeof kept?.record !== 'string') return false
  try {
    return digest(resolve(packageDir, kept.record)) !== kept.sha256
  } catch {
    return true
  }
}

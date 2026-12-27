/**
 * A module as its file reads NOW.
 *
 * Node keeps a module by its URL for as long as the process runs, so a dev server that imports an edited
 * file again is handed what it read at first. The URL carries the file's content here: an unchanged file
 * is the module already loaded, and an edited one is read again. A module that the file itself imports is
 * still the one Node holds, until a restart.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

/**
 * @param {string} file - absolute path
 * @param {string} [source] - its text, where the caller has read it
 * @returns {Promise<Object>} the module
 */
export async function importAsWritten(file, source) {
  const version = createHash('sha1').update(source ?? (await readFile(file, 'utf8'))).digest('hex').slice(0, 16)
  return import(`${pathToFileURL(file).href}?content=${version}`)
}

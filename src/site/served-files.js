/**
 * WHICH FILES A SITE'S DEV SERVER MAY SERVE — what a build of the site reads, and nothing kept private.
 *
 * Vite serves a module, and whatever a module imports or a stylesheet names, wherever the file is
 * (since 8.4: `../vite-version.js`). Any other file it serves only from `server.fs.allow`, so that
 * list holds what Vite can't see a page needs:
 *
 *   - ⭐ THE PROJECT: the workspace the site is in, or the site's own folder where there is none.
 *   - ⭐ EACH PACKAGE OUTSIDE IT WHOSE CODE A PAGE LOADS, from when it loads: a foundation or a library
 *     in another folder, a package its manager keeps in a store. Code can name a file without
 *     importing it, `new URL('./map.png', import.meta.url)`, which a build ships and Vite refuses.
 *   - ⭐ EACH FILE OUTSIDE IT THE CONTENT NAMES, the file alone: a picture beside a page in a mounted
 *     directory (`dev-media.js`).
 *   - What the site's own `server.fs` lists, added to these (`config.js`).
 *
 * ⛔ Until 2026-12-19 it was the folder that holds the site, and each folder found refused was added
 * to it: mounted directories, libraries. That folder is the project in one layout of four. With
 * several sites it held neither the foundation nor the packages, so `import('./x.svg?raw')` failed
 * and `import('./x.mjs?url')` gave the file's own exports, with nothing said. And for a site in no
 * workspace it was whatever the parent folder holds, a home folder included.
 *
 * What is refused is refused wherever it is (`REFUSED_FILES`), so a wider list serves no secret of it.
 */

import { readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { workspaceRootOf } from './workspace-extension.js'

/**
 * Never served: Vite's own list, which a list of ours replaces, and each site's `.uniweb/`, which
 * holds the dev server's token (`dev-server.js`) and the forms sent to it.
 */
export const REFUSED_FILES = Object.freeze([
  '.env',
  '.env.*',
  '*.{crt,pem,key,p12,pfx,cer,der}',
  '.npmrc',
  '.yarnrc.yml',
  '**/.git/**',
  '**/.uniweb/**'
])

/** As Vite writes a path: forward slashes on every platform. */
const normal = (path) => path.split(sep).join('/')

const isInside = (dir, path) => path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`)

const realpathOr = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * The dev server's `server.fs`.
 *
 * @param {string} siteRoot
 * @returns {{ allow: string[], deny: string[] }}
 */
export function servedFiles(siteRoot) {
  const project = workspaceRootOf(siteRoot) ?? siteRoot
  // As the site was reached, and as Vite names it: by its real path.
  return { allow: [...new Set([project, realpathOr(project)])], deny: [...REFUSED_FILES] }
}

/**
 * Add a file or a folder to the list a running server reads, unless it already holds it.
 *
 * @param {string[]} allow - the resolved config's `server.fs.allow`
 * @param {string} path
 */
export function allowPath(allow, path) {
  const wanted = normal(path)
  if (!allow.some((held) => isInside(held, wanted))) allow.push(wanted)
}

/** The package a file belongs to: the nearest folder above it whose package.json names one. */
function packageOf(file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    try {
      if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name) return dir
    } catch {
      // none here, or one that can't be read
    }
    if (dirname(dir) === dir) return null
  }
}

/**
 * Under `uniweb dev`, each package outside the served folders is added as a page loads its code.
 *
 * @returns {import('vite').Plugin}
 */
export function servedPackages() {
  let allow
  let site
  return {
    name: 'uniweb:served-packages',
    apply: 'serve',
    configResolved(config) {
      allow = config.server.fs.allow
      site = normal(realpathOr(config.root))
    },
    transform(code, id) {
      const file = id.split('?')[0]
      if (this.environment.name !== 'client' || !isAbsolute(file)) return
      if (allow.some((held) => isInside(held, normal(file)))) return
      const dir = packageOf(file)
      // ⛔ Never one that holds the site: a stray package.json in a home folder is such a package.
      if (dir && !isInside(normal(dir), site)) allowPath(allow, dir)
    }
  }
}

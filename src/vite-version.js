/**
 * The Vite this build runs on, and what to say where a project has an older one.
 *
 * ⭐ ONE VERSION LINE, SAID WHERE IT FAILS. A package manager only warns that a peer is unmet, so a
 * project that moved its `@uniweb/*` packages and not its Vite would meet this build on the old
 * one: a foundation stops on a function that isn't there, and a dev server starts and then refuses
 * files a page needs. `uniweb update` moves Vite and its plugins along with the framework's
 * packages, so the message names it.
 *
 * ⭐ 8.4, not 8.0: from 8.4 the dev server serves what an import reaches, wherever it is
 * (`site/served-files.js` lists only the rest).
 */

/** The oldest Vite the build runs on, `[major, minor]`. The peer range in package.json says the same. */
export const MIN_VITE = Object.freeze([8, 4])

/**
 * @param {string} version - Vite's, `x.y.z`
 * @returns {boolean}
 */
export function isSupportedVite(version) {
  const [major, minor] = String(version).split('.').map(Number)
  return major > MIN_VITE[0] || (major === MIN_VITE[0] && minor >= MIN_VITE[1])
}

/**
 * Vite, as this package resolves it: the project's.
 *
 * @returns {Promise<typeof import('vite')>}
 * @throws {Error} naming the command that moves it, when it is older than the build needs
 */
export async function requireVite() {
  const vite = await import('vite')
  if (!isSupportedVite(vite.version)) {
    throw new Error(
      `This version of @uniweb/build needs Vite ${MIN_VITE.join('.')} or later, and the project has ${vite.version}. ` +
        'Run `npx uniweb@latest update --yes` in the project: it moves Vite and its plugins with the framework\'s packages.'
    )
  }
  return vite
}

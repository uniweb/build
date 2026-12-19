/**
 * Where a site's foundation lives — the ONE resolver for a `site.yml::foundation`
 * declaration.
 *
 * ## Why this is a leaf and not part of the Vite config
 *
 * It began in `./config.js`, which imports a Vite plugin. That made it unreachable
 * from any lane that must not pull Vite — and the sync lane, needing exactly this
 * answer, grew its own weaker copy instead (`../uwx/records.js`), which read
 * `package.json` `dependencies.foundation`: a key no current template produces, so
 * it returned null for every scaffolded site. A third copy in the CLI describes
 * itself as mirroring "a subset of" this one.
 *
 * Three implementations of one question, none of which agreed, and the cause was
 * a pure function sitting behind a bundler import. So it moved here, with no
 * dependency beyond `node:fs`, `node:path` and the leaf package classifier, the
 * same reason `@uniweb/core`'s `route-match` and `data-paths` are leaves.
 *
 * ## What it answers, and what it refuses
 *
 * A site names its foundation; it does not name a path. This turns that name into
 * a location, or says it is a URL, or refuses — loudly — when the declaration is a
 * shape we do not support.
 *
 * ⛔ **A site's `package.json` is CLI scaffolding, not part of the site.** The
 * `file:` dep is consulted, but keyed by the DECLARED name from `site.yml` — the
 * declaration leads, and the manifest is one of the places an answer may be found.
 * Reversing that (starting from the manifest) is what the weaker copies did.
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { foundationCssUrl } from '@uniweb/core/page-shell'
import { classifyPackage } from '../utils/classify-package.js'

/**
 * A folder found by NAME rather than named outright — a sibling of the site, or
 * `foundations/<name>` — is the foundation only if it is one. A `file:` dep names
 * its folder outright and is taken as written.
 *
 * ⛔ Until 2026-10-13 any folder of the right name passed. In a workspace holding
 * `foundations/blog` and `sites/blog`, the site `sites/blog` resolved its
 * foundation to ITSELF, and `sites/main` resolved it to the other site — while
 * each site's `file:` dep named `foundations/blog` correctly, one check too late.
 */
function isFoundationDir(dir) {
  return existsSync(dir) && classifyPackage(dir) === 'foundation'
}

/**
 * A catalog ref — `@org/name@version` — in its parts, or null for anything else.
 *
 * The grammar lives here once: `detectFoundationType` refuses a ref for a build, and a
 * site's sync reads the ref's scope to qualify its `@/x` refs (`uwx/self-scope.js`).
 *
 * @param {unknown} value
 * @returns {{ scope: string, name: string, version: string }|null} `scope` as `@org`
 */
export function parseCatalogRef(value) {
  const m = typeof value === 'string' ? /^@([a-z0-9_-]+)\/([a-z0-9_-]+)@(.+)$/.exec(value) : null
  return m ? { scope: `@${m[1]}`, name: m[2], version: m[3] } : null
}

/**
 * Detect foundation type from the foundation config value
 *
 * Foundations are runtime federated modules, never npm packages — there is
 * no fall-through to `node_modules`. A foundation reference resolves to one
 * of two types:
 *
 *   - `'local'` — workspace-local source (sibling directory, file: dep, or
 *     `../../foundations/<name>/`). The build inlines or runtime-links it
 *     depending on the operating mode.
 *   - `'url'`  — loaded by URL at runtime: an `https://…` URL, or the object
 *     form's `url`. A catalog ref (`@org/name@ver`) is refused, since where one
 *     is served is the host's to say — except under `uniweb dev`, which is
 *     handed the answer (`served`). ⛔ *Until 2026-10-19 this listed a catalog
 *     ref as a URL shape, "resolved against the registry CDN".*
 *
 * Versionless registry refs (`@org/name`) are rejected with a specific error —
 * they were a silent fall-through before. Versionless names that don't match
 * any local resolution path are also rejected, with guidance toward the right
 * shape.
 *
 * @param {string|Object} foundation - Foundation config from site.yml
 * @param {string} siteRoot - Path to site directory
 * @param {Object} [options]
 * @param {{ ref: string, url: string, cssUrl?: string|null }|null} [options.served] - where a
 *   catalog ref is served, for a preview: the answer `uniweb dev` read from the backend the site
 *   is on (`./preview.js`). Honored for the ref it names and no other.
 * @returns {{ type: 'local'|'url', name?: string, url?: string, cssUrl?: string, path?: string, served?: string }}
 * @throws {Error} when the declaration shape is invalid (versionless registry
 *   ref, unknown name with no local match, etc.)
 */
export function detectFoundationType(foundation, siteRoot, { served = null } = {}) {
  // Object form with explicit URL
  if (foundation && typeof foundation === 'object') {
    if (foundation.url) {
      return {
        type: 'url',
        url: foundation.url,
        cssUrl: foundation.css || foundation.cssUrl || foundationCssUrl(foundation.url)
      }
    }
    // Object form with name
    foundation = foundation.name || 'foundation'
  }

  // String form
  const name = foundation || 'foundation'

  // Check if it's a URL
  if (name.startsWith('http://') || name.startsWith('https://')) {
    // Its stylesheet is where every foundation build writes it. ⛔ Until 2026-12-19 this guessed
    // `entry.css`, beside the entry, so a site naming its foundation by address had no styles.
    return {
      type: 'url',
      url: name,
      cssUrl: foundationCssUrl(name)
    }
  }

  // Catalog registry ref: `@org/name@version`.
  //
  // A build does NOT turn this into a URL. Where a foundation is served is the
  // host's to say — a serve location is READ (from backend discovery, or from an
  // upload plan's `serve_base`), never reconstructed. `@uniweb/cli`'s
  // DISCOVERY_DEFAULTS carries no serve-root default for exactly this reason.
  // A build is offline and backend-optional by design, so it has nothing to ask.
  //
  // A ref names a foundation in the Uniweb platform's catalog, and `uniweb
  // publish` — the verb reserved for that target — has the platform resolve it,
  // running no vite build. That is one hosting target among many. The others
  // reach a host through `uniweb deploy --host=<adapter>` or `uniweb export`,
  // and both need a concrete URL, which the site declares: the runtime accepts
  // any URL, from any host.
  //
  // Until 2026-08-04 this returned `{base}/foundations/{ns}/{name}/{ver}/foundation.js`
  // against a hardcoded host, overridable only through an env var that did not
  // match the documented backend selection — so `--backend`, `uniweb login
  // --backend` and the documented env var all left it pinned — and the artifact
  // names were the pre-`entry.js` ones the build stopped emitting.
  if (parseCatalogRef(name)) {
    // ⭐ A PREVIEW is handed the answer instead of guessing it: `uniweb dev` asks the backend
    // the site is on where this version is served, for its one dev server. The answer names
    // the ref it is for, so it resolves the DECLARED foundation and can substitute no other.
    if (served?.url && served.ref === name) {
      return { type: 'url', url: served.url, cssUrl: served.cssUrl || foundationCssUrl(served.url), served: name }
    }
    if (served?.ref) {
      throw new Error(
        `This dev server was handed where "${served.ref}" is served, and site.yml names "${name}".\n` +
          `Restart \`uniweb dev\`, which asks for the foundation site.yml names.`
      )
    }
    throw new Error(
      [
        `Foundation "${name}" is a catalog ref, and a build cannot resolve it to a URL.`,
        `Where a foundation is served is the host's to declare, so the build does not guess it.`,
        ``,
        `  • Previewing the site? Run \`uniweb dev\`, which asks the backend the site is on`,
        `    where this version is served — and says so when that backend does not tell it.`,
        ``,
        `  • Deploying to another host (\`uniweb deploy --host=<adapter>\`), or taking`,
        `    the build anywhere (\`uniweb export\`)? Declare the served URL in site.yml —`,
        `    the runtime accepts any URL, from any host:`,
        ``,
        `      foundation: https://<host>/<path>/entry.js`,
        ``,
        `    or the object form when the stylesheet sits elsewhere:`,
        ``,
        `      foundation: { url: 'https://…/entry.js', cssUrl: 'https://…/assets/style.css' }`,
        ``,
        `  • Iterating locally?`,
        `    Reference the workspace foundation by package name.`,
        ``,
        `  • Targeting the Uniweb platform?`,
        `    \`uniweb publish\` has the platform resolve the ref — no build-time URL needed.`
      ].join('\n')
    )
  }

  // Versionless scoped names (`@org/name`) are valid as *handles* — they
  // resolve through the local checks below (file: dep,
  // workspace sibling) when the developer is iterating locally on a
  // foundation that will eventually be published as `@org/name@ver`.
  // For example:
  //   site.yml:     foundation: '@acme/marketing'
  //   package.json: "@acme/marketing": "file:../../foundations/marketing"
  // The file: dep check below picks it up. If no local resolution exists
  // either, the function throws below with a "missing version" hint.

  // Check if it's a local workspace sibling (directory name matches package name)
  const localPath = resolve(siteRoot, '..', name)
  if (isFoundationDir(localPath)) {
    return {
      type: 'local',
      name,
      path: localPath
    }
  }

  // Check if it's a file: dependency (co-located projects where dir name ≠ package name)
  // e.g. "marketing-foundation": "file:../foundation" in marketing/site/package.json
  try {
    const pkg = JSON.parse(readFileSync(resolve(siteRoot, 'package.json'), 'utf8'))
    const dep = pkg.dependencies?.[name]
    if (dep && dep.startsWith('file:')) {
      const filePath = resolve(siteRoot, dep.slice(5))
      if (existsSync(filePath)) {
        return {
          type: 'local',
          name,
          path: filePath
        }
      }
    }
  } catch {}

  // Check in foundations/ directory (for multi-site projects)
  const foundationsPath = resolve(siteRoot, '..', '..', 'foundations', name)
  if (isFoundationDir(foundationsPath)) {
    return {
      type: 'local',
      name,
      path: foundationsPath
    }
  }

  // Versionless scoped name that didn't resolve locally — likely a typo
  // or a missing file: dep. Give a specific hint distinguishing the two
  // common causes (forgot @version vs. forgot to wire the file: dep).
  if (/^@[a-z0-9_-]+\//.test(name)) {
    throw new Error(
      `site.yml foundation: '${name}' did not resolve to a local source and no version was specified.\n` +
      `If this is a workspace-local foundation, add it to the site's package.json:\n` +
      `  "dependencies": { "${name}": "file:../path/to/foundation" }\n` +
      `If this is a published catalog ref, include the version: '${name}@<version>' (e.g. '${name}@0.1.2').`
    )
  }

  // Foundations are not npm packages. If we get here, the declaration
  // didn't match a workspace sibling, a `file:` dep, a foundations/ entry,
  // a registry ref, or a URL — none of the supported shapes. Fail with
  // guidance rather than fall through to a node_modules lookup that will
  // produce a confusing error later in the build.
  const notFoundations = [localPath, foundationsPath].filter((dir) => existsSync(dir))
  throw new Error(
    `site.yml foundation: '${name}' did not resolve.\n` +
    `Foundations must be one of:\n` +
    `  - a foundation next to the site, in a folder named '${name}'\n` +
    `  - a 'file:' dep in the site's package.json\n` +
    `  - a foundation in '../../foundations/${name}'\n` +
    `  - a versioned registry ref: '@org/${name}@<version>'\n` +
    `  - a full URL: 'https://...'\n` +
    (notFoundations.length
      ? `${notFoundations.join(' and ')} ${notFoundations.length > 1 ? 'exist' : 'exists'}, but not as a foundation package.\n`
      : '') +
    `Foundations are runtime federated modules, not npm packages — there is no fall-through to node_modules.`
  )
}

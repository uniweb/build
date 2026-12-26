import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { asyncHandler } from './async-handler.js'
import { forwardRequest, problem } from './forward.js'

/**
 * Where `uniweb dev` answers the site's `backend` service when `$devBackend` names an engine,
 * forwarding each request to it. The dev server is the host here, so the address is its own.
 */
export const DEV_API_ADDRESS = '/_api'

/**
 * Forward a site's `backend` service to the engine that answers it on this machine.
 *
 * A site that talks to a backend needs one running to be developed against, and making that
 * a live deployment is slow, costs money, and puts a shared database behind a developer's
 * experiments. So a site names an **engine on this machine**, and in `uniweb dev` the dev
 * server forwards the site's `backend` service to it:
 *
 * ```yaml
 * # site.yml
 * services:
 *   backend: true                          # ask your host for it (in production)
 * $devBackend: http://localhost:1234/api   # in `uniweb dev`, forward /_api/* here
 * ```
 *
 * ⭐ THE DEV SERVER SUPPLIES THE ADDRESS [Diego, 2026-10-06]. In `uniweb dev` it is
 * the host, so where it answers is its own to choose — `DEV_API_ADDRESS` — and the
 * plugin puts that address in the dev payload's `config.backend`, the site tier
 * `resolveService` reads when no host speaks. ⛔ *Until then the site wrote it, as a
 * top-level `api: /_api` "the same in development and in production" — an address
 * that, under `services:`, would read as "the site brings its own backend" and ask the
 * host to turn its own off.* ⛔ *And until 2026-10-07 the service was `api` and this
 * key `$devApi`; both are refused by those names now — `services.api` by
 * `refuseUnreadableServices`, `$devApi` by `refuseRetiredServiceKeys`.*
 *
 * Each request under `/_api` goes to the address, `/_api/<rest>` → `<address>/<rest>`
 * (`./forward.js`): the page stays same-origin, so the engine needs no CORS, and a cookie it
 * sets is kept first-party on the dev server's origin. The developer writes the whole
 * address, and nothing here composes a route onto it. The request carries the address's
 * origin as its `Origin`, the origin a site's backend is reached from in production, where
 * it answers on the site's own. `uniweb engine setup` sets an engine up and writes its
 * address here.
 *
 * An engine holds the foundation's types as `register` stored them, `@<scope>/x`, so the
 * working copy is stamped with its scope, as a build is (`foundation/scope-define.js`, through
 * `DEV_BACKEND_ADDRESS_MARKER`), and sends full names.
 *
 * ⛔ *Until 2026-11-30 `$devBackend` could also name a module that default-exported a fetch
 * handler, which the dev server mounted in place of a backend. It was made for the mock
 * `@uniweb/api` shipped, and left with it: a site's backend in development is an engine, and
 * a module is refused, naming what to write instead (`devBackendAddress`).*
 *
 * ## And an engine's records, beside it
 *
 * ```yaml
 * $devBackend:
 *   backend: http://localhost:1234/api                          # as above
 *   records: http://localhost:1234/records/{locale}   # its public records
 * ```
 *
 * The map form names each service the engine answers, a whole address each. With `records`,
 * the dev server is the site's host: it answers the site's records itself, merging its record
 * files with the engine's public records (`./records-mount.js`). The string form is `backend`
 * alone.
 *
 * ## ⛔ Development only, and it cannot leak
 *
 * `$devBackend` is read by the dev plugin and by nothing else: no build reads it, no
 * `info` key carries it, and only the dev server's payload names its address. What
 * answers the site's `backend` service locally is a fact about one machine.
 *
 * ⚠️ **Same-origin on purpose.** Forwarding inside the dev server means cookies and
 * `credentials: 'same-origin'` behave as they do in production, where a site's app
 * backend answers on the site's own origin. Calling the engine's port directly would
 * work too, and would exercise CORS and third-party-cookie rules that production does
 * not have — so a problem found that way might not be a real one.
 *
 * ## ⛔ Registered SYNCHRONOUSLY, and that is not a style choice
 *
 * Vite adds middleware registered during `configureServer` BEFORE its own — but
 * only what is registered before that hook returns. An `await` first, and the
 * middleware lands after the SPA fallback, which answers every path with
 * `index.html`: the API returns a 200 of HTML, the client fails to parse it, and
 * nothing in the log says why. So the config is read with `readFileSync` and the
 * middleware goes on the stack immediately.
 *
 * @param {import('vite').ViteDevServer} server
 * @param {object} options
 * @param {string} options.root - the site directory
 * @returns {string|null} the address the service answers on, or null when the site names no engine
 * @throws {Error} for a `$devBackend` that names a module, or an address that is not http(s)
 */
export function mountDevApi(server, { root }) {
  // ⛔ Read from the RAW site.yml, never from the collected `config`. `$`-prefixed
  // keys are stripped from the payload precisely because they are local to a
  // checkout — so the one place that needs this one goes to the file. That is the
  // rule working: if it were readable from `config`, it would also be published.
  let site
  try {
    site = yaml.load(readFileSync(join(root, 'site.yml'), 'utf8'), YAML_OPTIONS) || {}
  } catch {
    return null
  }

  const spec = devBackendParts(site.$devBackend).backend
  if (!spec) return null
  const address = devBackendAddress(spec)
  const prefix = DEV_API_ADDRESS
  const origin = new URL(address).origin
  server.middlewares.use(asyncHandler(async (req, res, next) => {
    if (!req.url || (req.url !== prefix && !req.url.startsWith(`${prefix}/`) && !req.url.startsWith(`${prefix}?`))) return next()
    // `/_api/x` → `<address>/x`, `/_api?q` → `<address>?q`, `/_api` → `<address>`
    const sent = await forwardRequest(req, res, `${address}${req.url.slice(prefix.length)}`, { origin })
    if (!sent.ok) {
      const why = sent.error?.cause?.message || sent.error.message
      return sent.cut
        ? problem(res, 502, 'Answer Cut Short', `$devBackend: ${address} broke off partway through its answer (${why}).`)
        : problem(res, 502, 'Backend Unreachable', `$devBackend: could not reach ${address} (${why}). Is the backend running?`)
    }
  }))
  console.log(`[dev-api] ${prefix}/* → ${address}`)
  return prefix
}

/**
 * The engine's address `$devBackend` names, or null when it names none.
 *
 * ⛔ A module is refused, naming what to write instead: `uniweb dev` mounts none since
 * 2026-11-30 (see `mountDevApi`). So is a value with a scheme that isn't http(s):
 * `localhost:1234/api` parses as the scheme `localhost:`.
 *
 * @param {unknown} spec - `site.yml::$devBackend`'s `backend`, as written
 * @returns {string|null}
 * @throws {Error} for a module, or an address that is not http(s)
 */
export function devBackendAddress(spec) {
  if (typeof spec !== 'string' || !spec) return null
  if (!/^[a-z][a-z0-9+.-]*:/i.test(spec)) {
    throw new Error(
      `$devBackend: '${spec}' names a module, and \`uniweb dev\` no longer mounts one. ` +
        'Write the address of the engine that answers the site’s backend, e.g. http://localhost:8080/api: ' +
        '`uniweb engine setup` sets one up on this machine and writes it here.'
    )
  }
  let url = null
  try {
    url = new URL(spec)
  } catch {
    // reported below
  }
  if (!url || !/^https?:$/.test(url.protocol) || !url.host) {
    throw new Error(
      `$devBackend: '${spec}' is not an http(s) address. ` + 'Write an engine’s whole address, e.g. http://localhost:8080/api.'
    )
  }
  return url.href.replace(/\/+$/, '')
}

/**
 * Whether the site at `root` forwards its `backend` service to an address in `uniweb dev`.
 * Read from the raw `site.yml`, as `mountDevApi` reads it.
 *
 * @param {string} root - the site directory
 * @returns {boolean}
 */
export function forwardsDevBackend(root) {
  try {
    const site = yaml.load(readFileSync(join(root, 'site.yml'), 'utf8'), YAML_OPTIONS) || {}
    return Boolean(devBackendAddress(devBackendParts(site.$devBackend).backend))
  } catch {
    return false
  }
}

/**
 * `$devBackend` as its parts: the string form is the `backend` service alone; the map form names
 * each service, `backend` and `records`.
 *
 * @param {unknown} value - `site.yml::$devBackend` as written
 * @returns {{ backend: string|null, records: string|null }}
 * @throws {Error} for a value that is neither, or a map with a key it doesn't take
 */
export function devBackendParts(value) {
  if (value === undefined || value === null || value === false || value === '') return { backend: null, records: null }
  if (typeof value === 'string') return { backend: value, records: null }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('$devBackend is an engine\'s address, or a map of `backend:` and `records:` addresses.')
  }
  const unknown = Object.keys(value).filter((k) => k !== 'backend' && k !== 'records')
  if (unknown.length) {
    throw new Error(`$devBackend takes \`backend:\` and \`records:\`, not ${unknown.map((k) => `\`${k}:\``).join(', ')}.`)
  }
  return {
    backend: typeof value.backend === 'string' && value.backend ? value.backend : null,
    records: typeof value.records === 'string' && value.records ? value.records : null,
  }
}

/**
 * The backend's records address the site's `$devBackend` names, or null when it names none.
 * Read from the raw `site.yml`, as `mountDevApi` reads it.
 *
 * @param {string} root - the site directory
 * @returns {string|null}
 * @throws {Error} for an address that is not http(s), or has no `{locale}` slot
 */
export function devRecordsAddress(root) {
  let site
  try {
    site = yaml.load(readFileSync(join(root, 'site.yml'), 'utf8'), YAML_OPTIONS) || {}
  } catch {
    return null
  }
  const { records } = devBackendParts(site.$devBackend)
  if (!records) return null
  let url = null
  try {
    url = new URL(records.replace('{locale}', 'x'))
  } catch {
    // reported below
  }
  if (!url || !/^https?:$/.test(url.protocol) || !url.host) {
    throw new Error(`$devBackend.records: '${records}' is not an http(s) address. Write the backend's whole records address.`)
  }
  if (!records.includes('{locale}')) {
    throw new Error(`$devBackend.records: '${records}' has no {locale} slot, where each question's language goes.`)
  }
  return records
}

/**
 * The services a site's `site.yml` names, read from the raw file.
 *
 * @param {string} root - the site directory
 * @returns {string[]}
 */
export function siteServiceNames(root) {
  try {
    const site = yaml.load(readFileSync(join(root, 'site.yml'), 'utf8'), YAML_OPTIONS) || {}
    return site.services && typeof site.services === 'object' && !Array.isArray(site.services) ? Object.keys(site.services) : []
  } catch {
    return []
  }
}

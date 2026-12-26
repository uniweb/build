import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { runComputeFunction, LIMITS } from '../foundation/compute-run.js'
import { workspaceComputeFiles } from '../foundation/shared-types.js'
import { ownComputeFiles } from '../foundation/compute.js'
import { foundationScope } from '../foundation/scope-define.js'
import { loadFoundationConfig } from '../schema.js'
import { resolveFoundationSrcDir } from '../utils/foundation-source-root.js'

/** The path the runner answers under: `/_compute/{scope}/{name}/{version}/{export}`. */
export const DEV_COMPUTE_ADDRESS = '/_compute'

/**
 * The variable that names the FILE holding the engine's functions key, read at each call: how
 * `uniweb dev` hands the runner the key of the engine `uniweb engine setup` made, which writes a new
 * one when it is reset. Read once, the runner refused the engine's calls until `uniweb dev` restarted.
 */
export const FUNCTIONS_KEY_FILE_ENV = 'UNIWEB_FUNCTIONS_KEY_FILE'

/**
 * The variable that names the port the runner answers on (`serveDevCompute`): the one the engine
 * `uniweb engine setup` made was given for it. `uniweb dev` alone sets it, and refuses it from a
 * person's environment, where it once served an engine run by hand.
 */
export const FUNCTIONS_PORT_ENV = 'UNIWEB_FUNCTIONS_PORT'

/**
 * The variable that names the address that server listens on, when IPv4 loopback is not where the
 * engine reaches this machine: Apple's `container` reaches it only at its network's gateway.
 */
export const FUNCTIONS_HOST_ENV = 'UNIWEB_FUNCTIONS_HOST'

/**
 * `uniweb dev`'s compute runner — what answers the engine on the developer's machine when one of
 * its integrations calls a compute function.
 *
 * On the platform a site's backend calls a function at the address it was given for its runner,
 * `POST <runner>/{scope}/{name}/{version}/{export}`, with the integration's JSON as the body, and
 * the runner answers with the function's object. The engine `uniweb engine setup` made was given a
 * runner on this machine at setup, and `uniweb dev` is that runner (`serveDevCompute`): each call
 * runs the function **from the working copy** — the foundation's `src/compute/`, or a library's
 * `compute/` that its `main.js` names — so an edited function answers its next call with nothing
 * registered again. `{version}` is not read: the working copy is the version.
 *
 * ⭐ THE PLATFORM'S RULES, AND ITS REPLIES. Each call runs under `runComputeFunction`, the rules
 * `uniweb compute run` enforces (the web's globals, no network, frozen built-in prototypes, the
 * input and answer limits), and answers as the platform's runner does: `200` with the object, or a
 * refusal `{ error }` with `X-Uniweb-Error`, and for a failure a `message` the backend records:
 *
 *   400 input-not-json · 401 invalid-signature · 404 function-not-found · 405 · 413 input-too-large
 *   422 function-failed (threw, answered no object, answered too much, or the file can't start)
 *   422 function-limit (over the CPU a call may take, or the time)
 *
 * ⚠️ One rule is stricter here than `uniweb compute run`: a call measured over the CPU a call may
 * take (`LIMITS.cpuMs`) is refused as `function-limit`, as the platform refuses it, where the local
 * run only warns. A function that passes here should not be stopped live; this machine is not that
 * one, so a call close to the limit may go either way.
 *
 * ⭐ THE SIGNATURE. The engine signs each call with its functions key (`webhook-id`,
 * `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>`). Given the file holding that
 * key, the runner reads it at each call and checks the signature, the timestamp within five
 * minutes, and refuses a call while the file can't be read as a key. Calls from an engine that
 * names no key file are taken as they come.
 *
 * @param {object} options
 * @param {string} options.foundationDir - the foundation whose functions it runs
 * @param {string|null} [options.keyFile] - the file holding the engine's functions key (`whsec_…`),
 *   read at each call; null takes unsigned calls
 * @param {() => number} [options.now] - seconds since the epoch, injected in tests
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next: () => void) => Promise<void>}
 *   answers a call under `DEV_COMPUTE_ADDRESS`, and passes anything else to `next`
 */
export function devComputeHandler({ foundationDir, keyFile = null, now = () => Math.floor(Date.now() / 1000) }) {
  const prefix = DEV_COMPUTE_ADDRESS
  /** The key to check this call with: the file's as it is now, or none without a file. */
  const secretNow = () => {
    if (!keyFile) return { secret: null }
    let text = null
    try {
      text = readFileSync(keyFile, 'utf8').trim()
    } catch {
      // said below
    }
    const secret = text ? keyBytes(text) : null
    return secret ? { secret } : { problem: `The engine's functions key could not be read from ${keyFile}.` }
  }

  return async (req, res, next) => {
    const url = req.url || ''
    if (url !== prefix && !url.startsWith(`${prefix}/`)) return next()
    const path = url.slice(prefix.length).split('?')[0]

    if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed')
    // `{scope}/{name}/{version}/{export}`, the scope with or without its `@`.
    let parts
    try {
      parts = path.split('/').filter(Boolean).map(decodeURIComponent)
    } catch {
      parts = [] // an address that doesn't decode names no function
    }
    if (parts.length !== 4) return refuse(res, 404, 'function-not-found')
    const [scopePart, name, , exportName] = parts
    const ref = `@${scopePart.replace(/^@/, '')}/${name}`

    let body
    try {
      body = await readBody(req, LIMITS.inputBytes)
    } catch {
      return // the engine left before its end: nobody to answer
    }
    if (body === null) return refuse(res, 413, 'input-too-large')

    const { secret, problem } = secretNow()
    if (problem) return refuse(res, 503, 'runner-unavailable', problem)
    if (secret && !signedBy(secret, req.headers, body, now())) return refuse(res, 401, 'invalid-signature')

    let file
    try {
      file = await declaredComputeFile(foundationDir, ref)
    } catch (err) {
      return refuse(res, 503, 'runner-unavailable', err?.message)
    }
    if (!file) return refuse(res, 404, 'function-not-found')

    const result = await runComputeFunction({ file, exportName, inputText: body.toString('utf8') })
    if (result.ok) {
      const limited = result.cpuMs != null && result.cpuMs > LIMITS.cpuMs
      if (!limited) {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        return res.end(JSON.stringify(result.answer))
      }
      return refuse(res, 422, 'function-limit', `The call took ${Math.round(result.cpuMs)} ms of CPU, over the ${LIMITS.cpuMs} ms a call may take.`)
    }
    const message = [result.failure, ...(result.problems || [])].filter(Boolean).join(' ')
    switch (result.reason) {
      case 'not-exported':
        return refuse(res, 404, 'function-not-found', message)
      case 'input-too-large':
        return refuse(res, 413, 'input-too-large', message)
      case 'input-not-json':
        return refuse(res, 400, 'input-not-json', message)
      case 'limit':
        return refuse(res, 422, 'function-limit', message)
      default:
        return refuse(res, 422, 'function-failed', message)
    }
  }
}

/**
 * The compute file `ref` (`@scope/name`) names, when the foundation declares it: one of its own, in
 * its `src/compute/`, or a library's that its `main.js` names in `compute:`. Null otherwise — a
 * backend binds only what the foundation declares, so anything else is no function of this site's.
 *
 * Read on every call, so a file added, renamed or named in `main.js` is found without a restart.
 */
async function declaredComputeFile(foundationDir, ref) {
  const srcDir = join(foundationDir, resolveFoundationSrcDir(foundationDir))
  const [, scope, name] = /^(@[^/]+)\/(.+)$/.exec(ref) || []
  if (!scope) return null
  if (scope === (await foundationScope(foundationDir))) {
    const own = ownComputeFiles(srcDir).find((f) => f.name === name)
    if (own) return own.file
  }
  const config = await loadFoundationConfig(srcDir)
  const named = Array.isArray(config?.compute) ? config.compute : []
  if (!named.includes(ref)) return null
  const files = await workspaceComputeFiles(ref, srcDir)
  return files.length === 1 ? files[0] : null
}

/** The body, whole, or null when it is over `max` bytes. */
async function readBody(req, max) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > max) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** The secret a `whsec_` key holds, or null for one that doesn't hold one. */
function keyBytes(key) {
  const m = /^whsec_([A-Za-z0-9+/=]+)$/.exec(String(key).trim())
  if (!m) return null
  const bytes = Buffer.from(m[1], 'base64')
  return bytes.length ? bytes : null
}

/**
 * Whether a call is signed with `secret`: `webhook-signature` holds `v1,<base64 HMAC-SHA256 of
 * "{id}.{timestamp}.{body}">` (one of several, space-separated), and the timestamp is within five
 * minutes of now.
 */
export function signedBy(secret, headers, body, nowSeconds) {
  const id = header(headers, 'webhook-id')
  const timestamp = header(headers, 'webhook-timestamp')
  const signatures = header(headers, 'webhook-signature')
  if (!id || !timestamp || !signatures || !/^\d+$/.test(timestamp)) return false
  if (Math.abs(nowSeconds - Number(timestamp)) > 300) return false
  const expected = createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(body).digest()
  return signatures.split(' ').some((entry) => {
    const [version, value] = entry.split(',')
    if (version !== 'v1' || !value) return false
    const given = Buffer.from(value, 'base64')
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}

function header(headers, name) {
  const value = headers?.[name]
  return Array.isArray(value) ? value[0] : value
}

/** A refusal as the platform's runner answers one: `{ error }`, the token in `X-Uniweb-Error`, and a message when there is one. */
function refuse(res, status, error, message) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.setHeader('x-uniweb-error', error)
  const body = { error }
  if (message) body.message = String(message).slice(0, 1000)
  res.end(JSON.stringify(body))
}

/**
 * The runner on a server of its own, on `127.0.0.1:<port>` — what the engine calls, on the port it
 * was given at setup, which `uniweb dev` names (`FUNCTIONS_PORT_ENV`).
 *
 * ⭐ WHY NOT THE DEV SERVER'S OWN ADDRESS. A backend running in Docker reaches this machine through
 * `host.docker.internal`, over IPv4, and the dev server listens where `localhost` resolves, which
 * Node takes as `::1` first: measured, a container got no connection to a server on `::1` and an
 * answer from one on `127.0.0.1`. Binding the dev server to `127.0.0.1` instead would move the
 * address its page is opened at, and a sign-in cookie the backend sets for `localhost` would not be
 * sent there. So the runner listens on IPv4 loopback, on the port the backend was given for it, and
 * the dev server stays where it is — on whatever port it takes.
 *
 * ⭐ AND WHERE LOOPBACK IS NOT REACHED. A backend in Apple's `container` reaches this machine only
 * at its network's gateway address, on a listener bound to that address, and never on loopback
 * (measured 2026-11-30). So `host` names that address there, which the backend was given in its
 * runner URL; the gateway answers only containers on that network, as loopback answers only this
 * machine.
 *
 * It answers what `devComputeHandler` answers, under `/_compute`, and anything else as a function it
 * doesn't have.
 *
 * @param {object} options
 * @param {string} options.foundationDir
 * @param {string|null} [options.keyFile] - the file holding the engine's functions key
 * @param {number} options.port
 * @param {string} [options.host]
 * @param {(line: string) => void} [options.log]
 * @returns {Promise<import('node:http').Server>} once it listens
 */
export async function serveDevCompute({ foundationDir, keyFile = null, port, host = '127.0.0.1', log = console.log }) {
  const handler = devComputeHandler({ foundationDir, keyFile })
  const server = createServer((req, res) =>
    handler(req, res, () => refuse(res, 404, 'function-not-found'))
      // Nothing awaits a handler, so what it threw would end the dev server.
      .catch((err) => refuse(res, 503, 'runner-unavailable', err?.message))
  )
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  log(`[dev-compute] http://${host}:${port}${DEV_COMPUTE_ADDRESS}/* runs this project's compute functions for the engine on this machine`)
  return server
}

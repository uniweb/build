/**
 * A site's backend blueprint — `blueprint.yml`, beside `site.yml`: how a backend started from this
 * site begins. Who may sign up, the teams it founds, who may add and see each type, and what
 * visitors may read.
 *
 * ```yaml
 * signup: invite_only                  # open (the default), or invite_only
 * teams:                               # founded empty: who is in one is set in the admin app
 *   sales: { label: Sales }
 * access:
 *   '@/vehicle':
 *     add: [sales]                     # open, a list of teams, or [] for none
 *     all: { sales: edit }             # a team, or members, to read or edit; a team to admin
 *     payments: [sales]                # the teams that read the type's payments, which admin doesn't give
 * publicQueries:                       # what visitors who are not signed in may read
 *   '@/vehicle': { whole: true, where: { status: { in: [available, pending] } } }
 * store:                               # the types the solution sells, listed first where the
 *   sells: ['@/vehicle']               # owner picks what to sell; a hint, never a refusal
 *   one_of: ['@/vehicle']              # a buyer holds at most one offering of each type
 * integrations:                        # what a new backend starts connected to, by a mapping
 *   meta-catalog: { label: Meta catalog, mapping: '@/vehicle-to-meta', channel: feed, trigger: on_fetch, enabled: true }
 * ```
 *
 * ⭐ IT IS THE `backend` SERVICE'S, KEPT IN A FILE OF ITS OWN. A push sends it in that service's
 * row, as `config.blueprint`, beside the rest of what `site.yml::services.backend` asks; a pull
 * lifts it out again and writes it here, and never into `site.yml`. Every other key of the row's
 * `config` round-trips as `services-request.js` says.
 *
 * ⭐ A TYPE IS NAMED AS ITS FOUNDATION NAMES IT — `@/x` for one of the site's foundation's own, a
 * full name for any other, as `data:` and `queries.yml` name types — and a push names each in full
 * by the rule every ref it sends follows (`qualifyRef`, with the scope `siteSelfScope` reads). The
 * backend never resolves an `@/x`. A pull writes `@/x` back, and keeps a name the file already
 * spells another way when it names the same type. An integration's `mapping:` and `reply:` — each
 * one of the foundation's mappings (`src/mappings/`) — are named the same way; its `reply_about`
 * (a field) and nothing in its `filter` are.
 *
 * ⭐ ITS SHAPE IS THE BACKEND'S, AND THE BACKEND CHECKS IT AT EVERY DOOR THAT WRITES THE ROW. The
 * checks here come earlier — a build, a push, `uniweb doctor`, offline — and refuse no more than
 * the file's shape: its keys, team ids and labels, levels, and a public query's `whole`. Two things
 * are left to a backend that starts from it:
 *
 *   - whether a public query's `where`, `sort` and `limit` make a set it can serve, which only it
 *     can judge against the types it installs;
 *   - a type none of the site's foundations declares: a warning here (`blueprintWarnings`), never a
 *     refusal, since a backend started from the site leaves that line out and says so.
 *
 * And what a hook's `settings` hold, how its sender signs, is the backend's to judge at the push, by
 * the hook's own check: here only that it is a map, on a hook's line (`./blueprint-file.js`).
 *
 * ⭐ NOTHING OF IT REACHES A PAGE. A static build checks it and writes it nowhere: no page reads how
 * a backend began.
 *
 * Read by the static build (`site/content-collector.js`), the push (`site.js`, `sync-package.js`),
 * the pull (`site-project.js`) and the CLI's `doctor`.
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import yaml from 'js-yaml'
import { qualifyRef } from '@uniweb/schemas/refs'
import { dataRefOf } from '@uniweb/core/data-keys'
import { isBackendModel } from '../backend-models.js'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { unresolveSelfScope, bareOrg } from './self-scope.js'
import { writeYamlFile } from './project-writer.js'
import { detectFoundationType } from '../site/foundation-ref.js'
import { findSiteExtension, extensionNameOf } from '../site/workspace-extension.js'
import { resolveFoundationSrcPath } from '../utils/foundation-source-root.js'
import { buildSchema, readFoundationName } from '../schema.js'
import { splitFoundationName } from '../foundation-name.js'
import { BLUEPRINT_FILE, TYPE_KEYS, readBlueprint } from './blueprint-file.js'

// The file half — read and checked — is its own light module, so a reader of the file alone loads
// neither the push nor the pull (`./blueprint-file.js`).
export { BLUEPRINT_FILE, BLUEPRINT_KEYS, readBlueprint, blueprintProblems, refuseUnreadableBlueprint } from './blueprint-file.js'

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Deterministic JSON: object keys sorted at every depth, arrays left in order. */
function stable(value) {
  return JSON.stringify(value ?? null, (_k, v) =>
    isMap(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v
  )
}

// ── On the wire ───────────────────────────────────────────────────────────────────

/**
 * The blueprint as a push sends it, `config.blueprint` of the `backend` row: the file key for key,
 * each type named in full. Only the names change.
 *
 * @param {object} blueprint - a checked blueprint (`refuseUnreadableBlueprint`)
 * @param {string|null} scope - the scope the site's `@/x` resolve into (`siteSelfScope`); with none,
 *        an `@/x` goes as written (`blueprintWarnings` says so)
 * @returns {object}
 * @throws {Error} when two names in one key name the same type
 */
export function blueprintForWire(blueprint, scope) {
  const out = {}
  for (const [key, value] of Object.entries(blueprint)) {
    if (TYPE_KEYS.includes(key) && isMap(value)) out[key] = qualifiedTypes(key, value, scope)
    else if (key === 'teams' && isMap(value)) out[key] = teamsNaming(value, (type) => qualifyRef(type, scope))
    else if (key === 'store' && isMap(value)) out[key] = storeNaming(value, (type) => qualifyRef(type, scope))
    else if (key === 'integrations' && isMap(value)) {
      out[key] = mappingsNamed(value, (m) => qualifyRef(m, scope), (file) => qualifyRef(file, scope))
    }
    else out[key] = value
  }
  return out
}

/**
 * Each team with the types its condition names (`joins: { holds: [...] }`) renamed by `rename`;
 * nothing else in the team moves.
 */
function teamsNaming(teams, rename) {
  return Object.fromEntries(
    Object.entries(teams).map(([id, team]) => {
      if (!isMap(team) || !isMap(team.joins)) return [id, team]
      const joins = Object.fromEntries(
        Object.entries(team.joins).map(([kind, types]) => [kind, Array.isArray(types) ? types.map((t) => (typeof t === 'string' ? rename(t) : t)) : types])
      )
      return [id, { ...team, joins }]
    })
  )
}

/** The store's lists of types. */
const STORE_LISTS = Object.freeze(['sells', 'one_of'])

/** The store with the types its lists name (`sells`, `one_of`) renamed by `rename`; nothing else moves. */
function storeNaming(store, rename) {
  const out = { ...store }
  for (const key of STORE_LISTS) {
    if (Array.isArray(store[key])) out[key] = store[key].map((t) => (typeof t === 'string' ? rename(t) : t))
  }
  return out
}

/** The types the store's lists name, in the file's spelling, with where each is named. */
function soldTypes(store) {
  if (!isMap(store)) return []
  return STORE_LISTS.flatMap((key) =>
    Array.isArray(store[key]) ? store[key].filter((type) => typeof type === 'string').map((type) => ({ type, at: `store.${key}` })) : []
  )
}

/** The types each team's condition names, in the file's spelling, with where each is named. */
function conditionTypes(teams) {
  const out = []
  for (const [id, team] of Object.entries(isMap(teams) ? teams : {})) {
    if (!isMap(team) || !isMap(team.joins)) continue
    for (const [kind, types] of Object.entries(team.joins)) {
      if (Array.isArray(types)) for (const type of types) if (typeof type === 'string') out.push({ type, at: `teams.${id}.joins.${kind}` })
    }
  }
  return out
}

/** The keys of an integration line that name a mapping. */
const MAPPING_KEYS = Object.freeze(['mapping', 'reply'])

/**
 * Each integration line with the mappings it names (`mapping:`, `reply:`) renamed by `rename`, and
 * the compute file its `vendor:` names (`'@/courses#grade'`: the part before `#`) by `renameVendor`;
 * nothing else in the line moves — the `#export` is the function's own name, `reply_about` is a
 * field, and a `filter` names fields.
 */
function mappingsNamed(integrations, rename, renameVendor) {
  return Object.fromEntries(
    Object.entries(integrations).map(([id, line]) => {
      if (!isMap(line)) return [id, line]
      const out = { ...line }
      for (const key of MAPPING_KEYS) if (typeof line[key] === 'string') out[key] = rename(line[key])
      const vendor = splitVendorRef(line.vendor)
      if (vendor && renameVendor) out.vendor = `${renameVendor(vendor.file)}#${vendor.fn}`
      return [id, out]
    })
  )
}

/** `'@/courses#grade'` → `{ file: '@/courses', fn: 'grade' }`, or null when it is not that shape. */
export function splitVendorRef(ref) {
  if (typeof ref !== 'string') return null
  const at = ref.lastIndexOf('#')
  if (at <= 0 || at === ref.length - 1) return null
  return { file: ref.slice(0, at), fn: ref.slice(at + 1) }
}

/**
 * Whether two blueprints, each as a `backend` row holds it (`blueprintForWire`), say the same: keys in
 * any order, lists in theirs. `undefined` and `null` are no blueprint, the same as each other and
 * never the same as one. A pull asks it before it writes the file (`writePulledBlueprint`), and the
 * CLI before it says that a change reaches no backend already started from the site.
 *
 * @param {object|null|undefined} a
 * @param {object|null|undefined} b
 * @returns {boolean}
 */
export function sameBlueprint(a, b) {
  return stable(a) === stable(b)
}

/** A map of types with each key in full. ⛔ Two keys for one type cannot both go: refused by name. */
function qualifiedTypes(key, map, scope) {
  const out = {}
  const from = new Map()
  for (const [type, value] of Object.entries(map)) {
    const full = qualifyRef(type, scope)
    if (from.has(full)) {
      throw new Error(
        `[uniweb] ${BLUEPRINT_FILE}: \`${key}.${from.get(full)}\` and \`${key}.${type}\` name one type, \`${full}\`. Keep one of them.`
      )
    }
    from.set(full, type)
    out[full] = value
  }
  return out
}

/**
 * The blueprint a row holds → the file a pull writes: each type of the site's foundation's own as
 * `@/x` again (`unresolveSelfScope`), or as the file already spells it.
 *
 * @param {object} wire - the row's `config.blueprint`
 * @param {object} [opts]
 * @param {string|null} [opts.scope] - the scope the push qualified with
 * @param {Set<string>|null} [opts.own] - the data schemas the foundation defines, when known
 * @param {object|null} [opts.local] - the file as it stands, whose spelling of a type is kept
 * @returns {object}
 */
export function blueprintFromWire(wire, { scope = null, own = null, local = null } = {}) {
  const out = {}
  for (const [key, value] of Object.entries(isMap(wire) ? wire : {})) {
    if (key === 'teams' && isMap(value)) {
      const spelled = new Map(conditionTypes(local?.teams).map(({ type }) => [qualifyRef(type, scope), type]))
      out[key] = teamsNaming(value, (type) => spelled.get(type) ?? unresolveSelfScope(type, scope, own))
      continue
    }
    if (key === 'store' && isMap(value)) {
      const spelled = new Map(soldTypes(local?.store).map(({ type }) => [qualifyRef(type, scope), type]))
      out[key] = storeNaming(value, (type) => spelled.get(type) ?? unresolveSelfScope(type, scope, own))
      continue
    }
    if (key === 'integrations' && isMap(value)) {
      out[key] = mappingsNamed(
        value,
        (m) => mappingAsFileSpells(m, local?.integrations, scope),
        (file) => vendorAsFileSpells(file, local?.integrations, scope)
      )
      continue
    }
    if (!TYPE_KEYS.includes(key) || !isMap(value)) {
      out[key] = value
      continue
    }
    const spelled = spellingsOf(local?.[key], scope)
    out[key] = Object.fromEntries(
      Object.entries(value).map(([type, line]) => [spelled.get(type) ?? unresolveSelfScope(type, scope, own), line])
    )
  }
  return out
}

/**
 * A mapping's full name → as a pull writes it: as the file already spells it when it names the same
 * one, else `@/x` when it is in the site's foundation's scope — which a push names in full the same
 * way, so the two agree whoever registered it. A library's mapping, in its own scope, comes back in
 * full, as the file wrote it.
 */
function mappingAsFileSpells(full, localIntegrations, scope) {
  if (isMap(localIntegrations)) {
    for (const line of Object.values(localIntegrations)) {
      if (!isMap(line)) continue
    for (const key of MAPPING_KEYS) {
      if (typeof line[key] === 'string' && qualifyRef(line[key], scope) === full) return line[key]
    }
    }
  }
  const org = bareOrg(scope)
  return org && full.startsWith(`@${org}/`) ? `@/${full.slice(org.length + 2)}` : full
}

/** A compute file's full name → as a pull writes it, by the rule `mappingAsFileSpells` follows. */
function vendorAsFileSpells(full, localIntegrations, scope) {
  if (isMap(localIntegrations)) {
    for (const line of Object.values(localIntegrations)) {
      const vendor = isMap(line) ? splitVendorRef(line.vendor) : null
      if (vendor && qualifyRef(vendor.file, scope) === full) return vendor.file
    }
  }
  const org = bareOrg(scope)
  return org && full.startsWith(`@${org}/`) ? `@/${full.slice(org.length + 2)}` : full
}

/** Each type a file's key names, in full → as the file spells it. */
function spellingsOf(map, scope) {
  const out = new Map()
  if (isMap(map)) for (const type of Object.keys(map)) out.set(qualifyRef(type, scope), type)
  return out
}

// ── A pull ────────────────────────────────────────────────────────────────────────

/**
 * The site's `services` rows with the blueprint lifted out of the `backend` row, for `site.yml` —
 * and the blueprint, for its file.
 *
 * @param {object[]} rows - the `services` Section
 * @returns {{ rows: object[], blueprint: object|undefined, backend: boolean }} `backend`: whether
 *          the site has a `backend` row at all
 */
export function liftBlueprint(rows) {
  let blueprint
  let backend = false
  const out = (Array.isArray(rows) ? rows : []).map((row) => {
    if (!isMap(row) || row.name !== 'backend') return row
    backend = true
    if (!isMap(row.config) || !('blueprint' in row.config)) return row
    const { blueprint: held, ...config } = row.config
    blueprint = held
    return { ...row, config }
  })
  return { rows: out, blueprint, backend }
}

/**
 * Write what the site's `backend` row holds to `blueprint.yml` — or leave the file as it is.
 *
 * ⭐ A FILE THAT SAYS WHAT THE ROW SAYS IS LEFT AS WRITTEN: compared as a push would send it, so a
 * pull of what was pushed changes no file. One that differs is edited, its comments kept
 * (`writeYamlFile`).
 *
 * ⭐ A ROW WITH NO BLUEPRINT LEAVES AN EXISTING FILE ALONE, and says so: the file is the author's
 * account of how a backend begins, and a site that holds none has not said otherwise. The next push
 * sends it.
 *
 * @param {object} p
 * @param {string} p.siteRoot
 * @param {object[]} p.rows - the `services` Section
 * @param {string|null} [p.scope] - the scope the push qualified the types with
 * @param {Set<string>|null} [p.own] - the data schemas the foundation defines, when known
 * @returns {{ file: 'updated'|'unchanged'|'kept'|null, note?: string }} `kept`: a file the pull
 *          left alone, with the sentence that says why
 */
export function writePulledBlueprint({ siteRoot, rows, scope = null, own = null }) {
  const { blueprint, backend } = liftBlueprint(rows)
  const path = join(siteRoot, BLUEPRINT_FILE)
  if (blueprint === undefined) {
    if (!existsSync(path)) return { file: null }
    return {
      file: 'kept',
      note: backend
        ? `The site's backend holds no blueprint, so ${BLUEPRINT_FILE} is left as it is. The next push sends it.`
        : `The site asks for no backend, so ${BLUEPRINT_FILE} is left as it is. A push sends it once site.yml asks for one (\`services: { backend: true }\`).`
    }
  }
  let local = null
  try {
    local = readBlueprint(siteRoot)
  } catch {
    local = null // a file a push could not read either: written over with what the site holds
  }
  if (local && saysTheSame(local, blueprint, scope)) return { file: 'unchanged' }
  return { file: writeYamlFile(path, blueprintFromWire(blueprint, { scope, own, local })) }
}

/** Whether the file, as a push would send it, is what the row holds. */
function saysTheSame(local, wire, scope) {
  try {
    return sameBlueprint(blueprintForWire(local, scope), wire)
  } catch {
    return false
  }
}

// ── What a backend started from the site will leave out ───────────────────────────

/**
 * What to tell the author about a blueprint before a backend is started from it — `[]` when there
 * is nothing. Never a refusal: a backend leaves out a line it cannot apply, and says so when it
 * starts. Said here so the author learns of it while still at the file:
 *
 *   - a type none of the site's foundations declares, which a backend started from the site does
 *     not install. Said only when every foundation the site uses could be read here: one that
 *     cannot be — a cataloged foundation, whose data schemas travel as Models — might declare it;
 *   - an `@/x` a push cannot name in full, because the foundation has no scope yet — said by a
 *     push alone (`sending`): a project's foundation has none until its first `register`, and a
 *     build sends nothing.
 *
 * @param {object|null} blueprint - a checked blueprint (`refuseUnreadableBlueprint`)
 * @param {object} p
 * @param {string|null} p.scope - the scope the site's `@/x` resolve into
 * @param {{ types: Set<string>|null, mappings?: Set<string>|null }} p.declared - what `siteDeclaredTypes` read
 * @param {boolean} [p.sending] - whether a push is about to send it
 * @returns {string[]}
 */
export function blueprintWarnings(blueprint, { scope, declared, sending = false }) {
  if (!isMap(blueprint)) return []
  const out = []
  const scoped = Boolean(bareOrg(scope))
  for (const key of TYPE_KEYS) {
    if (!isMap(blueprint[key])) continue
    for (const type of Object.keys(blueprint[key])) {
      const at = `${key}.${type}`
      if (!scoped && type.startsWith('@/') && sending) {
        out.push(
          `${BLUEPRINT_FILE}: \`${at}\` is the foundation's own type, and the foundation has no scope yet, ` +
            "so a push sends it as written — the backend never resolves an `@/x`. A foundation's scope is part " +
            "of its name — `name: '@org/<name>'` in its main.js, which `uniweb register` writes."
        )
      }
      // With no scope the foundation's own types are read as `@/x` too (`siteDeclaredTypes`), so an
      // `@/x` is checked as written: every project's foundation has no scope until its first register.
      if (declared?.types && !declared.types.has(qualifyRef(type, scope))) {
        out.push(
          `${BLUEPRINT_FILE}: \`${at}\` names a type none of this site's foundations declares, so a backend ` +
            'started from this site leaves the line out. Check the name against the foundation\'s data schemas.'
        )
      }
    }
  }
  for (const { type, at } of conditionTypes(blueprint.teams)) {
    if (!scoped && type.startsWith('@/') && sending) {
      out.push(
        `${BLUEPRINT_FILE}: \`${at}\` names the foundation's own type \`${type}\`, and the foundation has no scope yet, ` +
          "so a push sends it as written — the backend never resolves an `@/x`. A foundation's scope is part " +
          "of its name — `name: '@org/<name>'` in its main.js, which `uniweb register` writes."
      )
    }
    if (declared?.types && !declared.types.has(qualifyRef(type, scope))) {
      out.push(
        `${BLUEPRINT_FILE}: \`${at}\` names \`${type}\`, a type none of this site's foundations declares, so nobody can ` +
          'hold one and the team stays empty. Check the name against the foundation\'s data schemas.'
      )
    }
  }
  for (const { type, at } of soldTypes(blueprint.store)) {
    if (!scoped && type.startsWith('@/') && sending) {
      out.push(
        `${BLUEPRINT_FILE}: \`${at}\` names the foundation's own type \`${type}\`, and the foundation has no scope yet, ` +
          "so a push sends it as written — the backend never resolves an `@/x`. A foundation's scope is part " +
          "of its name — `name: '@org/<name>'` in its main.js, which `uniweb register` writes."
      )
    }
    if (declared?.types && !declared.types.has(qualifyRef(type, scope))) {
      out.push(
        `${BLUEPRINT_FILE}: \`${at}\` names \`${type}\`, a type none of this site's foundations declares, so a backend ` +
          'started from this site leaves it out. Check the name against the foundation\'s data schemas.'
      )
    }
  }
  for (const [id, line] of Object.entries(isMap(blueprint.integrations) ? blueprint.integrations : {})) {
    for (const key of MAPPING_KEYS) out.push(...mappingWarnings(line, id, key, { scoped, scope, declared, sending }))
    out.push(...vendorWarnings(line, id, { scoped, scope, declared, sending }))
  }
  return out
}

/** What the compute function an integration line names (`vendor: '@/courses#grade'`) warns of. */
function vendorWarnings(line, id, { scoped, scope, declared, sending }) {
  const vendor = isMap(line) ? splitVendorRef(line.vendor) : null
  if (!vendor) return []
  const out = []
  const at = `integrations.${id}.vendor`
  if (!scoped && vendor.file.startsWith('@/') && sending) {
    out.push(
      `${BLUEPRINT_FILE}: \`${at}\` is the foundation's own compute file, and the foundation has no scope yet, ` +
        "so a push sends it as written — the backend never resolves an `@/x`. A foundation's scope is part " +
        "of its name — `name: '@org/<name>'` in its main.js, which `uniweb register` writes."
    )
  }
  if (declared?.vendors) {
    const exports = declared.vendors.get(qualifyRef(vendor.file, scope))
    if (!exports) {
      out.push(
        `${BLUEPRINT_FILE}: \`${at}\` names a compute file none of this site's foundations carries, so a backend ` +
          "started from this site leaves the line out. A foundation's own is a file in src/compute/; a library's is listed in its main.js, `compute: ['@scope/<name>']`."
      )
    } else if (exports.size && !exports.has(vendor.fn)) {
      out.push(
        `${BLUEPRINT_FILE}: \`${at}\` names the function \`${vendor.fn}\`, which \`${vendor.file}\` does not export — it exports ${[...exports].map((e) => `\`${e}\``).join(', ')}.`
      )
    }
  }
  return out
}

/** What one mapping an integration line names (`mapping:`, `reply:`) warns of. */
function mappingWarnings(line, id, key, { scoped, scope, declared, sending }) {
  const mapping = isMap(line) ? line[key] : null
  if (typeof mapping !== 'string') return []
  const out = []
  const at = `integrations.${id}.${key}`
  if (!scoped && mapping.startsWith('@/') && sending) {
    out.push(
      `${BLUEPRINT_FILE}: \`${at}\` is the foundation's own mapping, and the foundation has no scope yet, ` +
        "so a push sends it as written — the backend never resolves an `@/x`. A foundation's scope is part " +
        "of its name — `name: '@org/<name>'` in its main.js, which `uniweb register` writes."
    )
  }
  if (declared?.mappings && !declared.mappings.has(qualifyRef(mapping, scope))) {
    out.push(
      `${BLUEPRINT_FILE}: \`${at}\` names a mapping none of this site's foundations declares, so a backend ` +
        `started from this site leaves the line out. Check the name against the foundation's src/mappings/.`
    )
  }
  return out
}

/**
 * ⭐ A LINE'S MAPPING FITS ITS CHANNEL, AND A PUSH REFUSES ONE THAT DOESN'T [Diego, 2026-11-28: "yes,
 * have the push refuse a mismatched mapping"]. Each channel writes through one kind of mapping
 * [backend, 2026-11-28]: a `feed` serves an outbound `list`, an `email` or `http` line sends an
 * outbound `document`, and a `hook` writes what the other system posts through an inbound `list`. A
 * `file` line takes any mapping, an inbound one importing and an outbound one exporting, so it is not
 * judged. An `http` line's `reply` reads the answer through an inbound `document` or `list`, never a
 * `set`. A backend's push refuses a misfit too, against the mappings as registered: this names it
 * before anything is sent, and at the build.
 */
const fit = (direction, shapes) => Object.freeze({ direction, shapes: Object.freeze(shapes) })
const CHANNEL_FITS = Object.freeze({
  feed: fit('out', ['list']),
  email: fit('out', ['document']),
  http: fit('out', ['document']),
  hook: fit('in', ['list']),
})
const REPLY_FIT = fit('in', ['document', 'list'])

/**
 * Each integration line whose mapping doesn't fit its channel, or whose `reply` doesn't fit a reply,
 * in words — `[]` when none. Only a mapping a foundation here declares is judged, and only by what it
 * states: one read nowhere here, another scope's, is the backend's, and a mapping that leaves out its
 * `direction` or `shape`, both required, is refused by `register` for that.
 *
 * @param {object|null} blueprint - a checked blueprint (`refuseUnreadableBlueprint`)
 * @param {{ scope: string|null, fits: Map<string, { direction: string|null, shape: string|null }>|null|undefined }} p
 * @returns {string[]}
 */
export function mappingMisfits(blueprint, { scope = null, fits } = {}) {
  if (!isMap(blueprint) || !isMap(blueprint.integrations) || !fits) return []
  const out = []
  for (const [id, line] of Object.entries(blueprint.integrations)) {
    if (!isMap(line)) continue
    const article = line.channel === 'email' || line.channel === 'http' ? 'an' : 'a'
    const judged = [
      ['mapping', CHANNEL_FITS[line.channel], `${article} \`${line.channel}\` integration takes`],
      ['reply', line.channel === 'http' ? REPLY_FIT : null, 'an `http` integration reads its answer through'],
    ]
    for (const [key, want, says] of judged) {
      const ref = line[key]
      const has = want && typeof ref === 'string' ? fits.get(qualifyRef(ref, scope)) : null
      if (!has) continue
      const wrong = []
      if (typeof has.direction === 'string' && has.direction !== want.direction) wrong.push(`goes \`direction: ${has.direction}\``)
      if (typeof has.shape === 'string' && !want.shapes.includes(has.shape)) wrong.push(`is \`shape: ${has.shape}\``)
      if (!wrong.length) continue
      out.push(
        `\`integrations.${id}.${key}\`: ${says} an ${want.direction === 'in' ? 'inbound' : 'outbound'} ` +
          `${want.shapes.map((shape) => `\`${shape}\``).join(' or ')} mapping, and \`${ref}\` ${wrong.join(' and ')}. Name one that fits.`
      )
    }
  }
  return out
}

/**
 * Stop on the misfits `mappingMisfits` found, naming each.
 *
 * @param {string[]} misfits
 * @throws {Error} when there is one
 */
export function refuseMisfitMappings(misfits) {
  if (!misfits?.length) return
  throw new Error(
    misfits.length === 1
      ? `[uniweb] ${BLUEPRINT_FILE}: ${misfits[0]}`
      : `[uniweb] ${BLUEPRINT_FILE} has integrations whose mapping doesn't fit the channel:\n${misfits.map((m) => `  - ${m}`).join('\n')}`
  )
}

/**
 * What the site at `siteRoot`'s blueprint warns of (`blueprintWarnings`), and the integration lines
 * whose mapping doesn't fit the channel (`mappingMisfits`), from one reading of the file, `site.yml`
 * and the site's foundations — each `[]` when it has no blueprint, or one that names no type.
 *
 * @param {string} siteRoot
 * @param {object} [opts]
 * @param {string|null} [opts.scope] - the site's foundation's scope (`siteSelfScope`)
 * @param {string} [opts.foundationDir] - the site's foundation, when a push was handed its folder
 * @param {object} [opts.siteYml] - `site.yml`, already read
 * @param {object|null} [opts.primary] - the site's foundation's schema, already read
 * @param {boolean} [opts.sending] - whether a push is about to send it (`blueprintWarnings`)
 * @returns {Promise<{ warnings: string[], misfits: string[] }>}
 */
export async function siteBlueprintChecks(siteRoot, { scope = null, foundationDir, siteYml, primary, sending = false } = {}) {
  const blueprint = readBlueprint(siteRoot)
  if (!isMap(blueprint) || ![...TYPE_KEYS, 'store', 'integrations'].some((key) => isMap(blueprint[key]) && Object.keys(blueprint[key]).length)) {
    return { warnings: [], misfits: [] }
  }
  const yml = siteYml ?? readSiteYml(siteRoot)
  const declared = await siteDeclaredTypes(siteRoot, yml, { scope, foundationDir, primary })
  return {
    warnings: blueprintWarnings(blueprint, { scope, declared, sending }),
    misfits: mappingMisfits(blueprint, { scope, fits: declared.fits }),
  }
}

/**
 * `blueprintWarnings` for the site at `siteRoot` (`siteBlueprintChecks`, its warnings alone).
 *
 * @param {string} siteRoot
 * @param {object} [opts] - as `siteBlueprintChecks`
 * @returns {Promise<string[]>}
 */
export async function siteBlueprintWarnings(siteRoot, opts = {}) {
  return (await siteBlueprintChecks(siteRoot, opts)).warnings
}

function readSiteYml(siteRoot) {
  try {
    return yaml.load(readFileSync(join(siteRoot, 'site.yml'), 'utf8'), YAML_OPTIONS) || {}
  } catch {
    return {}
  }
}

/**
 * The Models only a site backend holds (`@uniweb/catalog`) that a foundation's section types, layouts or
 * main.js declare as data. Its `schema.json` carries no copy of one (`../backend-models.js`), so its
 * data keys say it is a type the foundation renders, as a site backend counts it when it starts
 * (backend, 2026-11-17: a blueprint line opening the catalog is applied once a foundation declares it).
 */
function backendModelsRendered(schema) {
  const out = new Set()
  const visit = (data) => {
    if (!isMap(data)) return
    for (const value of Object.values(data)) {
      const { ref } = dataRefOf(value)
      if (isBackendModel(ref)) out.add(ref)
    }
  }
  for (const [key, entry] of Object.entries(schema || {})) {
    if (key === '_self') visit(entry?.data)
    else if (key === '_layouts' && isMap(entry)) for (const layout of Object.values(entry)) visit(layout?.data)
    else if (key !== 'dataSchemas' && !key.startsWith('_')) visit(entry?.data)
  }
  return out
}

/**
 * The types a site's foundations declare, each in full — the data schemas a backend started from the
 * site installs: its foundation's and each extension's, the `dataSchemas` `register` registers.
 * `types` is null when any of them cannot be read here, since a type the others do not declare may
 * be that one's; `unread` says which, and why.
 *
 * Read from each foundation's source when it is in the project, so it is the foundation a publish
 * would bring along, and from its build when the source does not load.
 *
 * @param {string} siteRoot
 * @param {object} siteYml
 * @param {object} [opts]
 * @param {string|null} [opts.scope] - the site's foundation's scope (`siteSelfScope`)
 * @param {string} [opts.foundationDir] - the site's foundation, when a push was handed its folder
 * @param {object|null} [opts.primary] - the site's foundation's schema, already read by the caller
 *        (the static build's `foundationSections`)
 * @returns {Promise<{ types: Set<string>|null, mappings: Set<string>|null, vendors: Map<string, Set<string>>|null, fits: Map<string, { direction: string|null, shape: string|null }>, unread: string[] }>}
 *          `mappings`: the mappings they define, in full; `vendors`: the compute files they carry, in
 *          full → the functions each exports (empty when a library's could not be read); each null
 *          when `types` is. `fits`: each mapping read here, in full → its `direction` and `shape`,
 *          never null, since a mapping read declares them whatever else could not be read
 */
export async function siteDeclaredTypes(siteRoot, siteYml, { scope = null, foundationDir, primary } = {}) {
  const types = new Set()
  const mappings = new Set()
  // Each mapping in full → its `direction` and `shape`, as its foundation declares it: what a line's
  // channel takes is judged from these (`mappingMisfits`).
  const fits = new Map()
  const addMappings = (schema, at) => {
    for (const [ref, decl] of Object.entries(schema._mappings || {})) {
      const full = qualifyRef(ref, at)
      mappings.add(full)
      fits.set(full, { direction: decl?.direction ?? null, shape: decl?.shape ?? null })
    }
  }
  const vendors = new Map()
  const addVendors = (schema, at) => {
    for (const [ref, v] of Object.entries(schema._compute || {})) vendors.set(qualifyRef(ref, at), new Set(v?.exports || []))
  }
  const unread = []
  const dir = foundationDir ? resolve(foundationDir) : localFoundationDir(siteRoot, siteYml)
  if (!dir) {
    unread.push(`its foundation${typeof siteYml?.foundation === 'string' ? `, \`${siteYml.foundation}\`,` : ''} is not in this project`)
  } else {
    const schema = primary !== undefined && !foundationDir ? primary : await foundationSchema(dir)
    if (!schema) unread.push('its foundation could not be read')
    else {
      for (const ref of Object.keys(schema.dataSchemas || {})) types.add(qualifyRef(ref, scope))
      for (const ref of backendModelsRendered(schema)) types.add(ref)
      addMappings(schema, scope)
      addVendors(schema, scope)
    }
  }
  for (const entry of Array.isArray(siteYml?.extensions) ? siteYml.extensions : []) {
    const declared = typeof entry === 'string' ? entry : isMap(entry) ? entry.url : null
    const name = workspaceExtensionName(declared, siteYml?.base)
    const extDir = name ? findSiteExtension(name, siteRoot) : null
    if (!extDir) {
      unread.push(`the extension${typeof declared === 'string' ? ` \`${declared}\`` : ''} is not in this project`)
      continue
    }
    const schema = await foundationSchema(extDir)
    if (!schema) {
      unread.push(`the extension \`${name}\` could not be read`)
      continue
    }
    const extScope = await foundationScope(extDir)
    for (const ref of Object.keys(schema.dataSchemas || {})) {
      if (ref.startsWith('@/') && !extScope) {
        unread.push(`the extension \`${name}\` has no scope yet`)
        break
      }
      types.add(qualifyRef(ref, extScope))
    }
    for (const ref of backendModelsRendered(schema)) types.add(ref)
    addMappings(schema, extScope)
    addVendors(schema, extScope)
  }
  return {
    types: unread.length ? null : types,
    mappings: unread.length ? null : mappings,
    vendors: unread.length ? null : vendors,
    // Kept whatever else could not be read: what a mapping read here declares stands on its own.
    fits,
    unread,
  }
}

/** The site's foundation's folder, when it is in the project — else null (a catalog ref, a URL). */
function localFoundationDir(siteRoot, siteYml) {
  if (!siteYml?.foundation) return null
  try {
    const info = detectFoundationType(siteYml.foundation, siteRoot)
    return info?.type === 'local' && info.path ? info.path : null
  } catch {
    return null // a declaration the resolver refuses is the build's to report
  }
}

/** A workspace extension's name, from its declaration — a name, or a site-relative URL — or null. */
function workspaceExtensionName(declared, base) {
  if (typeof declared !== 'string') return null
  if (declared.startsWith('/')) return extensionNameOf(declared, base)?.name ?? null
  return /^[a-z0-9][a-z0-9-]*$/i.test(declared) ? declared : null
}

/** A foundation's schema: from its source, else its build, else null. */
async function foundationSchema(dir) {
  try {
    return await buildSchema(resolveFoundationSrcPath(dir))
  } catch {
    try {
      return JSON.parse(readFileSync(join(dir, 'dist', 'meta', 'schema.json'), 'utf8')) || null
    } catch {
      return null
    }
  }
}

/** The scope in a foundation's name, or null. */
async function foundationScope(dir) {
  try {
    return splitFoundationName((await readFoundationName(dir)).name).scope
  } catch {
    return null
  }
}

/**
 * `blueprint.yml` read and checked — the file half of a site's backend blueprint (`./blueprint.js`
 * has the rest: the wire, the pull, and what a backend would leave out).
 *
 * ⭐ ITS OWN MODULE, AND A LIGHT ONE: YAML and the shape, nothing more, so a reader of the file
 * alone loads neither the push nor the pull.
 *
 * ```js
 * const blueprint = readBlueprint(siteRoot)   // a map, {} for an empty file, or null
 * ```
 *
 * ⛔ *Until 2026-11-30 it was also exported, as `@uniweb/build/blueprint`, for the mock
 * `@uniweb/api` shipped, its one importer. The subpath was retired with the mock.*
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { parseSchemaRef } from '@uniweb/schemas/format'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'

/** The file, beside `site.yml`. */
export const BLUEPRINT_FILE = 'blueprint.yml'

/** What the file holds, in the order a pull writes it. */
export const BLUEPRINT_KEYS = Object.freeze(['signup', 'teams', 'access', 'publicQueries', 'store', 'integrations', 'agent'])

/** The two keys whose entries are types. */
export const TYPE_KEYS = Object.freeze(['access', 'publicQueries'])

const SIGNUP = Object.freeze(['open', 'invite_only'])
const LEVELS = Object.freeze(['read', 'edit'])
/**
 * A type's keys in `access`. `payments` lists the file's `teams` whose people may read the card
 * payments that convey a record of the type. It stands apart from `all`, since a team's `admin`
 * over a type's entries doesn't include its payments.
 */
const ACCESS_KEYS = Object.freeze(['add', 'all', 'payments'])
/**
 * A public query's keys. `owners_in` names one of the file's `teams`: the set is then only the
 * entries whose owner is now in that team, such as a "find a member" page of current members. It
 * narrows what the site owner publishes, never who may read, and changes no entry.
 */
const QUERY_KEYS = Object.freeze(['whole', 'where', 'sort', 'limit', 'owners_in'])
const TEAM_KEYS = Object.freeze(['label', 'joins'])
/**
 * A team's condition: who the backend keeps in it, by what they hold — `joins: { holds: ['@/membership'] }`
 * puts in everyone holding a record of a type listed, bought or by a live subscription, and takes
 * them out when it lapses or is refunded. A list is *any of*. Its keys are the backend's closed
 * list of kinds, of which a blueprint names `holds` alone. A blueprint names types, since no record
 * exists when a backend starts; a condition on one record is set in the Admin App.
 */
const JOIN_KINDS = Object.freeze(['holds'])
/**
 * The store's keys, each a list of types, since no record exists when a backend starts:
 *
 * - `sells`, the types the solution sells — `store: { sells: ['@/course'] }`. A hint for where its
 *   owner picks what to sell, which lists these types first; nothing is refused at checkout for a
 *   type it doesn't name.
 * - `one_of`, the types a buyer holds at most one offering of — `one_of: ['@/membership-level']`.
 *   Buying another of the same type changes their subscription at the end of its period.
 *
 * A backend applies them once, when it starts, and the owner changes them in the Admin App after.
 */
const STORE_KEYS = Object.freeze(['sells', 'one_of'])
/** What each of the store's lists holds, in a refusal's words. */
const STORE_LISTS = Object.freeze({
  sells: "the types the solution sells — `sells: ['@/course']`",
  one_of: "the types a buyer holds at most one offering of — `one_of: ['@/course']`",
})

/**
 * An integration line, as a backend takes it. Refused here exactly as a backend refuses it, and no
 * more, as far as the line goes: a line this takes, a backend takes, except for what a hook's
 * `settings` hold (below). Whether its mapping fits its channel needs the foundation's mappings,
 * which this light module doesn't read: `./blueprint.js` judges it (`mappingMisfits`), and a push
 * and a build refuse a misfit there [Diego, 2026-11-28].
 */
const INTEGRATION_KEYS = Object.freeze([
  'label', 'mapping', 'channel', 'trigger', 'filter', 'settings', 'enabled', 'reply', 'reply_about', 'requires_role', 'vendor',
])
/**
 * `settings:`: how a hook's sender signs its events, which the solution's developer knows and every
 * backend of the solution shares — `{ signature: hmac_sha256, signature_header: X-Shopify-Hmac-Sha256,
 * id_header: X-Shopify-Webhook-Id }`. Only on a hook's line, and a map.
 *
 * ⚖️ WHAT IT HOLDS IS THE HOOK'S OWN TO JUDGE, as a filter's `where` is the backend's: a backend
 * refuses, at the push, a setting the hook's check doesn't read or refuses, naming it. Not judged
 * here, because the ways a sender signs grow with the systems a hook hears from, and a project's
 * pinned CLI that knew only today's ways would stop the whole push over a setting a newer backend
 * reads.
 */
const SIGNED = 'hook'
/**
 * `requires_role:`: the role a person needs to run the integration — only on one a person runs, a
 * `file` line or an `email` or `http` line whose trigger is `manual`. One that runs by itself has
 * nobody to ask. The roles are the backend's.
 */
const ROLES = Object.freeze(['system_admin', 'unit_admin', 'content_editor', 'content_reader', 'user'])
/** The channels whose lines a person sends by hand, with trigger `manual`. */
const MESSAGES = Object.freeze(['email', 'http'])
/**
 * `vendor:`: a compute function the platform runs in place of an address, `'@/courses#grade'` — a
 * compute file the site's foundations carry, named as a mapping is, then `#` and the function it
 * exports. Only on the answering channel, since a function's answer is what the reply reads.
 */
const VENDOR_FN = /^[A-Za-z_$][A-Za-z0-9_$]*$/
/** The one channel whose endpoint answers, so the one a `reply` mapping may sit on. */
const REPLYING = 'http'
/** `reply_about`: a field of the reply's type, `section.field`. */
const SECTION_FIELD = /^[^.\s]+\.[^.\s]+$/
const CHANNELS = Object.freeze(['file', 'feed', 'email', 'http', 'hook'])
const TRIGGERS = Object.freeze(['manual', 'on_fetch', 'on_create', 'on_match', 'on_change', 'on_event'])
/** Each channel → the triggers it pairs with. */
const PAIRS = Object.freeze({
  file: ['manual'],
  feed: ['on_fetch'],
  email: ['on_create', 'on_match', 'on_change', 'manual'],
  http: ['on_create', 'on_match', 'on_change', 'manual'],
  // The other system posts its events to the integration's own address on the site's backend, and
  // each one is written through the line's mapping: `on_event` is the hook's one trigger, and no
  // other channel's.
  hook: ['on_event'],
})
/**
 * The channel whose line takes no `enabled` at all: a hook starts switched off whatever the file
 * says, since its signing key is its owner's to set first.
 */
const KEYED = 'hook'
/**
 * The channels a line may switch on with `enabled: true` — and an `http` line that names a `vendor:`,
 * which has no address for its owner to give first.
 */
const ENABLEABLE = Object.freeze(['file', 'feed'])

/** In `all`, every member of the home org: the one name there that is not a team. */
const MEMBERS = 'members'

const TEAM_ID = /^[a-z0-9-]+$/

/**
 * YAML 1.1's words for a switch, which js-yaml (YAML 1.2) reads as text, as
 * `services-request.js` says them.
 */
const SWITCH_WORDS = /^(y|yes|on|true|n|no|off|false)$/i
const ON_WORDS = /^(y|yes|on|true)$/i

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** What a value is, in words — for a message that says what was found. */
function described(value) {
  if (value === null || value === undefined) return 'empty'
  if (Array.isArray(value)) return 'a list'
  if (typeof value === 'string') return value.trim() ? `the text \`${value}\`` : 'empty'
  return `\`${JSON.stringify(value)}\``
}

/** `a`, `b`, `c` and `d` — each in backticks. */
function listed(names) {
  const quoted = names.map((n) => `\`${n}\``)
  return quoted.length < 2 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`
}

// ── Reading the file ──────────────────────────────────────────────────────────────

/**
 * `blueprint.yml` as written: a map, `{}` for a file that says nothing yet, or null when there is
 * no file.
 *
 * @param {string} siteRoot - the folder holding `site.yml`
 * @returns {object|null}
 * @throws {Error} when the file is not YAML, or not a map
 */
export function readBlueprint(siteRoot) {
  const file = join(siteRoot, BLUEPRINT_FILE)
  if (!existsSync(file)) return null
  const text = readFileSync(file, 'utf8')
  let value
  try {
    value = yaml.load(text, YAML_OPTIONS)
  } catch (err) {
    throw new Error(`[uniweb] ${BLUEPRINT_FILE}: ${unreadableYaml(err, text)}`)
  }
  if (value === undefined || value === null) return {}
  if (!isMap(value)) {
    throw new Error(`[uniweb] ${BLUEPRINT_FILE} is a map of ${listed(BLUEPRINT_KEYS)} — not ${described(value)}.`)
  }
  return value
}

/**
 * The parser's message, and the fix for the mistake every blueprint invites: a type the foundation
 * names as its own starts with `@`, which YAML reserves, and unquoted it stops the parse with a
 * message that names only the line.
 */
function unreadableYaml(err, text) {
  const first = String(err?.message || err).split('\n')[0].replace(/\.$/, '')
  const line = Number.isInteger(err?.mark?.line) ? text.split('\n')[err.mark.line] ?? '' : ''
  const key = line.match(/(?:^|[\s{,])(@[^\s'":]*)\s*:/)?.[1]
  return key ? `${first}. A key that starts with \`@\` is quoted: \`'${key}':\`.` : `${first}.`
}

// ── Its shape ─────────────────────────────────────────────────────────────────────

/**
 * Everything in a blueprint that its shape does not allow, each said with its key and its fix —
 * `[]` when there is nothing. Only the shape: whether its types are ones the site's foundations
 * declare is `blueprintWarnings`', and never a refusal.
 *
 * @param {*} blueprint - as `readBlueprint` read it
 * @returns {string[]}
 */
export function blueprintProblems(blueprint) {
  if (blueprint === null || blueprint === undefined) return []
  if (!isMap(blueprint)) return [`it is a map of ${listed(BLUEPRINT_KEYS)} — not ${described(blueprint)}.`]
  const found = []

  for (const key of Object.keys(blueprint)) {
    if (!BLUEPRINT_KEYS.includes(key)) {
      found.push(`\`${key}\` is not one of its keys, which are ${listed(BLUEPRINT_KEYS)}.`)
    }
  }

  if ('signup' in blueprint && !SIGNUP.includes(blueprint.signup)) {
    found.push(`\`signup\` is \`open\` or \`invite_only\` — not ${described(blueprint.signup)}.`)
  }

  // The teams a line may name. Every id the file gives counts, even one it refuses, so that one
  // mistake is said once and not again at every line naming it.
  const teams = blueprint.teams
  const teamIds = isMap(teams) ? new Set(Object.keys(teams)) : null
  if (teams !== undefined) found.push(...teamProblems(teams))
  // A file with no `teams` founds none for `payments` or `owners_in` to name; one whose `teams` is
  // refused is said once, there.
  const founded = teams === undefined ? new Set() : teamIds
  if (blueprint.access !== undefined) found.push(...accessProblems(blueprint.access, teamIds, founded))
  if (blueprint.publicQueries !== undefined) found.push(...publicQueryProblems(blueprint.publicQueries, founded))
  if (blueprint.store !== undefined) found.push(...storeProblems(blueprint.store))
  if (blueprint.integrations !== undefined) found.push(...integrationProblems(blueprint.integrations))
  // How the site's members' agents begin: the site's switch and month, and each agent's settings by
  // its name. The backend checks it line by line, and names what it leaves out when it starts, an
  // agent the site's foundations don't declare among them. Only its being a map is the file's.
  if (blueprint.agent !== undefined && !isMap(blueprint.agent)) {
    found.push(`\`agent\` is a map — \`agent: { enabled: true, agents: { tutor: { enabled: true, who: { teams: [learners] } } } }\` — not ${described(blueprint.agent)}.`)
  }
  return found
}

function teamProblems(teams) {
  if (!isMap(teams)) {
    return [`\`teams\` is a map of teams by id — \`teams: { sales: { label: Sales } }\` — not ${described(teams)}.`]
  }
  const found = []
  const named = new Map()
  for (const [id, team] of Object.entries(teams)) {
    const at = `teams.${id}`
    if (id === MEMBERS) {
      found.push(`\`${at}\`: \`members\` means every member in \`all\`, so no team has that id.`)
      continue
    }
    if (!TEAM_ID.test(id)) {
      found.push(`\`${at}\`: a team's id is lowercase letters, digits and dashes — its name goes in its \`label\`.`)
      continue
    }
    if (!isMap(team)) {
      found.push(`\`${at}\` is a map — \`${id}: {}\`, or \`${id}: { label: … }\` to name it — not ${described(team)}.`)
      continue
    }
    for (const key of Object.keys(team)) {
      if (!TEAM_KEYS.includes(key)) {
        found.push(`\`${at}.${key}\` is not a team's key: a team has a \`label\`, and \`joins\` for who the backend keeps in it.`)
      }
    }
    if ('joins' in team) found.push(...joinsProblems(`${at}.joins`, team.joins))
    if ('label' in team && (typeof team.label !== 'string' || !team.label.trim())) {
      found.push(`\`${at}.label\` is the team's name — not ${described(team.label)}.`)
      continue
    }
    // A team's name is its label, or its id when it has none, and no two teams share one.
    const name = 'label' in team ? team.label : id
    if (named.has(name)) found.push(`\`teams.${named.get(name)}\` and \`${at}\` are both named \`${name}\`: give each team its own.`)
    else named.set(name, id)
  }
  return found
}

function joinsProblems(at, joins) {
  if (!isMap(joins) || !Object.keys(joins).length) {
    return [`\`${at}\` says who the backend keeps in the team — \`joins: { holds: ['@/membership'] }\` — not ${described(joins)}.`]
  }
  const found = []
  for (const [kind, value] of Object.entries(joins)) {
    if (!JOIN_KINDS.includes(kind)) {
      found.push(`\`${at}.${kind}\` is not a condition a blueprint names: ${listed(JOIN_KINDS)}.`)
      continue
    }
    if (!Array.isArray(value) || !value.length) {
      found.push(`\`${at}.${kind}\` is a list of types — \`${kind}: ['@/membership']\` — not ${described(value)}.`)
      continue
    }
    for (const type of value) {
      if (typeof type !== 'string' || !/^@[^/\s]*\/[^\s]+$/.test(type)) {
        found.push(
          `\`${at}.${kind}\` lists ${described(type)}: a blueprint names types (\`@/membership\`), since no record exists ` +
            'when a backend starts. A condition on one record is set in the Admin App.'
        )
      }
    }
  }
  return found
}

function storeProblems(store) {
  if (!isMap(store)) {
    return [`\`store\` is a map — \`store: { sells: ['@/course'] }\` — not ${described(store)}.`]
  }
  const found = []
  for (const key of Object.keys(store)) {
    if (!STORE_KEYS.includes(key)) found.push(`\`store.${key}\` is not one of the store's keys, which are ${listed(STORE_KEYS)}.`)
  }
  for (const key of STORE_KEYS) if (key in store) found.push(...storeListProblems(`store.${key}`, store[key], STORE_LISTS[key]))
  return found
}

function storeListProblems(at, types, what) {
  if (!Array.isArray(types) || !types.length) return [`\`${at}\` is a list of ${what} — not ${described(types)}.`]
  const found = []
  const seen = new Set()
  for (const type of types) {
    if (typeof type !== 'string') {
      found.push(`\`${at}\` lists ${described(type)}: it names types, since no record exists when a backend starts.`)
      continue
    }
    const problem = typeNameProblem(at, type)
    if (problem) found.push(problem)
    else if (seen.has(type)) found.push(`\`${at}\` names \`${type}\` twice.`)
    seen.add(type)
  }
  return found
}

function accessProblems(access, teamIds, founded) {
  if (!isMap(access)) {
    return [`\`access\` is a map of types — \`access: { '@/vehicle': { add: [sales] } }\` — not ${described(access)}.`]
  }
  const found = []
  for (const [type, line] of Object.entries(access)) {
    const at = `access.${type}`
    const name = typeNameProblem(at, type)
    if (name) found.push(name)
    if (!isMap(line)) {
      found.push(`\`${at}\` is a map of \`add\`, \`all\` and \`payments\` — \`'${type}': { add: open }\` — not ${described(line)}.`)
      continue
    }
    for (const key of Object.keys(line)) {
      if (!ACCESS_KEYS.includes(key)) {
        found.push(`\`${at}.${key}\` is not one of a type's keys: \`add\`, who adds its entries, \`all\`, who reads or edits every one, and \`payments\`, the teams that read its payments.`)
      }
    }
    if ('add' in line) found.push(...addProblems(`${at}.add`, line.add, teamIds))
    if ('all' in line) found.push(...allProblems(`${at}.all`, line.all, teamIds))
    if ('payments' in line) found.push(...paymentsProblems(`${at}.payments`, line.payments, founded))
  }
  return found
}

function addProblems(at, add, teamIds) {
  if (add === 'open') return []
  if (!Array.isArray(add)) {
    return [`\`${at}\` is \`open\`, a list of teams, or \`[]\` for none — not ${described(add)}.`]
  }
  const found = []
  for (const team of add) {
    if (team === MEMBERS) {
      found.push(`\`${at}\` names \`members\`: to let every signed-in account add entries of the type, write \`add: open\`.`)
    } else if (typeof team !== 'string') {
      found.push(`\`${at}\` lists ${described(team)}, which is not a team's id.`)
    } else if (teamIds && !teamIds.has(team)) {
      found.push(`\`${at}\` names \`${team}\`, which is not one of \`teams\`.`)
    }
  }
  return found
}

function allProblems(at, all, teamIds) {
  if (!isMap(all)) {
    return [`\`${at}\` is a map of teams, or \`members\`, to \`read\` or \`edit\`, or a team to \`admin\` — \`all: { sales: edit }\` — not ${described(all)}.`]
  }
  const found = []
  for (const [who, level] of Object.entries(all)) {
    if (who !== MEMBERS && teamIds && !teamIds.has(who)) {
      found.push(`\`${at}.${who}\` is neither one of \`teams\` nor \`members\`, every member.`)
    }
    // A team may administer every entry of the type; the floor every member stands on holds no
    // `admin` (the blueprint contract §3.1).
    if (level === 'admin' && who !== MEMBERS) continue
    if (!LEVELS.includes(level)) found.push(levelProblem(`${at}.${who}`, level))
  }
  return found
}

function paymentsProblems(at, payments, teamIds) {
  if (!Array.isArray(payments)) {
    return [`\`${at}\` is a list of teams — \`payments: [treasurer]\` — not ${described(payments)}.`]
  }
  const found = []
  for (const team of payments) {
    if (team === MEMBERS) {
      found.push(`\`${at}\` names \`members\`, every signed-in account: only a team reads a type's payments.`)
    } else if (typeof team !== 'string') {
      found.push(`\`${at}\` lists ${described(team)}, which is not a team's id.`)
    } else if (teamIds && !teamIds.has(team)) {
      found.push(`\`${at}\` names \`${team}\`, which is not one of \`teams\`.`)
    }
  }
  return found
}

function levelProblem(at, level) {
  if (level === 'view') return `\`${at}\` is \`view\`: the level that reads every entry is \`read\`.`
  if (level === 'admin') return `\`${at}\` is \`admin\`, which every member would hold: \`members\` gets \`read\` or \`edit\`, and a team may get \`admin\`.`
  return `\`${at}\` is \`read\` or \`edit\`, or a team's \`admin\` — not ${described(level)}.`
}

function publicQueryProblems(queries, teamIds) {
  if (!isMap(queries)) {
    return [`\`publicQueries\` is a map of types — \`publicQueries: { '@/vehicle': { whole: false } }\` — not ${described(queries)}.`]
  }
  const found = []
  for (const [type, entry] of Object.entries(queries)) {
    const at = `publicQueries.${type}`
    const name = typeNameProblem(at, type)
    if (name) found.push(name)
    if (!isMap(entry)) {
      found.push(`\`${at}\` is a map that says at least \`whole\` — \`'${type}': { whole: false }\` — not ${described(entry)}.`)
      continue
    }
    for (const key of Object.keys(entry)) {
      if (!QUERY_KEYS.includes(key)) found.push(`\`${at}.${key}\` is not one of a public query's keys, which are ${listed(QUERY_KEYS)}.`)
    }
    // ⭐ STATED EVERY TIME: a public query that leaves `whole` out serves every entry of the type
    // whole, so the file asks for the choice the admin app's screen asks for.
    if (!('whole' in entry)) {
      found.push(
        `\`${at}\` says nothing of \`whole\`: write \`whole: false\` to let visitors read the entries' briefs, ` +
          'or `whole: true` for whole entries. Left out, every entry is served whole.'
      )
    } else if (typeof entry.whole !== 'boolean') {
      found.push(
        typeof entry.whole === 'string' && SWITCH_WORDS.test(entry.whole.trim())
          ? `\`${at}.whole\` is the text \`${entry.whole}\`, not true or false — YAML reads yes, no, on and off as words. Write \`whole: ${ON_WORDS.test(entry.whole.trim())}\`.`
          : `\`${at}.whole\` is true or false — not ${described(entry.whole)}.`
      )
    }
    if ('owners_in' in entry) found.push(...ownersInProblems(`${at}.owners_in`, entry.owners_in, teamIds))
  }
  return found
}

/** A public query's `owners_in`: one team's id, of a team the file founds. */
function ownersInProblems(at, team, teamIds) {
  if (team === MEMBERS) {
    return [`\`${at}\` names \`members\`, every signed-in account: leave \`owners_in\` out to list every owner's entries.`]
  }
  if (typeof team !== 'string') {
    return [`\`${at}\` is one team's id — \`owners_in: members-in-good-standing\` — not ${described(team)}.`]
  }
  if (teamIds && !teamIds.has(team)) return [`\`${at}\` names \`${team}\`, which is not one of \`teams\`.`]
  return []
}

function integrationProblems(integrations) {
  if (!isMap(integrations)) {
    return [
      `\`integrations\` is a map of integrations by id — \`integrations: { meta-catalog: { mapping: '@/vehicle-to-meta', channel: feed, trigger: on_fetch } }\` — not ${described(integrations)}.`,
    ]
  }
  const found = []
  for (const [id, line] of Object.entries(integrations)) {
    const at = `integrations.${id}`
    if (!TEAM_ID.test(id)) {
      found.push(`\`${at}\`: an integration's id is lowercase letters, digits and dashes — its name goes in its \`label\`.`)
      continue
    }
    if (!isMap(line)) {
      found.push(`\`${at}\` is a map of ${listed(INTEGRATION_KEYS)} — not ${described(line)}.`)
      continue
    }
    for (const key of Object.keys(line)) {
      if (!INTEGRATION_KEYS.includes(key)) {
        found.push(
          `\`${at}.${key}\` is not one of an integration's keys, which are ${listed(INTEGRATION_KEYS)}. ` +
            'An address, a URL or a key is the owner\'s to give in the admin app, never the file\'s.'
        )
      }
    }
    if ('label' in line && (typeof line.label !== 'string' || !line.label.trim())) {
      found.push(`\`${at}.label\` is the integration's name — not ${described(line.label)}.`)
    }
    if (!('mapping' in line)) {
      found.push(`\`${at}\` names no \`mapping\`: one of the foundation's own is \`mapping: '@/<name>'\`.`)
    } else {
      const name = refNameProblem(`${at}.mapping`, line.mapping, 'mapping')
      if (name) found.push(name)
    }
    const channelOk = CHANNELS.includes(line.channel)
    const triggerOk = TRIGGERS.includes(line.trigger)
    if (!channelOk) found.push(`\`${at}.channel\` is one of ${listed(CHANNELS)} — not ${described(line.channel)}.`)
    if (!triggerOk) found.push(`\`${at}.trigger\` is one of ${listed(TRIGGERS)} — not ${described(line.trigger)}.`)
    if (channelOk && triggerOk && !PAIRS[line.channel].includes(line.trigger)) {
      found.push(`\`${at}\`: a \`${line.channel}\` integration's trigger is one of ${listed(PAIRS[line.channel])} — not \`${line.trigger}\`.`)
    }
    if ('reply' in line) {
      const name = refNameProblem(`${at}.reply`, line.reply, 'mapping')
      if (name) found.push(name)
      if (channelOk && line.channel !== REPLYING) {
        found.push(`\`${at}.reply\`: only an \`${REPLYING}\` integration is answered, so only one takes a \`reply\` — not a \`${line.channel}\` one.`)
      }
    }
    if ('reply_about' in line) {
      if (!('reply' in line)) {
        found.push(`\`${at}.reply_about\` names a field of the reply's type, so it goes with a \`reply\` mapping — the line has none.`)
      } else if (typeof line.reply_about !== 'string' || !SECTION_FIELD.test(line.reply_about)) {
        found.push(`\`${at}.reply_about\` is a field of the reply's type, \`section.field\` — \`identity.submission\` — not ${described(line.reply_about)}.`)
      }
    }
    if ('vendor' in line) {
      const problem = vendorRefProblem(`${at}.vendor`, line.vendor)
      if (problem) found.push(problem)
      if (channelOk && line.channel !== REPLYING) {
        found.push(`\`${at}.vendor\`: a compute function answers, so it sits on an \`${REPLYING}\` integration — not a \`${line.channel}\` one.`)
      }
    }
    if ('filter' in line && !isMap(line.filter)) {
      found.push(`\`${at}.filter\` is a map — \`filter: { where: { status: sold } }\` — not ${described(line.filter)}.`)
    }
    if ('settings' in line) {
      if (channelOk && line.channel !== SIGNED) {
        found.push(`\`${at}.settings\` says how a hook's sender signs, so only a \`${SIGNED}\` integration takes it — not a \`${line.channel}\` one.`)
      } else if (!isMap(line.settings)) {
        found.push(
          `\`${at}.settings\` is a map — \`settings: { signature: hmac_sha256, signature_header: X-Shopify-Hmac-Sha256, ` +
            `id_header: X-Shopify-Webhook-Id }\` — not ${described(line.settings)}.`
        )
      }
    }
    if ('requires_role' in line) {
      if (!ROLES.includes(line.requires_role)) {
        found.push(`\`${at}.requires_role\` is one of ${listed(ROLES)} — not ${described(line.requires_role)}.`)
      }
      const byHand = line.channel === 'file' || (MESSAGES.includes(line.channel) && line.trigger === 'manual')
      if (channelOk && triggerOk && !byHand) {
        found.push(
          `\`${at}.requires_role\` names who may run the integration, so only one a person runs takes it — a \`file\` one, ` +
            `or an \`email\` or \`http\` one with trigger \`manual\` — and a \`${line.channel}\` one on \`${line.trigger}\` runs by itself.`
        )
      }
    }
    if ('enabled' in line) {
      if (channelOk && line.channel === KEYED) {
        found.push(
          `\`${at}.enabled\`: a \`${KEYED}\` integration starts switched off, whatever the file says, and its owner switches it on ` +
            'in the Solution Owner Console once its signing key is set. Leave `enabled` out.'
        )
      } else if (line.enabled !== true) {
        found.push(
          typeof line.enabled === 'string' && SWITCH_WORDS.test(line.enabled.trim())
            ? `\`${at}.enabled\` is the text \`${line.enabled}\` — YAML reads yes, no, on and off as words. Write \`enabled: true\`, or leave it out.`
            : `\`${at}.enabled\` is \`true\`, or left out — not ${described(line.enabled)}.`
        )
      } else if (channelOk && !ENABLEABLE.includes(line.channel) && !(line.channel === REPLYING && 'vendor' in line)) {
        found.push(
          `\`${at}.enabled\`: a \`${line.channel}\` integration is switched on by its owner in the Solution Owner Console, ` +
            'once its address is given. Leave `enabled` out.'
        )
      }
    }
  }
  return found
}

/** A compute function's name, `'@/<file>#<function>'` or `'@scope/<file>#<function>'`, or null. */
function vendorRefProblem(at, ref) {
  const hash = typeof ref === 'string' ? ref.lastIndexOf('#') : -1
  const file = hash > 0 ? ref.slice(0, hash) : null
  const fn = hash > 0 ? ref.slice(hash + 1) : null
  if (!file || !VENDOR_FN.test(fn)) {
    return `\`${at}\` is a compute file and the function it exports — \`'@/courses#grade'\` — not ${described(ref)}.`
  }
  return refNameProblem(at, file, 'compute file')
}

/** A name that must be `@/x` or `@scope/x`, or null. */
function refNameProblem(at, ref, what) {
  try {
    parseSchemaRef(ref)
    return null
  } catch {
    const bare = String(ref).replace(/^@?\/?/, '')
    return `\`${at}\` names no ${what}: one of the foundation's own is \`'@/${bare}'\`, and any other is named in full, \`'@scope/${bare}'\`.`
  }
}

/** A type's name is `@/x` or `@scope/x` (`parseSchemaRef`), or null. */
function typeNameProblem(at, type) {
  try {
    parseSchemaRef(type)
    return null
  } catch {
    const bare = String(type).replace(/^@?\/?/, '')
    return `\`${at}\` names no type: one of the foundation's own is \`'@/${bare}'\`, and any other is named in full, \`'@scope/${bare}'\`.`
  }
}

/**
 * Whether `site.yml` names the `backend` service — on, off, or settings. The row a blueprint rides.
 *
 * @param {object} siteYml
 * @returns {boolean}
 */
function namesBackend(siteYml) {
  const services = siteYml?.services
  return isMap(services) && services.backend !== undefined && services.backend !== null
}

/**
 * Stop on a blueprint neither a build nor a push can take — beside `refuseUnreadableServices`.
 *
 * ⭐ A MALFORMED BLUEPRINT REFUSES THE WHOLE PUSH, content included: the backend refuses a push
 * whose `backend` row it cannot read, and the author who can fix the line is at the keyboard.
 *
 * Also refused, since the two files must agree:
 *
 *   - a `blueprint:` in `site.yml::services.backend` — the blueprint's one home is its file, and a
 *     push would send that one with its types unqualified;
 *   - a blueprint beside a `site.yml` that names no `backend` service: it rides that row, so with
 *     none it would go nowhere. ⚠️ A `backend` that is off still carries it — `backend: false`, or
 *     `enabled: false` — as the row does: a pull writes an off row's blueprint back, and turning the
 *     backend on again in the app starts from it.
 *
 * @param {object|null} blueprint - as `readBlueprint` read it
 * @param {{ siteYml?: object, where?: string }} [opts]
 * @throws {Error} naming each key and its fix
 */
export function refuseUnreadableBlueprint(blueprint, { siteYml = null, where = BLUEPRINT_FILE } = {}) {
  const inSite = siteYml?.services?.backend
  if (isMap(inSite) && inSite.blueprint !== undefined) {
    throw new Error(
      '[uniweb] site.yml: `services.backend.blueprint` is not read from site.yml — a site\'s blueprint is ' +
        `\`${BLUEPRINT_FILE}\`, beside it. Move the block there, as the file's whole content.`
    )
  }
  if (blueprint === null || blueprint === undefined) return
  const found = blueprintProblems(blueprint)
  if (found.length) {
    throw new Error(
      found.length === 1
        ? `[uniweb] ${where}: ${found[0]}`
        : `[uniweb] ${where} has lines a backend cannot take:\n${found.map((f) => `  - ${f}`).join('\n')}`
    )
  }
  if (siteYml && !namesBackend(siteYml)) {
    throw new Error(
      `[uniweb] ${where} says how a backend started from this site begins, and site.yml asks for none. ` +
        'Add `backend: true` under `services:` in site.yml, or remove the file.'
    )
  }
}

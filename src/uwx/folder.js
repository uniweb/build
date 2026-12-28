// Build the one `@uniweb/folder` entity that organizes a site's records.
//
// A site sync carries the site-content entity, the record entities, and — when the
// site has records — ONE `@uniweb/folder` entity describing how they are
// organized. `@uniweb/folder` is a normal section-keyed entity (the "structured
// content all the way down" invariant): its document is `{ info?, contents }`.
//   - `contents` is the self-nesting tree (an array), nesting via `$children` — the
//     same mechanism site-content pages/sections use. Each node holds REFERENCES,
//     never content:
//       - a LEAF references one record entity: `{ kind: 'ref', name, entry, label?, tags? }` —
//         `entry: { schema, entity: <uuid> }` once the record was minted (back-filled
//         into its file), or `entry: { $ref: "<$id>" }` while brand-new (resolved
//         within this payload); `label` (a localized map) and `tags` are what
//         `records/folder.yml` says about the record, since 2026-09-27.
//       - a BRANCH is a sub-folder: `{ kind: 'branch', name, label?, tags?, $children }`.
//
// ⭐ A LEAF'S `name` IS ITS RECORD'S HANDLE — the slug, the records service's `$name` —
// and a branch's `name` is the segment a query's `scope:` names. `label` is a branch's
// display text, a localized map (`{ en: "Blog" }`).
//
// ⛔ A FOLDER IS NOT A URL MAP, AND ITS NAMES ARE NOT UNIQUE ACROSS SCHEMAS. It is a
// content pool organized for the curator's convenience [Diego, 2026-09-21]; a slug is
// resolved by a (parametric) query over one schema, never by where a record sits, and
// mapping a URL to a folder path takes an explicit `scope: :dir` on a query. So
// `article/intro` and `person/intro` side by side in one folder is ordinary. *(This
// note called `name` "the URL segment, sibling-unique" until 2026-09-21, and that
// wording led straight to a push refusing two such records.)* The store
// renamed the pair on 2026-09-04 (`path_segment` → `name`; the old display `name`
// → `label`); this emitter writes the new shape only and the pull reader
// (`records-project.js`) reads the new shape only. No alias on either side: the
// old key's PRESENCE was the version signal, and there is no population to
// carry.
//
// ⭐ WHAT IS IN THE FOLDER IS THE RECORDS DIRECTORY; HOW IT IS ORGANIZED IS
// `records/folder.yml` (ruled 2026-09-21 [Diego]). Every file in `records/` is a
// record and sits at the top of the folder unless `folder.yml` places it in a sub-folder. The
// organization used to be DERIVED — one branch per collection, mirroring the
// `collections/` subfolders — and the difference is the point: a sub-folder is a
// thing the author states, never a shadow of the schema folders, which declare a
// model and nothing else.
//
// ⛔ A SITE WITH NO RECORDS DIRECTORY SENDS NO FOLDER, which is inert: the backend's
// folder is left as it is, so a site whose records live only there is not emptied
// by a push of its pages. A directory holding no records sends an EMPTY folder,
// which removes what is there — the CLI asks first. (Until 2026-09-21 both states
// were `records.yml`'s — missing and empty — when that file was the membership list.)
//
// The folder carries NO `$uuid` of its own: the backend owns the site's
// `@uniweb/folder` and resolves it from the site-content uuid (the folder sync lane
// is keyed by the site's uuid on that backend, from `sync.json`), so no document
// here names one. The CLI keeps which entity it is beside the version it last took of it,
// in its cache, so that a push says what its folder descends from (`readFolderTaken`).

import { labelOnWire } from '../site/entry-label.js'
import { linkLeaf } from './link-records.js'
import { fileLeaf } from './file-records.js'

export const FOLDER_MODEL_NAME = '@uniweb/folder'
export const FOLDER_ENTITY_KEY = '@folder'

// ⭐ A MOVED RECORD'S ENTRY IS FOUND BY THE ENTITY IT HELD. A record moved to another data schema
// goes up as a new entity, so its leaf names it by `$ref` and carries no entity uuid to look the
// entry up by. The entity it held does: this key, on the leaf, carries it to the stamping below.
// A symbol, so it never reaches the wire (`JSON.stringify` skips it) or the folder's hash.
const MOVED_FROM = Symbol('movedFrom')

// Point one authored leaf at the record entity it names. The folder's `contents`
// field is polymorphic (it can reference any data schema), so the ref uses the
// entity_ref OPEN form `{ schema, entity }` — not a bare uuid (a bare uuid is only
// valid when the field pins a single schema). Known uuid → `entry: { schema, entity
// }`; brand-new → `entry: { $ref: <$id> }`, the record's payload-local handle, which
// the backend resolves to the uuid it mints for that record in the same package.
//
// ⛔ `$ref` IS THE REFERENCE'S VALUE, NOT A KEY OF THE LEAF (2026-09-25). A backend
// resolves `{ $ref }` wherever a reference value goes, and refuses the key form it
// replaced, `{ kind: 'ref', name, $ref }`. There is no window: a CLI that writes the key
// form cannot push a site with a record new to that backend.
//
// ⭐ `schema` carries the data schema's SCOPED NAME (`@std/article`), never a Model id
// — agreed with backend 2026-09-24: a Model id is the backend's internal identity and
// does not cross `/dev`, while a scoped name is how we address a data schema in the
// registry of the backend we talk to. ⛔ Neither is an identity across backends: each
// has its own registry [Diego, 2026-09-24]. (A TODO here asked
// for the id until then; the agreement settled it the other way.) The key was `model`
// until the same date.
function refLeaf(entity) {
  const leaf = { kind: 'ref', name: entity.slug }
  if (entity.uuid) leaf.entry = { schema: entity.model, entity: entity.uuid }
  else leaf.entry = { $ref: entity.id } // the payload-local handle
  return leaf
}

/**
 * Turn the placed records into folder `contents`.
 *
 * ⛔ A LEAF WHOSE ENTITY IS MISSING IS DROPPED AND REPORTED, never emitted empty.
 * A `ref` with no `entry` is a placement pointing at nothing —
 * the backend cannot resolve it, and the failure would surface there rather than
 * here, as somebody else's error.
 *
 * @param {Array} nodes - from `site/records-config.js::resolveFolder`
 * @param {Map<string, object>} byEntityId - record entities, keyed by pool id
 * @param {string[]} missing - collects ids that resolved to no entity
 */
function contentsFromNodes(nodes, byEntityId, missing, sourceLocale, byLinkId = new Map(), byFileId = new Map()) {
  const out = []
  for (const node of nodes || []) {
    if (node.kind === 'branch') {
      const branch = { kind: 'branch', name: node.name }
      // The display text is a LOCALIZED field on the wire — a `{ locale: value }`
      // map, like every localized scalar this producer sends: every language the
      // file gives, or the one text it gives as the site's source locale's
      // (`entry-label.js`).
      if (node.label !== undefined) branch.label = labelOnWire(node.label, sourceLocale)
      if (Array.isArray(node.tags) && node.tags.length) branch.tags = [...node.tags]
      branch.$children = contentsFromNodes(node.$children, byEntityId, missing, sourceLocale, byLinkId, byFileId)
      out.push(branch)
      continue
    }
    // ⭐ A LINK RECORD IS AN ENTRY OF ITS OWN KIND, holding its data — never a ref to an entity
    // (`./link-records.js`).
    const link = byLinkId.get(node.$entityId)
    if (link) {
      out.push(linkLeaf(link, node, sourceLocale))
      continue
    }
    // …and so is a file record, its value an asset (`./file-records.js`).
    const file = byFileId.get(node.$entityId)
    if (file) {
      out.push(fileLeaf(file, node, sourceLocale))
      continue
    }
    const entity = byEntityId.get(node.$entityId)
    if (!entity) {
      missing.push(node.$entityId)
      continue
    }
    const leaf = refLeaf(entity)
    if (entity.movedFrom) leaf[MOVED_FROM] = entity.movedFrom
    // ⭐ What the folder says about the record (`records/folder.yml`, ruled 2026-09-27
    // [Diego]): its display text, localized as a branch's is, and its tags, in the order
    // written. A records service answers them beside the record as `$label` and `$tags`.
    if (node.label !== undefined) leaf.label = labelOnWire(node.label, sourceLocale)
    if (Array.isArray(node.tags) && node.tags.length) leaf.tags = [...node.tags]
    out.push(leaf)
  }
  return out
}

// The uuid of the record a leaf references — once minted, `entry: { schema, entity }`
// (a bare uuid is tolerated). A brand-new record's leaf carries `entry: { $ref }`, and
// has none.
function recordOf(item) {
  if (item?.kind !== 'ref') return null
  const e = item.entry
  const uuid = e && typeof e === 'object' ? e.entity : e
  if (typeof uuid === 'string' && uuid) return uuid
  return typeof item[MOVED_FROM] === 'string' ? item[MOVED_FROM] : null
}

/**
 * Walk a folder document's `contents` tree, visiting every item with the keys that
 * address it: its slash-joined `name` chain, whether that chain names it alone
 * (`unique`), and — for a leaf — the uuid of the record it references.
 *
 * ⭐ A SUB-FOLDER'S CHAIN NAMES IT WHATEVER RECORDS SIT BESIDE IT. `folder.yml` refuses two
 * sub-folders of one name at one level (`site/records-config.js::resolveFolder`), so a branch
 * is counted among the branches beside it. A leaf's chain names it only when nothing beside
 * it, branch or leaf, has its name: a leaf has its record's key, and never takes a branch's.
 * ⛔ Until 2026-11-16 a branch was counted among every item beside it, so a record named like
 * a sub-folder (`template/blog` at the top, beside the sub-folder `blog`) left the sub-folder
 * with no key. A key an earlier push had banked kept it bound while the map was merged; once
 * the map was written whole (2026-11-13), the next push sent the sub-folder with no `$uuid`,
 * as a new item, and the backend refused it: "409 Conflict — another item already has this
 * name" (measured on a site, 2026-11-15).
 *
 * ⛔ IT MUST RECURSE INTO `$children`. `contents` is SELF-NESTING: a walk of the
 * top level sees the branches and misses every record under them — which is 6 of
 * the 7 entries in a two-collection site. *(Named by the backend lane, 2026-08-27,
 * before it could be got wrong.)*
 */
function walkFolderItems(contents, cb, prefix = '') {
  const items = (contents || []).filter((item) => item && typeof item === 'object')
  const count = new Map()
  const branches = new Map()
  for (const item of items) {
    if (typeof item.name !== 'string') continue
    count.set(item.name, (count.get(item.name) || 0) + 1)
    if (item.kind === 'branch') branches.set(item.name, (branches.get(item.name) || 0) + 1)
  }
  for (const item of items) {
    const seg = typeof item.name === 'string' ? item.name : null
    const path = seg ? (prefix ? `${prefix}/${seg}` : seg) : prefix
    const unique = item.kind === 'branch' ? branches.get(seg) === 1 : count.get(seg) === 1
    if (seg) cb({ path, unique, record: recordOf(item) }, item)
    walkFolderItems(item.$children, cb, path)
  }
}

/**
 * Harvest per-item identity from the folder document the backend returns.
 *
 * ⭐ A PLACEMENT IS KEYED BY THE RECORD IT REFERENCES — `@<record uuid>` — because a
 * record has one placement, so that key is unique in the folder whatever the names
 * are. A branch is keyed by its `name` chain, and so is a leaf whose name nothing beside
 * it shares (`walkFolderItems`), which is what every placement map banked before
 * 2026-09-21 holds.
 *
 * ⛔ The chain alone assumed no two siblings share a name. Two records of different
 * schemas can (`article/intro`, `person/intro`), and keyed by `intro` both would
 * have been stamped with one uuid on the next push.
 *
 * ⭐ A record the app keeps in several places is keyed by the one the files hold (`entryInFiles`): each
 * other entry carries its own `$uuid` (`collectHeldEntries`).
 *
 * @param {object} doc - a stored `@uniweb/folder` document (`{ contents: [...] }`)
 * @param {Record<string,string>} [banked] - the placements the last sync banked, as this returns them
 * @returns {Record<string,string>} key → `$uuid` — `@<record uuid>`, or a `name` chain
 */
export function collectFolderItemUuids(doc, banked = {}) {
  const out = {}
  const inFiles = entryInFiles(doc, banked)
  walkFolderItems(doc?.contents, ({ path, unique, record }, item) => {
    if (typeof item.$uuid !== 'string' || !item.$uuid) return
    if (record && inFiles.get(record) === item) out[`@${record}`] = item.$uuid
    if (unique) out[path] = item.$uuid
  })
  return out
}

/**
 * What a stored folder says each record is: its entity's uuid → the data schema its entry names
 * (`entry: { schema, entity }`, the schema's scoped name). Banked beside the placements, so a push
 * can tell a record whose file moved to another schema (`records.js`, `heldTypes`).
 *
 * @param {object} doc - a stored `@uniweb/folder` document
 * @returns {Record<string,string>}
 */
export function collectFolderRecordTypes(doc) {
  const out = {}
  walkFolderItems(doc?.contents, (_at, item) => {
    const e = item?.kind === 'ref' ? item.entry : null
    if (e && typeof e === 'object' && typeof e.entity === 'string' && e.entity && typeof e.schema === 'string' && e.schema) {
      out[e.entity] = e.schema
    }
  })
  return out
}

/**
 * Which of a record's entries is the one its project's files hold: the one they held at the last sync,
 * while the folder still has it, else the first. So a second place given in the app changes no file.
 *
 * @param {object} doc - a stored `@uniweb/folder` document
 * @param {Record<string,string>} [banked] - the placements the last sync banked (`collectFolderItemUuids`)
 * @returns {Map<string, object>} record uuid → its entry in the document
 */
export function entryInFiles(doc, banked = {}) {
  const chosen = new Map()
  walkFolderItems(doc?.contents, ({ record }, item) => {
    if (record && (!chosen.has(record) || (item.$uuid && item.$uuid === banked?.[`@${record}`]))) chosen.set(record, item)
  })
  return chosen
}

/**
 * ⭐ A RECORD THE APP KEEPS IN SEVERAL PLACES. Its owner can show one record in another sub-folder and
 * leave it where it is, while `records/folder.yml` places a record once (`site/records-config.js`). So
 * one place is the files' (`entryInFiles`), and every other is the app's: read here from the folder a
 * pull or a push brought, and put back by the next push (`putBackHeldEntries`). It is what a pull does
 * with a page its files cannot say: the site keeps the app's version, the files theirs.
 *
 * ⛔ Until 2026-12-28 nothing kept them. A push states the folder whole, so it took the record out of
 * its other sub-folders, and a record in two of them was written twice into `folder.yml`, which stops a
 * build and a push (measured on a local backend).
 *
 * @param {object} doc - a stored `@uniweb/folder` document
 * @param {Record<string,string>} [banked] - the placements the last sync banked
 * @returns {Array<{ at: string, index: number, entry: object }>} `at` - the path of the sub-folder it is
 *   in, `''` at the top; `index` - its place there; `entry` - the entry as stored
 */
export function collectHeldEntries(doc, banked = {}) {
  const held = []
  const inFiles = entryInFiles(doc, banked)
  const walk = (items, at) => {
    ;(items || []).forEach((item, index) => {
      if (!item || typeof item !== 'object') return
      if (item.kind === 'branch') return walk(item.$children, at ? `${at}/${item.name}` : item.name)
      const record = recordOf(item)
      if (record && inFiles.get(record) !== item) held.push({ at, index, entry: item })
    })
  }
  walk(doc?.contents, '')
  return held
}

// Put back the entries the files cannot say (`collectHeldEntries`), each where it was. One goes with its
// sub-folder, or with its record, where the files took that out, and is not put back beside the entry of
// a record the files now place there themselves.
function putBackHeldEntries(contents, held) {
  const siblingsAt = new Map([['', contents]])
  const placedAt = new Map()
  const place = (record, at) => placedAt.set(record, (placedAt.get(record) ?? new Set()).add(at))
  const walk = (items, at) => {
    for (const item of items) {
      if (item.kind === 'branch') {
        const path = at ? `${at}/${item.name}` : item.name
        siblingsAt.set(path, item.$children)
        walk(item.$children, path)
      } else if (recordOf(item)) place(recordOf(item), at)
    }
  }
  walk(contents, '')
  for (const { at, index, entry } of held) {
    const siblings = siblingsAt.get(at)
    const record = recordOf(entry)
    if (!siblings || !placedAt.has(record) || placedAt.get(record).has(at)) continue
    siblings.splice(Math.min(index, siblings.length), 0, structuredClone(entry))
    place(record, at)
  }
}

/**
 * Stamp known `$uuid`s onto a folder document about to be sent, so the backend
 * matches its stored rows instead of reading every item as new.
 *
 * ⛔ WHY THIS EXISTS. `contents` is a `multi` section: an item without a `$uuid`
 * is a new row, so re-sending the folder without identity would replace every
 * placement. The backend refuses that outright (`identity_required`) — correctly
 * — and the refusal is what a `publish` after a `push` used to hit, because
 * send-only-changed skips the unchanged RECORDS and re-sends the FOLDER alone.
 *
 * ⚠️ The folder ENTITY still carries no `$uuid` — that stays the backend's, keyed
 * from the site-content uuid. This is about its ITEMS, and the two were conflated
 * by a comment in this file that was true of the entity and false of its contents.
 *
 * ⭐ A leaf takes the uuid banked under its record (`@<record uuid>`) first, and its
 * `name` chain only when no sibling shares the name — the one key an older map has. A
 * branch takes its chain's, which no other branch beside it has.
 * ⛔ No uuid is stamped twice: two items claiming one row is the failure the record
 * key exists to prevent, so a second claimant goes out without one, as a new row.
 *
 * @returns {{ stamped: number, unknown: number }}
 */
export function stampFolderItemUuids(doc, pathToUuid = {}) {
  let stamped = 0
  let unknown = 0
  const claimed = new Set()
  // ⭐ An item that already carries its identity keeps it — a link entry's `$uuid` is its
  // record's (`./link-records.js`) — and no other item may be stamped with it.
  walkFolderItems(doc?.contents, (_at, item) => {
    if (typeof item.$uuid === 'string' && item.$uuid) claimed.add(item.$uuid)
  })
  walkFolderItems(doc?.contents, ({ path, unique, record }, item) => {
    if (typeof item.$uuid === 'string' && item.$uuid) return
    let uuid = record ? pathToUuid[`@${record}`] : undefined
    if (!uuid && unique) uuid = pathToUuid[path]
    if (uuid && !claimed.has(uuid)) {
      item.$uuid = uuid
      claimed.add(uuid)
      stamped++
    } else {
      unknown++
    }
  })
  return { stamped, unknown }
}

/**
 * Build the `@uniweb/folder` entity descriptor, or null when the folder is empty.
 *
 * Carries no `$uuid`: the backend owns the site's folder (resolved from the
 * site-content uuid), so the framework never mints or sends a folder uuid.
 *
 * @param {object} params
 * @param {object[]} params.recordEntities - the record entities (full set, BEFORE
 *        send-only-changed filtering), each `{ id, uuid, slug, model }`
 * @param {object[]} [params.links] - the link records, each `{ id, slug, url, uuid }` — sent as
 *        entries of kind `link`, never as entities (`./link-records.js`)
 * @param {object[]} [params.files] - the file records, each `{ id, slug, uuid, value }` — sent as
 *        entries of kind `file`, their `value` an asset (`./file-records.js`)
 * @param {Array} params.folderNodes - the placed records: `folder.yml`'s sub-folders,
 *        then every record at the top
 * @param {boolean} [params.declared] - whether the records DIRECTORY exists. See below.
 * @param {Record<string,string>} [params.itemUuids] - path → `$uuid`, harvested
 *        from the folder document a previous push returned. Absent on a first
 *        push, where every item is genuinely new.
 * @param {Array} [params.heldEntries] - the app's other places for a record, which the files
 *        cannot say (`collectHeldEntries`), as the last pull or push brought them
 * @param {string} [params.sourceLocale='en'] - the locale a branch `label` is
 *        keyed under on the wire
 * @returns {{ id, uuid, model, file, document, warnings }|null}
 */
export function buildFolderEntity({ recordEntities, links = [], files = [], folderNodes = [], declared, itemUuids = null, heldEntries = [], sourceLocale = 'en' }) {
  // ⛔ `missing` AND `empty` ARE DIFFERENT, AND THE ASYMMETRY IS DELIBERATE.
  //
  //   no records directory  → null. INERT: nothing is sent, and the backend's
  //                           folder is left exactly as it is.
  //   a directory, no records → a folder with `contents: []`. DESTRUCTIVE: it says
  //                           the folder holds nothing, so the backend removes
  //                           what is there.
  //
  // ⭐ The safe state is the ABSENCE of the directory, so a site that never had
  // records — or keeps them only on the backend — cannot empty the backend's folder
  // by pushing. ⛔ Do not "simplify" these into one behaviour: that would delete a
  // capability to avoid writing a prompt. The CLI asks, with a count.
  const empty = !Array.isArray(folderNodes) || folderNodes.length === 0
  if (empty && !declared) return null

  const byEntityId = new Map()
  for (const e of recordEntities || []) byEntityId.set(e.id, e)
  const byLinkId = new Map((links || []).map((l) => [l.id, l]))
  const byFileId = new Map((files || []).map((f) => [f.id, f]))

  const missing = []
  const contents = contentsFromNodes(folderNodes, byEntityId, missing, sourceLocale, byLinkId, byFileId)
  if (heldEntries?.length) putBackHeldEntries(contents, heldEntries)
  // ⚠️ `id` IS THE RECORD'S PATH IN THE RECORDS DIRECTORY, NOT A FOLDER PATH — say
  // so, because the two read identically and a reader who takes it for a placement
  // concludes the emitter is dropping a branch it never had. *(Measured 2026-08-31:
  // the backend lane read `folder: "articles/outdoor-hygge"` as a placement under an
  // `articles` branch and opened a channel about a missing branch node; the string
  // was naming the file `articles/outdoor-hygge.md`.)*
  const warnings = missing.map(
    (id) =>
      `the record "${id}" — a path under the records directory — is placed in the ` +
      `folder, but no record entity was produced for it. The placement was dropped ` +
      `rather than sent pointing at nothing.`
  )

  const document = {
    $id: FOLDER_ENTITY_KEY,
    $schema: FOLDER_MODEL_NAME,
    contents,
  }
  // Re-arm placement identity. Without it a second send reads as "every item is
  // new" and the backend refuses rather than replacing them all.
  if (itemUuids && Object.keys(itemUuids).length) stampFolderItemUuids(document, itemUuids)

  return {
    id: FOLDER_ENTITY_KEY,
    uuid: null,
    slug: FOLDER_ENTITY_KEY,
    model: FOLDER_MODEL_NAME,
    file: 'entities/folder.json',
    document,
    warnings,
  }
}

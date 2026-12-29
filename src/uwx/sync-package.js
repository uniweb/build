// emitSyncPackages — build a whole site's sync as the backend's TWO directional
// lanes, each its own `.uwx`:
//
//   - site-content lane  → one `@uniweb/site-content` entity (the static half).
//   - records lane      → one `@uniweb/folder` entity + the record entities it
//                          references (the dynamic half; the `$ref` closure rides
//                          together so brand-new records resolve in one call).
//
// The verb POSTs each to its own route (site-content first — the site is born there;
// then the folder, keyed by the site-content uuid). The folder carries no uuid of its
// own: the backend owns the site's `@uniweb/folder` and resolves it from the
// site-content uuid. The version it descends from goes beside it (`folderUuid`). Returning two separable packages keeps the producer pure of the
// HTTP/ordering concern.
//
// "Send only changed" spans both lanes via one content-hash map (the sync-cache):
//   - site-content lane fires iff the site entity changed.
//   - records lane fires iff the folder changed OR any record changed — and when
//     it fires it carries the FULL folder (for the `$ref` closure + binding) plus the
//     changed records. An untouched site with records pushes nothing on either
//     lane (the idempotent no-op).

import { basename, resolve, sep } from 'node:path'
import { statSync } from 'node:fs'
import { buildRecordEntities, entityContentHash } from './records.js'
import { recordItemLists, hasListItems, stampRecordItems } from './record-items.js'
import { ASSET_SLOTS } from '@uniweb/semantic-parser'
import { fileRecordUploads } from './file-records.js'
import { locatedMediaSink } from './located-media.js'
import { buildFolderEntity, FOLDER_MODEL_NAME } from './folder.js'
import { siteProjectToDocument } from './site.js'
import { siteBlueprintChecks, refuseMisfitMappings } from './blueprint.js'
import { siteSourceLocale } from './source-locale.js'
import { siteSelfScope, refuseOrgOption } from './self-scope.js'
import { stampUnitUuids, collectUnitUuids, computeUnitHashes } from './site-diff.js'
import { leaveHeldOut } from './held-units.js'
import { pagesHeldTwice } from './page-files.js'
import { routeOfUnit } from './page-moves.js'
import { emitEntitySyncPackage } from './entity-document.js'
import { recordQueriesShown } from './shown-records.js'
import { isLocalAssetPath } from '../site/assets.js'

const SITE_MODEL_NAME = '@uniweb/site-content'
const SITE_ENTITY_KEY = 'site-content'

const cacheKey = (entity) => `${entity.model} ${entity.id}`

// Attach the push gate's optimistic-concurrency token to an entity, keyed by the
// BACKEND uuid in its document body (`$uuid`). A never-synced entity has no
// `$uuid` and therefore no base — correctly unconditional, since there is no
// stored state it could be stale against. `baseVersions` is the caller's
// uuid→version map (the sync-cache); an entity the map doesn't know is left
// unconditional rather than guessed at. See entity-document.js for what the
// token means on the wire.
//
// ⭐ THE SITE'S FOLDER NAMES NO `$uuid`, SO ITS CALLER SAYS WHICH IT IS (`folderUuid`). The folder is
// the pool of records its owner keeps in the app, and a push replaces it whole: with its version, one
// changed there since this copy last took it is refused. ⛔ Until 2026-12-28 it went with none, though
// the caller held it, so a push or a publish took every record added in the app since the last pull off
// the live site, and moved and renamed the rest back, with nothing said (measured on a local backend).
//
// ⭐ AND THE SITE'S CONTENT SAYS WHERE ITS FILES HAD EACH PAGE AND SECTION AT THE LAST SYNC (`arrangement`).
// A version covers what an item says and nothing of where it sits, and the document gives every item a
// place whether or not anyone here moved it. ⛔ Until 2026-12-28 nothing told the two apart, so a push from a
// copy that was behind put back every page and section the site's owner had moved in the app, exit 0
// [Diego, 2026-12-28: a push moves a page or a section only if the developer moved it].
const withBaseVersion = (baseVersions, itemBaseVersions, { every = false, folderUuid = null, arrangement = null } = {}) => (entity) => {
  const uuid = entity?.document?.$uuid ?? (entity?.model === FOLDER_MODEL_NAME ? folderUuid : null)
  const v = uuid ? baseVersions[uuid] : null
  // Per-item preconditions.
  //
  // ⭐ THE SITE-CONTENT ENTITY SENDS EVERY VERSION THIS COPY HOLDS (`every`), for items
  // present AND for items the files dropped. A push deletes only the items it holds a
  // version for, and only while the site left them unchanged — so a dropped item's
  // version is what makes leaving it out a deletion, and without it the item is kept
  // [Diego, 2026-10-07; backend's gate]. One exception: an item a pull held and the push leaves out
  // (`leaveHeldOut`), whose version the site-content lane drops, since its being left out keeps it. The
  // caller holds a version only for an item it has seen (`heldTokens`, cli), so none is
  // ever sent for an item the backend holds and this copy does not.
  // ⛔ Until then this narrowed to the units the document carried: a dropped page was
  // deleted by today's rule anyway, and nothing else was sent a version.
  //
  // Any other entity: narrowed to the units it carries, as before — the records lane
  // is gated by its entity versions, the folder's among them, and sends none. (A folder item's own
  // version does not move when it is put in another sub-folder: measured 2026-12-28.)
  let items = null
  if (itemBaseVersions && Object.keys(itemBaseVersions).length) {
    items = {}
    const uuids = every ? Object.keys(itemBaseVersions) : Object.values(collectUnitUuids(entity.document))
    for (const itemUuid of uuids) {
      const t = itemBaseVersions[itemUuid]
      if (t) items[itemUuid] = t
    }
    if (!Object.keys(items).length) items = null
  }
  // Beside the versions or not at all: a push that states none is unconditional, in what it says and in
  // where it puts it, and the backend refuses an arrangement that comes without them.
  const placed = every && items && arrangement && Object.keys(arrangement).length ? arrangement : null
  if (!v && !items) return entity
  return {
    ...entity,
    ...(v ? { baseVersion: v } : {}),
    ...(items ? { itemBaseVersions: items } : {}),
    ...(placed ? { baseArrangement: placed } : {})
  }
}

function emitLane(entities, exporter, exportedAt, extraModels = []) {
  const models = [...new Set([...entities.map((e) => e.model), ...extraModels])]
  const buffer = emitEntitySyncPackage({
    entities,
    modelsRequired: models.map((name) => ({ name_at_export: name })),
    exporter,
    exportedAt,
  })
  return { buffer, entityCount: entities.length, models }
}

// Collect the Models referenced by the folder's `ref` leaves (`entry.schema`), walking
// the contents/$children tree. The folder is built from the FULL record set, so it
// references every record's Model — including records the send-only-changed filter
// drops from THIS package (a re-push where the folder changed but the records didn't).
// The backend requires every referenced Model declared in modelsRequired, so these must
// ride even when their record entities don't.
function collectReferencedModels(node, acc) {
  if (!node || typeof node !== 'object') return acc
  if (node.entry && typeof node.entry.schema === 'string') acc.add(node.entry.schema)
  for (const key of ['$children', 'contents']) {
    if (Array.isArray(node[key])) for (const child of node[key]) collectReferencedModels(child, acc)
  }
  return acc
}

// --- local-media over push (Slice 5) ----------------------------------------
// A site's content references local media by the author's original path
// (`/images/hero.png`, `./hero.png`); the backend stores media content-addressed
// and serves it by URL. The deploy uploads the local files and swaps the refs for
// the backend's serve URLs. Both steps walk the produced entity documents with one
// generic recursion, which takes a string that is a media path (`isLocalAssetPath`: a
// `/`/`./`/`../` prefix PLUS a media extension) or a site path naming a file `public/`
// holds (`siteFileTest`) — so it covers PM image `src`, a link's `href`, `background`/
// `params`, record file fields, and localized `{locale: doc}` maps uniformly and safely
// (a page's path, or `/data/x.json`, names no file there and never matches). The rewrite
// swaps only what the upload map names.
//
// ⭐ TWO STRINGS HOLD A PATH AND REFER TO NOTHING THE SITE SENDS, so both walks pass over them:
//
// - A text node's text is what a reader reads, even when all of it is a path. ⛔ Until 2026-11-01
//   both walks took it for a reference: `/assets/front.jpg` in a code span in a guide was warned
//   about as a missing file, and when the site had that file, the guide's words were replaced with
//   its serve URL.
// - A fetch's `path` is where a build compiles its query's answer (`/data/<name>.json`), which a
//   hosted site's records service answers instead. ⛔ Until 2026-12-22 a build or a `uniweb dev`
//   before a push left that file in `public/`, so the push uploaded a site's compiled records as
//   media and wrote the copy's serve URL into the page's fetch.
const refersToNoFile = (node, key) =>
  (key === 'text' && node.type === 'text') || (key === 'path' && typeof node.query === 'string')

/**
 * The site-root pictures that software other than the site's pages fetches by their address: the
 * favicon, the touch icon a phone puts on its home screen, the site's card picture (`info.preview`),
 * and every social image (`seo`, the site's and each page's). A push uploads them in their own
 * format, without their location and camera data (`prepareImage`'s `keepFormat`), because what
 * fetches them takes a PNG icon or a JPEG or PNG picture, not the WebP a page's picture is prepared
 * to. ⛔ Until 2026-11-12 they went up exactly as they were, location included.
 *
 * @param {object|null} siteDoc - the site-content document
 * @returns {Set<string>}
 */
function outsideAssetRefs(siteDoc) {
  const refs = new Set()
  if (!siteDoc) return refs
  const take = (value) => {
    if (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')) refs.add(value)
    else walkEntityAssets(value, (ref) => ref.startsWith('/') && refs.add(ref))
  }
  take(siteDoc.info?.favicon)
  take(siteDoc.info?.preview)
  take(siteDoc.settings?.touch_icon)
  take(siteDoc.settings?.seo)
  const visit = (pages) => {
    for (const page of pages || []) {
      take(page.seo)
      visit(page.$children)
    }
  }
  visit(siteDoc.pages)
  return refs
}

// Invoke visitor(ref) for every local asset path string anywhere in the document: a media path
// (`isLocalAssetPath`), or one `namesFile` says names a file the site holds (`siteFileTest`).
function walkEntityAssets(node, visitor, namesFile = null) {
  if (typeof node === 'string') {
    if (isLocalAssetPath(node) || namesFile?.(node)) visitor(node)
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) walkEntityAssets(item, visitor, namesFile)
    return
  }
  if (node && typeof node === 'object') {
    for (const [key, v] of Object.entries(node)) {
      if (!refersToNoFile(node, key)) walkEntityAssets(v, visitor, namesFile)
    }
  }
}

/**
 * Whether a site path names a file the site holds: `/x` names `public/x` (`resolveAssetPath`), and
 * a file there is one whatever its type. So a link to a data file, an archive or a slide deck goes up
 * with the site as a picture does, and so does such a file in a record's file field. A path to a page
 * names no file, and one that leaves `public/` is never read.
 *
 * ⛔ Until 2026-12-07 only a media extension made a reference a file (`isLocalAssetPath`): a link to
 * `/files/data.csv` worked in a static build, which serves all of `public/`, and its hosted page
 * linked to an address that answered 404, with nothing said at the push.
 *
 * @param {string} siteRoot
 * @returns {(ref: string) => boolean}
 */
function siteFileTest(siteRoot) {
  const publicDir = resolve(siteRoot, 'public')
  const seen = new Map()
  return (ref) => {
    if (!ref.startsWith('/') || ref.startsWith('//')) return false
    if (!seen.has(ref)) {
      const path = resolve(publicDir, `.${ref}`)
      let held = false
      if (path.startsWith(publicDir + sep)) {
        try { held = statSync(path).isFile() } catch { held = false }
      }
      seen.set(ref, held)
    }
    return seen.get(ref)
  }
}

// In-place: replace every local-asset-path string the map covers with its serve
// URL, and stamp the asset's IDENTITY beside it. A ref the map omits (upload
// failed/skipped) is left untouched — never a broken URL. Returns the (mutated)
// node.
//
// ⭐ `ids` writes `assetId`/`assetExt` ALONGSIDE the URL rather than instead of
// it, and the "alongside" is the whole safety property of the interim:
//
//   - **the id is what survives.** A URL is a host's route layout frozen into
//     content that outlives it; an id is re-resolved on every render, so a host
//     that moves its assets costs a config edit rather than a migration.
//   - **the URL is what RENDERS today.** With the URL still there, a resolver
//     that cannot resolve the id falls through and renders exactly as before.
//
//     ⚠️ **This bullet used to justify itself with "no deployment emits
//     `config.assets.url` yet". FALSIFIED 2026-08-18** by the backend lane:
//     `serve` publishes the pattern **unconditionally**, falling back to a
//     direct form, so a deployment with no asset storage emits a pattern rather
//     than nothing (measured by them on a running daemon, not read off a type).
//     ⛔ This named that direct form `/gateway/asset/dist/{id}/base.{ext}` until
//     2026-09-10, and there is no such route [Diego] — the name had spread into
//     tests and kb as if it were THE serve URL. A serve URL is whatever the host
//     returns; nothing here depends on its shape. ⛔ Scoped to deployments
//     running code from 2026-08-17 or later; an older one emits nothing, and
//     absent stays absent. A present-tense negative about someone else's
//     deployments is the claim nothing in this repo can ever contradict — it
//     was true when written, and nothing here changed when it stopped being.
//
//     ⛔ **That does NOT license dropping the URL, and the reason is not
//     coverage.** An earlier version of this note named coverage as the
//     governor; it was only ever a gate. Dropping the `src` companion was
//     **withdrawn as a goal** on 2026-08-17 on CONSUMER grounds: the editor
//     canvas renders `attrs.url || attrs.src` and reads `assetId` nowhere, so
//     an id-only node shows an `<img>` with no source *(measured by the
//     frontend lane — their surface, their finding)*. Durability comes from
//     every consumer PREFERRING the id, which each can do on its own schedule;
//     dropping `src` only forces that at the cost of a migration window across
//     two consumer chains where images blank.
//
//     ⇒ **Keep writing both.** Settled 2026-08-* against the two consumer
//     chains above; do not re-derive it from one of them in isolation.
//
// ⇒ Writing both means content authored now stays correct whichever order the
// halves arrive in — the same reason the app writes both. The URL is dropped
// only once every deployment declares a pattern.
//
// Identity is stamped on the OBJECT carrying the reference, which covers a
// ProseMirror image node's attrs (`{src, alt, …}`) and a section background's
// media object (`{image: {src}}`) with one rule — the two shapes framework
// resolves, reached through the same walk.
//
// `bare` holds the objects under which NOTHING gets identity attrs, even where a slot
// matches — the site's `info` and its theme (see the call site). Their references are
// bare strings, which a pull recognizes by fingerprint.
function rewriteEntityAssets(node, map, ids, bare = null) {
  if (bare?.has(node)) ids = null
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const v = node[i]
      if (typeof v === 'string') { if (map[v]) node[i] = map[v] }
      else rewriteEntityAssets(v, map, ids, bare)
    }
    return node
  }
  if (node && typeof node === 'object') {
    // Stamp BEFORE the string swap below, while the reference is still the
    // local ref the ids map is keyed by.
    if (ids) {
      // Every asset slot, not just the primary: a video's `poster` and a
      // document's `preview` are assets like any other, and each has identity
      // attrs naming which reference they belong to (ASSET_SLOTS).
      for (const slot of ASSET_SLOTS) {
        const ref = slot.urls
          .map((k) => (typeof node[k] === 'string' ? node[k] : null))
          .find(Boolean)
        const identity = ref ? ids[ref] : null
        if (identity?.id) {
          node[slot.id] = identity.id
          if (identity.ext) node[slot.ext] = identity.ext
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (refersToNoFile(node, key)) continue
      const v = node[key]
      if (typeof v === 'string') { if (map[v]) node[key] = map[v] }
      else rewriteEntityAssets(v, map, ids, bare)
    }
  }
  return node
}

/**
 * Build the two sync packages for a site.
 *
 * @param {string} siteRoot - directory containing site.yml
 * @param {object} [opts]
 * @param {string} [opts.foundationDir]   - local foundation root (collection Models)
 * @param {string|null} [opts.scope]      - the scope the site's `@/x` refs resolve
 *        into. Defaults to its foundation's (`siteSelfScope`) — the one in the
 *        foundation's name. `org` is refused: it carried the site owner's.
 * @param {Function} [opts.resolveModel]  - async non-local Model resolver
 * @param {string} [opts.sourceLocale]    - localized-field wrap locale
 * @param {Object<string,string>} [opts.priorHashes] - sync-cache (send-only-changed)
 * @param {boolean} [opts.sendAll]        - bypass the prior-hash filter
 * @param {Object<string,string>} [opts.itemUuids] - unit path → backend `$uuid`,
 *        stamped onto the site-content document so the backend matches our items
 *        instead of re-minting them (which deletes and recreates every page and
 *        section row). Sourced from a pull or a push response, cached by the caller.
 * @param {Object<string,string>} [opts.heldUnits] - unit path → hash: what a pull held, where the
 *        files keep it (`held-units.js::heldUnitsOf`). Those whose files still say it are left out
 *        of the site-content document (`heldLeftOut`); when any changed, none is, and the result's
 *        `heldChanged` names them. Omit to send them, as `--force` does.
 * @param {boolean} [opts.unitHashes] - also return each unit of the files' document, before any
 *        media is rewritten, by path: its hash and its `$uuid` from `opts.itemUuids`
 *        (`unitHashes`, `unitUuids`), for a pull to record what it held.
 * @param {Object<string,Object<string,string>>} [opts.recordItemUuids] - record `$uuid` → the
 *        identity of its list items, as a previous push or pull banked it
 *        (`record-items.js`); stamped onto each record the backend holds, so a re-sent
 *        record updates its items instead of replacing them.
 * @param {Object<string,string>} [opts.itemBaseVersions] - item `$uuid` → opaque
 *        per-ITEM `version`, for every site-content item this copy has seen. Sent
 *        whole on the site-content entity as `entries[].item_base_versions` — items
 *        present and items the files dropped — so the backend refuses only the items
 *        that genuinely moved, and deletes only what this copy saw (`withBaseVersion`).
 *        Omit to push unconditionally.
 * @param {object} [opts.baseArrangement] - where this copy's files had each page and
 *        section at its last sync, by `$uuid` (`site-diff.js::arrangementOf`). Sent on the
 *        site-content entity as `entries[].base_arrangement`, so the backend moves only what
 *        the files moved since. Omit to push every position as the files have it.
 * @param {Object<string,string>} [opts.baseVersions] - backend-uuid → opaque
 *        `version` token, the push gate's optimistic-concurrency precondition.
 *        Each sent entity whose `$uuid` the map knows carries it as a top-level
 *        `entries[].base_version`; the backend refuses the whole package
 *        atomically if its stored version has moved. Omit the map (or an entry)
 *        to push unconditionally — that IS the force path.
 * @param {string|null} [opts.folderUuid] - the uuid of the site's folder on that backend, whose
 *        document names none, so that its version is sent too: a folder that changed there since this
 *        copy last took it (a record added, moved or renamed in the app) refuses the push.
 * @param {Array} [opts.heldEntries] - the places the app gives a record beside the one
 *        `records/folder.yml` can say (`folder.js::collectHeldEntries`), kept as they are.
 * @param {boolean} [opts.includeSite]    - include the site-content lane (default true)
 * @param {object} [opts.injectInfo]      - deploy-derived `info.*` to stamp on the
 *        site-content document. ⭐ TODAY THAT IS `{ foundation }` AND NOTHING ELSE —
 *        the released ref, stamped by `publish` when it releases a local foundation.
 *        Deploy-derived means wire-only: never authored in site.yml, never projected
 *        back on pull, which is the round-trip law's derived exception.
 *        ⚠️ This example read `{ data_bundle }` until 2026-09-09; that field was
 *        RETIRED 2026-08-18 (the static-data ball is gone — collection data lands at
 *        its serving tail), so the example named a key nothing emits.
 * @param {Object<string,string>} [opts.injectExtensions] - authored extension
 *        declaration (`$id`) → the pinned `@scope/name@version` to stamp over it.
 *        `publish` fills this for the site's LOCAL extensions after releasing them;
 *        the parallel of `info.foundation`, and needed because `extensions` is a
 *        sibling of `info` rather than a field in it.
 * @param {Object<string,{id:string,ext:string}>} [opts.assetIds] - local asset ref →
 *        backend identity, stamped as `assetId`/`assetExt` BESIDE the URL
 * @param {Object<string,string>} [opts.assetRewrite] - map of local asset ref →
 *        backend serve URL; rewrites the entities' media refs before push (the
 *        deploy's 2nd emit). Absent → no rewrite (the f225 sync path is unchanged).
 * @param {object} [opts.exporter] @param {string} [opts.exportedAt]
 * @returns {Promise<{
 *   siteContent: { buffer, entityCount, index, models }|null,
 *   records: { buffer, entityCount, index, models, links }|null,
 *   hashes: Object<string,string>, warnings: string[], refusals: string[],
 *   skipped: number, localAssets: string[], outsideAssets: string[], applied: object, namesNew: string[],
 *   recordItemIdentity: { stamped: number, unknown: number, unbanked: string[] } }>}
 *   Each record entry of `records.index` carries `lists`: the record's list items as
 *   sent (`record-items.js::recordItemLists`), for the caller to bank against the
 *   document the backend returns.
 *   `namesNew` lists the records this package sends whose references name a record it
 *   creates — by `$ref`, where the next push will send a uuid — as keys of `hashes`. A
 *   caller that banks `hashes` re-banks these once the push is applied.
 *   `refusals` names the records that cannot be sent as written, one line each
 *   (`records.js::recordsToEntities`), and each folder or query whose data schema
 *   resolves to nothing, since every record needs one (`records.js::noDataSchema`). A
 *   caller that submits must not submit while any is present: the backend would refuse
 *   the records lane — or, for a record written by section whose brief requires nothing,
 *   store it empty.
 *   `localAssets` lists the site-root local media refs (`/images/x.png`) the deploy
 *   must upload + rewrite to serve URLs. A section's co-located files ride `localFiles`,
 *   under their keys from the site root (`located-media.js`); any other co-located ref is
 *   warned and skipped.
 *   `applied` echoes the hash-affecting injections this emit actually used
 *   (`assetRewrite` / `assetIds` / `injectInfo` / `injectExtensions`), ready to be
 *   passed straight back as opts. A caller that banks the `hashes` must bank this
 *   beside them, or an offline re-emit cannot reproduce the document they describe.
 *   Each lane is null when it has nothing to push. The records `index` keeps a
 *   leading `{ kind: 'folder' }` placeholder (submission position 0 → the folder
 *   entity) so record back-fill stays positionally aligned; the folder itself has no
 *   uuid to back-fill.
 */
export async function emitSyncPackages(siteRoot, opts = {}) {
  const includeSite = opts.includeSite !== false
  // ⭐ ONE LANGUAGE FOR THE WHOLE EMIT — the site's (`./source-locale.js`): its pages, its records,
  // its folder's labels and the paths its units are keyed by. ⛔ Until 2026-10-16 only the pages asked
  // the site; the rest assumed `en`.
  const sourceLocale = opts.sourceLocale || siteSourceLocale(siteRoot)
  const priorHashes = opts.priorHashes || {}
  const sendAll = !!opts.sendAll
  const stamp = withBaseVersion(opts.baseVersions || {}, opts.itemBaseVersions || {}, { folderUuid: opts.folderUuid ?? null })
  const arrangement = opts.baseArrangement ?? null
  const stampSite = withBaseVersion(opts.baseVersions || {}, opts.itemBaseVersions || {}, { every: true, arrangement })
  const exporter = opts.exporter
  const exportedAt = opts.exportedAt
  refuseOrgOption(opts, 'emitSyncPackages')
  // ⭐ ONE SCOPE FOR THE WHOLE EMIT — the site's foundation's, the one `register`
  // stored its Models under — so a record's `$schema` and a query's `schema` are
  // qualified alike. Read once here and handed to both. ⛔ It was the org that owns
  // the SITE until 2026-09-22 (`self-scope.js`).
  const scope =
    opts.scope !== undefined ? opts.scope : await siteSelfScope(siteRoot, { foundationDir: opts.foundationDir })

  const col = await buildRecordEntities(siteRoot, {
    // Which backend's record uuids go on the wire (sync.json) — see records.js.
    ...(opts.backend ? { backend: opts.backend } : {}),
    ...(opts.foundationDir ? { foundationDir: opts.foundationDir } : {}),
    ...(opts.resolveModel ? { resolveModel: opts.resolveModel } : {}),
    ...(sourceLocale ? { sourceLocale } : {}),
    // Resolves a foundation-relative `@/x` model ref into `@scope/x` before it ships.
    // Null for a foundation with no scope yet, which is why buildRecordEntities
    // warns rather than throws.
    scope,
  })
  const warnings = [...col.warnings, ...(col.folder?.warnings ?? [])]

  // The folder rides over the FULL record set (before filtering) so its references
  // are complete — new records by `$ref`, already-minted ones by `entry: <uuid>`.
  // ⭐ File records ride the folder as entries too, their value an asset: the push writes an upload
  // key where each URL goes, uploads the files (`localFiles`), and its second emit swaps the keys for
  // serve URLs and stamps the assets' identity beside them, as it does media (`./file-records.js`).
  const { values: fileValues, uploads: localFiles } = await fileRecordUploads({ files: col.files || [], siteRoot })
  const files = (col.files || []).map((f) => ({ ...f, value: fileValues.get(f.poolPath) }))
  const folder = buildFolderEntity({
    // ⭐ With the mounted records: another site's entities, placed by reference to the uuid its push
    // was given, and never sent as entities of this site (`records.js`, `shared`).
    recordEntities: [...col.entities, ...(col.shared || [])],
    // Link records ride the folder as entries of their own kind (`./link-records.js`).
    links: col.links || [],
    files,
    ...(sourceLocale ? { sourceLocale } : {}),
    // ⭐ Every record in the directory, at the top of the folder or in the
    // sub-folder `folder.yml` places it in — and NOTHING when there is no folder to
    // state. ⛔ Gated here as well as by `declared`, because the builder sends any
    // non-empty tree: a `folder.yml` whose folders hold only records that resolved
    // no schema is a tree of empty branches, and sending it would replace the
    // backend's folder with them (measured on the `dynamic` template, 2026-09-21).
    folderNodes: col.sendFolder === true ? (col.folder?.nodes ?? []) : [],
    // ⛔ Whether the file side HAS a folder to state (`records.js::sendsFolder`) —
    // not whether it holds anything. A site with no records directory sends none
    // and leaves the backend's alone; an empty directory sends an empty folder,
    // which REMOVES (the CLI asks first). Compared as `=== true`: an absent value
    // must read as "nothing to state", which is how a site with no records.yml once
    // emitted a folder that would have emptied the backend's.
    declared: col.sendFolder === true,
    // Placement identity from the folder document a previous push returned.
    // Absent on a first push — every item is genuinely new then. Its ABSENCE on a
    // later push is what made `publish` after `push` fail: send-only-changed skips
    // the unchanged records and re-sends the folder ALONE, so the folder is exactly
    // the payload whose item identity has to survive.
    ...(opts.folderItemUuids ? { itemUuids: opts.folderItemUuids } : {}),
    // The places the app gives a record beside the one `folder.yml` does, which this push leaves as they are.
    ...(opts.heldEntries?.length ? { heldEntries: opts.heldEntries } : {}),
  })
  // ⚠️ A placement that produced no entity is dropped by the builder rather than
  // sent pointing at nothing — but it must still be SAID. `buildRecordEntities`
  // places only records it produced, so this is a guard on the pairing rather than
  // an expected path.
  if (folder?.warnings?.length) warnings.push(...folder.warnings)

  // ⭐ A section's co-located media (`./team.jpg`), located where its file is read: each file rides
  // `localFiles` under its key from the site root, and the emit handed the upload that names it writes
  // the key where the reference was, for the rewrite below to swap (`located-media.js`).
  const media = includeSite
    ? locatedMediaSink(opts.assetRewrite && typeof opts.assetRewrite === 'object' ? opts.assetRewrite : null)
    : null

  // `queryUuids` — identity for the `queries` section, keyed by query
  // NAME because a declaration has no file of its own (see queriesNested).
  const docOpts = includeSite
    ? {
        sourceLocale,
        // Whose $uuid belongs on this wire document — see siteProjectToDocument.
        ...(opts.backend ? { backend: opts.backend } : {}),
        ...(opts.queryUuids ? { queryUuids: opts.queryUuids } : {}),
        // ⛔ THE SAME SCOPE `buildRecordEntities` WAS GIVEN ABOVE. A query's `schema`
        // must name the Model its records are stored under, and both are qualified
        // from one `@/x` by one rule (`./self-scope.js`) — so they take one scope.
        scope,
        // …and the same data schema, where a name stands for the type of its data key
        // (`@/team` → `@/member`, `data-key-types.js`): decided once, by the records.
        keyTyped: col.keyTyped,
        // …and whether this deployment takes the key that says so (`siteContent.queryFields`) —
        // and the page and `settings` keys that carry Open Graph texts per language.
        ...(Array.isArray(opts.queryFields) ? { queryFields: opts.queryFields } : {}),
        ...(Array.isArray(opts.pageFields) ? { pageFields: opts.pageFields } : {}),
        ...(Array.isArray(opts.settingsFields) ? { settingsFields: opts.settingsFields } : {})
      }
    : null
  const siteDoc = includeSite ? await siteProjectToDocument(siteRoot, { ...docOpts, media }) : null
  // Deploy-derived `info` fields are stamped here — NOT authored in site.yml, so they
  // ride the wire but never project back on pull. They are part of the hashed content,
  // so a changed value correctly re-fires the site-content lane.
  //
  // ⭐ TODAY THE SET IS `{ foundation }` AND NOTHING ELSE. ⚠️ This comment named
  // `data_bundle` (retired 2026-08-18) as the example and `info.assets` as the
  // precedent; framework stamps neither, so both were pointing a reader at keys this
  // producer does not write.
  const injectInfo =
    opts.injectInfo && typeof opts.injectInfo === 'object' ? opts.injectInfo : null
  if (siteDoc && injectInfo) {
    siteDoc.info = { ...siteDoc.info, ...injectInfo }
  }
  // Same idea one level out: `extensions` is a sibling of `info`, not a field in
  // it, so a pinned extension ref cannot ride `injectInfo`. `publish` releases a
  // site's LOCAL extensions and stamps the resulting `@scope/name@version` over
  // the authored declaration here — the exact parallel of `info.foundation`, and
  // for the same reason: delivery is version-pinned, so an unpinned local name on
  // the wire points at code the host cannot serve. Keyed by `$id` (the authored
  // declaration), so entries the publish didn't touch are left verbatim.
  const injectExtensions =
    opts.injectExtensions && typeof opts.injectExtensions === 'object'
      ? opts.injectExtensions
      : null
  if (siteDoc && injectExtensions && Array.isArray(siteDoc.extensions)) {
    siteDoc.extensions = siteDoc.extensions.map((e) => {
      const pinned = injectExtensions[e?.$id]
      if (!pinned) return e
      const { url: _dropped, ...rest } = e
      return { ...rest, ref: pinned }
    })
  }

  // Per-item identity. `pages`, `page_sections` and `layout_sections` are all
  // `multi` sections on the backend's Model, and its reconcile matches a record by
  // `$uuid`: a record without one is read as NEW, so it is inserted and the stored
  // counterpart falls out as host-only and is DELETED. Pushing identity-blind
  // therefore replaces every page and section row on every push — the content still
  // lands, which is why it hid, but the app's per-item concurrency handles all point
  // at rows that no longer exist.
  //
  // The uuids come from whatever the backend last told us (a pull, or a push
  // response's `finalized[].document`), cached out-of-band by the caller so author
  // files never carry sync uuids. A unit the map doesn't know keeps no `$uuid` —
  // that is new content on its first push, where minting is correct.
  //
  // Stamping does NOT perturb the send-only-changed hash: `entityContentHash`
  // strips `$`-sigils, so adopting this never re-fires an unchanged lane.
  let itemIdentity = null
  if (siteDoc && opts.itemUuids && typeof opts.itemUuids === 'object') {
    itemIdentity = stampUnitUuids(siteDoc, opts.itemUuids, sourceLocale)
  }
  // ⭐ TWO SECTIONS OF ONE PAGE WITH ONE ID ARE REFUSED, on a first push too. ⛔ Until 2026-10-31 it was
  // a warning and the push went on. Measured with `1-hero.md` beside `hero.md`: the store held both, a
  // pull deleted one of the files, and from then on a push was refused as stale with nothing to pull.
  const sameId = siteDoc ? (itemIdentity ?? stampUnitUuids(siteDoc, {}, sourceLocale)).collisions : []

  // Local-media over push (Slice 5). `assetRewrite` ({ '/images/x.png': serveUrl })
  // is supplied by the deploy's SECOND emit, after it has uploaded the files the
  // FIRST emit surfaced in `localAssets`. It is absent on the collect emit and on
  // every non-deploy caller, so the f225 sync path is byte-identical without it.
  const assetRewrite =
    opts.assetRewrite && typeof opts.assetRewrite === 'object' ? opts.assetRewrite : null
  const assetIds =
    opts.assetIds && typeof opts.assetIds === 'object' ? opts.assetIds : null
  if (assetRewrite) {
    // ⛔ No identity attrs on `info` or in the theme. `info` is a Section whose fields
    // the host declares, and `preview` is a real ASSET_SLOTS slot, so stamping would add
    // `previewAssetId`/`previewAssetExt` — fields the host refuses. The theme is
    // `theme.yml` as written, and a font face (`{ family, src }`) is slot-shaped but is
    // configuration, not content. Their bare strings are still swapped for their serve
    // URLs, which the asset map in `sync.json` recognizes on pull by fingerprint
    // (asset-map.js → `servedFingerprint`).
    const bare = new Set([siteDoc?.info, siteDoc?.settings?.theme].filter(Boolean))
    if (siteDoc) rewriteEntityAssets(siteDoc, assetRewrite, assetIds, bare)
    for (const e of col.entities) rewriteEntityAssets(e.document, assetRewrite, assetIds)
    // The folder too: a file entry's value names its asset by an upload key until here.
    if (folder) rewriteEntityAssets(folder.document, assetRewrite, assetIds)
  }
  // Collect the site-root local refs the deploy must upload (`/images/x.png`).
  // A section's co-located refs (`./x`, `../x`) were taken where their files were read
  // (`media`, above): uploaded under their keys, or warned about there. Any other — a
  // record's, `site.yml`'s — needs a location the entity does not carry, so it is warned
  // once and skipped. ⛔ Until 2026-10-28 a section's were skipped too.
  if (media) warnings.push(...media.warnings)
  // ⭐ What a backend started from the site would leave out of its blueprint, said while the author is
  // still at the file. Never a refusal: the backend leaves such a line out and says so (`./blueprint.js`).
  // ⛔ But a line whose mapping doesn't fit its channel is refused here, before the push sends the
  // site [Diego, 2026-11-28], as the backend's push refuses it against the mappings as registered
  // (`mappingMisfits`).
  if (includeSite) {
    const { warnings: said, misfits } = await siteBlueprintChecks(siteRoot, { scope, foundationDir: opts.foundationDir, sending: true })
    refuseMisfitMappings(misfits)
    warnings.push(...said)
  }
  const localAssetSet = new Set()
  const colocatedSeen = new Set()
  const namesSiteFile = siteFileTest(siteRoot)
  const collectFrom = (doc, taken = null) =>
    doc &&
    walkEntityAssets(doc, (ref) => {
      if (ref.startsWith('/')) localAssetSet.add(ref)
      else if (taken && (taken.refs.has(ref) || taken.warned.has(ref))) return
      else if (!colocatedSeen.has(ref)) {
        colocatedSeen.add(ref)
        warnings.push(
          `local-media: co-located asset "${ref}" is not uploaded on the composite deploy — ` +
            `use a site-root path (e.g. /images/${ref.replace(/^[./]+/, '')})`
        )
      }
    }, namesSiteFile)
  collectFrom(siteDoc, media)
  for (const e of col.entities) collectFrom(e.document)
  // ⭐ The site's favicon, whatever its type, and whether or not `public/` holds it: the walker
  // takes a `/favicon.ico` only when the file is there, and a host serves the favicon its page
  // shell links only from the asset store, so one that is missing is said at the upload. Left as a
  // site path, `/favicon.ico` was linked on every hosted page and answered 404. The rewrite above
  // already swaps any path the upload map names.
  const sitePath = (v) => typeof v === 'string' && v.startsWith('/') && !v.startsWith('//')
  const favicon = siteDoc?.info?.favicon
  if (sitePath(favicon)) localAssetSet.add(favicon)
  // ⭐ The theme's font files, the same way. A face's `src` names a file under `public/`
  // as an image path does, and the theme is the site's settings, which the walker reads as well;
  // this takes a face whose file is missing too. Left as a site path, each face was preloaded and
  // @font-face'd on every hosted page from a path that answered 404.
  const faces = siteDoc?.settings?.theme?.fonts?.faces
  for (const face of Array.isArray(faces) ? faces : []) {
    if (sitePath(face?.src)) localAssetSet.add(face.src)
  }
  const localAssets = [...localAssetSet]
  // ⭐ The local pictures other software fetches by their address, which a push uploads as they are
  // (`outsideAssetRefs`). Every other picture is one a page draws, and is prepared before it is stored.
  const outsideAssets = [...outsideAssetRefs(siteDoc)].filter((ref) => localAssetSet.has(ref))

  // ⭐ THE IDENTITY OF A RECORD'S LIST ITEMS (`record-items.js`), taken on each document as it
  // will be sent — after every rewrite above. `opts.recordItemUuids` is the caller's bank: per
  // record (its uuid on this backend), each list's items as a previous push or pull left them.
  // A record this backend has not minted has only new items, and one it holds with no bank entry
  // is named in `unbanked`, so the caller can recover its items' identity before sending it.
  // Stamping does not move a content hash: `$uuid` is stripped from every one.
  const recordItemBank =
    opts.recordItemUuids && typeof opts.recordItemUuids === 'object' ? opts.recordItemUuids : null
  const recordItemIdentity = { stamped: 0, unknown: 0, unbanked: [] }
  const unbankedIds = new Set()
  for (const e of col.entities) {
    const declaration = col.declarations?.get(e.model)
    if (!declaration) continue
    e.lists = recordItemLists(e.document, declaration)
    const uuid = e.document.$uuid
    if (!uuid || !hasListItems(e.lists)) continue
    const banked = recordItemBank?.[uuid]
    if (!banked) {
      unbankedIds.add(e.id)
      continue
    }
    const n = stampRecordItems(e.document, declaration, banked)
    recordItemIdentity.stamped += n.stamped
    recordItemIdentity.unknown += n.unknown
  }

  // ⭐ WHAT A PULL HELD STAYS AS THE APP HAS IT (`held-units.js`): a held unit whose files still say what
  // they said at the pull is not sent, and one whose files changed is named for the caller to stop on.
  // Compared on the document the files give before any media is rewritten (`plain`), which `unitHashes`
  // hands a pull to record. A walk of its own, made only when a pull held something.
  const heldUnits = opts.heldUnits && typeof opts.heldUnits === 'object' && Object.keys(opts.heldUnits).length ? opts.heldUnits : null
  const plain = siteDoc && (heldUnits || opts.unitHashes) ? await siteProjectToDocument(siteRoot, { ...docOpts, media: null }) : null
  const held = heldUnits ? leaveHeldOut(siteDoc, { held: heldUnits, plain, sourceLocale }) : { left: [], changed: [], uuids: [] }
  let unitHashes = null
  let unitUuids = null
  if (plain && opts.unitHashes) {
    stampUnitUuids(plain, opts.itemUuids && typeof opts.itemUuids === 'object' ? opts.itemUuids : {}, sourceLocale)
    unitHashes = computeUnitHashes(plain, sourceLocale)
    unitUuids = collectUnitUuids(plain, sourceLocale)
  }

  const siteEntity = siteDoc
    ? { id: siteDoc.$id, model: siteDoc.$schema, file: 'entities/site-content.json', document: siteDoc }
    : null

  // One hash map over every entity (both lanes) — the sync-cache the caller persists.
  const hashes = {}
  let skipped = 0
  const changed = (entity) => {
    const key = cacheKey(entity)
    const h = entityContentHash(entity.document)
    hashes[key] = h
    const isChanged = sendAll || priorHashes[key] !== h
    if (!isChanged) skipped++
    return isChanged
  }

  // --- records lane ------------------------------------------------------------
  // changed() has side effects (hashes/skipped), so evaluate every entity exactly
  // once, in a stable order: folder, then each record.
  const folderChanged = folder ? changed(folder) : false
  const recordChanged = col.entities.map((e, i) => ({
    entity: e,
    index: col.index[i],
    changed: changed(e),
  }))
  const changedRecords = recordChanged.filter((r) => r.changed)

  // ⛔ A RECORD THAT LOST ITS IDENTITY IS NOT UNCHANGED. Its hash was banked for this backend,
  // so a push to it succeeded — and wrote the record's `$uuid` into its file — yet it goes with no
  // `$uuid` now: the line is gone from the file. Skipped as unchanged, the folder still named it,
  // by `$ref`, and the backend refused a reference to a record the package does not carry
  // (measured 2026-09-26); sent, it would be a second record. A pull writes it back.
  const refusals = [...(col.refusals || [])]
  // ⭐ Two folders for one page are said as that. ⛔ Until 2026-12-29 they were two sections with the id `page.yml`.
  const heldTwice = sameId.some((path) => /\/(page|folder)\.yml$/.test(path)) ? pagesHeldTwice(siteRoot) : []
  for (const { at } of heldTwice) {
    refusals.push(
      `${at[0]}: the files hold this page twice, in ${at.map((path) => `\`${path}\``).join(' and in ')}. A number orders a page and never ` +
        'names it. Rename one, or move what it holds into the other and remove it.'
    )
  }
  for (const path of sameId) {
    if (heldTwice.some(({ route }) => routeOfUnit(path).startsWith(`${route}/`))) continue
    refusals.push(
      `${path}: two sections of this page have the id \`${basename(path, '.md')}\`, as \`1-name.md\` and \`name.md\` do. ` +
        'A section is named by its file, without the number. Rename one.'
    )
  }
  for (const r of recordChanged) {
    if (r.changed || r.entity.document.$uuid) continue
    refusals.push(
      `${r.entity.id}: its \`$uuid\` is gone from its file, though it was pushed to this backend ` +
        'before — sent as it is, it would be a second record. Run `uniweb pull`, which writes it ' +
        'back, then push.'
    )
  }

  let records = null
  // ⭐ A RECORD THAT NAMES A RECORD THIS PUSH CREATES names it by `$ref`
  // (`records.js::encodeReference`), and the backend stores the uuid it mints for it. The
  // next push sends that uuid: the same reference, another encoding — and another hash.
  // So the caller re-banks these records once the push is applied, or the next push
  // sends every one of them again.
  let namesNew = []
  if (folder && (folderChanged || changedRecords.length > 0)) {
    namesNew = changedRecords.filter((r) => r.entity.namesNew > 0).map((r) => cacheKey(r.entity))
    // Folder first (always, for the `$ref` closure), then changed records. The
    // leading `{ kind: 'folder' }` keeps submission position 0 aligned for record
    // back-fill (backfillEntityUuids skips it — the folder has no uuid to write).
    const entities = [folder, ...changedRecords.map((r) => r.entity)].map(stamp)
    // Each record's lists as sent ride on its index entry: the caller pairs them with the
    // document the backend returns, to bank the items' identity (`record-items.js`).
    const index = [{ kind: 'folder' }, ...changedRecords.map((r) => ({ ...r.index, lists: r.entity.lists || {} }))]
    for (const r of changedRecords) {
      if (unbankedIds.has(r.entity.id)) recordItemIdentity.unbanked.push(r.entity.document.$uuid)
    }
    // The folder references every record's Model via `entry.model` — including records
    // filtered out here by send-only-changed. Declare them all (the backend rejects a
    // folder that references an undeclared Model).
    const referencedModels = [...collectReferencedModels(folder.document, new Set())]
    // `links` rides beside the index: the caller banks each link's uuid from the folder the
    // backend returns (`link-records.js::backfillLinkUuids`).
    records = { ...emitLane(entities, exporter, exportedAt, referencedModels), index, links: col.links || [], files: col.files || [] }
  }

  // --- site-content lane -------------------------------------------------------
  let siteContent = null
  if (siteEntity && changed(siteEntity)) {
    // ⭐ NO VERSION FOR WHAT A PULL HELD AND THIS PUSH LEAVES OUT (`leaveHeldOut`'s `uuids`): with one,
    // leaving it out is a deletion, the opposite of keeping the app's version.
    const leftOut = new Set(held.uuids || [])
    const stamp = leftOut.size
      ? withBaseVersion(
          opts.baseVersions || {},
          Object.fromEntries(Object.entries(opts.itemBaseVersions || {}).filter(([uuid]) => !leftOut.has(uuid))),
          { every: true, arrangement }
        )
      : stampSite
    siteContent = { ...emitLane([stamp(siteEntity)], exporter, exportedAt), index: [{ kind: 'site' }] }
  }

  // The site's current uuid (from site.yml): the verb keys the folder push route on
  // it (`/dev/site/folder/push/{siteContentUuid}`), and decides CREATE vs UPDATE for
  // the content lane by its presence/absence.
  const siteContentUuid = siteDoc?.$uuid

  // ⛔ EVERY INJECTION ABOVE IS PART OF THE HASHED DOCUMENT — so a reader that
  // cannot reproduce them cannot compare against the hashes a push banked.
  //
  // `uniweb status` is exactly such a reader: it re-emits OFFLINE, and both an asset
  // serve URL and a pinned foundation ref are things only a backend round-trip can
  // produce. Left implicit, it reports every entity as changed FOREVER — measured
  // 2026-08-19 on a site with one `/images/*.svg` reference, where push banked the
  // rewritten hash, status re-hashed the authored one, and `changed` never dropped
  // below 1 no matter how many times you pushed. `push.js` had already written the
  // rule down for its own two emits ("or every entity reads as changed forever") and
  // the third reader of the same cache never got it.
  //
  // ⭐ So the EMITTER reports what it applied, the pusher banks it beside the hashes,
  // and the offline reader replays it. Reporting it here rather than having each
  // caller remember to pass its own injections along is the whole point: what gets
  // banked is then, by construction, what was hashed. A future injection is covered
  // by adding one line here — not by finding every reader.
  const applied = {
    ...(Array.isArray(opts.queryFields) ? { queryFields: opts.queryFields } : {}),
    ...(Array.isArray(opts.pageFields) ? { pageFields: opts.pageFields } : {}),
    ...(Array.isArray(opts.settingsFields) ? { settingsFields: opts.settingsFields } : {}),
    ...(assetRewrite ? { assetRewrite } : {}),
    ...(assetIds ? { assetIds } : {}),
    ...(injectInfo ? { injectInfo } : {}),
    ...(injectExtensions ? { injectExtensions } : {})
  }

  return {
    siteContent, records, siteContentUuid, hashes, warnings, skipped,
    // Records that name a record this push creates — see `namesNew` above.
    namesNew,
    refusals,
    localAssets, outsideAssets, applied,
    // The files a push uploads for its file records, each `{ ref, path, contentType }` — the file, and
    // a PDF's preview — and for its sections' co-located media, each `{ ref, path }`. Uploaded through
    // the media lane; `ref` is the key the second emit rewrites.
    localFiles: [...localFiles, ...[...(media?.files || [])].map(([ref, path]) => ({ ref, path }))],
    // { stamped, unknown } when identity was applied; null when the caller passed
    // no map. `unknown > 0` with `stamped === 0` on a site that has been pushed
    // before is the index-loss signature the backend refuses — the caller reports it.
    itemIdentity,
    // The records' list items: how many took a banked uuid and how many go as new, and the
    // records this package SENDS that the backend holds with list items and no bank entry
    // (their uuids) — sent as they are, the backend refuses each one (`identity_required`).
    recordItemIdentity,
    // The queries whose records the site's pages show live — what the `records` service
    // delivers on a published site (`shown-records.js`). Whether it changed or not.
    recordsShown: siteDoc ? recordQueriesShown(siteDoc) : [],
    // Whether this push states the site's folder at all (`records.js::sendsFolder`). `false`
    // leaves the backend's folder exactly as it is — no records directory, or one holding files
    // that are not records — so a caller can say so where the backend still holds records.
    sendsFolder: folder !== null,
    // What a pull held (`opts.heldUnits`): the paths this push left out, its files unchanged, and the paths
    // that changed since the pull, for a caller that submits to stop on — none is left out then.
    heldLeftOut: held.left,
    heldChanged: held.changed,
    // With `opts.unitHashes`: each unit of the files' document before any media is rewritten, by path —
    // its hash, and its `$uuid` from `opts.itemUuids` — for a pull to record what it held (`held-units.js`).
    unitHashes,
    unitUuids,
  }
}

// Map a site's file-based collections to exchange (`.uwx`) ENTITIES of a Model
// referenced BY NAME, on the entity-content SYNC lane.
//
// Each record becomes a section-keyed `$`-document (docs/reference/entity-content.md):
// `$id` (the producer-local handle), `$schema` (its data schema, by scoped name), and
// each section the record holds, keyed by its name — the brief, the other single
// sections, and `many` sections as lists of records. The backend MINTS `$uuid` on first
// sync and returns it in the finalized response; the verb back-fills it into the source
// file. A record that already carries `$uuid` (a prior back-fill) round-trips it
// for restore-in-place. No id sidecar — identity is the file-embedded `$uuid` plus
// the back-fill round-trip.
//
// To shape each record, the mapper needs the Model's declaration — its sections, their
// field order, and which fields are localized. The orchestrator reads that from the
// LOCAL foundation's built `dist/meta/schema.json` (lowered via
// `toDataSchemaDeclaration`, the same path `uniweb register` uses), so it stays offline,
// or, for a Model no local foundation defines, through the injected `opts.resolveModel`.
//
// ⭐ A RECORD FILE IS READ BY ITS SCHEMA'S LAYOUT (`./record-layout.js`): flat when the
// schema has one top-level section holding one record, by section otherwise — which is
// also the only way a `many` section, a self-nesting list (`children:` in the file,
// `$children` on the wire) or a schema whose root is a list (`@std/nav`) is written.
// Nested sections are encoded by their own declaration, so a localized field inside one
// is wrapped per locale like any other.
//
// ⭐ A REFERENCE (`entity_ref`) NAMES ITS RECORD BY HANDLE in a file — `speaker: ada`,
// the target's file name or its `slug:` — and is sent as the uuid THIS backend minted for
// that record (`refResolver`). A target this backend has not minted yet is new, so this
// push creates it, and the reference names it by its `$id` in the package —
// `speaker: { $ref: "speaker/ada" }` — which the backend resolves to the uuid it mints.
// One push creates both. ⛔ Until 2026-09-25 such a referrer WAITED, sent without the
// reference or held back, and the CLI pushed again to complete it.
// ⚠️ item_ref and file fields are still sent as the file writes them.
//
// ⭐ A record of a `many` section — an ITEM of a record's list — carries the `$uuid` the backend
// gave it once the backend holds it, from a bank the CLI keeps per record (`record-items.js`,
// stamped in `sync-package.js`). Sent without it, a record whose list the backend holds is
// REFUSED, whole (`identity_required`): applied, it would re-identify every stored item —
// measured 2026-09-25 on an edit of a talk, before the bank existed.

import { readBackendState } from './sync-store.js'
import { dataKeyTypes, keyOfDefaultRef } from './data-key-types.js'
import { readFileSync, existsSync } from 'node:fs'
import yaml from 'js-yaml'
import { YAML_OPTIONS } from '../utils/yaml-schema.js'
import { detectFoundationType } from '../site/foundation-ref.js'
import { foundationSchemaJson } from '../site/queries-config.js'
import { join, relative, resolve } from 'node:path'

import { resolveQueriesConfig } from './queries-config.js'
import { readEntityFile } from './entity-source.js'
import { readRecordsConfig, resolveFolder } from '../site/records-config.js'
import {
  readEntityPool,
  groupPoolBySchema,
  poolPathReadings,
  poolDirsForSchema,
} from '../site/entity-pool.js'
import { toDataSchemaDeclaration, isProseMirrorField, isMarkupTextField } from './data-schema.js'
import { recordFileLayout, contentBodyTarget } from './record-layout.js'
import { emitEntitySyncPackage } from './entity-document.js'
import { qualifyRef } from '@uniweb/schemas/refs'
import { standardTypeFor } from '../site/standard-type-for.js'
import { ownsType, undeclaredAdvice } from '../site/undeclared-fields.js'
import { siteSelfScope, refuseOrgOption } from './self-scope.js'
import { sha256Hex, toJsonBuffer } from './manifest.js'
import { isUuid } from './uuid.js'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { LOCALIZED_FIELD_ASSUMPTION } from './localize.js'
import { siteSourceLocale } from './source-locale.js'
import { readKept, restoreKept, recordFieldPlace, localizeScalar, localizeScalarList, localizeContentDoc, loadLocaleTranslations, discoverLocales, discoverFreeformLocales, localesDir, isLocalizedContent } from './locale-sync.js'
import { loadFreeformRecord, buildFreeformRecordPath } from '../i18n/freeform.js'
import { isDraftRecord } from '../site/record-draft.js'
import { LINK_MODEL, linkRecordRefusal } from './link-records.js'
import { FILE_MODEL } from './file-records.js'
import { isBackendModel, backendRecordsRefusal } from '../backend-models.js'
import { BLUEPRINT_FILE, readBlueprint } from './blueprint-file.js'
const isPlainMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// What `typedFor` answers for a data key typed by a Model only a site backend holds: known, with no
// declaration to map records by.
const BACKEND_HELD = Symbol('backend-held')

const DATE_KINDS = new Set(['date', 'datetime'])
// The record's OWN keys — identity and transport, never a field of any section, never
// warned. `$body` carries the markdown body (mapped to the schema's content body field,
// wherever a single section declares it).
// Note: there is NO delivery-derived ignore list (route/excerpt/image/content) —
// the source reader never produces those, and a real unknown key SHOULD warn (it
// means the frontmatter doesn't match the collection's data schema).
const RECORD_KEYS = new Set([
  'slug',
  '$id',
  '$uuid',
  '$schema',
  '$owner',
  '$unit',
  '$meta',
  '$body',
  // The draft flag (`site/record-draft.js`) — framework's, never a Model field. It
  // travels as the entity's `$disabled` (see the document below).
  'draft',
])

// Recursively drop IDENTITY `$`-sigil keys (`$uuid`/`$id`/`$schema`/… — never
// field data; the sigil-exclusivity invariant guarantees this) at every level,
// so a back-filled `$uuid` doesn't change the hash. Three are exceptions, because
// they are content rather than identity:
//   - `$children` is STRUCTURAL content (a self-nesting record's subtree, e.g.
//     site-content's nested pages/sections), so it is KEPT and recursed into —
//     otherwise a nesting change would be invisible to "send only changed". A record
//     of a self-nesting list (`children:` in its file) carries them too.
//   - `$disabled` is a record's delivery STATE (`draft: true` on the file side). It
//     is KEPT so that drafting or un-drafting a record with nothing else changed is
//     still sent; stripped, "send only changed" would never send the toggle.
//   - `$ref` is a REFERENCE to a record the same push creates (`speaker: { $ref:
//     "speaker/ada" }`), and which record it names is content. Once the backend has
//     minted that record the next push names it by uuid instead — so the CLI re-banks a
//     record that sent a `$ref` after its push (`namesNew`, `sync-package.js`). The
//     folder's ref leaf is not this case: see below.
function stripSigils(value) {
  if (Array.isArray(value)) return value.map(stripSigils)
  if (value && typeof value === 'object') {
    // ⛔ A `@uniweb/folder` REF LEAF ENCODES ONE REFERENCE TWO WAYS, and hashing the
    // encoding rather than the reference made the folder's hash unreproducible.
    //
    // `refLeaf` (uwx/folder.js) emits `entry: { $ref: <the record's $id> }` — the pool
    // position `<dirs>/<slug>` — while the record is brand-new, and `entry: { schema,
    // entity: <uuid> }` once it has been minted. (`$ref` was a key of the leaf itself
    // until 2026-09-25, when the backend made it a reference's value.)
    // Both denote the same record. A push hashes the folder BEFORE submitting, then
    // back-fills the minted `$uuid` into every record's source file — so the very
    // next emit builds the OTHER encoding, and the hash the push just banked can
    // never be recomputed. Measured on the matinee manor 2026-08-29: `uniweb status`
    // reported the folder changed immediately after a successful push, permanently.
    // Stripping the back-filled uuids from the sources reproduced the banked hash
    // exactly, which is what identified the encoding as the variable.
    //
    // ⭐ Neither encoding is content. What the folder SAYS is "this branch contains
    // this record, here, in this order" — and that is already hashed: a leaf carries
    // `name` (the record's handle) at its position inside the branch that holds it.
    // Two siblings may share a name — records of different schemas can — and position
    // still tells them apart; a leaf that comes to reference another record arrives
    // with that record changed, which re-sends the folder anyway. `entry` carries a
    // payload-local handle or an identity, and both are exactly what `$uuid` is
    // stripped for.
    //
    // ⚖️ The previous rule kept `$ref` "so a reference change is visible". It still
    // is: point a leaf at a different record and its `name` moves with it.
    const isFolderRefLeaf = value.kind === 'ref'
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (isFolderRefLeaf && k === 'entry') continue
      // `$children` (a self-nesting subtree), `$disabled` (a delivery state) and `$ref`
      // (a reference to a record of the same push) are CONTENT, not identity sigils —
      // kept, so a change to any of them stays visible.
      if (k === '$children' || k === '$disabled' || k === '$ref') {
        out[k] = stripSigils(v)
        continue
      }
      if (k.startsWith('$')) continue
      out[k] = stripSigils(v)
    }
    return out
  }
  return value
}

/**
 * Identity-INDEPENDENT content hash of an entity `$`-document: strip every
 * `$`-sigil (so a back-filled `$uuid` doesn't change it), then sha256 the
 * canonical content. An unchanged record hashes the same on first sync and every
 * re-sync — the basis for the "send only changed" pre-filter (the producer's
 * sync-cache, keyed by `<model> <id>`). Distinct from the manifest's
 * `entries[].sha256`, which is over the whole document incl. `$uuid`.
 */
export function entityContentHash(document) {
  return sha256Hex(toJsonBuffer(stripSigils(document)))
}

// ⭐ `context` is the record the value is in — `{ key: '<pool>/<handle>' }`, the identity its
// translations are kept under (`i18n/records.js`) — so an entry that reads differently in some
// records (`{ default, overrides }`) is sent as each one renders it.
function encodeFieldValue(value, field, sourceLocale, translations, context = null, heldFor = null) {
  if (value == null) return value
  if (isProseMirrorField(field)) {
    // markdown source → ProseMirror doc. When localized, wrap per-locale exactly
    // like a page section's content (source doc + target structural maps) — same
    // path, flushed to locales/records/{locale}.json by the caller.
    const doc = typeof value === 'string' ? markdownToProseMirror(value) : value
    if (!field.localized) return doc
    const localized = localizeContentDoc(doc, sourceLocale, Object.keys(translations || {}), translations, context)
    // localizeContentDoc returns a BARE doc when there are no target locales. A
    // localized field MUST ride as a `{ lang: value }` map on the wire — the
    // schema-driven projector drops a localized field whose value isn't a map — so
    // wrap the source doc, consistent with localizeScalar (which always wraps).
    // And what a pull kept for this field goes back with it (`readKept`).
    return restoreKept(isLocalizedContent(localized) ? localized : { [sourceLocale]: localized }, heldFor, { sourceLocale, translations, context })
  }
  if (field.localized) {
    // A list of localized values rides as a list of `{ lang: value }` maps, one per
    // element — the shape page `keywords` already take. ⛔ It went up as a bare list
    // until 2026-09-24: `localizeScalar` passes any object through, arrays included.
    if (Array.isArray(value) && !isMarkupTextField(field)) {
      return localizeScalarList(value, sourceLocale, translations, context)
    }
    // A markup `text` field (format markdown|html) rides as its RAW source, and its
    // translation is the one the build renders: the whole value, keyed by the value
    // (`i18n/records.js` extracts and translates it as one unit) — so it is wrapped
    // per string like any localized scalar. ⛔ Until 2026-09-26 it went up as its
    // source alone (`{ en }`), though the static build rendered its translation.
    return localizeScalar(value, sourceLocale, translations, context)
  }
  // A Date handed in by a caller. The backend validates `date` as `YYYY-MM-DD` and
  // `datetime` as RFC3339 — emitting full ISO for a `date` field is rejected before
  // storage, so split by kind. ⚠️ A record READ from a file never carries one: the
  // build's YAML resolves no timestamps (`utils/yaml-schema.js`), so an unquoted
  // `2026-03-01` is the string as written, the same value a quoted one always was.
  if (DATE_KINDS.has(field.type) && value instanceof Date) {
    return field.type === 'date' ? value.toISOString().slice(0, 10) : value.toISOString()
  }
  return value
}

/**
 * Map records of one schema to entity-content `$`-documents of
 * `declaration`'s Model. PURE — records + declaration in, entity descriptors out;
 * no I/O, no minting. The backend mints `$uuid` on first sync; a record that
 * already carries `$uuid` (back-filled from a prior sync) round-trips it.
 *
 * A record is read by its schema's layout (`./record-layout.js`): FLAT when the schema
 * has one top-level section holding one record, its keys that section's fields; BY
 * SECTION otherwise, each top-level section under its own name. Either way the document
 * is the same section-keyed shape, so a pull writes the record back as it was written.
 *
 * @param {object} params
 * @param {string} params.label  - what the records are, for messages and the path
 *        inside the package — the schema folder they came from (`article`,
 *        `std/person`)
 * @param {object[]} params.records        - [{ slug, ...the file's keys }], a
 *        markdown body under `$body`
 * @param {object} params.declaration      - the `@uniweb/data-schema` declaration
 *        (from toDataSchemaDeclaration): `{ name, sections }`
 * @param {string} [params.sourceLocale]   - locale for localized-field wrap
 * @param {object} [params.translations]   - `{ locale: { hash: tgt } }` for wrapping
 *        localized scalar fields per-locale (from loadLocaleTranslations)
 * @param {{ resolve: (model: string, value: *) => object }} [params.refs] - what a
 *        reference sends (`refResolver`). Without it a reference is sent as written.
 * @param {boolean} [params.owned=true] - whether the site's foundation defines the Model
 *        (`ownsType`), so a field it lacks can be declared on it; a refusal says what else to do
 * @returns {{ entities: object[], warnings: string[], refusals: string[] }} each
 *   entity is `{ id, uuid, slug, model, file, document, namesNew }` — `document` is the
 *   section-keyed body, and `namesNew` how many of its references name a record this
 *   push creates, by `$ref`. `refusals` names the records that cannot be sent as
 *   written, one line each; a caller that sends must not send while any is present.
 */
export function recordsToEntities({
  label,
  records,
  declaration,
  sourceLocale = LOCALIZED_FIELD_ASSUMPTION.defaultSourceLocale,
  translations,
  refs = null,
  kept = null,
  owned = true,
}) {
  if (!declaration || !declaration.name) {
    throw new Error('uwx/records: a declaration with a name is required')
  }
  const layout = recordFileLayout(declaration)
  if (layout.sections.length === 0) {
    throw new Error(`uwx/records: ${declaration.name} declares no sections`)
  }
  // The markdown body of a `.md` record is the value of the schema's CONTENT body field,
  // wherever a top-level single section declares it — the brief, or a body section like
  // `body.content`. One field is the target; zero means a body has nowhere to go.
  const { target: bodyTarget, count: bodyFields } = contentBodyTarget(declaration)

  const entities = []
  const warnings = []
  // Records that cannot be sent as written — see the ⛔ below.
  const refusals = []
  if (bodyFields > 1) {
    warnings.push(
      `${label}: ${declaration.name} has more than one content ` +
        `(markdown / richtext) field — the markdown body maps to ` +
        `"${bodyTarget.section}.${bodyTarget.key}"`
    )
  }
  for (const record of records || []) {
    const slug = record.slug
    if (!slug) {
      warnings.push(`${label}: a record without a slug was skipped`)
      continue
    }
    const where = `${label}/${slug}`
    // ⛔ `$id` IS NOT THE SLUG. It is the payload-local, PATH-QUALIFIED handle, so
    // the @uniweb/folder entity can point a leaf at it via `$ref`. An explicit
    // frontmatter `$id` wins.
    //
    // ⚠️ The authoritative value is the record's POOL POSITION — `<dirs>/<slug>` —
    // and it is set upstream, where the records directory is walked; see the ⭐
    // comment there, which is where the reasoning lives. `<label>/<slug>` below is
    // only the fallback for a record that did not arrive that way.
    //
    // The qualification is a CONSTRAINT, not a style: the sync response is keyed per
    // (`$schema`, `$id`), so a bare slug would collide whenever two schema folders
    // resolving to one Model reuse one (see the duplicate check). ⇒ Do not describe this
    // value as "the slug" — the folder leaf's `name` is the bare segment, and
    // conflating the two has already misdirected a naming decision.
    const id = record.$id || `${label}/${slug}`
    const uuid = record.$uuid || null
    const hasBody = typeof record.$body === 'string' && record.$body.trim() !== ''

    const context = { key: `${label}/${slug}` } // as the build keys the record's translations
    const enc = encoder(sourceLocale, translations, refs, context, kept)
    const sections = layout.flat ? readFlat(layout, record, enc) : readBySection(layout, record, enc)
    // The markdown body fills the content body field, in whatever section declares it,
    // unless the file already sets that field.
    if (hasBody && bodyTarget) {
      const data = (sections[bodyTarget.section] ??= {})
      if (data[bodyTarget.key] == null) {
        data[bodyTarget.key] = encodeFieldValue(record.$body, bodyTarget.field, sourceLocale, translations, context, kept?.[recordFieldPlace(context, bodyTarget.key)])
      }
    }
    // The brief is the card, and is always sent — an empty one included, so a required
    // field it lacks is refused here rather than stored empty.
    if (layout.brief && !sections[layout.brief]) sections[layout.brief] = {}

    // ⛔ A RECORD THE BACKEND WOULD REFUSE — OR WOULD STORE EMPTY — IS REFUSED HERE,
    // before anything is sent: a key written where the schema has no place for it
    // (flat in a schema written by section, or declared nowhere), a value of the wrong
    // shape for its section, a markdown body with no field to hold it, and a `required`
    // field the send would lack. Measured 2026-09-23: a record the backend refused
    // left the folder's entries with no data behind them, and every later push of the
    // site's records was refused. The backend's push has been one transaction since
    // 2026-09-24, so a refusal now writes nothing — but what a push cannot carry is
    // still lost twice over: the backend never receives it, and the next pull writes
    // the file without it.
    if (enc.misplaced.length) refusals.push(bySectionRefusal(where, declaration.name, layout, enc.misplaced))
    if (enc.undeclared.length) {
      const one = enc.undeclared.length === 1
      // What the type has where the keys were written, named when they all sit at the top.
      const top = enc.undeclared.every((path) => !/[.[]/.test(path))
      const declared = !top ? [] : layout.flat ? Object.keys(layout.sections[0][1].fields || {}) : layout.sections.map(([n]) => n)
      refusals.push(
        `${where}: ${quoted(enc.undeclared)} ${one ? 'is not a field' : 'are not fields'} of ` +
          `${declaration.name} — a push cannot carry ${one ? 'it' : 'them'}, and the next pull would ` +
          `drop ${one ? 'it' : 'them'} from the file. ` +
          undeclaredAdvice({ type: declaration.name, owned, declared, count: enc.undeclared.length })
      )
    }
    for (const problem of enc.shape) refusals.push(`${where}: ${problem}`)
    for (const bad of enc.unresolved) refusals.push(`${where}: ${describeUnresolved(bad)}`)
    if (hasBody && !bodyTarget) {
      refusals.push(
        `${where}: the file has a markdown body, and ${declaration.name} has no field for ` +
          'it (a `markdown` or `richtext` field) — a push cannot carry it. Add one to the schema, ' +
          'or move the text into a field.'
      )
    }
    if (!enc.misplaced.length && !enc.shape.length) {
      const missing = missingRequired(layout, sections)
      if (missing.length) {
        refusals.push(
          `${where}: ${declaration.name} requires ${listOf(missing)}, and this record ` +
            `has no value for ${missing.length === 1 ? 'it' : 'them'}.`
        )
      }
    }

    // The `$`-document, in canonical key order: `$uuid?`, `$id`, `$schema`, `$disabled?`,
    // then the brief (the card) and every other section the record holds, in declared
    // order. `$owner`/`$unit`/`$meta` are omitted — the backend binds owner + unit on
    // its side.
    const document = {}
    if (uuid) document.$uuid = uuid
    document.$id = id
    document.$schema = declaration.name
    // ⭐ A DRAFT IS SENT AS A DISABLED ENTITY: it stays in the folder and is never
    // publicly delivered. Only `true` travels. An absent key means enabled [Diego,
    // 2026-09-21], so a record whose `draft: true` is removed is sent without the key
    // and is delivered again.
    if (isDraftRecord(record, where)) document.$disabled = true
    if (layout.brief) document[layout.brief] = sections[layout.brief]
    for (const [name] of layout.sections) {
      if (name !== layout.brief && sections[name] !== undefined) document[name] = sections[name]
    }

    entities.push({
      id,
      uuid,
      slug,
      model: declaration.name, // reference the Model BY NAME — importer resolves it
      // The file's place inside the package — opaque to the reader, which follows
      // `entries[].file` (`entity-document.js`). Label + slug, not `$id`: a slug is
      // unique within its schema folder, and an authored `$id` need not be.
      file: `entities/${label}/${slug}.json`,
      document,
      namesNew: enc.namesNew,
    })
  }
  return { entities, warnings, refusals }
}

// What one record's read collects beside the values: the keys with no place in the
// schema, the keys written flat in a schema written by section, and values of the
// wrong shape for their section.
function encoder(sourceLocale, translations, refs = null, context = null, kept = null) {
  return { sourceLocale, translations, refs, context, kept, undeclared: [], misplaced: [], shape: [], unresolved: [], namesNew: 0 }
}

// A flat record: its keys, minus the record's own, are the one section's fields.
function readFlat(layout, record, enc) {
  const [name, def] = layout.sections[0]
  const values = {}
  for (const [key, value] of Object.entries(record)) {
    if (!RECORD_KEYS.has(key)) values[key] = value
  }
  return { [name]: encodeRecord(def.fields, values, enc, '', null) }
}

// A record written by section: each top-level key names a section of the schema. A key
// that is instead a FIELD of one is the retired flat form — refused, naming the section
// it belongs under — and a key that is neither is undeclared.
function readBySection(layout, record, enc) {
  const byName = new Map(layout.sections)
  const out = {}
  for (const [key, value] of Object.entries(record)) {
    if (RECORD_KEYS.has(key)) continue
    const def = byName.get(key)
    if (def) {
      const encoded = encodeSection(def, value, enc, key)
      if (encoded !== undefined) out[key] = encoded
      continue
    }
    const owners = layout.sections.filter(([, s]) => s.fields && Object.hasOwn(s.fields, key)).map(([n]) => n)
    if (owners.length) enc.misplaced.push({ key, owners })
    else enc.undeclared.push(key)
  }
  return out
}

// A section's value: one record for a single section (a binder included — its fields
// are its child sections), a list of records for a `many` one.
function encodeSection(def, value, enc, path) {
  if (def.multiple === true) {
    if (!Array.isArray(value)) {
      enc.shape.push(`"${path}" holds a list of records — write it as a list ("- …" under "${path}:").`)
      return undefined
    }
    return value.map((item, i) => encodeItem(def, item, enc, `${path}[${i}]`))
  }
  if (!isPlainObject(value)) {
    enc.shape.push(`"${path}" is a section — write its fields under it ("${path}:" then each field indented).`)
    return undefined
  }
  return encodeRecord(def.fields, value, enc, `${path}.`, null)
}

// One record of a `many` section. A self-nesting section's records nest under the
// reserved `children:` key in a file (as `@std/nav` documents it) and under
// `$children` on the wire, where the backend derives each one's parent.
function encodeItem(def, item, enc, path) {
  if (!isPlainObject(item)) {
    enc.shape.push(`"${path}" is one record of a list — write it as a map of its fields.`)
    return {}
  }
  const nests = def.self_nesting === true
  const out = encodeRecord(def.fields, item, enc, `${path}.`, nests ? 'children' : null)
  if (nests && item.children !== undefined) {
    if (!Array.isArray(item.children)) {
      enc.shape.push(`"${path}.children" nests records under this one — write it as a list.`)
    } else {
      out.$children = item.children.map((child, j) => encodeItem(def, child, enc, `${path}.children[${j}]`))
    }
  }
  return out
}

// Encode one record's fields in declared order — a nested section by its own
// declaration, a leaf by its kind. A key the fields do not declare is recorded as
// undeclared; `$`-keys (identity a pull may have left on a record) are not content, and
// `reserved` is the one extra key a caller allows (`children`, on a self-nesting list).
function encodeRecord(fields, value, enc, prefix, reserved) {
  const out = {}
  for (const [key, field] of Object.entries(fields || {})) {
    const v = value[key]
    if (v === undefined) continue
    const encoded =
      field?.type === 'section'
        ? encodeSection(field, v, enc, `${prefix}${key}`)
        : field?.type === 'entity_ref'
          ? encodeReference(v, field, enc, `${prefix}${key}`)
          : encodeFieldValue(v, field, enc.sourceLocale, enc.translations, enc.context, enc.kept?.[recordFieldPlace(enc.context, key)])
    if (encoded !== undefined) out[key] = encoded
  }
  for (const key of Object.keys(value)) {
    if (key === reserved || key.startsWith('$') || Object.hasOwn(fields || {}, key)) continue
    enc.undeclared.push(`${prefix}${key}`)
  }
  return out
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// A reference, as a push sends it: the uuid this backend minted for the record the file
// names (`refResolver`) — or, for a record it has not minted, which this push creates,
// `{ $ref: <that record's $id> }`, the backend's name for a record of the same package.
// A list of them is each of those. Without a resolver, and for a reference open to
// several Models (which our schemas do not author), the value is sent as written.
function encodeReference(value, field, enc, path) {
  if (!enc.refs || typeof field.model !== 'string') return value
  if (field.multiple === true) {
    if (!Array.isArray(value)) {
      enc.shape.push(`"${path}" is a list of references — write it as a list of record names.`)
      return undefined
    }
    const sent = []
    value.forEach((one, i) => {
      const ref = resolveReference(one, field, enc, `${path}[${i}]`)
      if (ref !== undefined) sent.push(ref)
    })
    return sent
  }
  return resolveReference(value, field, enc, path)
}

function resolveReference(value, field, enc, path) {
  const answer = enc.refs.resolve(field.model, value)
  if (answer.uuid) return answer.uuid
  if (answer.ref) {
    enc.namesNew++
    return { $ref: answer.ref }
  }
  enc.unresolved.push({ path, model: field.model, value, ...answer })
  return undefined
}

// Why a reference names no record the push can send.
function describeUnresolved({ path, model, value, invalid, ambiguous }) {
  if (invalid) return `"${path}" is a reference — write the name of the ${model} record it points at.`
  if (ambiguous) return `"${path}" names "${value}", and more than one record of ${model} is called that — give them distinct names.`
  return `"${path}" names "${value}", and no record of ${model} is called that — write the name of one, or remove the reference.`
}

// Which record a reference names, and what a push sends for it: the uuid THIS backend
// minted for that record. A record is named by its handle — its file's name, or its
// `slug:` — among the records of its Model. A uuid is taken as written too: the record's
// own id (mapped like a handle's), or the backend's id of a record the project does not
// hold, which is what a pull writes for one.
//
// ⭐ A record this backend has not minted yet — never pushed there — answers with its
// `$id` (`ref`): it is new, so this push creates it, and the backend takes
// `{ $ref: <$id> }` for a record of the same package. A uuid it did not mint is never
// sent (see `buildRecordEntities`).
const AMBIGUOUS = Symbol('ambiguous')
function refResolver(readSchemas, recordMap, moved = new Map(), shared = []) {
  const byModel = new Map() // Model → handle → the record: its own id (null before its first push) and `$id`
  const byOwnId = new Map() // the record's own id → the record
  const namesOf = (model) => byModel.get(model) || byModel.set(model, new Map()).get(model)
  for (const { declaration, flat } of readSchemas) {
    const names = namesOf(declaration.name)
    for (const rec of flat) {
      const own = typeof rec.$uuid === 'string' && rec.$uuid ? rec.$uuid : null
      const record = { own, id: rec.$id }
      names.set(rec.slug, names.has(rec.slug) ? AMBIGUOUS : record)
      if (own) byOwnId.set(own, record)
    }
  }
  // A mounted record is named by its handle too, and answers with the uuid its owner's push was given.
  for (const s of shared) {
    const names = namesOf(s.model)
    names.set(s.slug, names.has(s.slug) ? AMBIGUOUS : { uuid: s.uuid })
    if (s.own) byOwnId.set(s.own, { uuid: s.uuid })
  }
  // A record moved to another data schema is new on the wire, so a reference names it by `$id`.
  const sent = (record) =>
    record.uuid
      ? { uuid: record.uuid }
      : record.own && recordMap[record.own] && !moved.has(record.own)
        ? { uuid: recordMap[record.own] }
        : { ref: record.id }
  return {
    resolve(model, value) {
      if (typeof value !== 'string' || value === '') return { invalid: true }
      const names = byModel.get(model)
      if (names?.has(value)) {
        const record = names.get(value)
        return record === AMBIGUOUS ? { ambiguous: true } : sent(record)
      }
      if (isUuid(value)) return byOwnId.has(value) ? sent(byOwnId.get(value)) : { uuid: value }
      return { missing: true }
    },
  }
}

// A data schema's scoped name, `@scope/name` — not the unqualified `@/name`.
const SCOPED = /^@[^/\s]+\/[^/\s]+$/

// The fields of a record file holding `#ref`, the marker a pull writes for a set secret. A moved
// record's entity is new, and a new entity holds no secret, so these arrive unset
// [backend, 2026-11-04]: the push names them, to be set again.
function setSecretFields(data, prefix = '') {
  const out = []
  for (const [key, value] of Object.entries(data && typeof data === 'object' ? data : {})) {
    if (key.startsWith('$')) continue
    if (value === '#ref') out.push(prefix + key)
    else if (value && typeof value === 'object' && !Array.isArray(value)) out.push(...setSecretFields(value, `${prefix}${key}.`))
  }
  return out
}

// "a", "a and b", "a, b and c" — items are already formatted.
function listOf(items) {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

const quoted = (keys) => listOf(keys.map((k) => `"${k}"`))

// A schema written by section — more than one section, or a list at its root — takes no
// field at the top of the file: say where each one written there belongs. A field that
// single sections declare belongs under one of them (named with every candidate, since
// sections are namespaces and only the author knows which one they meant); a field only
// a list declares goes into one of the list's records.
function bySectionRefusal(where, modelName, layout, misplaced) {
  const multiple = new Map(layout.sections.map(([n, s]) => [n, s.multiple === true]))
  const moves = []
  const bySection = new Map()
  for (const { key, owners } of misplaced) {
    const singles = owners.filter((o) => !multiple.get(o))
    if (singles.length === 1) {
      if (!bySection.has(singles[0])) bySection.set(singles[0], [])
      bySection.get(singles[0]).push(key)
    } else if (singles.length > 1) {
      moves.push(`"${key}" under ${listOf(singles.map((o) => `"${o}:"`)).replace(/ and ([^ ]+)$/, ' or $1')}`)
    } else {
      moves.push(`"${key}" into a record of ${listOf(owners.map((o) => `"${o}:"`)).replace(/ and ([^ ]+)$/, ' or $1')}`)
    }
  }
  const grouped = [...bySection].map(([section, keys]) => `${quoted(keys)} under "${section}:"`)
  const names = layout.sections.map(([n]) => n)
  return (
    `${where}: ${modelName} is written by section, each section under its own name ` +
    `(${quoted(names)}) — move ${listOf([...grouped, ...moves])}.`
  )
}

// The `required` fields the send would lack — checked in every record the send holds:
// the brief (always sent), each other single section the record fills, each record of a
// list, and the records nested in them. Each is named by its path in the file —
// `"title"` in a flat record, `"details.title"` or `"sessions[0].title"` in one written
// by section. A field counts as present when the send carries a value for it (`null`
// is none).
function missingRequired(layout, sections) {
  const missing = []
  for (const [name, def] of layout.sections) {
    const value = sections[name]
    if (value === undefined) continue
    const base = layout.flat ? '' : name
    if (def.multiple === true) {
      value.forEach((item, i) => missingIn(def, item, `${base}[${i}]`, missing))
    } else {
      missingIn(def, value, base, missing)
    }
  }
  return missing
}

// `def` is the section (or nested section field) `record` is one record of.
function missingIn(def, record, path, missing) {
  if (!isPlainObject(record)) return
  const at = (key) => (path ? `${path}.${key}` : key)
  for (const [key, field] of Object.entries(def.fields || {})) {
    const value = record[key]
    if (field?.type === 'section') {
      if (field.multiple === true && Array.isArray(value)) {
        value.forEach((item, i) => missingIn(field, item, `${at(key)}[${i}]`, missing))
      } else if (field.multiple !== true && isPlainObject(value)) {
        missingIn(field, value, at(key), missing)
      }
      continue
    }
    if (field?.required === true && value == null) missing.push(`"${at(key)}"`)
  }
  if (def.self_nesting === true && Array.isArray(record.$children)) {
    record.$children.forEach((child, j) => missingIn(def, child, `${path}.children[${j}]`, missing))
  }
}
// Post-pass: override a collection record's localized CONTENT body with a per-locale
// FREE-FORM body when `locales/freeform/{locale}/records/<its directory>/<slug>.md` exists
// — the override wins over the structural map, exactly like site-content sections
// (site.js localizeContentTree). A `richtext` body takes it as a document, and a `markdown` one
// as its source, the form each rides in. ⛔ Until 2026-12-19 a `markdown` body's was never sent,
// with nothing said, though a static build shows it.
// Mutates the entity documents in place. Async — the free-form read hits the disk.
//
// ⭐ `schema` is the ref the records' DIRECTORY names, as a build looks a translation up
// (`i18n/records.js`). ⛔ Until 2026-12-19 it was the type's full name, as a pull wrote it: for a
// type of the foundation's own, in `records/talk/`, that is `records/acme/talk/`, so a translation
// kept where a build reads it never went up, with nothing said. Returned: the files still under the
// full name whose record has no other, since it would go up without its translation. None where that
// directory holds records (`fullNameHeld`), whose translations are its own.
async function applyFreeformRecordOverrides({
  entities,
  schema,
  declaration,
  fullNameHeld,
  sourceLocale,
  targetLocales,
  localesBase,
}) {
  const misplaced = []
  // The body target for a free-form override is the schema's CONTENT body field, wherever
  // a single section declares it. ⛔ It looked in the brief alone until 2026-09-24, so
  // `@std/article`'s `article_body.content` never took its translation.
  const { target } = contentBodyTarget(declaration)
  if (!target || !target.field.localized) return misplaced
  const { section: sectionName, key: contentKey } = target
  const asDocument = isProseMirrorField(target.field)

  for (const entity of entities) {
    const data = entity.document?.[sectionName]
    if (!data || data[contentKey] === undefined) continue
    let localized = data[contentKey]
    // The source-locale doc to promote to the localized-map form (when the field is
    // still a bare doc because no structural translation was present).
    const sourceDoc = isLocalizedContent(localized) ? localized[sourceLocale] : localized
    for (const locale of targetLocales) {
      const found = await loadFreeformRecord({ slug: entity.slug }, schema, locale, localesBase)
      if (!found && schema !== declaration.name && !fullNameHeld) {
        const rel = buildFreeformRecordPath(declaration.name, entity.slug)
        if (rel && existsSync(join(localesBase, 'freeform', locale, rel))) misplaced.push(`${locale}/${rel}`)
      }
      const body = asDocument ? found?.content : found?.markdown
      if (!body) continue
      if (!isLocalizedContent(localized)) localized = { [sourceLocale]: sourceDoc }
      localized[locale] = body // free-form full body overrides the structural map
    }
    data[contentKey] = localized
  }
  return misplaced
}

// --- orchestration (file I/O) ------------------------------------------------

// The queries over the SITE'S records — every declaration with a schema, which is
// every one without `url:` (an external query's records are its address's).
//
// ⛔ They do not decide what is pushed: the records directory does. A query matters
// here for two things only — whether its schema was ASKED FOR (an explicit schema
// that resolves to nothing is an error, a defaulted one is not), and which queries
// ship as static files because their schema resolved to nothing.
function siteQueries(declarations) {
  const out = []
  for (const decl of Object.values(declarations)) {
    if (decl.schema || decl.model) out.push({ name: decl.name, decl })
  }
  return out
}

// Replace each folder leaf — which names a FILE — with one leaf per record that file
// produced, and drop a leaf whose file produced none.
//
// ⭐ A FILE IS NOT ALWAYS ONE RECORD, and a record's `$id` is not always its file's
// stem. A BibTeX or array-form file holds several; a `.md` whose frontmatter sets
// `slug:` is one record named for that slug. The folder placed files and the payload
// carries records, so until 2026-09-21 every such leaf pointed at an id nothing
// produced and was dropped with a warning — harmless while `records.yml` rarely listed
// those files, and on every push once every file in the directory is placed.
//
// ⚠️ A file that produced nothing is dropped WITHOUT a warning here: its schema did
// not resolve (refused, `noDataSchema`), or its records were skipped (reported while
// reading them). Saying it a second time, as a folder problem, names the wrong cause.
function placeProducedRecords(nodes, producedBy) {
  const out = []
  for (const node of nodes || []) {
    if (node?.kind === 'branch') {
      out.push({ ...node, $children: placeProducedRecords(node.$children, producedBy) })
      continue
    }
    // What the folder says about the record — its entry's `tags` and `label` — goes with
    // every record the file produced.
    const said = {}
    if (node?.tags) said.tags = node.tags
    if (node?.label !== undefined) said.label = node.label
    for (const r of producedBy.get(node?.$entityId) || []) {
      out.push({ kind: 'ref', name: r.slug, $entityId: r.id, ...said })
    }
  }
  return out
}

// Resolve the foundation dir from an explicit opt, else the site's `file:`
// foundation dep. A local foundation supplies locally-defined Model declarations
// offline; non-local Models are fetched via an injected resolver (see below).
// Where this site's foundation lives, via the ONE resolver for that question
// (`../site/foundation-ref.js` — a leaf precisely so this lane can import it).
//
// This used to be a private copy that read `package.json` `dependencies.foundation`
// — a key no current template produces, since a site's foundation dep is keyed by
// the foundation's package name (`"src": "file:../src"`). It returned null for
// every scaffolded site, so the local-foundation path silently never ran: with a
// `resolveModel` wired the caller fell back to the backend, and without one every
// collection soft-skipped to delivery-only.
//
// The site declares its foundation in `site.yml`; the resolver turns that
// declaration into a location. A declaration it refuses (a versionless registry
// ref, an unknown name) is not this function's error to raise — the caller decides
// whether a local foundation was required — so a throw becomes "no local
// foundation" here and the caller's `required` flag still owns the message.
function resolveFoundationDir(siteRoot, opts) {
  if (opts.foundationDir) return resolve(opts.foundationDir)
  try {
    const siteYml = yaml.load(readFileSync(join(siteRoot, 'site.yml'), 'utf8'), YAML_OPTIONS) || {}
    if (!siteYml.foundation) return null
    const info = detectFoundationType(siteYml.foundation, siteRoot)
    return info?.type === 'local' && info.path ? info.path : null
  } catch {
    return null
  }
}

// The site's foundation's schema as a project keeps it for a catalog ref (`foundationSchemaJson`,
// `site/registered-foundation.js`) — its section types, which is all this is read for.
function registeredFoundationSchema(siteRoot) {
  try {
    const siteYml = yaml.load(readFileSync(join(siteRoot, 'site.yml'), 'utf8'), YAML_OPTIONS) || {}
    return foundationSchemaJson(siteRoot, siteYml)
  } catch {
    return null
  }
}

// Load the local foundation's built schema.json (the source of locally-defined
// Model declarations), or null when there's no local foundation. `required` (set
// when no remote resolver is available) turns "missing" into a helpful error
// instead of null, preserving the offline-only behavior.
function loadLocalFoundationSchema(siteRoot, opts, { required }) {
  const foundationDir = resolveFoundationDir(siteRoot, opts)
  if (!foundationDir) {
    if (required) {
      throw new Error(
        'uwx/records: could not locate a local foundation. Pass foundationDir, ' +
          'use a `file:` foundation dependency, or run via `uniweb sync` so non-local ' +
          'Models resolve from the registry.'
      )
    }
    return null
  }
  const schemaPath = join(foundationDir, 'dist', 'meta', 'schema.json')
  if (!existsSync(schemaPath)) {
    if (required) {
      throw new Error(
        `uwx/records: ${schemaPath} not found — build the foundation first ` +
          '(`uniweb build`).'
      )
    }
    return null
  }
  return JSON.parse(readFileSync(schemaPath, 'utf8'))
}

// Find the data-schema this foundation DEFINES that matches a fully-qualified
// `model:` name, and lower it to its declaration. The foundation's own schemas
// are keyed `@/x`; resolve them into the requested name's org and exact-match.
// Returns null when the Model isn't defined locally (e.g. a shared ref the
// foundation only references — v1 needs the declaration locally).
function resolveDeclaration(schema, modelName) {
  const dataSchemas = schema?.dataSchemas || {}
  const m = /^@([^/]+)\/(.+)$/.exec(modelName)
  const org = m ? m[1] : null
  const resolveName = (ref) => qualifyRef(ref, org)
  for (const [ref, normalized] of Object.entries(dataSchemas)) {
    if (resolveName(ref) === modelName) {
      return toDataSchemaDeclaration(normalized, { name: modelName, resolveName })
    }
  }
  return null
}

/**
 * Build the record entity descriptors + back-fill index for a site's records —
 * PURE assembly (no hashing, no emit), so it composes with other entity sources
 * (e.g. site-content) into one sync package. First sync sends no `$uuid` (the
 * backend mints); re-sync round-trips the back-filled `$uuid`. Throws on an
 * unresolvable EXPLICIT Model, an invalid `records/folder.yml`, or a duplicate
 * ($schema, $id) within the submission.
 *
 * @param {string} siteRoot - directory containing site.yml
 * @param {object} [opts]
 * @param {string} [opts.foundationDir]   - explicit local foundation root
 * @param {(name: string) => Promise<object|null>} [opts.resolveModel] - async
 *        resolver for a Model NOT defined by the local foundation; returns the
 *        `@uniweb/data-schema` declaration (or null). The verb wires this to the
 *        backend's Model-read route. Without it, the local foundation is required.
 * @param {string} [opts.sourceLocale]    - localized-field wrap locale
 * @param {string|null} [opts.scope] - the scope a record's `@/x` Model resolves into.
 *        Defaults to the site's foundation's (`siteSelfScope`); a caller that has it
 *        already passes it, so one emit reads it once.
 * @returns {Promise<{ entities: object[], index: object[], warnings: string[],
 *   refusals: string[], colConfig: object, folder: object, recordsDirExists: boolean }>}
 *   `refusals` — records that cannot be sent as written (`recordsToEntities`), and the
 *   folders and queries whose data schema resolves to nothing (`noDataSchema`).
 *   `recordsDirExists` is false for a site with no records directory at all.
 *   `sendFolder` is whether a push sends the folder — see `sendsFolder`.
 */
export async function buildRecordEntities(siteRoot, opts = {}) {
  // ⭐ EVERY FILE IN `records/` IS A RECORD, AND EVERY RECORD IS PUSHED (ruled
  // 2026-09-21 [Diego]). Placing a file in the directory is what makes it one —
  // the file-side counterpart of placing a ref in the backend's folder — so nothing
  // lists it and nothing leaves it out. `records/folder.yml` only sorts records into
  // sub-folders. A file named with a leading `_` is not read, so it is not a record.
  //
  // ⛔ A RECORD IS NOT LIVE BECAUSE ITS FILE IS HERE. A push puts it in the site's folder on
  // the backend, and the site's first publish opens that folder to the live site. From then on
  // the live site reads its records from the folder as it stands, so a later push adds, changes
  // or removes them there with no republish [backend, 2026-11-04 — `delivery-orientation.md`].
  // Nothing here decides that for a record.
  //
  // ⛔ UNTIL 2026-09-21 THE SET WAS `records.yml`'s: an unlisted entity was not
  // pushed, and a missing `records.yml` pushed nothing. The inert state moved with
  // the membership: a site with NO RECORDS DIRECTORY sends no folder and leaves the
  // backend's untouched (`recordsDirExists`), so a site whose records live only on
  // the backend is not emptied by a push of its pages.
  //
  // ⛔ AND THE SET IS NOT A QUERY'S. This walked the queries until 2026-09-21 and
  // mapped each query's records, so two queries over one schema mapped every record
  // twice and the duplicate check refused the push (measured: "appears in more than
  // one query"), and a record no query read was never pushed. Records are walked
  // once, by the schema their folder declares.
  refuseOrgOption(opts, 'uwx/records')
  const pool = await readEntityPool(siteRoot)
  const recordsCfg = await readRecordsConfig(siteRoot, { dir: pool.dir })
  if (recordsCfg.error) throw new Error(`uwx/records: ${recordsCfg.error}`)
  const folder = resolveFolder(recordsCfg.entries, pool.entities, { dir: pool.dir })
  if (folder.errors.length) {
    throw new Error(`uwx/records: ${recordsCfg.file} is invalid —\n  ${folder.errors.join('\n  ')}`)
  }
  const warnings = [...pool.errors, ...folder.warnings]
  const refusals = []

  const colConfig = opts.queriesConfig || (await resolveQueriesConfig(siteRoot))
  const queries = siteQueries(colConfig.declarations)
  const poolBySchema = groupPoolBySchema(pool.entities)
  if (poolBySchema.size === 0 && queries.length === 0) {
    return {
      entities: [],
      index: [],
      warnings,
      refusals,
      colConfig,
      folder: { ...folder, nodes: [] },
      recordsDirExists: pool.exists,
      sendFolder: sendsFolder(pool, [], []),
      declarations: new Map(),
      keyTyped: new Map(),
      links: [],
      files: [],
    }
  }

  // A Model declaration comes from a LOCAL foundation (offline) or, for a
  // non-local Model, from the injected async `resolveModel(name)` — the verb wires
  // that to the backend's Model-read route (declaration form). The local
  // foundation is required ONLY when no resolver is provided.
  const resolveModel = typeof opts.resolveModel === 'function' ? opts.resolveModel : null
  // The local foundation is REQUIRED only when a query asked for a schema
  // EXPLICITLY (and there's no remote resolver). A schema that only a folder name
  // or a query name supplied and that nothing resolves is refused per folder and per
  // query below (`noDataSchema`), which says which records it is about.
  const explicitBy = new Map() // schema (as written) → the first query that asked for it
  for (const { name, decl } of queries) {
    if (decl.schemaExplicit && !explicitBy.has(decl.schema)) explicitBy.set(decl.schema, name)
  }
  const localSchema = loadLocalFoundationSchema(siteRoot, opts, {
    required: !resolveModel && explicitBy.size > 0,
  })

  const declCache = new Map()
  const declarationFor = async (modelName) => {
    if (declCache.has(modelName)) return declCache.get(modelName)
    let declaration = localSchema ? resolveDeclaration(localSchema, modelName) : null
    if (!declaration && resolveModel) declaration = await resolveModel(modelName)
    declaration = declaration || null
    declCache.set(modelName, declaration)
    return declaration
  }

  // ⛔ `@/x` IS A FOUNDATION-RELATIVE ALIAS AND MUST BE RESOLVED BEFORE IT SHIPS.
  //
  // `register` resolves it (`uwx/registry-package.js` builds `scoped` from the
  // publish scope and applies it to BOTH the declaration's name and its refs), so
  // a foundation's `@/member` is stored as `@org/member`. This path did NOT, and
  // carried the alias verbatim into `$model` and `models_required.name_at_export`.
  //
  // ⚠️ The backend resolves Models BY NAME and never mints, so an unresolved alias
  // is refused at restore with a message about a missing Model — which reads as a
  // registration problem rather than a producer one. Measured 2026-08-27 on a live
  // manor: `register` had already stored `@proximify/member` from the same alias,
  // and the push then named `@/member`. One CLI, two paths, one resolver.
  //
  // ⭐ Resolving BEFORE `declarationFor` is what keeps this to one line of behaviour:
  // `resolveDeclaration` already matches a fully-qualified name against the
  // foundation's `@/`-keyed `dataSchemas`, so a resolved name looks up correctly and
  // `declaration.name` — the value that becomes `$schema` — is the resolved one.
  //
  // ⛔ The rule lives in `./self-scope.js`, shared with the `queries` Section
  // (`site.js::queriesNested`): a query's `schema` must name exactly the Model
  // these records are stored under, so both go through one function with one scope.
  //
  // ⭐ THE SCOPE IS THE FOUNDATION'S — the one `register` stored these Models under —
  // never the site owner's (2026-09-22; `self-scope.js` has the record).
  const scope =
    opts.scope !== undefined ? opts.scope : await siteSelfScope(siteRoot, { foundationDir: opts.foundationDir })
  const warnedUnscoped = new Set()
  const modelFor = (schema, where) => {
    const modelName = qualifyRef(schema, scope)
    // Unresolvable `@/` — the foundation has no scope yet. Ship it rather than
    // throwing (a `status` probe on a never-registered foundation must still count),
    // but say so: the backend's refusal names a missing Model and cannot name this cause.
    if (modelName === schema && typeof schema === 'string' && schema.startsWith('@/') && !warnedUnscoped.has(schema)) {
      warnedUnscoped.add(schema)
      warnings.push(
        `${where}: \`${schema}\` is foundation-relative and the foundation has no scope yet, ` +
          `so it ships unresolved. The backend resolves Models by name and will refuse it. ` +
          `A foundation's scope is part of its name — \`name: '@org/<name>'\` in its main.js, ` +
          `which \`uniweb register\` writes.`
      )
    }
    return modelName
  }

  // ⭐ EVERY RECORD HAS A DATA SCHEMA [Diego, 2026-11-11]. A schema only a folder's name or a
  // query's name supplied, which resolves to nothing, is refused, one line per folder and per
  // query that reads no folder: the push sends nothing, and says what to write. ⛔ Until
  // 2026-11-11 it was a soft skip: the records were not sent, a publish uploaded their compiled
  // files instead, in the site's own language only, and the app could not edit them.
  const noDataSchema = (where, modelName) => {
    const std = standardTypeFor(String(modelName).split('/').pop())
    return (
      `${where}: no data schema resolves for ${modelName}` +
      (resolveModel?.offline === true
        ? ' here (this run does not ask the backend)'
        : resolveModel
          ? ', in the foundation or on the backend'
          : '') +
      ', and every record needs one. ' +
      (std ? `A standard type fits its name: @std/${std}, kept in ${pool.dir}/std/${std}/. ` : '') +
      'Use a standard type where one fits (`records/std/<name>/`; `uniweb guide data` lists them), name a ' +
      'registered one on the query (`schema:` in queries.yml), or define your own in the foundation (`schemas/<name>.yml`).'
    )
  }

  // ⚠️ AN EXPLICIT SCHEMA THAT RESOLVES TO NOTHING IS THE AUTHOR'S ERROR — and a
  // depth-2 folder has two readings worth naming. `records/person/2024/ada.md`
  // resolves as `@person/2024` — the rule is total, so it is not ambiguous — but an
  // author who meant "records organised by year inside the `person` schema" needs to
  // be told what the build actually read, not only that something failed to resolve.
  //
  // ⛔ A resolver that never asks the backend says so (`resolveModel.offline`, set by the
  // CLI for `-o`, `--dry-run` and `status`), and then the message must not say the backend
  // has no such Model: it was never asked. Until 2026-11-09 it did, so an offline run that
  // could not resolve a Model (a query naming a type the site's foundation does not declare,
  // or `status` in a clone whose kept Models were deleted) said the backend had none.
  const unresolvedExplicit = (modelName, queryName) => {
    const dirs = poolDirsForSchema(modelName)
    const { alternative } = dirs ? poolPathReadings(dirs) : { alternative: null }
    return new Error(
      `uwx/records: Model "${modelName}" (query "${queryName}") could not be ` +
        "resolved — the site's foundation does not define it" +
        (resolveModel?.offline === true
          ? '. This run does not ask the backend: `-o`, `--dry-run` and `status` know only ' +
            'the Models a push or a pull of this copy read. A push reads it from the backend, ' +
            'and stops if the backend has none.'
          : resolveModel
            ? ', and the backend has no such Model (register the foundation that defines it first).'
            : '. Run via `uniweb sync` (which fetches non-local Models from the ' +
              'registry), or provide a local foundation that defines it.') +
        (alternative
          ? ` If you meant \`${pool.dir}/${dirs[0]}/\` (${alternative}) organised by ` +
            `\`${dirs[1]}\`, note that a folder inside a schema folder is read as an ` +
            `org scope. Organise records in records/folder.yml, not on disk.`
          : '')
    )
  }

  // ⭐ A NAME THAT IS A DATA KEY, NOT A DATA SCHEMA [Diego, 2026-09-25] (`data-key-types.js`):
  // a records folder or a query whose name-defaulted schema (`@/team`) resolves to nothing,
  // while the foundation's section types type the data key of that name (`team: '@/member'`),
  // holds records of that type. `keyTyped` records each such name for the `queries` Section,
  // which must name the same data schema (`sync-package.js` hands it on). ⛔ Never for a schema
  // a query asked for explicitly: that one is the author's, and fails loudly.
  // A clone has no local foundation: its section types come from the registered version it keeps.
  const keyTypes = dataKeyTypes(localSchema || registeredFoundationSchema(siteRoot))
  const keyTyped = new Map()
  const typedFor = async (schema) => {
    const key = keyOfDefaultRef(schema)
    const type = key ? keyTypes.get(key) : null
    if (!type || explicitBy.has(schema)) return null
    // A type only a site backend holds (`@uniweb/catalog`) has no declaration to read, here or from
    // the backend, and is a type all the same: the query names it, and a folder of it is refused.
    if (isBackendModel(type)) {
      keyTyped.set(schema, type)
      return BACKEND_HELD
    }
    const declaration = await declarationFor(modelFor(type, `data key "${key}"`))
    if (!declaration) return null
    keyTyped.set(schema, type)
    return declaration
  }

  const sourceLocale =
    opts.sourceLocale || siteSourceLocale(siteRoot)

  // Target locales for wrapping localized record fields per-locale: those with a
  // structural-translation file (locales/records/{locale}.json) UNIONED with
  // those that only have a free-form override dir (locales/freeform/{locale}/) — a
  // record localized solely by a free-form body would otherwise go undiscovered.
  const targetLocales = [
    ...new Set([...discoverLocales(siteRoot, 'records'), ...discoverFreeformLocales(siteRoot)]),
  ].filter((l) => l !== sourceLocale)
  const translations =
    targetLocales.length > 0 ? loadLocaleTranslations(siteRoot, targetLocales, 'records') : null
  // What a pull kept for this push to send back (`readKept`).
  const kept = readKept(siteRoot, 'records')

  // ⭐ THE FILE'S `$uuid` IS OURS; THE WIRE'S IS THE BACKEND'S (2026-09-20).
  //
  // A record's `$uuid` is its stable identity and travels with the file, so moving
  // or renaming it changes nothing. What goes on the WIRE to backend B is the uuid B
  // minted for it — looked up in `sync.json::backends.<B>.records` — or none, so B
  // mints one. ⛔ Never send a backend a uuid it did not mint: whether it would
  // accept one is the backend's to say, and this is correct either way.
  //
  // For the FIRST backend a record reaches, B's minted uuid is written into the
  // file and the map is identity — exactly what happened before this change, so a
  // single-backend project behaves as it always did.
  const recordMap = opts.backend ? readBackendState(siteRoot, opts.backend).records || {} : {}
  // ⭐ WHAT THIS BACKEND HOLDS EACH RECORD AS: its uuid → the data schema its folder entry names
  // (`sync.json::backends.<B>.types`, banked from every folder a push or pull hands back). An
  // entity keeps its data schema for life, so an entry never changes.
  //
  // A record whose file now sits under another schema has MOVED. It goes up as a new entity of
  // the new schema (no `$uuid`, its `$id` for references), and its folder entry keeps its own
  // `$uuid`, found by the record it held, so the entry stays the row it was whatever the file is
  // now called. One push moves it (backend `entity-sync-wire.md` §11.3). The old entity is kept,
  // in no folder. ⛔ Until 2026-11-04 the push sent it with its `$uuid` and was refused
  // (`type_changed`), and the author's way round was to delete the line, which lost the entry
  // too whenever the file was renamed in the same move.
  const heldTypes = opts.backend ? readBackendState(siteRoot, opts.backend).types || {} : {}
  // the record's own id → { uuid: the entity it was, from, to }
  const moved = new Map()

  const entities = []
  const index = []
  // pool id (the FILE) → the records it produced, so the folder places records.
  const producedBy = new Map()
  // Schemas (as written) whose Model resolved to nothing — refused (`noDataSchema`).
  const unresolved = new Set()
  // The sync response is keyed per ($schema, $id), so the pair must be unique
  // within one submission.
  const seen = new Set()

  // ⭐ EVERY MODEL'S RECORDS ARE READ BEFORE ANY IS MAPPED: a reference names a record
  // of another Model by its handle (`speaker: ada`), and the push sends that record's
  // uuid in its place — or its `$id`, while it is new (`refResolver`).
  const readSchemas = []
  // ⛔ ONE RECORD IN TWO FILES — the same own id, its `$uuid`, twice — is refused, naming
  // both. It is not two records, and sent, both would claim one entity. A pull could write
  // one until 2026-09-25: under a foundation in `@std`, a standard `@std/person` record was
  // written again into `records/person/`, beside the author's `records/std/person/`
  // (`self-scope.js::unresolveSelfScope`), and a push then reported only a name two
  // records share.
  const fileByOwnId = new Map()

  // ⭐ A LINK RECORD IS A FOLDER ENTRY, NEVER AN ENTITY (`@uniweb/link`, 2026-09-28 —
  // `./link-records.js`). Its file holds its `url` and its own `$uuid`; the push sends it as an
  // item of the folder, `{ kind: 'link', name, url }`, under the uuid this backend holds it by
  // (`recordMap`), or none on its first push. Placed like any record, so `folder.yml` gives its
  // label and tags.
  const links = []
  const linkNames = new Map() // slug → the file that gave it, so two files cannot claim one name
  // ⭐ A MOUNTED RECORD IS ANOTHER SITE'S ENTITY (`site/entity-pool.js::resolveRecordMounts`): this
  // site's folder holds a reference to it, never a second copy. Its leaf names the uuid the owning
  // site's push was given on this backend, read from the owner's `sync.json`; its file is the
  // owner's, so nothing is written back into it.
  const shared = []
  for (const pooled of poolBySchema.get(LINK_MODEL) || []) {
    const produced = []
    for (const r of await readEntityFile(pooled.absPath)) {
      const where = r.multiRecord ? `${pooled.relPath} (${r.slug})` : pooled.relPath
      const refusal = linkRecordRefusal(r, where)
      if (refusal) {
        refusals.push(refusal)
        continue
      }
      const first = linkNames.get(r.slug)
      if (first) {
        refusals.push(`${pooled.relPath}: a link named "${r.slug}" is also ${first} — a link is named by its file, so each needs its own name.`)
        continue
      }
      linkNames.set(r.slug, pooled.relPath)
      const id = [...pooled.dirs, r.slug].join('/')
      const ownId = typeof r.data?.$uuid === 'string' && r.data.$uuid ? r.data.$uuid : null
      links.push({
        id,
        slug: r.slug,
        url: r.data.url.trim(),
        ownId,
        uuid: ownId ? recordMap[ownId] ?? null : null,
        sourceFile: r.multiRecord ? null : r.sourceFile ?? pooled.absPath,
      })
      produced.push({ id, slug: r.slug })
    }
    producedBy.set(pooled.id, produced)
  }

  // ⭐ A FILE RECORD IS A FOLDER ENTRY OF KIND `file`, NEVER AN ENTITY (`@uniweb/file`, 2026-09-28 —
  // `./file-records.js`). The file itself is the record; nothing in it is read. Its identity is the
  // uuid this backend holds its entry by, banked per backend by the file's path (`sync.json` `files`).
  const files = []
  const fileMap = opts.backend ? readBackendState(siteRoot, opts.backend).files || {} : {}
  for (const pooled of poolBySchema.get(FILE_MODEL) || []) {
    const id = [...pooled.dirs, pooled.slug].join('/')
    files.push({
      id,
      slug: pooled.slug,
      name: pooled.file,
      absPath: pooled.absPath,
      poolPath: pooled.poolPath,
      uuid: fileMap[pooled.poolPath] ?? null,
    })
    producedBy.set(pooled.id, [{ id, slug: pooled.slug }])
  }

  for (const [schema, poolEntities] of poolBySchema) {
    if (schema === LINK_MODEL || schema === FILE_MODEL) continue
    const label = poolEntities[0].dirs.join('/')
    // ⛔ Records only a site backend holds (`@uniweb/catalog`, `../backend-models.js`) are never a
    // site's files: the owner writes them in the app. Refused, as a build refuses them.
    if (isBackendModel(schema)) {
      refusals.push(backendRecordsRefusal(`${pool.dir}/${label}/`, schema))
      continue
    }
    const modelName = modelFor(schema, `${pool.dir}/${label}/`)
    const declaration = (await declarationFor(modelName)) || (await typedFor(schema))
    if (declaration === BACKEND_HELD) {
      refusals.push(backendRecordsRefusal(`${pool.dir}/${label}/`, keyTyped.get(schema)))
      continue
    }
    if (!declaration) {
      // An explicit schema the author asked for is a hard error; one only the
      // folder's name supplied is refused for the folder, with the rest of the push.
      if (explicitBy.has(schema)) throw unresolvedExplicit(modelName, explicitBy.get(schema))
      unresolved.add(schema)
      refusals.push(noDataSchema(`${pool.dir}/${label}/`, modelName))
      continue
    }

    // Flatten source records into the mapper's flat shape; the markdown body
    // rides under `$body` (the mapper maps it to the brief's content body field).
    // Keep a per-slug pointer back to the source file for `$uuid` write-back —
    // null for array-form / BibTeX (multi-record) files, whose write-back is
    // deferred (no single-record file to rewrite in place).
    const flat = []
    const sourceBySlug = new Map()
    for (const pooled of poolEntities) {
      const produced = []
      if (pooled.mounted) {
        const { owner, from } = pooled.mounted
        const ownerMap = opts.backend && owner ? readBackendState(owner, opts.backend).records || {} : {}
        for (const r of await readEntityFile(pooled.absPath)) {
          if (!r.slug) continue
          const own = typeof r.data?.$uuid === 'string' && r.data.$uuid ? r.data.$uuid : null
          const uuid = own ? ownerMap[own] : undefined
          if (!uuid) {
            refusals.push(
              `${pooled.relPath}: mounted from ${from}, a record of ${owner ? `the site in ${owner}` : 'another site'} ` +
                `that ${own ? 'is not on this backend yet' : 'has never been pushed'}. Push that site first, and this ` +
                `site's folder then holds the entity its push made.`
            )
            continue
          }
          const id = [...pooled.dirs, r.slug].join('/')
          shared.push({ id, slug: r.slug, model: declaration.name, uuid, own })
          produced.push({ id, slug: r.slug })
        }
        producedBy.set(pooled.id, produced)
        continue
      }
      for (const r of await readEntityFile(pooled.absPath)) {
        if (!r.slug) {
          warnings.push(`${pooled.relPath}: a record without a slug was skipped`)
          continue
        }
        // A draft is a record like any other, placed in the folder; the mapper sends it
        // disabled. Checked here too so that a malformed `draft:`, or the retired
        // `published: false`, is refused naming the FILE rather than the record.
        isDraftRecord(r.data, r.multiRecord ? `${pooled.relPath} (${r.slug})` : pooled.relPath)
        const rec = { ...r.data, slug: r.slug }
        if (r.body !== undefined) rec.$body = r.body
        // ⭐ THE RECORD'S IDENTITY IS ITS POSITION IN THE DIRECTORY — `<dirs>/<slug>`,
        // unique by construction and derivable on both sides. The folder must
        // reference the very records the payload carries.
        //
        // ⚠️ A multi-record file (array YAML, BibTeX) contributes several records
        // from one path, so the slug — not the file stem — completes the id.
        rec.$id = rec.$id || [...pooled.dirs, r.slug].join('/')
        const ownId = typeof rec.$uuid === 'string' && rec.$uuid ? rec.$uuid : null
        const firstFile = ownId ? fileByOwnId.get(ownId) : undefined
        if (firstFile && firstFile !== pooled.relPath) {
          refusals.push(
            `${pooled.relPath}: holds the same record as ${firstFile} — both carry ` +
              `\`$uuid: ${ownId}\` — so a push would send one record twice. Keep one of them.`
          )
        } else if (ownId) {
          fileByOwnId.set(ownId, pooled.relPath)
        }
        const held = ownId ? recordMap[ownId] : undefined
        const heldAs = held ? heldTypes[held] : undefined
        // ⛔ Only two fully scoped names compare. An unqualified `@/x` (a foundation whose scope is not
        // known here) would differ from the backend's `@acme/x` without the record having moved, and
        // read as a move it would send the record as new on every push.
        if (heldAs && SCOPED.test(heldAs) && SCOPED.test(declaration.name) && heldAs !== declaration.name) {
          moved.set(ownId, { uuid: held, from: heldAs, to: declaration.name })
        }
        flat.push(rec)
        sourceBySlug.set(r.slug, r)
        produced.push({ id: rec.$id, slug: r.slug })
      }
      producedBy.set(pooled.id, produced)
    }
    readSchemas.push({ schema, label, declaration, flat, sourceBySlug })
  }
  const refs = refResolver(readSchemas, recordMap, moved, shared)

  for (const { schema, label, declaration, flat, sourceBySlug } of readSchemas) {
    const ownIds = new Map()
    const onWire = flat.map((rec) => {
      const own = typeof rec.$uuid === 'string' && rec.$uuid ? rec.$uuid : null
      ownIds.set(rec.slug, own)
      const minted = own && !moved.has(own) ? recordMap[own] : undefined
      const { $uuid: _own, ...rest } = rec
      return minted ? { ...rest, $uuid: minted } : rest
    })

    const mappedOut = recordsToEntities({
      label,
      records: onWire,
      declaration,
      sourceLocale,
      translations,
      refs,
      kept,
      owned: ownsType(declaration.name, scope),
    })
    // Free-form per-locale body overrides (a whole body beats the structural map) — only
    // meaningful for a multi-locale site.
    if (targetLocales.length > 0) {
      const misplaced = await applyFreeformRecordOverrides({
        entities: mappedOut.entities,
        schema,
        declaration,
        fullNameHeld: poolBySchema.has(declaration.name),
        sourceLocale,
        targetLocales,
        localesBase: localesDir(siteRoot),
      })
      if (misplaced.length) {
        const from = poolDirsForSchema(declaration.name).join('/')
        refusals.push(
          `${relative(siteRoot, localesDir(siteRoot))}/freeform/${misplaced[0]}${misplaced.length > 1 ? ` (and ${misplaced.length - 1} more)` : ''}: a record's ` +
            `free-form translation is read under the record's own directory, \`${label}/\`, so this push would send the ` +
            `record without it. Move what is there, in every language: \`uniweb i18n move records/${from} records/${label}\`.`
        )
      }
    }
    for (const e of mappedOut.entities) {
      const dupKey = `${e.model} ${e.id}`
      if (seen.has(dupKey)) {
        throw new Error(
          `uwx/records: duplicate ($schema, $id) in one sync — "${e.id}" of ` +
            `${e.model} comes from more than one record. Each record in a schema ` +
            'folder needs its own slug; make the slugs unique.'
        )
      }
      seen.add(dupKey)
      // A moved record's folder entry is found by the entity it held (`folder.js`).
      const own = ownIds.get(e.slug) ?? null
      const move = own ? moved.get(own) : undefined
      if (move) e.movedFrom = move.uuid
      // The verb back-fills the minted `$uuid` into this source file, matched
      // back from the finalized response by ($schema, $id).
      const src = sourceBySlug.get(e.slug)
      index.push({
        id: e.id,
        model: e.model,
        slug: e.slug,
        // Single-record files render whole; multi-record YAML/JSON files get a
        // per-entry `$uuid` write keyed by slug (see backfill.js). `format` lets
        // the writer route (array-form vs BibTeX, the latter still deferred).
        sourceFile: src ? src.sourceFile : null,
        // The record's OWN id (the file's `$uuid`), or null for one never synced.
        // The back-fill maps it to what the backend returns; see above.
        ownId: ownIds.get(e.slug) ?? null,
        format: src ? src.format : null,
        multiRecord: src ? src.multiRecord : false,
        // Sent disabled, so the back-fill can check that the backend kept it that way.
        draft: e.document.$disabled === true,
        // Moved to another data schema: what it was held as, and what it is now.
        ...(move ? { moved: { from: move.from, to: move.to, uuid: move.uuid, secrets: setSecretFields(src?.data) } } : {}),
      })
    }
    entities.push(...mappedOut.entities)
    warnings.push(...mappedOut.warnings)
    refusals.push(...mappedOut.refusals)
  }

  // A query reads records of one data schema, so its schema must resolve too. A query over a
  // folder whose schema resolved to nothing is refused with the folder, above; one that reads no
  // folder is refused here (`noDataSchema`). ⛔ Until 2026-11-11 such a query was "schema-less":
  // its declaration went up naming no Model and a publish uploaded its compiled files.
  // The types this site's own backend holds, named in full: 'public' for one its blueprint opens
  // to visitors (`publicQueries`), 'members' for one it names only for its members (`access`).
  let backendTypes = null
  const siteBackendTypes = () => {
    if (backendTypes) return backendTypes
    backendTypes = new Map()
    let blueprint = null
    try {
      blueprint = readBlueprint(siteRoot)
    } catch {
      // An unreadable blueprint is refused where the site's config is read; it opens nothing here.
    }
    for (const type of Object.keys(isPlainMap(blueprint?.access) ? blueprint.access : {})) backendTypes.set(qualifyRef(type, scope), 'members')
    for (const type of Object.keys(isPlainMap(blueprint?.publicQueries) ? blueprint.publicQueries : {})) backendTypes.set(qualifyRef(type, scope), 'public')
    return backendTypes
  }
  // The queries no record file answers, said together after the loop.
  const unfiled = []
  for (const { name, decl } of queries) {
    const schema = decl.schema || decl.model
    const hasRecords = poolBySchema.has(schema)
    // A query over link records names a system Model, which resolves whatever the foundation holds,
    // and so does one over a Model only a site backend holds (`@uniweb/catalog`): its declaration
    // goes up, and the published site's records service answers it. The backend's data-schema read
    // answers neither (404, measured 2026-11-16), so asking it would refuse the push.
    const backendHeld = isBackendModel(schema)
    const resolved = schema === LINK_MODEL || schema === FILE_MODEL || backendHeld || (hasRecords
      ? !unresolved.has(schema)
      : Boolean((await declarationFor(modelFor(schema, `query "${name}"`))) || (await typedFor(schema))))
    if (!resolved) {
      if (decl.schemaExplicit) throw unresolvedExplicit(qualifyRef(schema, scope), name)
      if (!hasRecords) refusals.push(noDataSchema(`query "${name}"`, qualifyRef(schema, scope)))
      continue
    }
    // A query a data key types by such a Model (`store: {}`, typed `@uniweb/catalog`) has none either.
    if (!hasRecords && !backendHeld && !isBackendModel(keyTyped.get(schema))) {
      // A type the site's own backend holds (`blueprint.yml`) has its entries there, written by
      // its members, so no file holds one: that is not news. ⛔ Until 2026-11-24 every build and
      // publish of such a site said "nothing to push" for it.
      const held = siteBackendTypes().get(qualifyRef(schema, scope))
      if (held === 'public') continue
      if (held === 'members') {
        warnings.push(
          `query "${name}": ${schema} is held by this site's backend, and ${BLUEPRINT_FILE}'s publicQueries doesn't ` +
            'open it, so the published site answers this query with nothing for a visitor who isn\'t signed in.'
        )
        continue
      }
      // "Nothing pushed" and "nothing there" look identical, so say which.
      const dirs = poolDirsForSchema(schema)
      unfiled.push({ name, schema, where: dirs ? `${pool.dir}/${dirs.join('/')}/` : `${pool.dir}/` })
    }
  }
  if (unfiled.length === 1) {
    const [{ name, schema, where }] = unfiled
    warnings.push(`query "${name}": ${where} holds no records of ${schema} — nothing to push for it.`)
  } else if (unfiled.length) {
    // A site whose records are all made elsewhere, in the app or by an institution's people, has as many as it has
    // queries. ⛔ Until 2026-12-27 each publish said a line for each of them.
    warnings.push(
      `${unfiled.length} queries have no record files here, so there is nothing to push for them: ` +
        `${unfiled.map(({ name, schema }) => `${name} (${schema})`).join(', ')}.`
    )
  }

  const nodes = placeProducedRecords(folder.nodes, producedBy)

  return {
    entities,
    index,
    warnings,
    refusals,
    colConfig,
    folder: { ...folder, nodes },
    recordsDirExists: pool.exists,
    sendFolder: sendsFolder(pool, entities, [...links, ...files, ...shared]),
    // Each entity's declaration, by its Model — what walks a record's lists
    // (`record-items.js`).
    declarations: new Map(readSchemas.map(({ declaration }) => [declaration.name, declaration])),
    // A name-defaulted schema that stands for the type of the data key of its name
    // (`@/team` → `@/member`) — see `typedFor` above.
    keyTyped,
    // The link records, sent as folder entries rather than entities (`./link-records.js`).
    links,
    // The file records, likewise (`./file-records.js`).
    files,
    // Mounted records: another site's entities, placed in this site's folder by reference.
    shared,
  }
}

// Whether this push sends the site's folder — which REPLACES the backend's.
//
// ⭐ Only when the file side has a folder to state: some record was produced, or
// the records directory is there and holds nothing at all (the deliberate empty,
// which removes what the backend has — the CLI asks first).
//
// ⛔ NOT when the directory holds only files that are not records (warned), nor when
// every record's schema resolved to nothing — which a push refuses (`noDataSchema`),
// and which a comparison that does not stop on refusals (`status`) must not read as
// an emptied folder. Neither is an author emptying the folder, and sending one would
// remove the backend's records — including any authored there — for a state nobody
// chose. Inert instead, like no directory.
function sendsFolder(pool, entities, links = []) {
  if (!pool.exists) return false
  if (entities.length > 0 || links.length > 0) return true
  return pool.entities.length === 0 && pool.errors.length === 0
}


/**
 * "Send only changed" filter, shared by the collection and combined sync paths.
 * Hashes each entity's content (identity-independent — `$uuid`/`$id` stripped,
 * `$children` kept) and drops those whose hash matches `priorHashes`. The sent
 * subset stays parallel (sendEntities[i] ↔ sendIndex[i]) so the backend's `index`
 * correlation holds for a partial send. `hashes` is the FULL current map (the
 * caller persists it to the sync-cache).
 *
 * @returns {{ sendEntities: object[], sendIndex: object[], hashes: Object<string,string>, skipped: number }}
 */
export function filterChanged(entities, index, { priorHashes = {}, sendAll = false } = {}) {
  const hashes = {}
  const sendEntities = []
  const sendIndex = []
  let skipped = 0
  for (let k = 0; k < entities.length; k++) {
    const e = entities[k]
    const key = `${e.model} ${e.id}`
    const h = entityContentHash(e.document)
    hashes[key] = h
    if (!sendAll && priorHashes[key] === h) {
      skipped++
      continue
    }
    sendEntities.push(e)
    sendIndex.push(index[k])
  }
  return { sendEntities, sendIndex, hashes, skipped }
}

/**
 * Build a collection-only sync package. Thin composition over
 * `buildRecordEntities` + `filterChanged` + `emitEntitySyncPackage`, kept for
 * the collection-only callers/tests. The combined site+collections path is
 * `emitSyncPackage` (sync-package.js).
 *
 * @param {string} siteRoot
 * @param {object} [opts] - buildRecordEntities opts, plus `priorHashes`,
 *        `sendAll`, `exporter`, `exportedAt`.
 * @returns {Promise<{ buffer: Buffer|null, models: string[], entityCount: number,
 *        warnings: string[], refusals: string[], index: object[],
 *        hashes: Object<string,string>, skipped: number }>}
 */
export async function emitRecordSyncPackage(siteRoot, opts = {}) {
  const { entities, index, warnings, refusals, recordsDirExists } = await buildRecordEntities(siteRoot, opts)
  if (entities.length === 0) {
    throw new Error(
      'uwx/records: no records to export — ' +
        (recordsDirExists
          ? 'the records directory holds none whose data schema resolves.'
          : 'the site has no records directory. Every file in `records/<schema>/` is a record.')
    )
  }

  const { sendEntities, sendIndex, hashes, skipped } = filterChanged(entities, index, {
    priorHashes: opts.priorHashes,
    sendAll: opts.sendAll,
  })

  const sentModels = [...new Set(sendEntities.map((e) => e.model))]
  if (sendEntities.length === 0) {
    return { buffer: null, models: sentModels, entityCount: 0, warnings, refusals, index: [], hashes, skipped }
  }

  const buffer = emitEntitySyncPackage({
    entities: sendEntities,
    // names-only: the importer resolves each Model by name (no uuids).
    modelsRequired: sentModels.map((name) => ({ name_at_export: name })),
    exporter: opts.exporter,
    exportedAt: opts.exportedAt,
  })

  return { buffer, models: sentModels, entityCount: sendEntities.length, warnings, refusals, index: sendIndex, hashes, skipped }
}

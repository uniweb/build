/**
 * ⭐ WHAT STANDS FOR AN ENTITY WHERE NOTHING DRAWS IT, BY ITS TYPE — its title, a line about it and a
 * picture, from a function for each data schema that says which of its fields those are (`preview`), made
 * by the foundation's build [Diego, 2026-12-26: the function; 2026-12-27: the whole preview].
 *
 * A page about one entity shows them in the browser's tab, in the preview of a link and to a search
 * engine, and so do a search result and a line of `llms.txt`. Nothing that runs there holds the schema: a
 * page has its types by name alone. The foundation's build reads every schema of its own and every one its
 * section types declare, so it writes what each says into the entry, `default.previews`, and core calls it
 * (`previewFor`, `@uniweb/core/data-keys`) without knowing how a title is made.
 *
 * **Only a schema that declares `preview` has a function,** and a part it leaves out goes by core's own rule
 * on the names such a field usually has (`applyRecordHead`, `@uniweb/core/route-match`). So a foundation
 * whose types all go by those carries nothing for this.
 *
 * ⛔ In uniweb 1.44.18 to 1.44.20 only the title was said, as a key of its own (`title:`, `default.titles`).
 *
 * @module
 */

import { briefPath, briefSection } from '@uniweb/schemas/conform'
import { dataRefOf } from '@uniweb/core/data-keys'
import { collectSchemaRefs, ownSchemaRefs, resolveSchemaRef, loadSchemaAliases } from '../resolve-data-schema.js'
import { isBackendModel } from '../backend-models.js'

/**
 * The function that previews an entity. Its `title` is the text of the title's fields, in order, joined by
 * a space: an empty one is skipped, so someone with a single name is called by it. Each other part is the
 * first of its fields that holds one: a line of text, a picture's address.
 *
 * ⭐ Each field is read at the entity's top, where a card has it, else in the section the path `brief`
 * leads to, where an entity served whole does. A section is never text, so one named as a field is
 * passed over. ⛔ In uniweb 1.44.18 the section was asked for first, and a card with a text field of the
 * section's own name, such as a law case's `brief`, was read as that text and had no title.
 *
 * A picture is held as its address, or as a file's details, `{ url, mime, size }`.
 *
 * ⚠️ Written into a foundation's entry as text (`previewsSource`), so it uses nothing from outside itself.
 */
export function previewOf(brief, parts) {
  const text = (value) => (typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '')
  const picture = (value) => text(value?.url ?? value?.src ?? value)
  return (entity) => {
    const section = brief.reduce((held, name) => held?.[name], entity)
    const read = (part, as) => (parts[part] || []).map((field) => as(entity[field]) || as(section?.[field])).filter(Boolean)
    return {
      title: read('title', text).join(' '),
      description: read('description', text)[0],
      image: read('image', picture)[0],
      thumbnail: read('thumbnail', picture)[0],
    }
  }
}

/** What `previewOf` takes for a normalized schema, or null for one that declares no preview. */
function previewArgs(schema) {
  return schema?.preview ? [briefPath(schema), schema.preview] : null
}

/**
 * The function that previews an entity of a normalized schema, or null when the schema declares none.
 * For the build's own use, where it holds the schema: a static site's search index and `llms.txt`.
 */
export function schemaPreview(schema) {
  const args = previewArgs(schema)
  return args && previewOf(...args)
}

/**
 * What was read of the types other packages define, by foundation and ref. Finding which package
 * defines one looks through the workspace, 1.4 ms a type, and a dev server makes the entry again at
 * each edit of a `meta.js`: read each time, a foundation of 12 such types took 25 ms in place of 7
 * (measured 2026-12-26). Once is enough, since the dev server doesn't watch those packages. A type
 * `schemas.config.js` routes to a file is read each time, as the foundation's own are: it can be one of
 * the files the dev server watches, and finding it takes no looking.
 */
const readElsewhere = new Map()

async function previewArgsOf(ref, srcDir, aliases) {
  const own = ref.startsWith('@/') || Boolean(aliases?.[ref] || aliases?.[ref.slice(0, ref.indexOf('/'))])
  const key = `${srcDir}\n${ref}`
  if (!own && readElsewhere.has(key)) return readElsewhere.get(key)
  let args
  try {
    args = previewArgs(await resolveSchemaRef(ref, { srcDir, aliases }))
  } catch {
    return null
  }
  if (!own) readElsewhere.set(key, args)
  return args
}

const nameOf = (ref) => ref.slice(ref.indexOf('/'))

/**
 * What the entry holds for each type that declares a preview, by its ref: of the foundation's own types,
 * and of those its section types receive.
 *
 * ⭐ A type of its own counts whether or not a section names it: a data key with no type (`galas: {}`)
 * shows whatever its query reads. ⛔ In uniweb 1.44.18 only the declared ones did, so the page about such
 * an entity went by its handle (`$name`) while the site's search, which reads the schemas, had its title.
 *
 * ⭐ A type with no preview is held as `null` where another of the same name has one. A site's `@/event` is
 * matched with any scope's (`sameSchema`), so without it `@std/event` would be shown by `@/event`'s fields.
 *
 * Each ref is resolved by itself, never the types it refers to: a type that no section receives has no
 * page here. A ref that doesn't resolve is left out without a word, since `buildSchema` stops the build
 * on it and says why.
 *
 * @param {Object} components - discovered section types, by name
 * @param {Object|null} foundationData - the foundation's `main.js` `data:`
 * @param {string} srcDir - its source root
 * @returns {Promise<Object>} `{ [ref]: [brief, parts] | null }`, in the refs' order
 */
export async function declaredPreviews(components, foundationData, srcDir) {
  const refs = [...new Set([...collectSchemaRefs(components, foundationData), ...ownSchemaRefs(srcDir)])]
    .filter((ref) => !isBackendModel(ref))
    .sort()
  if (refs.length === 0) return {}
  const aliases = await loadSchemaAliases(srcDir).catch(() => null)
  const read = await Promise.all(refs.map(async (ref) => [ref, await previewArgsOf(ref, srcDir, aliases)]))
  const said = new Set(read.filter(([, args]) => args).map(([ref]) => nameOf(ref)))
  return Object.fromEntries(read.filter(([ref]) => said.has(nameOf(ref))))
}

/**
 * The entry's lines that define `_previews`, or none when no type declares one. Named with an underscore,
 * since a layout is imported beside them by its own name (`layouts/previews/`).
 *
 * @param {Object} previews - `declaredPreviews`
 * @returns {string[]}
 */
export function previewsSource(previews) {
  const entries = Object.entries(previews)
  if (entries.length === 0) return []
  const made = (args) => (args ? `_previewOf(${args.map((a) => JSON.stringify(a)).join(', ')})` : 'null')
  return [
    '// What stands for an entity of each type where nothing draws it, by the `preview` of its data schema.',
    `const _previewOf = ${previewOf.toString().replace(/^function previewOf/, 'function')}`,
    `const _previews = {${entries.map(([ref, args]) => ` ${JSON.stringify(ref)}: ${made(args)}`).join(',')} }`,
  ]
}

/**
 * The foundation's own types that a section receives ONE entity of (`single: true`) and nothing names: no
 * title in a `preview`, and no field called `title` or `name`. A page about one goes by what the site's
 * folder calls it, its label or its name (`recordTitle`), or by the page's own title. For the foundation's
 * build to say to its developer, who can edit these: another package's type is that package's to title. A
 * type marked `linkable: false`, such as a menu or a site's settings, is no entity that has a page.
 *
 * @param {Object} components - discovered section types, by name
 * @param {Object} schemas - the normalized schemas, by ref
 * @returns {Array<{ ref: string, types: string[] }>}
 */
export function untitledTypes(components, schemas) {
  const found = new Map()
  for (const [type, meta] of Object.entries(components || {})) {
    if (type.startsWith('_') || type === 'dataSchemas') continue // a schema.json's own keys
    for (const declaration of Object.values(meta?.data || {})) {
      const { ref, single } = dataRefOf(declaration)
      const schema = single && ref?.startsWith('@/') ? schemas[ref] : null
      if (!schema || schema.preview?.title || schema.linkable === false) continue
      const fields = briefSection(schema)?.fields
      if (!fields || Object.keys(fields).length === 0 || fields.title || fields.name) continue
      if (!found.has(ref)) found.set(ref, new Set())
      found.get(ref).add(type)
    }
  }
  return [...found].map(([ref, types]) => ({ ref, types: [...types] }))
}

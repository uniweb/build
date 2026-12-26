/**
 * ⭐ WHAT AN ENTITY IS CALLED, BY ITS TYPE — a function for each data schema that says which of its
 * fields make its title (`title: [first_name, family_name]`), made by the foundation's build [Diego,
 * 2026-12-26].
 *
 * A page that shows one entity is named by it, in the browser's tab and in the preview of a link, and
 * so are a search result and a line of `llms.txt`. Nothing that runs there holds the schema: a page has
 * its types by name alone. The foundation's build reads every schema its section types declare, so it
 * writes what each says into the entry, `default.titles`, and core calls it (`titleFor`,
 * `@uniweb/core/data-keys`) without knowing how a title is made.
 *
 * **Only a schema that declares `title` has a function.** One with a field called `title` or `name` is
 * named by core's own rule (`recordTitle`), which gives the same answer, so a foundation whose types
 * all have one carries nothing for this.
 *
 * @module
 */

import { briefSectionName } from '@uniweb/schemas/conform'
import { dataRefOf } from '@uniweb/core/data-keys'
import { collectSchemaRefs, resolveSchemaRef, loadSchemaAliases } from '../resolve-data-schema.js'
import { isBackendModel } from '../backend-models.js'

/**
 * The function that names an entity: the text of `fields`, in order, joined by a space. An empty one is
 * skipped, so someone with a single name is called by it, and so is one that holds no text. Its fields
 * are read from the section `brief` of an entity served whole, and from its top as a card.
 *
 * ⚠️ Written into a foundation's entry as text (`titlesSource`), so it uses nothing from outside itself.
 */
export function titleOf(brief, fields) {
  return (entity) =>
    fields
      .map((field) => (entity[brief] ?? entity)[field])
      .map((value) => (typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''))
      .filter(Boolean)
      .join(' ')
}

/** What `titleOf` takes for a normalized schema, or null for one that declares no title. */
function titleArgs(schema) {
  return schema?.title ? [briefSectionName(schema) ?? 'brief', schema.title] : null
}

/**
 * The function that names an entity of a normalized schema, or null when the schema declares no title.
 * For the build's own use, where it holds the schema: a static site's search index and `llms.txt`.
 */
export function schemaTitle(schema) {
  const args = titleArgs(schema)
  return args && titleOf(...args)
}

/**
 * What was read of the types other packages define, by foundation and ref. Finding which package
 * defines one looks through the workspace, 1.4 ms a type, and a dev server makes the entry again at
 * each edit of a `meta.js`: read each time, a foundation of 12 such types took 25 ms in place of 7
 * (measured 2026-12-26). Once is enough, since no edit a dev server watches changes one.
 */
const readElsewhere = new Map()

async function titleArgsOf(ref, srcDir, aliases) {
  const own = ref.startsWith('@/')
  const key = `${srcDir}\n${ref}`
  if (!own && readElsewhere.has(key)) return readElsewhere.get(key)
  let args
  try {
    args = titleArgs(await resolveSchemaRef(ref, { srcDir, aliases }))
  } catch {
    return null
  }
  if (!own) readElsewhere.set(key, args)
  return args
}

/**
 * What the entry holds for each type its section types receive that declares a title, by its ref.
 *
 * ⭐ Each declared ref is resolved by itself, never the types it refers to: a type that no section
 * receives has no page here. A ref that doesn't resolve is left out without a word, since
 * `buildSchema` stops the build on it and says why.
 *
 * @param {Object} components - discovered section types, by name
 * @param {Object|null} foundationData - the foundation's `main.js` `data:`
 * @param {string} srcDir - its source root
 * @returns {Promise<Object>} `{ [ref]: [brief, fields] }`, in the refs' order
 */
export async function declaredTitles(components, foundationData, srcDir) {
  const refs = [...collectSchemaRefs(components, foundationData)].filter((ref) => !isBackendModel(ref)).sort()
  if (refs.length === 0) return {}
  const aliases = await loadSchemaAliases(srcDir).catch(() => null)
  const read = await Promise.all(refs.map(async (ref) => [ref, await titleArgsOf(ref, srcDir, aliases)]))
  return Object.fromEntries(read.filter(([, args]) => args))
}

/**
 * The entry's lines that define `titles`, or none when no type declares one.
 *
 * @param {Object} titles - `declaredTitles`
 * @returns {string[]}
 */
export function titlesSource(titles) {
  const entries = Object.entries(titles)
  if (entries.length === 0) return []
  return [
    '// What an entity of each type is called, by the `title` of its data schema.',
    `const titleOf = ${titleOf.toString().replace(/^function titleOf/, 'function')}`,
    `const titles = {${entries.map(([ref, args]) => ` ${JSON.stringify(ref)}: titleOf(${args.map((a) => JSON.stringify(a)).join(', ')})`).join(',')} }`,
  ]
}

/**
 * The types a section receives ONE entity of (`single: true`) that nothing names: no `title`, and no
 * field called `title` or `name`. A page that shows one is called by its file's name, or by the page's
 * own title, the same for every entity. For the foundation's build to say to its developer.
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
      const schema = ref && single ? schemas[ref] : null
      if (!schema || schema.title) continue
      const fields = schema.fields ?? schema.sections?.[briefSectionName(schema)]?.fields
      if (!fields || Object.keys(fields).length === 0 || fields.title || fields.name) continue
      if (!found.has(ref)) found.set(ref, new Set())
      found.get(ref).add(type)
    }
  }
  return [...found].map(([ref, types]) => ({ ref, types: [...types] }))
}

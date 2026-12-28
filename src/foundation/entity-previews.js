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
 * ⭐ An entity with no line of its own is described by the first words of its body, whether or not its type
 * declares a `preview` [Diego, 2026-12-27]. A synced site derives no excerpt, so until then the page about
 * an article with none was described by the site's own words.
 *
 * **Only a type that declares `preview`, or that has a longer text, has a function.** A title or a picture it
 * says nothing of goes by core's own rule on the names such a field usually has (`applyRecordHead`,
 * `@uniweb/core/route-match`); its line is the function's alone, which reads those names too. So a
 * foundation whose types all go by them carries nothing for this.
 *
 * ⛔ In uniweb 1.44.18 to 1.44.20 only the title was said, as a key of its own (`title:`, `default.titles`).
 *
 * @module
 */

import { briefPath, briefSection, contentBodyField } from '@uniweb/schemas/conform'
import { dataRefOf } from '@uniweb/core/data-keys'
import { collectSchemaRefs, ownSchemaRefs, resolveSchemaRef, loadSchemaAliases } from '../resolve-data-schema.js'
import { isBackendModel } from '../backend-models.js'
import { isContentBodyField } from '../uwx/data-schema.js'

/**
 * THE FIRST WORDS OF A LONGER TEXT, as one line of plain text of at most 160 characters, cut at a word: what
 * describes an entity when nobody wrote a short line for it.
 *
 * Its paragraphs alone, in order. A heading, a list, a quote, a table, a block of code, a rule or a comment
 * is passed over, and so is a picture, or an inset, inside a paragraph: run together, a list's items read as
 * one broken sentence. A text with no paragraph has no opening.
 *
 * The text is a rich-text document, or Markdown source, as its field keeps it. The document is read as it
 * is. Markdown is read by patterns, since a page has no parser for it. The first takes out the blocks that
 * are no paragraph, each to its blank line. As in the reader, a `#` opens a heading only before a space, and
 * a number opens a list after a blank line, or if it is 1: a sentence may end in a year that a wrapped line
 * begins with. Then, until nothing changes, pictures go and links and spans leave their words, before the
 * marks of emphasis in pairs, which a link may stand between. Last, a backslash goes from before what it
 * escapes, and so do the ticks of code.
 *
 * ⭐ Held to the real reader (`@uniweb/content-reader`): the two gave the same line for each of the 2,742
 * longer texts in the records of our sites, and for 98% of 44,000 taken from every Markdown file we had,
 * technical docs among them (measured 2026-12-27; `tests/entity-previews.test.js` holds the cases). What it
 * doesn't read is what a bio or a description seldom holds: a reference's address, an entity, strikethrough.
 *
 * ⛔ No look-behind in a pattern: Safari before 16.4 refuses the whole file that holds one, and this is in
 * the foundation's entry. ⛔ And only the first 10,000 characters are read, enough to find 160: a pattern can
 * take the square of a hostile text's length, in every page a host renders with it. One that looked for a
 * blank line and what follows it took a minute on 300 KB of them.
 *
 * ⚠️ Written into a foundation's entry as text (`previewsSource`), so it uses nothing from outside itself.
 *
 * @param {string|Object|null|undefined} value - Markdown source, or a ProseMirror document
 * @returns {string} `''` for anything else
 */
export function openingOf(value) {
  let said
  if (typeof value === 'string') {
    said = `\n\n${value.slice(0, 1e4)}`
      .replace(/\n\s*\n/g, '\n\n')
      .replace(/<!--[^]*?-->|<br ?\/?>|\n\n *\d+[.)][ \t].*(?:\r?\n.+)*|^ *(?:```[^]*?^ *```.*|#{1,6}(?:[ \t>].*)?$|[-*_]{3,} *$|(?:(?:[-*+]|1[.)])[ \t]|[>|]).*(?:\r?\n.+)*)/gm, '\n')
    const linked = (all, image, text) => (image ? '' : (text ?? all))
    const marked = (all, stars, strong, lines, slanted) => strong ?? slanted ?? all
    let was
    do {
      was = said
      said = was
        .replace(/\\.|(!?)\[([^[\]]*)\](?:\((?:[^()]|\([^)]*\))*\)|\{[^}]*\})+/g, linked)
        .replace(/\\.|(\*{1,3})([^\s*](?:[^*]*[^\s*])?)\1|\b(_{1,3})([^\s_](?:[^_]*[^\s_])?)\3\b/g, marked)
    } while (said !== was)
    said = said.replace(/\\([\W_])|`+/g, '$1')
  } else {
    const nodes = [].concat(value?.content || []).flatMap((block) => (block?.type === 'paragraph' ? [...(block.content || []), {}] : []))
    said = nodes.map((node) => node?.text ?? node?.attrs?.latex ?? ' ').join('')
  }
  return said.replace(/\s+/g, ' ').trim().replace(/^(?=.{161})(.{110,159}(?= )|.{159}).*/u, '$1…')
}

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
 * A longer text is named by its path, a list (`['bio']`, or `['body', 'content']` in a section of its own,
 * which only an entity held whole has), and gives its first words (`opening`: `openingOf`).
 *
 * A picture is held as its address, or as a file's details, `{ url, mime, size }`.
 *
 * ⚠️ Written into a foundation's entry as text (`previewsSource`), so it uses nothing from outside itself.
 */
export function previewOf(brief, parts, opening) {
  const text = (value) => (typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '')
  const picture = (value) => text(value?.url ?? value?.src ?? value)
  const at = (path, from) => path.reduce((held, name) => held?.[name], from)
  return (entity) => {
    const section = at(brief, entity)
    const read = (part, as) =>
      (parts[part] || [])
        .map((field) => {
          const [path, to] = typeof field === 'string' ? [[field], as] : [field, opening]
          return to(at(path, entity)) || to(at(path, section))
        })
        .filter(Boolean)
    return {
      title: read('title', text).join(' '),
      description: read('description', text)[0],
      image: read('image', picture)[0],
      thumbnail: read('thumbnail', picture)[0],
    }
  }
}

/**
 * What describes an entity of a normalized schema, in order: the fields its `preview` names, else the usual
 * ones it has (`description`, `summary`, `excerpt`, as core's `recordDescription` takes them), one written as
 * a line before a longer text; then its body, the field a record's Markdown body fills (`contentBodyField`).
 * A line is its field's name, and a longer text its path, from the brief or from the entity.
 *
 * ⭐ `excerpt` comes last where the body is in a section of its own, whether or not the type has that field.
 * A static build puts the start of a Markdown body on the card under that name, and in the browser of a site
 * whose pages have no HTML made ahead, the card is all there is. A host's card never has one.
 */
function describedBy(schema) {
  const fields = briefSection(schema)?.fields ?? {}
  const long = (name) => isContentBodyField(fields[name])
  const usual = ['description', 'summary', 'excerpt'].filter((name) => fields[name])
  const named = schema.preview?.description ?? [...usual.filter((name) => !long(name)), ...usual.filter(long)]
  const body = contentBodyField(schema)
  const texts = named.map((name) => (long(name) ? [name] : name))
  if (body?.section) texts.push([body.section, body.key], ...(named.includes('excerpt') ? [] : ['excerpt']))
  else if (body && !named.includes(body.key)) texts.push([body.key])
  return texts
}

/**
 * What `previewOf` takes for a normalized schema, or null for one that needs no function: it declares no
 * preview and has no longer text, so core's own rule does. Nor has a type marked `linkable: false`, such as
 * a menu, which has no page.
 */
function previewArgs(schema) {
  if (!schema) return null
  const description = describedBy(schema)
  if (!schema.preview && (schema.linkable === false || !description.some(Array.isArray))) return null
  return [briefPath(schema), { ...schema.preview, ...(description.length > 0 && { description }) }]
}

/**
 * The function that previews an entity of a normalized schema, or null when it needs none.
 * For the build's own use, where it holds the schema: a static site's search index and `llms.txt`.
 */
export function schemaPreview(schema) {
  const args = previewArgs(schema)
  return args && previewOf(...args, openingOf)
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
 * What the entry holds for each type that has a preview (`previewArgs`), by its ref: of the foundation's own
 * types, and of those its section types receive.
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
 * The entry's lines that define `_previews`, or none when no type has one. Named with an underscore,
 * since a layout is imported beside them by its own name (`layouts/previews/`).
 *
 * @param {Object} previews - `declaredPreviews`
 * @returns {string[]}
 */
export function previewsSource(previews) {
  const entries = Object.entries(previews)
  if (entries.length === 0) return []
  const long = (args) => args?.[1].description?.some(Array.isArray)
  const made = (args) => (args ? `_previewOf(${[...args.map((a) => JSON.stringify(a)), ...(long(args) ? ['_openingOf'] : [])].join(', ')})` : 'null')
  const source = (fn) => `const _${fn.name} = ${fn.toString().replace(`function ${fn.name}`, 'function')}`
  return [
    '// What stands for an entity of each type where nothing draws it, as its data schema has it.',
    ...(entries.some(([, args]) => long(args)) ? [source(openingOf)] : []),
    source(previewOf),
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

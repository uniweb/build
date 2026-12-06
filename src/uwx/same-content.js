// Do two renderings of an author's content say the same thing? A pull that changes nothing must leave
// the author's file as they wrote it, and the writer's formatting is not theirs — so a pull compares
// meaning, not text, before it writes.
//
// A leaf, so the writers that compare this way — `project-writer.js` (sections, YAML config, record
// files), `locale-sync.js` (free-form translations) and `records-project.js` (list files) — share one
// rule without importing each other.

import { markdownToProseMirror } from '@uniweb/content-reader'

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** JSON with every object's keys sorted — equal for equal values, whatever the order. */
export const canonicalJson = (value) =>
  JSON.stringify(value, (_, v) =>
    isPlainObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v
  )

/**
 * Does this markdown parse to `doc`, the way a push parses it? `resolve` reads it on, as the push does
 * after parsing — a link written as a file, as the page link it sends (`site/file-links.js::fileLinksIn`).
 *
 * @param {string} markdown - an author's markdown body
 * @param {object} doc - a ProseMirror document
 * @param {{ resolve?: (doc: object) => object }} [opts]
 * @returns {boolean}
 */
export function sameMarkdownDocument(markdown, doc, { resolve = null } = {}) {
  try {
    const read = markdownToProseMirror(markdown)
    return canonicalJson(withoutDefaults(resolve ? resolve(read) : read)) === canonicalJson(withoutDefaults(doc))
  } catch {
    return false
  }
}

// A document without the attributes that only restate a default, on its nodes and its marks:
// - an attribute with no value. The vocabulary reads `null` as unset, and a writer may leave the key out
//   instead; the reader itself does both, writing a code block's `language: null` when it has none and
//   leaving out a `title` it wasn't given. ⛔ Until 2026-12-06 the two compared as different, so a block
//   stored in the other form made a pull rewrite the section's whole body in the writer's form.
// - an inset's `embedKind: 'visual'`, which the parser writes and the pull's re-inlining (retired
//   2026-09-28) left out — so a body holding an inset never compared as unchanged (measured 2026-09-26
//   on the `marketing` template's hero).
// It walks nodes and marks only, so a value inside an attribute, such as a data block's data, compares as
// it is: a `null` there is data.
export function withoutDefaults(doc) {
  if (!isPlainObject(doc)) return doc
  const out = { ...doc }
  if ('attrs' in doc) {
    const restated = (key, value) => value == null || (doc.type === 'inset_ref' && key === 'embedKind' && value === 'visual')
    const attrs = Object.entries(isPlainObject(doc.attrs) ? doc.attrs : {}).filter(([key, value]) => !restated(key, value))
    if (attrs.length) out.attrs = Object.fromEntries(attrs)
    else delete out.attrs
  }
  if (Array.isArray(doc.marks)) out.marks = doc.marks.map(withoutDefaults)
  if (Array.isArray(doc.content)) out.content = doc.content.map(withoutDefaults)
  return out
}

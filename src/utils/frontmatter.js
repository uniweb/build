/**
 * Splitting YAML frontmatter from a markdown body. **The one implementation.**
 *
 * ## Why this file exists
 *
 * There were three, and they disagreed about the only thing that matters — what
 * happens when the YAML does not parse. The success paths were character-for-
 * character identical:
 *
 *   `site/query-processor.js`  threw, named the file, said what was lost, and
 *                              gave the most common cause with its fix
 *   `uwx/entity-source.js`     `catch {}` — silent, and returned `body: raw`
 *   `i18n/freeform.js`         `catch {}` — silent
 *
 * ⛔ **The silent two were on the paths where it costs most.** `entity-source`
 * feeds the sync lane, so a typo'd colon pushed to a backend with the record's
 * frontmatter dropped *and* the broken block embedded in the body — because
 * `body: raw` returns the text including the `---` fence. And `project-writer`'s
 * `writeSectionFile` reads through it before writing back: with `frontmatter`
 * empty, the `key in frontmatter` guard that protects a developer's reserved
 * keys cannot fire, so a pull clobbers them and writes the broken block into the
 * content. A malformed file was being converted into a corrupted one.
 *
 * ## It always throws, and that is the whole design
 *
 * A caller that genuinely wants tolerance says so with a `try`, which is
 * explicit and local — `uwx/records-project.js`'s `readFileUuid` already does
 * exactly that, because "this file does not parse" and "this file is not the one
 * I am looking for" are the same answer to a best-effort probe. Every other
 * caller was tolerant by accident.
 *
 * ## A `---` at the top is frontmatter's only where it fences a mapping
 *
 * The same three dashes are a divider, and a file can open with one: a section whose first card
 * follows a divider, a translation that is a body alone. Frontmatter is keys and values, so a block
 * that reads as anything else (a paragraph, a list, a heading, which YAML takes for a comment) is
 * the file's content. ⛔ Until 2026-12-19 whatever the first two `---` held was taken for
 * frontmatter and left out of the body, with nothing said: three French pages of a site were
 * published without their first card. And a file that ended at its closing `---`, with no newline
 * after it, had no frontmatter at all: a section that is only its settings showed them as text.
 *
 * ## ⚠️ js-yaml, deliberately — do not "upgrade" this to `yaml`
 *
 * `@uniweb/build` carries both. The `yaml` package's Document API preserves
 * comments through a round trip and is used in exactly one place —
 * `site/deploy-config-writer.js` — because that file WRITES BACK to a config a
 * human maintains and must not eat their comments. It is slower and its API is
 * larger, so everything that only READS uses `js-yaml`. This is a read path.
 */

import yaml from 'js-yaml'
import { YAML_OPTIONS } from './yaml-schema.js'

// A fence is a line that holds `---` alone; the closing one may be the file's last, with no newline
// after it. `---{type=dots}` is a divider, and so is `----`.
const OPENING_FENCE = /^\s*---[ \t]*\n/
const CLOSING_FENCE = /^---[ \t]*(?:\n|$)/m

/**
 * A `---` with a blank line under it, as markdown is written with a divider first, and as
 * `@uniweb/content-writer` writes one. In a file that has no front matter to open (a free-form
 * translation, `i18n/freeform.js`) this alone says which a `---` is.
 */
export const OPENS_WITH_DIVIDER = /^\s*---[ \t]*\n[ \t]*\n/

/**
 * Split YAML frontmatter from a markdown body.
 *
 * A file with no frontmatter yields an empty mapping and the whole text as
 * body — that is not an error, it is a markdown file. One that opens with a divider has none.
 *
 * @param {string} raw - the file's full text
 * @param {string} [filepath] - where it came from. Optional only because a
 *   caller may genuinely not have one; pass it whenever you do, since the file
 *   name is the difference between a fixable error and a hunt.
 * @returns {{ frontmatter: object, body: string, yaml: string }} `yaml` is the block as
 *   written, for a caller that reads what the parse cannot say (`./yaml-comment-trap.js`)
 * @throws {Error} when a `---` block is present and does not parse as YAML
 */
export function parseFrontmatter(raw, filepath) {
  // A file saved on Windows has CRLF line endings, so its fence is `---\r\n`. With `---\n` as
  // the only fence it read as having no frontmatter at all: the opening `---` became a divider and
  // the block a heading, so every `type:` and `title:` in the file was lost, with no error.
  const text = (raw ?? '').replace(/\r\n/g, '\n')
  const cut = cutFrontmatter(text, filepath)
  return cut
    ? { frontmatter: cut.value ?? {}, body: cut.body, yaml: cut.yaml }
    : { frontmatter: {}, body: text, yaml: '' }
}

/**
 * A file cut at its frontmatter's fences, every byte kept: `open + yaml + close + body` is the
 * text, so a caller can edit the block in place. Null for a file with no frontmatter.
 *
 * @param {string} text - the file's text
 * @param {string} [filepath]
 * @returns {{ open: string, yaml: string, close: string, body: string, value: object|null }|null}
 * @throws {Error} as `parseFrontmatter`
 */
export function cutFrontmatter(text, filepath) {
  const open = OPENING_FENCE.exec(text)?.[0]
  if (!open) return null
  const rest = text.slice(open.length)
  const fence = CLOSING_FENCE.exec(rest)
  if (!fence) return null
  const yamlText = rest.slice(0, fence.index)

  try {
    const value = yaml.load(yamlText, YAML_OPTIONS) ?? null
    const isMapping = value !== null && typeof value === 'object' && !Array.isArray(value)
    // A block that holds no value is frontmatter left empty, or commented out. Under a blank line,
    // as a divider is written, what YAML takes for a comment is a heading.
    const isEmpty = value === null && !(OPENS_WITH_DIVIDER.test(text) && yamlText.trim() !== '')
    if (!isMapping && !isEmpty) return null
    return { open, yaml: yamlText, close: fence[0], body: rest.slice(fence.index + fence[0].length), value }
  } catch (err) {
    const where = filepath ? `${filepath}: ` : ''
    throw new Error(
      `${where}frontmatter is not valid YAML — ${err.message}\n` +
        `  The file opens with \`---\`, so it is declaring frontmatter. Since the block does not\n` +
        `  parse, EVERY field in it is lost — title, slug, date, image, category — and the record\n` +
        `  would build as an untitled entry at a slug derived from its filename.\n` +
        `  A common cause is an unquoted value containing a colon followed by a space:\n` +
        `    description: Building on a framework: everything hard is a website problem\n` +
        `  Quote the value and it parses:\n` +
        `    description: "Building on a framework: everything hard is a website problem"` +
        (OPENS_WITH_DIVIDER.test(text)
          ? `\n  If the \`---\` is a divider, put an empty block above it: two lines of \`---\`.`
          : ''),
      { cause: err },
    )
  }
}

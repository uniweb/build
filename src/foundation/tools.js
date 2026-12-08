/**
 * A foundation's agent tools — `src/tools/<name>.js`, one per file: a tool the foundation's code
 * offers an agent, declared so a backend's owner can choose which of them members' agent may use.
 *
 * ```js
 * // src/tools/draft_course.js
 * import schema from '../components/import/course.schema.json' with { type: 'json' }
 * export default {
 *   label: 'Draft a course',           // optional, for the owner
 *   description: 'Draft one or more whole courses …',
 *   input_schema: schema,
 * }
 * ```
 *
 * ⭐ THE FOLDER IS THE DECLARATION, as `mappings/` and `compute/` are: a file is a tool by being
 * there, its name is the file's, a name with a leading `_` is left out, and `.js .json .yml .yaml`
 * all count. The foundation's code imports the same file and sends it with its name, so what the
 * owner chooses from and what the code sends have one source.
 *
 * ⭐ UNLIKE `compute/`, THE CODE IS NOT REGISTERED. The tool runs in the browser, in the foundation;
 * a backend only checks its name against the owner's list. So the register wire carries the name,
 * `label` and `description`, never `input_schema` (`registry-package.js`, `agent.tools`).
 *
 * The build refuses what cannot be registered, so the author learns of it at the build:
 *
 *   - a file that is not a map, or two files with one name (`a.js` and `a.json`);
 *   - a name that is not 1–128 characters of `A–Z a–z 0–9 _ -` (the model provider's rule);
 *   - a `description` that is missing or not text, or a `label` that is not text;
 *   - an `input_schema` that is not a map.
 *
 *   - a `uses` that is not an ability's name, a word of `a–z 0–9 _ -`.
 *
 * ⭐ A TOOL MAY NAME AN ABILITY IT USES, never a key or a vendor. A tool the SDK provides, such as
 * `pictureTool`, carries `uses: 'pictures'`, and a foundation offers it with a file of its own:
 *
 * ```js
 * // src/tools/draw_picture.js
 * export { pictureTool as default } from '@uniweb/sdk/tools'
 * ```
 *
 * The register wire then names the tool in `agent.tools`, for the owner to choose, and the ability in
 * `agent.uses`, so the backend asks its owner for what the ability needs, such as a key. Both come
 * from the one file, so they can't disagree. Which abilities a backend offers is its own: the build
 * keeps no list, and a backend refuses a name it doesn't offer.
 *
 * An `input_schema` may be a function, which the SDK calls when a conversation starts, for a schema
 * made from what the engine offers. The build never calls it.
 *
 * Tools are editor-time only: they ride in `schema.json` as `_tools` and never reach a page.
 *
 * @module
 */

import { existsSync, readdirSync } from 'node:fs'
import { join, extname, basename } from 'node:path'
import { SCHEMA_EXTENSIONS } from '@uniweb/schemas/format'
import { loadMappingFile } from './mappings.js'

/** The folder, under a foundation's source root. */
export const TOOLS_DIR = 'tools'

/** An ability's name, as a tool's `uses` gives it. */
export const ABILITY = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** A tool's name, as the model provider takes it. */
export const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * The tool files a foundation defines, by name, sorted.
 *
 * @param {string} srcDir - the foundation's source root
 * @returns {{ name: string, file: string }[]}
 */
export function ownToolFiles(srcDir) {
  const dir = join(srcDir, TOOLS_DIR)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .sort()
    .filter((file) => SCHEMA_EXTENSIONS.includes(extname(file)) && !file.startsWith('_'))
    .map((file) => ({ name: basename(file, extname(file)), file: join(dir, file) }))
}

/**
 * Read and check every tool a foundation defines.
 *
 * @param {string} srcDir - the foundation's source root
 * @returns {Promise<Object<string, object>>} `{ <name>: declaration }` as written
 * @throws {Error} naming every tool that cannot be registered, and why
 */
export async function buildToolMap(srcDir) {
  const files = ownToolFiles(srcDir)
  if (!files.length) return {}
  const map = {}
  const found = []
  const seen = new Map()
  for (const { name, file } of files) {
    const at = `src/${TOOLS_DIR}/${basename(file)}`
    if (seen.has(name)) {
      found.push(`${at}: \`${seen.get(name)}\` already declares the tool \`${name}\`; a tool is one file.`)
      continue
    }
    seen.set(name, basename(file))
    let decl
    try {
      decl = await loadMappingFile(file)
    } catch (err) {
      found.push(`${at}: ${String(err?.message || err).split('\n')[0]}`)
      continue
    }
    const problems = toolProblems(name, decl)
    if (problems.length) found.push(...problems.map((p) => `${at}: ${p}`))
    else map[name] = decl
  }
  if (found.length) {
    throw new Error(
      found.length === 1
        ? `[uniweb] ${found[0]}`
        : `[uniweb] agent tools that cannot be registered:\n${found.map((f) => `  - ${f}`).join('\n')}`
    )
  }
  return map
}

/**
 * What stops one tool from registering — `[]` when nothing does.
 *
 * @param {string} name - the file's name, which is the tool's
 * @param {*} decl - the file, as read
 * @returns {string[]}
 */
export function toolProblems(name, decl) {
  const found = []
  if (!TOOL_NAME.test(name)) {
    found.push(`the file's name is the tool's, and \`${name}\` is not 1–128 characters of letters, digits, \`_\` and \`-\`.`)
  }
  if (!isMap(decl)) return [...found, 'a tool is a map — `description:`, `input_schema:` and an optional `label:`.']
  if (typeof decl.description !== 'string' || !decl.description.trim()) {
    found.push('`description` is missing: say what the tool does, for the model and the owner.')
  }
  if ('label' in decl && (typeof decl.label !== 'string' || !decl.label.trim())) found.push('`label` is text.')
  if ('input_schema' in decl && !isMap(decl.input_schema) && typeof decl.input_schema !== 'function') {
    found.push('`input_schema` is a JSON Schema object, or a function that makes one.')
  }
  if ('uses' in decl && (typeof decl.uses !== 'string' || !ABILITY.test(decl.uses))) {
    found.push("`uses` is the name of an ability the tool uses, such as `'pictures'`.")
  }
  if ('name' in decl && decl.name !== name) {
    found.push(`\`name\` is \`${decl.name}\`, but the file's name is the tool's: leave \`name\` out, or rename the file.`)
  }
  return found
}

/**
 * The register wire's `agent.tools`: each tool's name, `label` when given, and `description`,
 * sorted by name. `input_schema` stays in the code, which sends it at call time.
 *
 * @param {Object<string, object>} tools - `{ <name>: declaration }` (`schema._tools`)
 * @returns {{ name: string, label?: string, description: string }[]}
 */
export function toolsOnTheWire(tools) {
  return Object.keys(tools || {})
    .sort()
    .map((name) => {
      const { label, description } = tools[name]
      return { name, ...(label !== undefined && { label }), description }
    })
}

/**
 * The register wire's `agent.uses`: the abilities the foundation's tools use, each once, sorted.
 *
 * @param {Object<string, object>} tools - `{ <name>: declaration }` (`schema._tools`)
 * @returns {string[]}
 */
export function usesOnTheWire(tools) {
  return [...new Set(Object.values(tools || {}).map((tool) => tool?.uses).filter((uses) => typeof uses === 'string'))].sort()
}

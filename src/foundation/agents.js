/**
 * A foundation's agents — `src/agents/<name>.js`, one per file: a members' agent the foundation
 * offers, with the tools it may use, so a backend's owner admits, limits and instructs each apart
 * (an instructors' agent and a students' agent, say).
 *
 * ```js
 * // src/agents/tutor.js
 * export default {
 *   label: 'Study helper',            // optional, for the owner
 *   description: 'Helps a student …', // optional, for the owner
 *   tools: ['explain_lesson'],        // names of files in src/tools/
 * }
 * ```
 *
 * ⭐ THE FOLDER IS THE DECLARATION, as `tools/` is: a file is an agent by being there, its name is
 * the file's, a name with a leading `_` is left out, and `.js .json .yml .yaml` all count. A page names
 * the agent it talks to (`useAgent({ agent: 'tutor' })` in `@uniweb/sdk`).
 *
 * ⭐ NO FOLDER, ONE AGENT. A foundation with no `src/agents/` sends no `agent.agents`, and its backend
 * gives it one agent, `default`, offering every tool. A foundation that declares agents has those
 * alone: `default` is then only a name it may give one of them, the agent a page that names none
 * talks to.
 *
 * The build refuses what cannot be registered:
 *
 *   - a file that is not a map, or two files with one name;
 *   - a name that is not 1–128 characters of `A–Z a–z 0–9 _ -`;
 *   - a `label` or `description` that is not text;
 *   - `tools` that is not a list of names, or names a tool `src/tools/` doesn't declare.
 *
 * A tool no agent lists is no error, since no member can be offered it: the build warns.
 *
 * Agents are editor-time only: they ride in `schema.json` as `_agents` and never reach a page.
 *
 * @module
 */

import { existsSync, readdirSync } from 'node:fs'
import { join, extname, basename } from 'node:path'
import { SCHEMA_EXTENSIONS } from '@uniweb/schemas/format'
import { loadMappingFile } from './mappings.js'
import { TOOL_NAME } from './tools.js'

/** The folder, under a foundation's source root. */
export const AGENTS_DIR = 'agents'

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isText = (v) => typeof v === 'string' && v.trim() !== ''

/**
 * The agent files a foundation defines, by name, sorted.
 *
 * @param {string} srcDir - the foundation's source root
 * @returns {{ name: string, file: string }[]}
 */
export function ownAgentFiles(srcDir) {
  const dir = join(srcDir, AGENTS_DIR)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .sort()
    .filter((file) => SCHEMA_EXTENSIONS.includes(extname(file)) && !file.startsWith('_'))
    .map((file) => ({ name: basename(file, extname(file)), file: join(dir, file) }))
}

/**
 * Read and check every agent a foundation defines, against the tools it declares.
 *
 * @param {string} srcDir - the foundation's source root
 * @param {Iterable<string>} tools - the names of the tools `src/tools/` declares
 * @returns {Promise<{ agents: Object<string, { label?: string, description?: string, tools: string[] }>, unlisted: string[] }>}
 *   each agent as the wire takes it, its tools sorted, and the tools no agent lists (none where it
 *   declares no agent)
 * @throws {Error} naming every agent that cannot be registered, and why
 */
export async function buildAgentMap(srcDir, tools = []) {
  const files = ownAgentFiles(srcDir)
  if (!files.length) return { agents: {}, unlisted: [] }
  const known = new Set(tools)
  const agents = {}
  const found = []
  const seen = new Map()
  for (const { name, file } of files) {
    const at = `src/${AGENTS_DIR}/${basename(file)}`
    if (seen.has(name)) {
      found.push(`${at}: \`${seen.get(name)}\` already declares the agent \`${name}\`; an agent is one file.`)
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
    const problems = agentProblems(name, decl, known)
    if (problems.length) found.push(...problems.map((p) => `${at}: ${p}`))
    else {
      const { label, description } = decl
      agents[name] = { ...(label !== undefined && { label }), ...(description !== undefined && { description }), tools: [...new Set(decl.tools)].sort() }
    }
  }
  if (found.length) {
    throw new Error(
      found.length === 1
        ? `[uniweb] ${found[0]}`
        : `[uniweb] agents that cannot be registered:\n${found.map((f) => `  - ${f}`).join('\n')}`
    )
  }
  const listed = new Set(Object.values(agents).flatMap((agent) => agent.tools))
  return { agents, unlisted: [...known].filter((tool) => !listed.has(tool)).sort() }
}

/**
 * What stops one agent from registering — `[]` when nothing does.
 *
 * @param {string} name - the file's name, which is the agent's
 * @param {*} decl - the file, as read
 * @param {Set<string>} known - the tools the foundation declares
 * @returns {string[]}
 */
export function agentProblems(name, decl, known) {
  const found = []
  if (!TOOL_NAME.test(name)) {
    found.push(`the file's name is the agent's, and \`${name}\` is not 1–128 characters of letters, digits, \`_\` and \`-\`.`)
  }
  if (!isMap(decl)) return [...found, 'an agent is a map — `tools:`, and an optional `label:` and `description:`.']
  if ('label' in decl && !isText(decl.label)) found.push('`label` is text.')
  if ('description' in decl && !isText(decl.description)) found.push('`description` is text.')
  if ('name' in decl && decl.name !== name) {
    found.push(`\`name\` is \`${decl.name}\`, but the file's name is the agent's: leave \`name\` out, or rename the file.`)
  }
  if (!Array.isArray(decl.tools) || decl.tools.some((tool) => typeof tool !== 'string')) {
    found.push('`tools` is a list of the names of tools in `src/tools/` this agent may use.')
  } else {
    const unknown = decl.tools.filter((tool) => !known.has(tool))
    if (unknown.length) {
      found.push(`\`tools\` names ${unknown.map((t) => `\`${t}\``).join(', ')}, which \`src/tools/\` doesn't declare.`)
    }
  }
  return found
}

/**
 * The register wire's `agent.agents`: each agent's name, `label` and `description` when given, and
 * its tools, sorted by name.
 *
 * @param {Object<string, object>} agents - `{ <name>: agent }` (`schema._agents`)
 * @returns {{ name: string, label?: string, description?: string, tools: string[] }[]}
 */
export function agentsOnTheWire(agents) {
  return Object.keys(agents || {})
    .sort()
    .map((name) => {
      const { label, description, tools } = agents[name]
      return { name, ...(label !== undefined && { label }), ...(description !== undefined && { description }), tools: [...tools].sort() }
    })
}

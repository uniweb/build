/**
 * A foundation's `src/agents/` (`src/foundation/agents.js`): the folder is the declaration, the
 * file's name is the agent's, each names the tools it may use from `src/tools/`, and register sends
 * them as `agent.agents`. No folder, no `agents`: the backend gives the foundation one agent.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentsOnTheWire, buildAgentMap, ownAgentFiles } from '../src/foundation/agents.js'
import { buildRegistryPackage } from '../src/uwx/registry-package.js'

let SRC
beforeEach(() => {
  SRC = mkdtempSync(join(tmpdir(), 'uw-agents-'))
  mkdirSync(join(SRC, 'agents'))
})
afterEach(() => rmSync(SRC, { recursive: true, force: true }))
const w = (file, body) => writeFileSync(join(SRC, 'agents', file), body)
const TOOLS = ['draft_course', 'draw_picture', 'explain_lesson']

describe('src/agents/', () => {
  it('one agent per file, named by the file, its tools sorted; `_` files and other extensions left out', async () => {
    w('tutor.js', "export default { label: 'Study helper', description: 'Helps a student.', tools: ['explain_lesson'] }\n")
    w('instructor.yml', 'tools: [draw_picture, draft_course]\n')
    w('_wip.json', JSON.stringify({ tools: [] }))
    w('notes.md', 'x')
    expect(ownAgentFiles(SRC).map((f) => f.name)).toEqual(['instructor', 'tutor'])
    expect(await buildAgentMap(SRC, TOOLS)).toEqual({
      agents: {
        instructor: { tools: ['draft_course', 'draw_picture'] },
        tutor: { label: 'Study helper', description: 'Helps a student.', tools: ['explain_lesson'] },
      },
      unlisted: [],
    })
  })

  it('names the tools no agent lists, for the build to warn of', async () => {
    w('tutor.json', JSON.stringify({ tools: ['explain_lesson'] }))
    expect((await buildAgentMap(SRC, TOOLS)).unlisted).toEqual(['draft_course', 'draw_picture'])
  })

  it('an agent may use no tool', async () => {
    w('helper.json', JSON.stringify({ tools: [] }))
    expect((await buildAgentMap(SRC, [])).agents).toEqual({ helper: { tools: [] } })
  })

  it('no folder, no agents', async () => {
    rmSync(join(SRC, 'agents'), { recursive: true })
    expect(await buildAgentMap(SRC, TOOLS)).toEqual({ agents: {}, unlisted: [] })
  })

  it('refuses a bad name, labels that are not text, tools that are not names or not declared, a disagreeing name and a list', async () => {
    w('has space.json', JSON.stringify({ tools: [] }))
    w('a.json', JSON.stringify({ label: 3, tools: [] }))
    w('b.json', JSON.stringify({ description: '', tools: [] }))
    w('c.json', JSON.stringify({ tools: 'draft_course' }))
    w('d.json', JSON.stringify({ tools: ['draft_course', 'delete_course'] }))
    w('e.json', JSON.stringify({ name: 'other', tools: [] }))
    w('f.json', '[]')
    const err = await buildAgentMap(SRC, TOOLS).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    for (const at of ['has space.json', 'a.json: `label`', 'b.json: `description`', 'c.json: `tools`', 'd.json: `tools` names `delete_course`', 'e.json: `name`', 'f.json: an agent is a map']) {
      expect(err.message).toContain(at)
    }
  })

  it('refuses two files with one name', async () => {
    w('tutor.js', 'export default { tools: [] }\n')
    w('tutor.json', JSON.stringify({ tools: [] }))
    expect((await buildAgentMap(SRC, TOOLS).catch((e) => e)).message).toContain('already declares the agent `tutor`')
  })
})

describe('agent.agents on the register wire', () => {
  const schema = (extra) => ({ _self: { name: '@acme/courses', version: '1.0.0' }, ...extra })
  const foundation = (doc) => doc.entities.find((e) => e.model === '@uniweb/foundation-schema')

  it('carries each agent, sorted, beside the tools, and never in the schema blob', () => {
    const doc = buildRegistryPackage({
      schema: schema({
        _tools: { draft_course: { description: 'Drafts.' }, explain_lesson: { description: 'Explains.' } },
        _agents: { tutor: { label: 'Study helper', tools: ['explain_lesson'] }, instructor: { tools: ['draft_course'] } },
      }),
    })
    expect(foundation(doc).agent).toEqual({
      tools: [
        { name: 'draft_course', description: 'Drafts.' },
        { name: 'explain_lesson', description: 'Explains.' },
      ],
      agents: [
        { name: 'instructor', tools: ['draft_course'] },
        { name: 'tutor', label: 'Study helper', tools: ['explain_lesson'] },
      ],
    })
    expect(JSON.stringify(foundation(doc).schema)).not.toContain('_agents')
  })

  it('agents that only talk are sent with no tools', () => {
    const doc = buildRegistryPackage({ schema: schema({ _agents: { helper: { tools: [] } } }) })
    expect(foundation(doc).agent).toEqual({ agents: [{ name: 'helper', tools: [] }] })
  })

  it('a foundation that declares no agents sends no agents', () => {
    const doc = buildRegistryPackage({ schema: schema({ _tools: { t: { description: 'd' } } }) })
    expect(foundation(doc).agent).toEqual({ tools: [{ name: 't', description: 'd' }] })
    expect(agentsOnTheWire({})).toEqual([])
  })
})

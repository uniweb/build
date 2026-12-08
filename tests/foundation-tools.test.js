/**
 * A foundation's `src/tools/` (`src/foundation/tools.js`): the folder is the declaration, the file's
 * name is the tool's, and register carries each tool's name, label and description, never its code
 * or `input_schema` (`agent.tools` on the foundation-schema entity).
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildToolMap, ownToolFiles, toolsOnTheWire, usesOnTheWire } from '../src/foundation/tools.js'
import { buildRegistryPackage } from '../src/uwx/registry-package.js'

let SRC
beforeEach(() => {
  SRC = mkdtempSync(join(tmpdir(), 'uw-tools-'))
  mkdirSync(join(SRC, 'tools'))
})
afterEach(() => rmSync(SRC, { recursive: true, force: true }))
const w = (file, body) => writeFileSync(join(SRC, 'tools', file), body)

describe('src/tools/', () => {
  it('one tool per file, named by the file; `_` files and other extensions left out', async () => {
    w('draft_course.js', "export default { label: 'Draft a course', description: 'Drafts a course.', input_schema: { type: 'object' } }\n")
    w('add-quiz.json', JSON.stringify({ description: 'Adds a quiz.' }))
    w('_wip.yml', 'description: later\n')
    w('notes.md', 'x')
    expect(ownToolFiles(SRC).map((f) => f.name)).toEqual(['add-quiz', 'draft_course'])
    const map = await buildToolMap(SRC)
    expect(map.draft_course).toEqual({ label: 'Draft a course', description: 'Drafts a course.', input_schema: { type: 'object' } })
  })

  it('a .js tool may import its input_schema from a JSON file', async () => {
    writeFileSync(join(SRC, 'course.schema.json'), JSON.stringify({ type: 'object', required: ['courses'] }))
    w('draft_course.js', "import schema from '../course.schema.json' with { type: 'json' }\nexport default { description: 'd', input_schema: schema }\n")
    expect((await buildToolMap(SRC)).draft_course.input_schema).toEqual({ type: 'object', required: ['courses'] })
  })

  it('no folder, no tools', async () => {
    rmSync(join(SRC, 'tools'), { recursive: true })
    expect(await buildToolMap(SRC)).toEqual({})
  })

  it('refuses a bad name, a missing description, a label that is not text, a schema that is not a map, and a name that disagrees with the file', async () => {
    w('has space.json', JSON.stringify({ description: 'd' }))
    w('a.json', JSON.stringify({ label: 'A' }))
    w('b.json', JSON.stringify({ description: 'd', label: 3 }))
    w('c.json', JSON.stringify({ description: 'd', input_schema: 'object' }))
    w('d.json', JSON.stringify({ description: 'd', name: 'other' }))
    w('e.json', '[]')
    const err = await buildToolMap(SRC).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    for (const at of ['has space.json', 'a.json: `description`', 'b.json: `label`', 'c.json: `input_schema`', 'd.json: `name`', 'e.json: a tool is a map']) {
      expect(err.message).toContain(at)
    }
  })

  it('refuses two files with one name', async () => {
    w('a.js', "export default { description: 'd' }\n")
    w('a.json', JSON.stringify({ description: 'd' }))
    expect((await buildToolMap(SRC).catch((e) => e)).message).toContain('already declares the tool `a`')
  })

  it('a tool may name the ability it uses, and make its input_schema when called', async () => {
    w('draw_picture.js', "export default { description: 'Draws.', uses: 'pictures', input_schema: async () => ({ type: 'object' }), run: async () => 'drawn' }\n")
    const map = await buildToolMap(SRC)
    expect(map.draw_picture.uses).toBe('pictures')
    expect(typeof map.draw_picture.input_schema).toBe('function')
  })

  it('refuses a uses that is not an ability\'s name', async () => {
    w('a.json', JSON.stringify({ description: 'd', uses: ['pictures'] }))
    w('b.json', JSON.stringify({ description: 'd', uses: 'Pictures and more' }))
    const err = await buildToolMap(SRC).catch((e) => e)
    expect(err.message).toContain('a.json: `uses`')
    expect(err.message).toContain('b.json: `uses`')
  })

  it('a name the file states, when it agrees, is fine', async () => {
    w('draft_course.json', JSON.stringify({ name: 'draft_course', description: 'd' }))
    expect(Object.keys(await buildToolMap(SRC))).toEqual(['draft_course'])
  })
})

describe('agent.tools on the register wire', () => {
  const schema = (tools) => ({
    _self: { name: '@acme/courses', version: '1.0.0' },
    ...(tools && { _tools: tools }),
  })
  const foundation = (doc) => doc.entities.find((e) => e.model === '@uniweb/foundation-schema')

  it('carries name, label and description, sorted, never input_schema', () => {
    const doc = buildRegistryPackage({
      schema: schema({ zeta: { description: 'z' }, draft_course: { label: 'Draft a course', description: 'Drafts.' } }),
    })
    expect(foundation(doc).agent).toEqual({
      tools: [
        { name: 'draft_course', label: 'Draft a course', description: 'Drafts.' },
        { name: 'zeta', description: 'z' },
      ],
    })
    expect(JSON.stringify(foundation(doc).schema)).not.toContain('_tools')
  })

  it('carries the abilities the tools use as agent.uses, each once, sorted, and never a tool\'s uses', () => {
    const doc = buildRegistryPackage({
      schema: schema({
        draw_picture: { description: 'Draws.', uses: 'pictures' },
        sketch: { description: 'Sketches.', uses: 'pictures' },
        draft_course: { description: 'Drafts.' },
      }),
    })
    expect(foundation(doc).agent).toEqual({
      tools: [
        { name: 'draft_course', description: 'Drafts.' },
        { name: 'draw_picture', description: 'Draws.' },
        { name: 'sketch', description: 'Sketches.' },
      ],
      uses: ['pictures'],
    })
    expect(usesOnTheWire({ t: { description: 'd' } })).toEqual([])
  })

  it('toolsOnTheWire drops input_schema even if a schema.json held one', () => {
    expect(toolsOnTheWire({ t: { description: 'd', input_schema: { type: 'object' } } })).toEqual([{ name: 't', description: 'd' }])
  })

  it('a foundation that declares none sends no agent section', () => {
    expect(foundation(buildRegistryPackage({ schema: schema() }))).not.toHaveProperty('agent')
    expect(foundation(buildRegistryPackage({ schema: schema({}) }))).not.toHaveProperty('agent')
  })
})

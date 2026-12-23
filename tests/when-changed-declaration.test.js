/**
 * A section type's `whenChanged` — what else has to change once a section of it has. The build
 * refuses a malformed one, naming the component; the schema entry carries it for a tool that edits
 * sections, and a published page never does.
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverComponents } from '../src/schema.js'
import { extractRuntimeSchema } from '../src/runtime-schema.js'

async function discovered(meta) {
  const dir = mkdtempSync(join(tmpdir(), 'when-changed-'))
  try {
    mkdirSync(join(dir, 'sections', 'Levels'), { recursive: true })
    writeFileSync(join(dir, 'sections', 'Levels', 'index.jsx'), 'export default () => null\n')
    writeFileSync(join(dir, 'sections', 'Levels', 'meta.js'), `export default ${JSON.stringify(meta)}\n`)
    return await discoverComponents(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("a section type's whenChanged", () => {
  it('stops the build when it is too long or no text, naming the component', async () => {
    await expect(discovered({ whenChanged: 'x'.repeat(501) })).rejects.toThrow(/Levels \(meta\.js\): Invalid 'whenChanged': at most 500/)
    await expect(discovered({ whenChanged: true })).rejects.toThrow(/Levels \(meta\.js\): Invalid 'whenChanged'/)
  })

  it('reaches the schema entry, and never the schema a page carries', async () => {
    const whenChanged = { en: 'The store holds these prices too.', fr: 'La boutique contient aussi ces prix.' }
    expect((await discovered({ whenChanged })).Levels.whenChanged).toEqual(whenChanged)
    expect(extractRuntimeSchema({ title: 'Levels', whenChanged })).toBeNull()
  })
})

import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadComponentMeta } from '../src/schema.js'

/**
 * A type a library holds is offered by a foundation through a one-line `meta.js` that passes the
 * library's on (libraries.md § Section types). Read in one process, as a dev server reads it after
 * each edit, an edit to the library's file has to be read again: through the pass-on, Node's module
 * cache gave the first version until a restart.
 */
describe('a meta.js that passes a library type on', () => {
  const root = mkdtempSync(join(tmpdir(), 'meta-pass-on-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const lib = join(root, 'lib')
  const foundation = join(root, 'foundation')
  mkdirSync(join(lib, 'sections/Card'), { recursive: true })
  mkdirSync(join(foundation, 'sections/Card'), { recursive: true })
  mkdirSync(join(foundation, 'node_modules'))
  symlinkSync(lib, join(foundation, 'node_modules/lib'))
  writeFileSync(join(lib, 'package.json'), JSON.stringify({ name: 'lib', type: 'module', exports: { './sections/*': './sections/*' } }))
  writeFileSync(join(foundation, 'package.json'), JSON.stringify({ name: 'f', type: 'module' }))
  const metaOf = (size) => `export default { title: 'Card', params: { size: { type: 'select', options: ['s', 'l'], default: '${size}' } } }\n`
  writeFileSync(join(lib, 'sections/Card/meta.js'), metaOf('small'))
  writeFileSync(join(foundation, 'sections/Card/meta.js'), "// Card is the library's\nexport { default } from 'lib/sections/Card/meta.js'\n")

  it("is read as the library's file, and again after that file changes", async () => {
    const first = await loadComponentMeta(join(foundation, 'sections/Card'))
    expect(first.meta.params.size.default).toBe('small')
    writeFileSync(join(lib, 'sections/Card/meta.js'), metaOf('large'))
    const second = await loadComponentMeta(join(foundation, 'sections/Card'))
    expect(second.meta.params.size.default).toBe('large')
  })

  it('follows a relative pass-on too', async () => {
    mkdirSync(join(foundation, 'sections/Note'), { recursive: true })
    writeFileSync(join(lib, 'sections/Card/meta.js'), metaOf('medium'))
    writeFileSync(join(foundation, 'sections/Note/meta.js'), "export { default } from '../../node_modules/lib/sections/Card/meta.js';\n")
    expect((await loadComponentMeta(join(foundation, 'sections/Note'))).meta.params.size.default).toBe('medium')
  })
})

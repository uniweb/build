/**
 * How a dev server shows an edit to a foundation's own files (`dev/foundation-refresh.js`): in place
 * wherever it can, and by loading the page again where it can't. Each save of a section type's file
 * or of the stylesheet used to load the page again, which lost its scroll and whatever was open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateEntryPoint } from '../src/generate-entry.js'
import { compareWithFirst, entryRefresher, sectionRefreshPlugin } from '../src/dev/foundation-refresh.js'

let root
let entryPath
let sent
let refresh

const write = async (path, text) => {
  await mkdir(join(root, path, '..'), { recursive: true })
  await writeFile(join(root, path), text)
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'uniweb-refresh-')))
  entryPath = join(root, '_entry.generated.js')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await write('package.json', JSON.stringify({ name: 'src', type: 'module' }))
  await write('styles.css', '@import "tailwindcss";\n')
  await write('sections/Hero/index.jsx', 'export default function Hero() { return null }\n')
  await write('sections/Hero/meta.js', "export default { title: 'Hero', params: { align: { default: 'left' } } }\n")
  await generateEntryPoint(root, entryPath)
  sent = []
  refresh = entryRefresher({ srcDir: root, entryPath, label: '[test]', send: (message) => sent.push(message) })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('a change that may move the entry', () => {
  it('leaves the page alone when the entry is as it was: Vite shows the edit in place', async () => {
    await write('sections/Hero/index.jsx', 'export default function Hero() { return "edited" }\n')
    await refresh()
    await write('styles.css', '@import "tailwindcss";\n.lead { color: red }\n')
    await refresh()
    expect(sent).toEqual([])
  })

  it('loads the page again for what the entry holds: a section type added, a param’s default', async () => {
    await write('sections/Quote/index.jsx', 'export default function Quote() { return null }\n')
    await refresh()
    expect(sent).toEqual([{ type: 'full-reload' }])

    // Imported once per process by its address, so the change is a new file's.
    await write('sections/Quote/meta.js', "export default { params: { size: { default: 'large' } } }\n")
    await refresh()
    expect(sent).toHaveLength(2)
  })

  it('shows why the entry can’t be made, and loads the page again once it can, though it is as it was', async () => {
    await write('sections/Quote/index.jsx', 'export default function Quote() { return null }\n')
    await write('sections/Quote/meta.js', 'export default {{\n')
    await refresh()
    expect(sent).toEqual([{ type: 'error', err: { message: expect.any(String), stack: '' } }])

    await rm(join(root, 'sections/Quote'), { recursive: true })
    await refresh()
    expect(sent.slice(1)).toEqual([{ type: 'full-reload' }])
    await refresh()
    expect(sent).toHaveLength(2)
  })
})

describe('what a section type sets on its function', () => {
  const hero = (statics) => Object.assign(() => null, statics)
  const page = () => ({ data: {}, invalidate: vi.fn() })

  it('has the page load again when it changed, which a refresh does not show', () => {
    for (const [before, after] of [
      [{ className: 'pt-8' }, { className: 'pt-32' }],
      [{ className: 'pt-8' }, {}],
      [{}, { as: 'nav' }],
    ]) {
      const hot = page()
      compareWithFirst(hero(before), hot)
      compareWithFirst(hero(before), hot)
      expect(hot.invalidate).not.toHaveBeenCalled()
      compareWithFirst(hero(after), hot)
      expect(hot.invalidate).toHaveBeenCalledOnce()
    }
  })

  it('has nothing to say of a module with no section type', () => {
    const hot = page()
    compareWithFirst(undefined, hot)
    compareWithFirst(undefined, hot)
    expect(hot.invalidate).not.toHaveBeenCalled()
  })

  it('is asked by the modules of the sections folders, under a dev server only', async () => {
    await symlink(root, `${root}-linked`)
    const plugin = sectionRefreshPlugin(() => [join(`${root}-linked`, 'sections'), '/not/there/sections'])
    plugin.configResolved()
    await rm(`${root}-linked`)
    expect(plugin.apply).toBe('serve')

    const source = 'export default function Hero() { return <h1>Hi</h1> }'
    const asked = plugin.transform(source, join(root, 'sections/Hero/index.jsx?t=12'))
    expect(asked.code.startsWith(`${source}\n;`)).toBe(true)
    expect(asked.code).toContain('hot.invalidate(')
    expect(plugin.transform(source, join(root, 'sections/marketing/Quote/index.jsx'))).not.toBeNull()

    for (const other of ['sections/Hero/meta.js', 'sections/Hero/hero.css', 'components/Card.jsx']) {
      expect(plugin.transform(source, join(root, other))).toBeNull()
    }
    expect(plugin.transform(source, join(root, 'sections/Hero/index.jsx'), { ssr: true })).toBeNull()
  })
})

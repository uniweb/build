/**
 * A foundation's CSS has the classes of the code it bundles, and of no other part of the packages it
 * takes it from (`src/foundation/bundled-classes.js`).
 *
 * ⛔ Until 2026-12-24 Tailwind read all of kit and all of each library, whatever the foundation took: a
 * foundation with 7 of a library's 30 section types carried the CSS of the 30.
 *
 * Real builds. Each file writes a class of its own, so what the CSS holds says which files were read.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'
import { bundledClasses } from '../src/foundation/bundled-classes.js'
import { defineFoundationConfig } from '../src/foundation/config.js'
import { DEV_REBUILD_MARKER } from '../src/foundation/dev-rebuild.js'
import { classesKeptTo } from '../src/foundation/extension-classes.js'
import { generateEntryPoint } from '../src/generate-entry.js'

const HERE = resolve(fileURLToPath(import.meta.url), '..')
const CWD = process.cwd()
const roots = []

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production')
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  process.chdir(CWD)
  roots.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

// Tailwind's stylesheet, as the project's own install gives it.
const tailwind = dirname(createRequire(realpathSync(createRequire(import.meta.url).resolve('@tailwindcss/vite'))).resolve('tailwindcss/package.json'))

const box = (padding, rest = '') => `<div className="p-[${padding}px]">${rest}</div>`

/** A library `ui`, and `classic`, a foundation that takes a part of it. */
const FILES = {
  // As every project has it, so Tailwind doesn't read the entry the build writes.
  '.gitignore': 'node_modules\ndist\n_entry.generated.js\n',
  'ui/package.json': JSON.stringify({ name: 'ui', type: 'module', main: './index.js' }),
  'ui/styles.css': '@source "./**/*.{js,jsx}";\n',
  // The way in that names all of it, as kit's does.
  'ui/index.js': "export { default as Card } from './components/Card.jsx'\nexport { default as Chart } from './components/Chart.jsx'\nexport { default as Grid } from './components/Grid.jsx'\n",
  'ui/components/Card.jsx': `import { FRAME } from '../utils/frame.js'\nexport default function Card() { return <p className={FRAME}>${box(11)}</p> }\n`,
  'ui/components/Chart.jsx': `export default function Chart() { return ${box(12)} }\n`,
  'ui/components/Grid.jsx': `export default function Grid({ n }) { return <div className={['md:columns-2', 'md:columns-3'][n]}>${box(13)}</div> }\n`,
  // Short enough for the bundler to copy it into the code that uses it, and drop this file.
  'ui/utils/frame.js': "export const FRAME = 'z-7'\n",
  'ui/sections/Hero/index.jsx': `export default function Hero({ params }) { return <div className={params.room}>${box(21)}</div> }\n`,
  'ui/sections/Hero/meta.js': "import { rooms } from '../../utils/rooms.js'\nexport default { title: 'Hero', params: { room: { type: 'select', options: rooms, default: 'm-[22px]' } } }\n",
  'ui/utils/rooms.js': "export const rooms = ['m-[22px]', 'm-[23px]']\n",
  'ui/sections/Gallery/index.jsx': `export default function Gallery() { return ${box(31)} }\n`,
  'ui/sections/Gallery/meta.js': "export default { title: 'Gallery', params: { room: { options: ['m-[32px]'] } } }\n",
  'ui/backgrounds.js': "export const backgrounds = { dusk: { label: 'Dusk', className: 'm-[24px]' } }\n",

  'classic/package.json': JSON.stringify({ name: 'classic', type: 'module', main: './_entry.generated.js', dependencies: { ui: 'file:../ui' } }),
  'classic/main.js': "import { backgrounds } from 'ui/backgrounds.js'\nexport default { name: 'classic', backgrounds }\n",
  'classic/styles.css': '@import "tailwindcss" source("./");\n@import "ui/styles.css";\n',
  'classic/sections/Hero/index.jsx': "export { default } from 'ui/sections/Hero/index.jsx'\n",
  'classic/sections/Hero/meta.js': "export { default } from 'ui/sections/Hero/meta.js'\n",
  'classic/sections/Plans/index.jsx': `import { Card } from 'ui'\nexport default function Plans({ content }) { return <div className="m-[41px]"><Card /></div> }\n`,
  'classic/components/Unused.jsx': `export default () => ${box(42)}\n`
}

/** The workspace on disk, `ui` linked where a package manager links it, its files changed as asked. */
function workspace(changes = {}, at = tmpdir()) {
  const ws = realpathSync(mkdtempSync(join(at, '.tmp-uw-classes-')))
  roots.push(ws)
  for (const [path, text] of Object.entries({ ...FILES, ...changes })) {
    if (text === null) continue
    mkdirSync(dirname(join(ws, path)), { recursive: true })
    writeFileSync(join(ws, path), text)
  }
  mkdirSync(join(ws, 'classic/node_modules'), { recursive: true })
  symlinkSync(join(ws, 'ui'), join(ws, 'classic/node_modules/ui'), 'dir')
  symlinkSync(tailwind, join(ws, 'classic/node_modules/tailwindcss'), 'dir')
  return ws
}

/** The numbers a stylesheet's rules give: which files' classes it has. */
const read = (css) => [...new Set([...css.matchAll(/(?:(?:padding|margin):(\d+)px|(?:columns|z-index):(\d))(?=[;}])/g)].map((m) => Number(m[1] ?? m[2])))].sort((a, b) => a - b)

/** Build `classic` as its developer does; what its CSS has read. */
async function built(changes, options = {}, plugins = []) {
  const dir = join(workspace(changes), 'classic')
  process.chdir(dir)
  const config = await defineFoundationConfig(options)
  await build({ ...config, plugins: [...config.plugins, ...plugins], root: dir, configFile: false, logLevel: 'silent' })
  return read(readFileSync(join(dir, 'dist/assets/style.css'), 'utf8'))
}

describe("a foundation's CSS", () => {
  it('⭐ has the classes of what it takes from a library, and not those of the rest', async () => {
    const has = await built()
    // Its own folder, whole: 41, and 42 in a file nothing imports.
    // Of the library: a component taken through the file that names them all (11), with the constant
    // the bundler copies out of its file (7); a type passed on (21), each option its author has (22, 23),
    // and a background the foundation's main.js offers (24).
    expect(has).toEqual([7, 11, 21, 22, 23, 24, 41, 42])
  })

  it('CONTROL: the rest is in a stylesheet Tailwind reads all the library for', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dev = await built({}, {}, [{ name: DEV_REBUILD_MARKER }])
    expect(dev).toEqual([2, 3, 7, 11, 12, 13, 21, 22, 23, 24, 31, 32, 41, 42])
    expect(warn).not.toHaveBeenCalled()
  })

  it('⭐ keeps a class its code builds from parts, which a file left out spells in full', async () => {
    const plans = (name) => ({ 'classic/sections/Plans/index.jsx': `export default function Plans({ content }) { return <div className={${name}}>${box(41)}</div> }\n` })
    // The library's Grid, unused, writes both; its own padding (13) stays out.
    expect(await built(plans('`grid md:columns-${content.items.length}`'))).toEqual([2, 3, 21, 22, 23, 24, 41, 42])
    expect(await built(plans("'md:columns-' + content.items.length"))).toEqual([2, 3, 21, 22, 23, 24, 41, 42])
    // A whole name beside another is in full wherever it comes from.
    expect(await built(plans('`${content.look} grid`'))).toEqual([21, 22, 23, 24, 41, 42])
  })

  it('has what a stylesheet names by itself, or gives with `inline()`', async () => {
    const has = await built({
      'classic/styles.css': `${FILES['classic/styles.css']}@source "../ui/components/Chart.jsx";\n@source inline("m-[51px]");\n`
    })
    expect(has).toEqual([7, 11, 12, 21, 22, 23, 24, 41, 42, 51])
  })

  it('has a rule of the library’s own, written as a utility, only with the code that uses it', async () => {
    const styles = `${FILES['ui/styles.css']}@utility ui-frame { margin: 71px }\n@utility ui-chart { margin: 72px }\n.ui-every { margin: 73px }\n`
    const has = await built({ 'ui/styles.css': styles, 'ui/utils/frame.js': "export const FRAME = 'ui-frame'\n", 'ui/components/Chart.jsx': 'export default () => <b className="ui-chart" />\n' })
    expect(has).toEqual([11, 21, 22, 23, 24, 41, 42, 71, 73])
  })

  it('leaves out as much when it reads the library through `node_modules`, a link', async () => {
    const has = await built({ 'classic/styles.css': '@import "tailwindcss" source("./");\n@source "./node_modules/ui/**/*.{js,jsx}";\n' })
    expect(has).toEqual([7, 11, 21, 22, 23, 24, 41, 42])
  })

  it("has a worker's, a bundle of its own", async () => {
    const has = await built({
      'classic/sections/Plans/index.jsx': "import { draw } from 'ui/components/Drawn.js'\nexport default function Plans() { draw(); return null }\n",
      'ui/components/Drawn.js': "export const draw = () => new Worker(new URL('./draw.js', import.meta.url), { type: 'module' })\n",
      'ui/components/draw.js': "import { html } from './html.js'\npostMessage(html)\n",
      'ui/components/html.js': `export const html = '<b class="p-[61px]">drawn</b>'.repeat(9)\n`
    })
    expect(has).toEqual([21, 22, 23, 24, 42, 61])
  })
})

describe('when what it bundles can’t be told ahead', () => {
  it('has every class of the library, as it did, where its code needs a plugin of its own', async () => {
    const words = { name: 'acme-words', enforce: 'pre', resolveId: (id) => (id === 'acme:words' ? '\0acme' : null), load: (id) => (id === '\0acme' ? "export default 'words'" : null) }
    const has = await built({ 'classic/sections/Plans/index.jsx': "import words from 'acme:words'\nexport default () => words\n" }, { plugins: [words] })
    expect(has).toEqual([2, 3, 7, 11, 12, 13, 21, 22, 23, 24, 31, 32, 42])
  })

  it('⭐ says which file the bundle holds that Tailwind wasn’t to read, and the line that has it read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // A plugin that adds an import to the code: nothing in the source says so.
    const adds = { name: 'acme-adds', enforce: 'pre', transform: (code, id) => (id.endsWith('Plans/index.jsx') ? `import { Chart } from 'ui'\n${code}\nPlans.chart = Chart\n` : null) }
    const has = await built({}, { plugins: [adds] })
    expect(has).not.toContain(12)
    expect(warn.mock.calls.flat().join('\n')).toContain('  @source "../ui/components/Chart.jsx";')
  })
})

// A page with an extension has two stylesheets, the site's foundation's and then the extension's, and of two
// rules for one property the later wins.
describe('an extension', () => {
  const EXTENSION = { 'classic/main.js': "export default { name: '@acme/classic', extension: true }\n" }
  const nested = (opens) => `@import "tailwindcss/theme.css" layer(theme);\n@import "ui/styles.css";\n${opens}`
  const said = (warn) => warn.mock.calls.flat().filter((text) => /Tailwind classes apply to the whole page/.test(text))

  // ⛔ In 1.29.11 it left out what the site's foundation still used: a list in three columns had two.
  it('⛔ has every class of the library while its own apply to the whole page, and its build says they do', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await built(EXTENSION)).toEqual([2, 3, 7, 11, 12, 13, 21, 22, 23, 24, 31, 32, 41, 42])
    expect(said(warn)).toHaveLength(1)
    expect(said(warn)[0]).toContain('.ext-classic { @tailwind utilities; }')
    expect(said(warn)[0]).toContain('<div className="ext-classic">')
  })

  it('⭐ has those of what it takes, as any foundation, once it keeps them to its sections', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // As the warning writes it.
    const has = await built({ ...EXTENSION, 'classic/styles.css': nested('@layer utilities { .ext-classic { @tailwind utilities; } }\n') })
    expect(has).toEqual([7, 11, 21, 22, 23, 41, 42])
    expect(said(warn)).toEqual([])
  })

  it('CONTROL: a foundation that isn’t one is told nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await built()
    expect(said(warn)).toEqual([])
  })

  it.each([
    ['nested in a layer', '@layer utilities {\n  .ext-a {\n    @tailwind utilities;\n  }\n}', '.ext-a'],
    ['around a layer', '.ext-a { @layer utilities { @tailwind utilities source("./"); } }', '.ext-a'],
    ['after rules of its own, and a glob with braces', '@source "./**/*.{js,jsx}";\n.own { color: red }\n#a .b { @tailwind utilities }', '#a .b'],
    ['in a layer alone', '@layer utilities { @tailwind utilities; }', null],
    ['in a comment', '/* .ext-a { @tailwind utilities; } */\n@tailwind utilities;', null],
    ['imported', '@import "tailwindcss";', null],
    ['imported, and nested too', '@import "tailwindcss/utilities.css" layer(utilities);\n.ext-a { @tailwind utilities; }', null],
    ['none', '.own { color: red }', null]
  ])('reads what its classes are kept to: %s', (_, css, selector) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), '.tmp-uw-kept-')))
    roots.push(dir)
    writeFileSync(join(dir, 'styles.css'), css)
    expect(classesKeptTo(join(dir, 'styles.css'))).toBe(selector)
  })
})

describe('a site that bundles its foundation', () => {
  it('⭐ has the same classes of it, in a folder that isn’t the foundation’s', async () => {
    const ws = workspace({ 'site/main.js': "import foundation from '../classic/_entry.generated.js'\nglobalThis.shown = foundation\n" })
    const foundationDir = join(ws, 'classic')
    await generateEntryPoint(foundationDir, join(foundationDir, '_entry.generated.js'))
    const out = await build({
      root: join(ws, 'site'),
      configFile: false,
      logLevel: 'silent',
      plugins: [bundledClasses({ foundationDir }), tailwindcss()],
      resolve: { alias: { react: join(HERE, '../node_modules/react') } },
      build: { write: false, rolldownOptions: { input: join(ws, 'site/main.js') } }
    })
    const css = out.output.filter((file) => file.fileName.endsWith('.css')).map((file) => String(file.source)).join('')
    expect(read(css)).toEqual([7, 11, 21, 22, 23, 24, 41, 42])
  })
})

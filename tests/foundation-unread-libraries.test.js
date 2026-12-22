/**
 * A library a foundation bundles whose classes no `@source` reads — `unreadLibraries`, in
 * `src/foundation/stale-sources.js`.
 *
 * Measured 2026-11-09: a foundation whose sections render a library's component, with the
 * library's stylesheet left out of the foundation's. Both builds exited 0, and the classes only the
 * library used were in neither the foundation's own CSS, which a hosted site loads with it, nor the
 * site's.
 */

import { describe, test, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { unreadLibraries, unreadLibrariesWarning } from '../src/foundation/stale-sources.js'

const roots = []
afterEach(() => roots.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

const TAILWIND = '@import "tailwindcss" source("./");\n'
const CARD = 'export default () => <div className="ring-2 ring-primary-500 tracking-tight" />\n'
const LIB_CSS = '@source "./";\n'

function write(path, body) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

/**
 * A workspace with `classic`, a foundation depending on `shared` by `file:`, linked as pnpm links
 * it. `styles` is classic's stylesheet; `lib` the library's files.
 */
function workspace({ styles = TAILWIND, lib = { 'components/PlanCard.jsx': CARD, 'styles.css': LIB_CSS }, libJson = {} } = {}) {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'uw-unread-libs-')))
  roots.push(ws)
  const shared = join(ws, 'shared')
  write(join(shared, 'package.json'), JSON.stringify({ name: '@acme/shared', ...libJson }))
  for (const [rel, body] of Object.entries(lib)) write(join(shared, rel), body)
  const classic = join(ws, 'classic')
  write(join(classic, 'package.json'), JSON.stringify({ name: 'classic', dependencies: { '@acme/shared': 'file:../shared' } }))
  write(join(classic, 'styles.css'), styles)
  write(join(classic, 'sections/Plans/index.jsx'), "import PlanCard from '@acme/shared/components/PlanCard.jsx'\nexport default PlanCard\n")
  mkdirSync(join(classic, 'node_modules', '@acme'), { recursive: true })
  symlinkSync(shared, join(classic, 'node_modules', '@acme', 'shared'), 'dir')
  return { ws, shared, classic, stylesPath: join(classic, 'styles.css') }
}

describe('a library whose classes no @source reads', () => {
  test("⭐ the recipe's slip: its stylesheet not imported", () => {
    const { classic, stylesPath } = workspace()
    expect(unreadLibraries(stylesPath, classic)).toEqual([
      { name: '@acme/shared', files: 1, line: '@import "@acme/shared/styles.css";' }
    ])
  })

  test('CONTROL: its stylesheet imported, which reads it wherever it is installed', () => {
    const { classic, stylesPath } = workspace({ styles: `${TAILWIND}@import "@acme/shared/styles.css";\n` })
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test('CONTROL: a @source of its own that reaches the library, or a part of it', () => {
    for (const source of ['../shared', '../shared/components/**/*.jsx', '..']) {
      const { classic, stylesPath } = workspace({ styles: `${TAILWIND}@source "${source}";\n` })
      expect(unreadLibraries(stylesPath, classic)).toEqual([])
    }
  })

  test("CONTROL: a @source to a part of it through node_modules, which is a link to the library's folder", () => {
    const { classic, stylesPath } = workspace({ styles: `${TAILWIND}@source "./node_modules/@acme/shared/components/*.jsx";\n` })
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test('with no stylesheet of its own, the line is a @source to its folder', () => {
    const { classic, stylesPath } = workspace({ lib: { 'components/PlanCard.jsx': CARD } })
    expect(unreadLibraries(stylesPath, classic)).toEqual([{ name: '@acme/shared', files: 1, line: '@source "../shared";' }])
  })

  test('nor when its stylesheet reads none of it, or its exports leave the stylesheet out', () => {
    const silent = workspace({ lib: { 'components/PlanCard.jsx': CARD, 'styles.css': '.x { color: red; }\n' } })
    expect(unreadLibraries(silent.stylesPath, silent.classic)[0].line).toBe('@source "../shared";')
    const closed = workspace({ libJson: { exports: { '.': './index.js' } } })
    expect(unreadLibraries(closed.stylesPath, closed.classic)[0].line).toBe('@source "../shared";')
  })

  test('CONTROL: a library that writes no classes needs no @source', () => {
    const { classic, stylesPath } = workspace({ lib: { 'usePriceLabel.js': 'export const usePriceLabel = (p) => `$${p}`\n' } })
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test('⭐ nothing is said of one it imports nothing from: a library it depends on for its data types alone', () => {
    const { classic, stylesPath } = workspace()
    const plans = join(classic, 'sections/Plans/index.jsx')
    write(plans, "// PlanCard is in '@acme/shared', from which nothing is imported yet\nexport default () => null\n")
    write(join(classic, 'sections/Plans/meta.js'), "export default { title: 'Plans', data: { plan: '@acme/shared' } }\n")
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
    // CONTROL: each way of importing from it is one.
    for (const code of ["export { default } from '@acme/shared/components/PlanCard.jsx'", 'import { PlanCard } from "@acme/shared"', "import '@acme/shared/setup.js'", "const card = () => import('@acme/shared/components/PlanCard.jsx')"]) {
      write(plans, `${code}\n`)
      expect(unreadLibraries(stylesPath, classic), code).toHaveLength(1)
    }
    // A package whose name only begins with this one's is another package.
    write(plans, "import '@acme/shared-icons'\n")
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test('CONTROL: a foundation that does not use Tailwind', () => {
    const { classic, stylesPath } = workspace({ styles: '.card { color: red; }\n' })
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test('CONTROL: no stylesheet, nothing to say', () => {
    const { classic } = workspace()
    expect(unreadLibraries(join(classic, 'no-such.css'), classic)).toEqual([])
  })

  test('the warning names each library, the CSS its build loses, and the lines to add', () => {
    const { classic, stylesPath } = workspace()
    const unread = unreadLibraries(stylesPath, classic)
    const site = unreadLibrariesWarning(unread)
    expect(site).toContain('bundles @acme/shared')
    expect(site).toContain("missing from this site's CSS, and from the foundation's own")
    expect(site).toContain('\n  @import "@acme/shared/styles.css";')
    expect(unreadLibrariesWarning(unread, { build: 'foundation' })).toContain("missing from the foundation's CSS, which a hosted site loads with it")
  })
})

describe('a library installed from a release', () => {
  /**
   * A workspace whose foundation depends on `@acme/sections`, installed as pnpm does (a link in the
   * foundation's own `node_modules` to a store) or as npm does (a folder in the workspace's).
   */
  function installedIn({ pm = 'pnpm', styles = TAILWIND, files = { 'sections/Hero/index.jsx': CARD, 'styles.css': LIB_CSS }, json = {}, used = true } = {}) {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), 'uw-unread-installed-')))
    roots.push(ws)
    const classic = join(ws, 'classic')
    write(join(classic, 'package.json'), JSON.stringify({ name: 'classic', dependencies: { '@acme/sections': '^1.0.0' } }))
    write(join(classic, 'styles.css'), styles)
    if (used) write(join(classic, 'sections/Hero/index.jsx'), "export { default } from '@acme/sections/sections/Hero/index.jsx'\n")
    const dir = pm === 'npm' ? join(ws, 'node_modules/@acme/sections') : join(ws, 'node_modules/.pnpm/@acme+sections@1.0.0/node_modules/@acme/sections')
    write(join(dir, 'package.json'), JSON.stringify({ name: '@acme/sections', version: '1.0.0', ...json }))
    for (const [rel, body] of Object.entries(files)) write(join(dir, rel), body)
    if (pm === 'pnpm') {
      mkdirSync(join(classic, 'node_modules/@acme'), { recursive: true })
      symlinkSync(dir, join(classic, 'node_modules/@acme/sections'), 'dir')
    }
    return { ws, classic, dir, stylesPath: join(classic, 'styles.css') }
  }
  const LINE = '@import "@acme/sections/styles.css";'

  test.each(['pnpm', 'npm'])('⭐ its stylesheet not imported, installed by %s', (pm) => {
    const { classic, stylesPath } = installedIn({ pm })
    expect(unreadLibraries(stylesPath, classic)).toEqual([{ name: '@acme/sections', files: 1, line: LINE }])
  })

  test.each(['pnpm', 'npm'])('CONTROL: its stylesheet imported, installed by %s', (pm) => {
    const { classic, stylesPath } = installedIn({ pm, styles: `${TAILWIND}${LINE}\n` })
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test('CONTROL: imported by a stylesheet the foundation imports', () => {
    const { classic, stylesPath } = installedIn({ styles: `${TAILWIND}@import "./look.css";\n` })
    write(join(classic, 'look.css'), `${LINE}\n`)
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  // What Tailwind reads of a package in `node_modules`, measured 2026-12-22 (4.3.5): one a path
  // names, or whose scope it names, through a link too; never one below a folder it reads.
  test('CONTROL: a @source naming the package, a part of it, or its scope', () => {
    for (const [pm, at] of [['pnpm', './node_modules'], ['npm', '../node_modules']]) {
      for (const path of ['@acme/sections', '@acme/sections/sections/Hero', '@acme/sections/**/*.jsx', '@acme']) {
        const { classic, stylesPath } = installedIn({ pm, styles: `${TAILWIND}@source "${at}/${path}";\n` })
        expect(unreadLibraries(stylesPath, classic), `${pm}: ${path}`).toEqual([])
      }
    }
  })

  test('a @source on a folder above node_modules reads no package in it', () => {
    for (const pm of ['pnpm', 'npm']) {
      const { classic, stylesPath } = installedIn({ pm, styles: `${TAILWIND}@source "..";\n` })
      expect(unreadLibraries(stylesPath, classic).map(({ line }) => line)).toEqual([LINE])
    }
  })

  test("its code built into dist/, or its stylesheet in src/ and reading only that: its stylesheet says it writes classes", () => {
    const built = installedIn({ files: { 'dist/index.js': 'x', 'dist/styles.css': '@source "./";\n' }, json: { exports: { './styles.css': './dist/styles.css' } } })
    expect(unreadLibraries(built.stylesPath, built.classic).map(({ line }) => line)).toEqual([LINE])
    const src = installedIn({ files: { 'src/Hero.jsx': CARD, 'src/styles.css': LIB_CSS }, json: { exports: { './styles.css': { style: './src/styles.css' } } } })
    expect(unreadLibraries(src.stylesPath, src.classic).map(({ line }) => line)).toEqual([LINE])
  })

  // Met 2026-12-22 in a project made from npm, with a package installed for a data type.
  test.each(['pnpm', 'npm'])('⭐ nothing is said of one installed for its data types alone, by %s', (pm) => {
    const files = { 'sections/Hero/index.jsx': CARD, 'styles.css': LIB_CSS, 'schemas/plan.yml': 'name: plan\n' }
    const { classic, stylesPath } = installedIn({ pm, used: false, files })
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test('CONTROL: any other package is nobody we can speak for: no stylesheet, one that reads nothing, one not exported', () => {
    for (const other of [
      { files: { 'index.jsx': CARD } },
      { files: { 'index.jsx': CARD, 'styles.css': '.grid { display: grid; }\n' } },
      { files: { 'index.jsx': CARD, 'styles.css': LIB_CSS }, json: { exports: { '.': './index.jsx' } } }
    ]) {
      const { classic, stylesPath } = installedIn(other)
      expect(unreadLibraries(stylesPath, classic)).toEqual([])
    }
  })
})

/**
 * ⛔ Measured 2026-12-22 with pnpm: a library that depends on another, and the foundation on the first
 * alone. The line named for the second, `@import "ui/styles.css"` in the foundation's stylesheet,
 * stopped its build (`Can't resolve 'ui/styles.css'`): only a package that depends on a library
 * resolves its name. The same line in the first library's stylesheet works.
 */
describe('a library another library depends on', () => {
  function chain({ commerceCss = LIB_CSS, styles = `${TAILWIND}@import "commerce/styles.css";\n` } = {}) {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), 'uw-unread-chain-')))
    roots.push(ws)
    write(join(ws, 'libraries/ui/package.json'), JSON.stringify({ name: 'ui' }))
    write(join(ws, 'libraries/ui/Chip.jsx'), CARD)
    write(join(ws, 'libraries/ui/styles.css'), LIB_CSS)
    write(join(ws, 'libraries/commerce/package.json'), JSON.stringify({ name: 'commerce', dependencies: { ui: 'file:../ui' } }))
    write(join(ws, 'libraries/commerce/Price.jsx'), CARD)
    write(join(ws, 'libraries/commerce/Tag.jsx'), "export { default } from 'ui/Chip.jsx'\n")
    if (commerceCss) write(join(ws, 'libraries/commerce/styles.css'), commerceCss)
    const classic = join(ws, 'classic')
    write(join(classic, 'package.json'), JSON.stringify({ name: 'classic', dependencies: { commerce: 'file:../libraries/commerce' } }))
    write(join(classic, 'styles.css'), styles)
    write(join(classic, 'sections/Price/index.jsx'), "export { default } from 'commerce/Price.jsx'\n")
    return { ws, classic, stylesPath: join(classic, 'styles.css') }
  }

  test("⭐ the line goes in the stylesheet of the library that depends on it, and the warning says so", () => {
    const { classic, stylesPath } = chain()
    const unread = unreadLibraries(stylesPath, classic)
    expect(unread).toEqual([{ name: 'ui', files: 1, line: '@import "ui/styles.css";', to: 'commerce' }])
    const said = unreadLibrariesWarning(unread, { build: 'foundation' })
    expect(said).toMatch(/Add to commerce's styles\.css:\n {2}@import "ui\/styles\.css";$/)
    expect(said).not.toContain("Add to the foundation's")
  })

  test('CONTROL: and there, it reads it', () => {
    const { classic, stylesPath } = chain({ commerceCss: `@import "ui/styles.css";\n${LIB_CSS}` })
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test("with no stylesheet there to add it to, a path in the foundation's, which needs no name resolved", () => {
    const { classic, stylesPath } = chain({ commerceCss: null, styles: `${TAILWIND}@source "../libraries/commerce";\n` })
    expect(unreadLibraries(stylesPath, classic)).toEqual([{ name: 'ui', files: 1, line: '@source "../libraries/ui";' }])
  })

  test("nor when the foundation reads that library some other way: its stylesheet is no part of the foundation's", () => {
    const { classic, stylesPath } = chain({ styles: `${TAILWIND}@source "../libraries/commerce/*.jsx";\n` })
    expect(unreadLibraries(stylesPath, classic)).toEqual([{ name: 'ui', files: 1, line: '@source "../libraries/ui";' }])
  })

  test("nothing is said of one the library between them doesn't import, nor when the foundation imports neither", () => {
    const { ws, classic, stylesPath } = chain({ styles: TAILWIND })
    write(join(ws, 'libraries/commerce/Tag.jsx'), 'export default () => null\n')
    expect(unreadLibraries(stylesPath, classic).map(({ name }) => name)).toEqual(['commerce'])
    write(join(ws, 'libraries/commerce/Tag.jsx'), "export { default } from 'ui/Chip.jsx'\n")
    write(join(classic, 'sections/Price/index.jsx'), 'export default () => null\n')
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })

  test('both unread: a line for each stylesheet', () => {
    const { classic, stylesPath } = chain({ styles: TAILWIND })
    expect(unreadLibrariesWarning(unreadLibraries(stylesPath, classic))).toMatch(
      /Add to the foundation's styles\.css:\n {2}@import "commerce\/styles\.css";\nAdd to commerce's styles\.css:\n {2}@import "ui\/styles\.css";$/
    )
  })

  test('a package installed for the library, by the same rule', () => {
    const { ws, classic, stylesPath } = chain({ commerceCss: LIB_CSS })
    const commerce = join(ws, 'libraries/commerce')
    write(join(commerce, 'package.json'), JSON.stringify({ name: 'commerce', dependencies: { '@acme/sections': '^1.0.0' } }))
    write(join(commerce, 'node_modules/@acme/sections/package.json'), JSON.stringify({ name: '@acme/sections' }))
    write(join(commerce, 'node_modules/@acme/sections/Hero.jsx'), CARD)
    write(join(commerce, 'node_modules/@acme/sections/styles.css'), LIB_CSS)
    write(join(commerce, 'Tag.jsx'), "export { default } from '@acme/sections/Hero.jsx'\n")
    expect(unreadLibraries(stylesPath, classic)).toEqual([{ name: '@acme/sections', files: 1, line: '@import "@acme/sections/styles.css";', to: 'commerce' }])
  })
})

describe('Tailwind rooted above the foundation', () => {
  test('CONTROL: `source("..")` on its import reads a library beside the foundation', () => {
    const { classic, stylesPath } = workspace({ styles: '@import "tailwindcss" source("..");\n' })
    expect(unreadLibraries(stylesPath, classic)).toEqual([])
  })
})

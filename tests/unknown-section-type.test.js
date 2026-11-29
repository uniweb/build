/**
 * A section that names a type its foundation doesn't have is told so at build — and by a push, which
 * reads the files through the same collect — naming the file and the type. A note, never a failure:
 * the page renders, and shows its composing author a box where the section would be.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectSiteContent, processMarkdownFile } from '../src/site/content-collector.js'

let ROOT
const w = (rel, body) => {
  const p = join(ROOT, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
}

async function notes() {
  const saved = [console.log, console.warn]
  const warned = []
  console.log = () => {}
  console.warn = (message) => warned.push(String(message))
  try {
    await collectSiteContent(join(ROOT, 'site'), { strict: false })
  } finally {
    ;[console.log, console.warn] = saved
  }
  return warned.filter((m) => /names no section type/.test(m))
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'unknown-section-type-'))
  w('foundation/package.json', JSON.stringify({ name: 'foundation', type: 'module', main: './_entry.generated.js' }))
  w('foundation/main.js', 'export default {}\n')
  w('foundation/sections/Pricing/meta.js', "export default { title: 'Pricing' }\n")
  w('foundation/sections/Hero/meta.js', "export default { title: 'Hero' }\n")
  w('site/site.yml', 'name: t\nfoundation: foundation\n')
  w('site/theme.yml', '')
})
afterEach(() => rmSync(ROOT, { recursive: true, force: true }))

describe('the build says when a section names a type its foundation has not', () => {
  it('names the file and the type, and the type it most likely meant', async () => {
    w('site/pages/home/1-plans.md', '---\ntype: Pricingg\n---\n# Plans\n')
    expect(await notes()).toEqual([
      '[content-collector] pages/home/1-plans.md: `type: Pricingg` names no section type of the foundation: where this section would be, the page shows a box saying it was not found — did you mean Pricing?',
    ])
  })

  it('offers no type when none is close', async () => {
    w('site/pages/home/1-x.md', '---\ntype: Carousel\n---\n# X\n')
    expect(await notes()).toEqual([
      '[content-collector] pages/home/1-x.md: `type: Carousel` names no section type of the foundation: where this section would be, the page shows a box saying it was not found',
    ])
  })

  it("says, on a site with extensions, that one of them may offer it", async () => {
    w('site/site.yml', 'name: t\nfoundation: foundation\nextensions:\n  - https://example.test/effects/entry.js\n')
    w('site/pages/home/1-fx.md', '---\ntype: Sparkles\n---\n# Fx\n')
    expect(await notes()).toEqual([
      "[content-collector] pages/home/1-fx.md: `type: Sparkles` names no section type of the foundation, unless one of the site's extensions offers it: where this section would be, the page shows a box saying it was not found",
    ])
  })

  it("reads a workspace extension's types, and says nothing of them", async () => {
    w('effects/package.json', JSON.stringify({ name: 'effects', type: 'module', main: './_entry.generated.js' }))
    w('effects/main.js', 'export default { extension: true }\n')
    w('effects/sections/Sparkles/meta.js', "export default { title: 'Sparkles' }\n")
    w('site/site.yml', 'name: t\nfoundation: foundation\nextensions:\n  - /effects/entry.js\n')
    w('site/pages/home/1-fx.md', '---\ntype: Sparkles\n---\n# Fx\n')
    w('site/pages/home/2-x.md', '---\ntype: Glitter\n---\n# X\n')
    expect(await notes()).toEqual([
      '[content-collector] pages/home/2-x.md: `type: Glitter` names no section type of the foundation: where this section would be, the page shows a box saying it was not found',
    ])
  })

  it('says it once on a push, which reads each file again after its collect', async () => {
    w('site/pages/home/1-plans.md', '---\ntype: Pricingg\n---\n# Plans\n')
    const site = join(ROOT, 'site')
    const saved = [console.log, console.warn]
    const warned = []
    console.log = () => {}
    console.warn = (message) => warned.push(String(message))
    try {
      await collectSiteContent(site, { strict: false })
      // the push's read of a section file (uwx/site.js::readSectionFile)
      await processMarkdownFile(join(site, 'pages/home/1-plans.md'), 'home-1', site, '1-plans')
    } finally {
      ;[console.log, console.warn] = saved
    }
    expect(warned.filter((m) => /names no section type/.test(m))).toHaveLength(1)
  })

  it('CONTROL — a collect again says it again, as a dev rebuild does', async () => {
    w('site/pages/home/1-plans.md', '---\ntype: Pricingg\n---\n# Plans\n')
    expect(await notes()).toHaveLength(1)
    expect(await notes()).toHaveLength(1)
  })

  it('CONTROL — a type the foundation has, and a section with no type, say nothing', async () => {
    w('site/pages/home/1-hero.md', '---\ntype: Hero\n---\n# Hi\n')
    w('site/pages/home/2-plain.md', '# Plain\n')
    expect(await notes()).toEqual([])
  })
})

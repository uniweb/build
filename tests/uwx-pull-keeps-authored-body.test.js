/**
 * ⭐ A PULL THAT CHANGES NOTHING IN A SECTION LEAVES ITS FILE AS THE AUTHOR WROTE IT.
 *
 * Measured 2026-09-26 on the `marketing` template: a pull into the copy that pushed it rewrote
 * every section it touched — a blank line after each heading, one between two headings — though
 * the next push found nothing to send. The writer's markdown is not the author's.
 */
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { writeSectionFile } from '../src/uwx/index.js'

let DIR
afterEach(() => DIR && rmSync(DIR, { recursive: true, force: true }))

const BODY = '# Core Platform\n\n### Instant Deploys\n![](lu-rocket)\nPush to main, see it live in seconds.'
const AUTHORED = `---\ntype: Features\nid: features\n---\n\n${BODY}\n`

function write(content, params = { type: 'Features', id: 'features' }) {
  DIR = mkdtempSync(join(tmpdir(), 'uwx-keeps-body-'))
  const filePath = join(DIR, 'features.md')
  writeFileSync(filePath, AUTHORED)
  const status = writeSectionFile({ filePath, content, params })
  return { status, text: readFileSync(filePath, 'utf8') }
}

describe('pull — a section it did not change', () => {
  it('⭐ is left byte for byte as the author wrote it', () => {
    const { status, text } = write(markdownToProseMirror(BODY))
    expect(status).toBe('unchanged')
    expect(text).toBe(AUTHORED)
  })

  it('keeps the author’s body text when only its frontmatter changed', () => {
    const { status, text } = write(markdownToProseMirror(BODY), { type: 'Features', id: 'features', theme: 'dark' })
    expect(status).toBe('updated')
    expect(text).toContain('theme: dark')
    expect(text).toContain(BODY)
  })

  it('CONTROL — a body that changed is written from the pulled document', () => {
    const { status, text } = write(markdownToProseMirror('# Core Platform\n\nSomething new.'))
    expect(status).toBe('updated')
    expect(text).toContain('Something new.')
    expect(text).not.toContain('Instant Deploys')
  })
})

describe('pull — a paragraph the author wrapped', () => {
  // A plain newline inside a paragraph reads as a space (2026-10-16), so the document holds no
  // wrapping — and a pull whose document says what the file says keeps the author's own lines.
  const WRAPPED = 'Push to main and see it\nlive in seconds, on every\nbranch you open.'

  it('⭐ is left as the author wrapped it when the pulled document is its meaning', () => {
    DIR = mkdtempSync(join(tmpdir(), 'uwx-keeps-wrap-'))
    const filePath = join(DIR, 'features.md')
    const authored = `---\ntype: Features\nid: features\n---\n\n${WRAPPED}\n`
    writeFileSync(filePath, authored)
    const pulled = markdownToProseMirror('Push to main and see it live in seconds, on every branch you open.')
    const status = writeSectionFile({ filePath, content: pulled, params: { type: 'Features', id: 'features' } })
    expect(status).toBe('unchanged')
    expect(readFileSync(filePath, 'utf8')).toBe(authored)
  })
})

describe('pull — a section holding an inset', () => {
  it('⭐ is left as the author wrote it — the inset’s default kind does not make it differ', () => {
    // The pull re-inlines an inset without `embedKind: 'visual'`, the parser's default for `@Name`.
    // Two headings with no blank line between them — the writer's markdown would add one.
    const body = '# Build the future\n# with confidence\n\n![Platform overview](@Diagram)'
    const pulled = markdownToProseMirror(body)
    const walk = (n) => {
      if (n?.type === 'inset_ref') delete n.attrs.embedKind
      n?.content?.forEach(walk)
    }
    walk(pulled)
    DIR = mkdtempSync(join(tmpdir(), 'uwx-keeps-body-'))
    const filePath = join(DIR, 'hero.md')
    const authored = `---\ntype: Hero\nid: hero\n---\n\n${body}\n`
    writeFileSync(filePath, authored)
    expect(writeSectionFile({ filePath, content: pulled, params: { type: 'Hero', id: 'hero' } })).toBe('unchanged')
    expect(readFileSync(filePath, 'utf8')).toBe(authored)
  })
})

describe('pull — a section with no body', () => {
  // A parametric page's section: frontmatter only, commented.
  const ONLY_FRONTMATTER =
    '---\ntype: Detail\nfetch:\n  # Every book, to link `related`.\n  - query: books\n    as: catalog\n---\n'
  const PARAMS = { type: 'Detail', fetch: [{ query: 'books', as: 'catalog' }] }

  function writeOnly(content, params = PARAMS) {
    DIR = mkdtempSync(join(tmpdir(), 'uwx-keeps-body-'))
    const filePath = join(DIR, 'detail.md')
    writeFileSync(filePath, ONLY_FRONTMATTER)
    const status = writeSectionFile({ filePath, content, params })
    return { status, text: readFileSync(filePath, 'utf8') }
  }

  it('⭐ is left as the author wrote it, comments and all', () => {
    const { status, text } = writeOnly(markdownToProseMirror(''))
    expect(status).toBe('unchanged')
    expect(text).toBe(ONLY_FRONTMATTER)
  })

  it('…and so is one the pull sends no document for', () => {
    const { status, text } = writeOnly(undefined)
    expect(status).toBe('unchanged')
    expect(text).toBe(ONLY_FRONTMATTER)
  })

  it('CONTROL — a frontmatter change is written', () => {
    const { status, text } = writeOnly(markdownToProseMirror(''), { ...PARAMS, theme: 'dark' })
    expect(status).toBe('updated')
    expect(text).toContain('theme: dark')
  })

  it('CONTROL — a body the pull brought is written into it', () => {
    const { status, text } = writeOnly(markdownToProseMirror('A new paragraph.'))
    expect(status).toBe('updated')
    expect(text).toContain('A new paragraph.')
  })
})

// ⛔ Until 2026-12-29 a section's frontmatter was dumped whole whenever its file was written, so an edit made
// in the app to one word of its text took every comment out of it, and gave its values another spelling.
describe('pull — a section the app changed keeps its frontmatter as written', () => {
  const FRONTMATTER = '---\n# Ask Ana first.\ntype: Hero\n\nlayout: "wide"   # or narrow\ntags: [a, b]\n---\n'
  const PARAMS = { type: 'Hero', layout: 'wide', tags: ['a', 'b'] }
  const written = (content, params) => {
    DIR = mkdtempSync(join(tmpdir(), 'uwx-keeps-body-'))
    const filePath = join(DIR, 'hero.md')
    writeFileSync(filePath, `${FRONTMATTER}\n# Hi\n`)
    writeSectionFile({ filePath, content: markdownToProseMirror(content), params })
    return readFileSync(filePath, 'utf8')
  }

  it('⭐ an edit to its text changes its text', () => {
    expect(written('# Hello', PARAMS)).toBe(`${FRONTMATTER}\n# Hello\n`)
  })

  it('⭐ an option changed, one added and one removed are the lines that change', () => {
    expect(written('# Hi', { type: 'Hero', layout: 'narrow', theme: 'dark' })).toBe(
      '---\n# Ask Ana first.\ntype: Hero\n\nlayout: "narrow"   # or narrow\ntheme: dark\n---\n\n# Hi\n'
    )
  })
})

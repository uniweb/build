/**
 * ⭐ A PULL WRITES THE CHANGE, NOT A NEW RENDERING OF THE FILE (`src/uwx/body-splice.js`).
 *
 * ⛔ Until 2026-11-04 a changed section body was re-serialized whole. Measured that day over the 133
 * pages of three mounted docs folders: a one-word edit rewrote a median of 12 lines, every hard-wrapped
 * paragraph joined and every table rule rewritten. Through the splice, the same edit changed one line
 * at the median and seven at worst, and only the edited block's own lines in 132 of the 133.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { spliceBody } from '../src/uwx/body-splice.js'
import { sameMarkdownDocument } from '../src/uwx/same-content.js'
import { writeSectionFile } from '../src/uwx/project-writer.js'

const AUTHORED = [
  '# Receiving content',
  '',
  'When you write a section type, the `content` prop arrives already parsed: the',
  "author's markdown has been read into named pieces before your component runs.",
  '',
  'The short version of the deal: the parser is defensive coding done once,',
  'upstream. You get to write render logic instead of text extraction.',
  '',
  '| field | holds |',
  '|---|---|',
  '| title | a string |',
  '',
  '- one',
  '- two',
].join('\n')

// The document with `word` appended to its `n`th paragraph, as an app edit would leave it.
function edited(n, word = 'edited') {
  const doc = markdownToProseMirror(AUTHORED)
  const paras = doc.content.filter((x) => x.type === 'paragraph')
  const text = paras[n].content.filter((c) => c.type === 'text').at(-1)
  text.text += ` ${word}`
  return doc
}
const lines = (s) => s.split('\n')
// The lines of `a` that `b` no longer holds, in order (outside their longest common run).
function removedLines(a, b) {
  const A = lines(a)
  const B = lines(b)
  const dp = Array.from({ length: A.length + 1 }, () => new Array(B.length + 1).fill(0))
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  return A.length - dp[0][0]
}

describe('spliceBody', () => {
  it('⭐ an edit to one paragraph changes that paragraph\'s lines and no others', () => {
    const body = spliceBody(AUTHORED, edited(1))
    const before = lines(AUTHORED)
    const after = lines(body)
    // The other blocks are the author's text, wrapped as they were: the heading, the first paragraph,
    // the table with its own rule, the list.
    for (const kept of ['# Receiving content', "author's markdown has been read into named pieces before your component runs.", '|---|---|', '- two']) {
      expect(after).toContain(kept)
    }
    expect(after.filter((l) => !before.includes(l))).toEqual(['The short version of the deal: the parser is defensive coding done once, upstream. You get to write render logic instead of text extraction. edited'])
    expect(markdownToProseMirror(body)).toEqual(edited(1))
  })

  it('a block added in the app is written between the author\'s, which stay as they were', () => {
    const doc = markdownToProseMirror(AUTHORED)
    doc.content.splice(2, 0, { type: 'paragraph', content: [{ type: 'text', text: 'A paragraph from the app.' }] })
    const body = spliceBody(AUTHORED, doc)
    expect(body).toContain("When you write a section type, the `content` prop arrives already parsed: the\nauthor's markdown")
    expect(body).toContain('A paragraph from the app.')
    expect(markdownToProseMirror(body)).toEqual(doc)
  })

  it('a block removed in the app goes, and its neighbours stay as written', () => {
    const doc = markdownToProseMirror(AUTHORED)
    doc.content = doc.content.filter((x) => x.type !== 'table')
    const body = spliceBody(AUTHORED, doc)
    expect(body).not.toContain('| field |')
    expect(body).toContain('upstream. You get to write render logic instead of text extraction.\n\n- one')
  })

  it('CONTROL — the document unchanged gives the author\'s body back exactly', () => {
    expect(spliceBody(AUTHORED, markdownToProseMirror(AUTHORED))).toBe(AUTHORED)
  })
})

// An attribute with no value is unset, as the vocabulary reads it, whether a writer gives it as `null`
// or leaves it out: the reader itself writes a code block's `language: null` when it has none, and
// leaves out a `title` it wasn't given. Until 2026-12-06 the two compared as different, so a pull
// rewrote an author's block in the writer's form when the stored document used the other one.
describe('an attribute with no value compares as unset', () => {
  // Spelled in forms the writer doesn't use, so a block rewritten in the writer's form shows.
  const FENCES = ['Run it:', '', '~~~', 'npm start', '~~~', '', '```js {title="src/app.js"}', 'run()', '```'].join('\n')

  it('⭐ a block whose unset attributes are null, or left out, keeps the author\'s text', () => {
    const doc = markdownToProseMirror(FENCES)
    const [, bare, titled] = doc.content
    expect(bare.attrs).toEqual({ language: null })
    delete bare.attrs.language
    Object.assign(titled.attrs, { tag: null, filename: null, highlight: null })
    expect(spliceBody(FENCES, doc)).toBe(FENCES)
  })

  it('CONTROL — a value that changed is a change, and only its block is rewritten', () => {
    const doc = markdownToProseMirror(FENCES)
    doc.content[2].attrs.title = 'src/main.js'
    const body = spliceBody(FENCES, doc)
    expect(body).toContain('~~~\nnpm start\n~~~')
    expect(body).toContain('title="src/main.js"')
    expect(markdownToProseMirror(body)).toEqual(doc)
  })

  it('CONTROL — a value inside an attribute compares as it is: a data block\'s null is its data', () => {
    const DATA = ['```yaml:card', 'title: Hello', 'note: null', '```'].join('\n')
    const doc = markdownToProseMirror(DATA)
    expect(doc.content[0].attrs.data).toEqual({ title: 'Hello', note: null })
    delete doc.content[0].attrs.data.note
    expect(sameMarkdownDocument(DATA, doc)).toBe(false)
  })
})

describe('writeSectionFile writes the change', () => {
  let DIR
  afterEach(() => DIR && rmSync(DIR, { recursive: true, force: true }))

  it('a section file keeps its frontmatter and every block the change left alone', () => {
    DIR = mkdtempSync(join(tmpdir(), 'body-splice-'))
    const file = join(DIR, 'guide.md')
    writeFileSync(file, `---\ntype: Section\n---\n\n${AUTHORED}\n`)
    expect(writeSectionFile({ filePath: file, content: edited(0, 'now'), params: { type: 'Section' } })).toBe('updated')
    const written = readFileSync(file, 'utf8')
    // The edited paragraph's two lines, and nothing else.
    expect(removedLines(`---\ntype: Section\n---\n\n${AUTHORED}\n`, written)).toBe(2)
    expect(written).toContain('The short version of the deal: the parser is defensive coding done once,\nupstream.')
    expect(written).toContain('runs. now')
  })
})

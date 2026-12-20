/**
 * ⭐ A PULL OF WHAT WAS PUSHED, INTO THE COPY THAT PUSHED IT, LEAVES EVERY FILE AS THE AUTHOR WROTE IT.
 *
 * Measured 2026-09-26 on the `international` template: such a pull changed 32 files though it brought
 * nothing new — `site.yml`, `theme.yml` and each `page.yml` re-dumped (comments gone, lists reflowed,
 * strings re-quoted), each numbered section file renamed to `<id>.md` with its id written into it and a
 * `sections:` list added to recover the order the numbers had given, the translation files re-sorted by
 * hash, and each record re-rendered. A comparison of what the files MEAN found nothing; `git status`
 * found all of it.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import yaml from 'js-yaml'
import { markdownToProseMirror } from '@uniweb/content-reader'
import { siteProjectToDocument, siteContentDocumentToProject, writeRecordFile } from '../src/uwx/index.js'
import { computeHash } from '../src/i18n/hash.js'

let DIR
afterEach(() => DIR && rmSync(DIR, { recursive: true, force: true }))

const FILES = {
  'site.yml': [
    'name: Site',
    'tags: [nonprofit, community]',
    'defaultLanguage: en',
    // Stated: a pull writes the list the site holds (2026-10-08), so a copy that left it to its
    // translation files gains this line on its first pull — the copy here already says it.
    'languages: [en, es]',
    '',
    '# Foundation to use for this site',
    'foundation: "@acme/fnd@1.0.0"',
    '',
    '# The homepage',
    'index: home',
    '',
    'queries:',
    '  articles:',
    "    schema: '@std/article'",
    '    sort: date desc',
    '',
  ].join('\n'),
  'theme.yml': 'colors:\n  primary: "#047857"\n\nfonts:\n  body: "Inter, system-ui, sans-serif"\n',
  'pages/home/page.yml': 'title: Home\n\n# The landing page\n',
  'pages/about/page.yml': 'title: About\norder: 1\n\n# Who we are\n',
  'pages/about/1-hero.md': '---\ntype: Hero\n---\n\n# About us\n',
  'pages/about/2-story.md': '---\ntype: Section\n---\n\n## Our story\nIt began in 2008.\n',
  'pages/home/1-hero.md': '---\ntype: Hero\n---\n\n# Welcome\n',
  'layout/header.md': '---\ntype: Header\n---\n\n# Site\n',
  // No `type:` — the push sends `Content` for it, and the foundation's `defaultSection` renders it.
  'pages/home/2-notes.md': '# Notes\n\nNothing typed here.\n',
  // Page order, not hash order — the way the template keeps it.
  'locales/es.json': JSON.stringify({ [computeHash('Welcome')]: 'Bienvenidos', [computeHash('About us')]: 'Sobre nosotros' }, null, 2) + '\n',
}

function project() {
  DIR = mkdtempSync(join(tmpdir(), 'uwx-pull-leaves-'))
  for (const [rel, body] of Object.entries(FILES)) {
    mkdirSync(join(DIR, rel, '..'), { recursive: true })
    writeFileSync(join(DIR, rel), body)
  }
  return DIR
}

// Every file under the site, by path → bytes.
function snapshot(root) {
  const out = {}
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === '.uniweb') continue
      const p = join(dir, entry)
      if (statSync(p).isDirectory()) walk(p)
      else out[relative(root, p)] = readFileSync(p, 'utf8')
    }
  }
  walk(root)
  return out
}

describe('pull into the copy that pushed', () => {
  it('⭐ changes no file', async () => {
    const root = project()
    const before = snapshot(root)
    const document = await siteProjectToDocument(root)
    siteContentDocumentToProject({ document, siteRoot: root, prune: true })
    expect(snapshot(root)).toEqual(before)
  })

  it('CONTROL — what did change is written, and nothing else', async () => {
    const root = project()
    const before = snapshot(root)
    const document = await siteProjectToDocument(root)
    const about = document.pages.find((p) => p.slug?.en === 'about')
    about.title = { en: 'About PandaWatch' }
    about.page_sections.reverse() // the story now comes first
    siteContentDocumentToProject({ document, siteRoot: root, prune: true })
    const after = snapshot(root)
    const changed = Object.keys(after).filter((f) => after[f] !== before[f])
    expect(changed).toEqual(['pages/about/page.yml'])
    const yml = yaml.load(after['pages/about/page.yml'])
    expect(yml.title).toBe('About PandaWatch')
    expect(yml.sections).toEqual(['story', 'hero', '...'])
  })
})

describe('a record the pull did not change', () => {
  const DECL = { sections: { article: { kind: 'single', brief: true, fields: { title: { type: 'string' }, tags: { type: 'string', many: true }, date: { type: 'date' } } } } }

  it('⭐ keeps the author’s file', () => {
    DIR = mkdtempSync(join(tmpdir(), 'uwx-pull-leaves-'))
    const filePath = join(DIR, 'post.yml')
    // As a push leaves it in a working copy: with the `$uuid` the backend gave it.
    const authored = '# A post\n$uuid: u-1\ntitle: Hello\n\ndate: 2024-01-10\ntags: [a, b]\n'
    writeFileSync(filePath, authored)
    const document = { $uuid: 'u-1', $schema: '@acme/post', article: { title: 'Hello', tags: ['a', 'b'], date: '2024-01-10' } }
    expect(writeRecordFile({ filePath, document, declaration: DECL, format: 'yaml' })).toBe('unchanged')
    expect(readFileSync(filePath, 'utf8')).toBe(authored)
  })

  it('CONTROL — one that changed is written', () => {
    DIR = mkdtempSync(join(tmpdir(), 'uwx-pull-leaves-'))
    const filePath = join(DIR, 'post.yml')
    writeFileSync(filePath, '$uuid: u-1\ntitle: Hello\ntags: [a, b]\n')
    const document = { $uuid: 'u-1', $schema: '@acme/post', article: { title: 'Hello again', tags: ['a', 'b'] } }
    expect(writeRecordFile({ filePath, document, declaration: DECL, format: 'yaml' })).toBe('updated')
    expect(yaml.load(readFileSync(filePath, 'utf8')).title).toBe('Hello again')
  })
})

// ⭐ A RECORD'S FILE IS WRITTEN AS A SECTION'S AND A CONFIG FILE'S ARE: the change, and nothing around it.
// ⛔ Until 2026-12-20 it was rendered whole from what the backend holds. A list line ending in two spaces,
// which the stored text keeps and our writer does not, never compared as unchanged, so each pull that took
// the records rewrote a 400-line article nobody had edited (measured on a site of ours); and one word
// changed in the app took the author's comments, quotes and line breaks with it.
describe('a record the pull changed', () => {
  const fields = {
    title: { type: 'string', localized: true },
    date: { type: 'date' },
    tags: { type: 'string', many: true },
    excerpt: { type: 'text', localized: true },
    body: { type: 'json', format: 'richtext', localized: true },
  }
  const ARTICLE = { name: '@acme/article', sections: { article: { brief: true, fields } } }
  const FRONT = [
    '$uuid: u-1',
    'title: "Component Content Architecture"',
    '# The day it went out',
    'date: 2026-04-29',
    'tags: [uniweb, architecture]',
    'excerpt: "Authors get a structured, predictable environment. Engineers stay in standard tools, and neither waits on the other."',
  ].join('\n')
  const BODY = [
    '# Component Content Architecture',
    '',
    '**The problem.**',
    'An author writes',
    'a page.',
    '',
    'The packages:',
    '- `uniweb`, the command line',
    '- `@uniweb/build`, the tooling  ',
    '- `@uniweb/runtime`, the loader',
    '',
    'One last word.',
  ].join('\n')
  const FILE = `---\n${FRONT}\n---\n\n${BODY}\n`

  // What the backend holds for it: the file, as a push reads it.
  const stored = (over = {}) => ({
    $uuid: 'u-1',
    $schema: '@acme/article',
    article: {
      title: { en: 'Component Content Architecture' },
      date: '2026-04-29',
      tags: ['uniweb', 'architecture'],
      excerpt: { en: 'Authors get a structured, predictable environment. Engineers stay in standard tools, and neither waits on the other.' },
      body: { en: markdownToProseMirror(`\n${BODY}\n`) },
      ...over,
    },
  })
  const written = (text, document, { format = 'md', declaration = ARTICLE } = {}) => {
    DIR = mkdtempSync(join(tmpdir(), 'uwx-pull-leaves-'))
    const filePath = join(DIR, `cca.${format === 'md' ? 'md' : 'yml'}`)
    writeFileSync(filePath, text)
    const status = writeRecordFile({ filePath, document, declaration, format })
    return { status, text: readFileSync(filePath, 'utf8') }
  }

  it('⭐ one whose body our writer would write otherwise is not changed', () => {
    expect(written(FILE, stored())).toEqual({ status: 'unchanged', text: FILE })
  })

  it('⭐ a title changed in the app changes the title', () => {
    const { status, text } = written(FILE, stored({ title: { en: 'Content Architecture' } }))
    expect(status).toBe('updated')
    expect(text).toBe(FILE.replace('title: "Component Content Architecture"', 'title: "Content Architecture"'))
  })

  it('⭐ a paragraph changed in the app changes the paragraph', () => {
    const body = markdownToProseMirror(`\n${BODY.replace('One last word.', 'Two last words.')}\n`)
    const { status, text } = written(FILE, stored({ body: { en: body } }))
    expect(status).toBe('updated')
    expect(text).toBe(FILE.replace('One last word.', 'Two last words.'))
  })

  it('⭐ rich text in a YAML record keeps the author’s text where it says the same', () => {
    const declaration = { name: '@acme/person', sections: { person: { brief: true, fields: { name: { type: 'string' }, role: { type: 'string' }, bio: { type: 'json', format: 'richtext' } } } } }
    const bio = 'Writes about\nthe *durable* web.\n\nLives in Ottawa.\n'
    const file = `# Our first author\n$uuid: u-1\nname: Ada\nrole: Editor  # since 2019\nbio: |\n${bio.split('\n').map((l) => (l ? `  ${l}` : l)).join('\n')}`
    const document = (role) => ({ $uuid: 'u-1', $schema: '@acme/person', person: { name: 'Ada', role, bio: markdownToProseMirror(bio) } })
    expect(written(file, document('Editor'), { format: 'yaml', declaration })).toEqual({ status: 'unchanged', text: file })
    expect(written(file, document('Author'), { format: 'yaml', declaration })).toEqual({ status: 'updated', text: file.replace('role: Editor', 'role: Author') })
  })

  it('a file with no front matter, or with nothing under it, gets what the backend holds and keeps its text', () => {
    const bare = written(`${BODY}\n`, stored())
    expect(bare.status).toBe('updated')
    expect(bare.text.slice(bare.text.indexOf('\n---\n') + 5)).toBe(`\n${BODY}\n`)
    const { text } = written(`---\n${FRONT}\n---`, stored())
    expect(text.startsWith(`---\n${FRONT}\n---\n\n# Component`)).toBe(true)
  })

  it('a field the app emptied leaves the file, and so does a body it emptied', () => {
    const { excerpt: _gone, ...rest } = stored().article
    const { text } = written(FILE, { ...stored(), article: { ...rest, body: { en: { type: 'doc', content: [] } } } })
    expect(text).not.toMatch(/excerpt/)
    expect(text).toBe(`---\n${FRONT.split('\n').slice(0, -1).join('\n')}\n---\n`)
  })
})

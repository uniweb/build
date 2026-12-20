import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import {
  findRecordFile,
  backfillUuid,
  backfillArrayFile,
  backfillBibFile,
  renderEntityDocument,
  backfillEntityUuids,
} from '../src/uwx/index.js'
import { parseBibtex } from '@citestyle/bibtex'

let dir
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'uwx-backfill-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('findRecordFile', () => {
  it('finds a single-record file by slug, probing extensions', () => {
    writeFileSync(join(dir, 'widget-x.yml'), 'title: X\n')
    expect(findRecordFile(dir, 'widget-x')).toBe(join(dir, 'widget-x.yml'))
  })
  it('returns null when no single-record file matches (e.g. array-form)', () => {
    writeFileSync(join(dir, 'all.yml'), '- slug: a\n- slug: b\n')
    expect(findRecordFile(dir, 'a')).toBeNull()
  })
})

describe('backfillUuid — YAML', () => {
  it('prepends $uuid on first sync and re-parses with fields intact', () => {
    const f = join(dir, 'widget-x.yml')
    writeFileSync(f, 'title: Widget X\nprice: 9.99\n')
    expect(backfillUuid(f, '0192-aaaa').status).toBe('updated')

    const text = readFileSync(f, 'utf8')
    expect(text.startsWith('$uuid: 0192-aaaa\n')).toBe(true)
    const parsed = yaml.load(text)
    expect(parsed.$uuid).toBe('0192-aaaa')
    expect(parsed.title).toBe('Widget X')
    expect(parsed.price).toBe(9.99)
  })

  it('replaces an existing $uuid in place on re-sync', () => {
    const f = join(dir, 'w.yml')
    writeFileSync(f, '$uuid: old-uuid\ntitle: W\n')
    expect(backfillUuid(f, 'new-uuid').status).toBe('updated')
    const parsed = yaml.load(readFileSync(f, 'utf8'))
    expect(parsed.$uuid).toBe('new-uuid')
    expect(parsed.title).toBe('W')
  })

  it('is idempotent — same $uuid leaves the file untouched', () => {
    const f = join(dir, 'w.yml')
    const original = '$uuid: same\ntitle: W\n'
    writeFileSync(f, original)
    expect(backfillUuid(f, 'same').status).toBe('unchanged')
    expect(readFileSync(f, 'utf8')).toBe(original)
  })
})

/**
 * ⛔ Until 2026-10-25 a record's first push re-rendered its file whole: on a site's first
 * publish every comment in its records was deleted, every long line refolded and every
 * `[a, b]` list written as a block, in a commit made for the author.
 */
describe('backfillUuid — an author\'s file gains one line and loses nothing', () => {
  const TALK = [
    '# A talk, as its author wrote it.',
    'title: "The Durable Interface: Designing for the Next Decade"',
    'description: "Why most platforms need a rewrite every three years, and how to build frontends that last."',
    'order: 1',
    '',
    'takeaways:',
    '  - Tell the difference between healthy change and churn that signals a design fault',
    '',
    '# The speaker block: real credentials only.',
    'speaker:',
    '  name: Ada Lovelace',
    '  tags: [speaking, craft]',
    '',
  ].join('\n')

  it('⭐ YAML: `$uuid` leads, after the header comment, and every other byte is as written', () => {
    const f = join(dir, 'talk.yml')
    writeFileSync(f, TALK)
    expect(backfillUuid(f, '0192-cccc')).toEqual({ status: 'updated' })
    expect(readFileSync(f, 'utf8')).toBe(TALK.replace('title:', '$uuid: 0192-cccc\ntitle:'))
  })

  it('⭐ markdown: the frontmatter gains the line, and nothing else in the file changes', () => {
    const post = [
      '---',
      'title: Conference Talks Are Products',
      'excerpt: "Treat a talk like a product: the bar moves fast."',
      'date: 2026-06-19',
      'tags: [speaking, craft, positioning]',
      '# not featured yet',
      'featured: false',
      '---',
      '',
      '# Heading',
      '',
      'Body text.',
      '',
    ].join('\n')
    const f = join(dir, 'post.md')
    writeFileSync(f, post)
    expect(backfillUuid(f, '0192-dddd')).toEqual({ status: 'updated' })
    expect(readFileSync(f, 'utf8')).toBe(post.replace('---\ntitle:', '---\n$uuid: 0192-dddd\ntitle:'))
  })

  it('a new $uuid replaces the old one where it stands, the comments kept', () => {
    const f = join(dir, 'talk.yml')
    const recorded = TALK.replace('title:', '$uuid: old-uuid\ntitle:')
    writeFileSync(f, recorded)
    expect(backfillUuid(f, 'new-uuid').status).toBe('updated')
    expect(readFileSync(f, 'utf8')).toBe(recorded.replace('$uuid: old-uuid', '$uuid: new-uuid'))
  })

  it('⭐ an anchor and its alias stay: the file gains its one line (re-rendered whole until 2026-11-16)', () => {
    const f = join(dir, 'anchored.yml')
    writeFileSync(f, 'base: &b\n  size: 1\ncopy: *b\n')
    expect(backfillUuid(f, '0192-eeee')).toEqual({ status: 'updated' })
    expect(readFileSync(f, 'utf8')).toBe('$uuid: 0192-eeee\nbase: &b\n  size: 1\ncopy: *b\n')
  })

  it('a file it cannot edit in place is re-rendered whole, and the result says so', () => {
    const f = join(dir, 'flow.yml')
    writeFileSync(f, '{ title: T, size: 1 }\n')
    const res = backfillUuid(f, '0192-eeee')
    expect(res.status).toBe('updated')
    expect(res.warning).toMatch(/rewritten whole/)
    expect(yaml.load(readFileSync(f, 'utf8'))).toEqual({ $uuid: '0192-eeee', title: 'T', size: 1 })
  })
})

describe('backfillUuid — JSON', () => {
  it('inserts $uuid as the leading key and re-parses', () => {
    const f = join(dir, 'g.json')
    writeFileSync(f, JSON.stringify({ title: 'G', price: 1 }, null, 2) + '\n')
    expect(backfillUuid(f, '0192-bbbb').status).toBe('updated')
    const text = readFileSync(f, 'utf8')
    const parsed = JSON.parse(text)
    expect(Object.keys(parsed)[0]).toBe('$uuid')
    expect(parsed.$uuid).toBe('0192-bbbb')
    expect(parsed.title).toBe('G')
  })

  it('is idempotent for an unchanged $uuid', () => {
    const f = join(dir, 'g.json')
    writeFileSync(f, JSON.stringify({ $uuid: 'x', title: 'G' }, null, 2) + '\n')
    const before = readFileSync(f, 'utf8')
    expect(backfillUuid(f, 'x').status).toBe('unchanged')
    expect(readFileSync(f, 'utf8')).toBe(before)
  })
})

describe('backfillUuid — markdown frontmatter', () => {
  it('inserts $uuid into the frontmatter and preserves the body verbatim', () => {
    const f = join(dir, 'a.md')
    writeFileSync(f, '---\ntitle: A\n---\n\n# Heading\n\nBody text.\n')
    expect(backfillUuid(f, '0192-mmmm').status).toBe('updated')

    const text = readFileSync(f, 'utf8')
    expect(text.startsWith('---\n$uuid: 0192-mmmm\n')).toBe(true)
    // body survives untouched (no ProseMirror, no reflow)
    expect(text.endsWith('---\n\n# Heading\n\nBody text.\n')).toBe(true)
  })

  it('is idempotent on a canonical markdown file', () => {
    const f = join(dir, 'a.md')
    writeFileSync(f, '---\n$uuid: same\ntitle: A\n---\n\nBody.\n')
    const before = readFileSync(f, 'utf8')
    expect(backfillUuid(f, 'same').status).toBe('unchanged')
    expect(readFileSync(f, 'utf8')).toBe(before)
  })

  it('edits in place a file that ends at its closing `---`, with no newline after it (2026-12-19)', () => {
    const f = join(dir, 'a.md')
    writeFileSync(f, '---\n# about this record\ntitle: A\n---')
    expect(backfillUuid(f, 'U1')).toEqual({ status: 'updated' })
    expect(readFileSync(f, 'utf8')).toBe('---\n# about this record\n$uuid: U1\ntitle: A\n---')
  })

  it('a file that opens with a divider has no frontmatter: it gains one above it', () => {
    const f = join(dir, 'a.md')
    writeFileSync(f, '---\n\n# One\n\nWords.\n\n---\n\n# Two\n')
    expect(backfillUuid(f, 'U1')).toEqual({ status: 'updated' })
    expect(readFileSync(f, 'utf8')).toBe('---\n$uuid: U1\n---\n---\n\n# One\n\nWords.\n\n---\n\n# Two\n')
  })
})

describe('backfillUuid — deferred formats', () => {
  it('defers BibTeX', () => {
    const f = join(dir, 'a.bib')
    writeFileSync(f, '@article{a, title={A}}\n')
    expect(backfillUuid(f, 'u').status).toBe('deferred')
  })
  it('defers array-form YAML (many records in one file)', () => {
    const f = join(dir, 'all.yml')
    writeFileSync(f, '- slug: a\n- slug: b\n')
    expect(backfillUuid(f, 'u').status).toBe('deferred')
  })
})

describe('backfillArrayFile — many records in one file', () => {
  it('inserts $uuid per element keyed by slug and re-renders YAML once', () => {
    const f = join(dir, 'all.yml')
    writeFileSync(f, '- slug: a\n  name: A\n- slug: b\n  name: B\n')
    expect(backfillArrayFile(f, new Map([['a', 'u-a'], ['b', 'u-b']])).status).toBe('updated')

    const arr = yaml.load(readFileSync(f, 'utf8'))
    expect(arr.map((e) => e.$uuid)).toEqual(['u-a', 'u-b'])
    // other data preserved (only $uuid added per element)
    expect(arr.map(({ $uuid, ...rest }) => rest)).toEqual([
      { slug: 'a', name: 'A' },
      { slug: 'b', name: 'B' },
    ])
  })

  it('is idempotent — a re-run with the same uuids leaves the file untouched', () => {
    const f = join(dir, 'all.yml')
    writeFileSync(f, '- slug: a\n  name: A\n')
    backfillArrayFile(f, new Map([['a', 'u-a']]))
    const before = readFileSync(f, 'utf8')
    expect(backfillArrayFile(f, new Map([['a', 'u-a']])).status).toBe('unchanged')
    expect(readFileSync(f, 'utf8')).toBe(before)
  })

  it('leaves elements without a minted uuid untouched (JSON)', () => {
    const f = join(dir, 'all.json')
    writeFileSync(f, JSON.stringify([{ slug: 'a', name: 'A' }, { slug: 'b', name: 'B' }], null, 2) + '\n')
    backfillArrayFile(f, new Map([['a', 'u-a']]))
    const arr = JSON.parse(readFileSync(f, 'utf8'))
    expect(arr[0].$uuid).toBe('u-a')
    expect(arr[1]).not.toHaveProperty('$uuid')
  })
})

describe('backfillBibFile — BibTeX', () => {
  it('inserts $uuid per entry (by cite key) and re-parses; idempotent', () => {
    const f = join(dir, 'refs.bib')
    writeFileSync(f, '@article{a, title = {A}, year = {2024}}\n@book{b, title = {B}, year = {2025}}\n')
    expect(backfillBibFile(f, new Map([['a', 'u-a'], ['b', 'u-b']])).status).toBe('updated')
    const re = parseBibtex(readFileSync(f, 'utf8'))
    expect(Object.fromEntries(re.map((e) => [e.id, e.$uuid]))).toEqual({ a: 'u-a', b: 'u-b' })
    // re-run with the same uuids is a no-op (fixpoint)
    expect(backfillBibFile(f, new Map([['a', 'u-a'], ['b', 'u-b']])).status).toBe('unchanged')
  })

  it('leaves entries without a minted uuid untouched', () => {
    const f = join(dir, 'refs.bib')
    writeFileSync(f, '@article{a, title = {A}}\n@book{b, title = {B}}\n')
    backfillBibFile(f, new Map([['a', 'u-a']]))
    const re = parseBibtex(readFileSync(f, 'utf8'))
    expect(re.find((e) => e.id === 'a').$uuid).toBe('u-a')
    expect(re.find((e) => e.id === 'b').$uuid).toBeUndefined()
  })
})

describe('renderEntityDocument — variant A (document → authoring file)', () => {
  const articleDecl = {
    name: '@acme/article',
    sections: {
      article: {
        brief: true,
        fields: {
          title: { type: 'string', localized: true },
          body: { type: 'text', format: 'markdown', localized: true },
        },
      },
    },
  }

  it('renders a markdown entity to frontmatter + body (content body → body), dropping the record uuid', () => {
    const doc = {
      $uuid: 'E1',
      $model: '@acme/article',
      article: { $uuid: 'rec', title: { en: 'Hello' }, body: { en: '\n# Hi\n' } },
    }
    const text = renderEntityDocument({ document: doc, declaration: articleDecl, format: 'md' })
    expect(text).toBe('---\n$uuid: E1\ntitle: Hello\n---\n\n# Hi\n')
  })

  it('renders a yaml entity to a flat mapping (content body stays a field; $model/$id/record-uuid dropped)', () => {
    const doc = {
      $uuid: 'E1',
      $model: '@acme/article',
      article: { $uuid: 'rec', title: { en: 'Hello' }, body: { en: 'plain text' } },
    }
    const obj = yaml.load(renderEntityDocument({ document: doc, declaration: articleDecl, format: 'yaml' }))
    expect(obj).toEqual({ $uuid: 'E1', title: 'Hello', body: 'plain text' })
  })

  // ⭐ A disabled entity is a draft on the file side: in the folder, never delivered.
  it('a disabled entity renders `draft: true`, in markdown and yaml', () => {
    const doc = {
      $uuid: 'E1',
      $model: '@acme/article',
      $disabled: true,
      article: { title: { en: 'Soon' }, body: { en: 'Later.\n' } },
    }
    const md = renderEntityDocument({ document: doc, declaration: articleDecl, format: 'md' })
    expect(md).toBe('---\n$uuid: E1\ntitle: Soon\ndraft: true\n---\n\nLater.\n')
    const obj = yaml.load(renderEntityDocument({ document: doc, declaration: articleDecl, format: 'yaml' }))
    expect(obj).toEqual({ $uuid: 'E1', title: 'Soon', body: 'Later.\n', draft: true })
  })

  // CONTROL — an enabled entity carries no key and writes no `draft:` at all, so a
  // record re-enabled on the backend comes back without the line.
  it('CONTROL — an enabled entity writes no `draft:`', () => {
    const doc = { $uuid: 'E1', $model: '@acme/article', article: { title: { en: 'Now' } } }
    const obj = yaml.load(renderEntityDocument({ document: doc, declaration: articleDecl, format: 'yaml' }))
    expect(obj).not.toHaveProperty('draft')
  })
})

// ⛔ A backend must echo `$disabled: true` on an entity it stored disabled. One that
// predates the key drops it without a word and stores the record enabled, and
// rendering its document over the file would erase `draft: true` from the author's
// file as well.
describe('backfillEntityUuids — a draft the backend did not keep', () => {
  const declaration = {
    name: '@acme/article',
    sections: { article: { brief: true, fields: { title: { type: 'string' } } } },
  }
  const draftFile = () => {
    const f = join(dir, 'soon.yml')
    writeFileSync(f, 'title: Soon\ndraft: true\n')
    return f
  }
  const entry = (f, draft) => ({ id: 'article/soon', slug: 'soon', sourceFile: f, format: 'yaml', declaration, draft })
  const fin = (disabled) => [
    {
      index: 0,
      uuid: 'E0',
      document: { $uuid: 'E0', $model: '@acme/article', ...(disabled ? { $disabled: true } : {}), article: { title: 'Soon' } },
    },
  ]

  it('⛔ is reported, and the file keeps its `draft: true`', () => {
    const f = draftFile()
    const res = backfillEntityUuids({ index: [entry(f, true)], finalized: fin(false) })
    expect(res.notKeptAsDrafts).toEqual([f])
    const out = yaml.load(readFileSync(f, 'utf8'))
    expect(out.draft).toBe(true) // not rendered over from the enabled document
    expect(out.$uuid).toBe('E0') // identity is still written back
  })

  // CONTROL — a backend that kept it: nothing to report, and the file keeps its line.
  it('CONTROL — a draft the backend kept is not reported, and the file keeps `draft: true`', () => {
    const f = draftFile()
    const res = backfillEntityUuids({ index: [entry(f, true)], finalized: fin(true) })
    expect(res.notKeptAsDrafts).toEqual([])
    expect(yaml.load(readFileSync(f, 'utf8'))).toEqual({ $uuid: 'E0', title: 'Soon', draft: true })
  })

  // CONTROL — a record that was not sent as a draft is never reported.
  it('CONTROL — an enabled record coming back enabled is not reported', () => {
    const f = join(dir, 'now.yml')
    writeFileSync(f, 'title: Now\n')
    const res = backfillEntityUuids({ index: [{ ...entry(f, false), slug: 'now' }], finalized: fin(false) })
    expect(res.notKeptAsDrafts).toEqual([])
  })
})

describe('backfillEntityUuids — correlate by index', () => {
  it('array-form: per-entry uuids into one file, single write, by index', () => {
    const f = join(dir, 'tags.yml')
    writeFileSync(f, '- slug: a\n  name: A\n- slug: b\n  name: B\n')
    const index = [
      { id: 'a', slug: 'a', sourceFile: f, format: 'yaml', multiRecord: true },
      { id: 'b', slug: 'b', sourceFile: f, format: 'yaml', multiRecord: true },
    ]
    const finalized = [{ index: 0, uuid: 'u-a' }, { index: 1, uuid: 'u-b' }]
    const res = backfillEntityUuids({ index, finalized })
    expect(res.updated).toEqual([f])
    expect(yaml.load(readFileSync(f, 'utf8')).map((e) => e.$uuid)).toEqual(['u-a', 'u-b'])
  })

  it('BibTeX (multiRecord): writes per-entry $uuid by cite key, one file', () => {
    const f = join(dir, 'refs.bib')
    writeFileSync(f, '@article{smith2026, title = {On Rust}, year = {2026}}\n@book{jones2025, title = {Systems}, year = {2025}}\n')
    const res = backfillEntityUuids({
      index: [
        { id: 'smith2026', slug: 'smith2026', sourceFile: f, format: 'bib', multiRecord: true },
        { id: 'jones2025', slug: 'jones2025', sourceFile: f, format: 'bib', multiRecord: true },
      ],
      finalized: [{ index: 0, uuid: 'u-smith' }, { index: 1, uuid: 'u-jones' }],
    })
    expect(res.updated).toEqual([f])
    const byId = Object.fromEntries(parseBibtex(readFileSync(f, 'utf8')).map((e) => [e.id, e.$uuid]))
    expect(byId).toEqual({ smith2026: 'u-smith', jones2025: 'u-jones' })
  })

  it('variant B: back-fills the uuid in place when there is no document', () => {
    const wx = join(dir, 'widget-x.yml')
    writeFileSync(wx, 'title: Widget X\n')
    const index = [{ id: 'widget-x', slug: 'widget-x', sourceFile: wx, format: 'yaml' }]
    const res = backfillEntityUuids({ index, finalized: [{ index: 0, uuid: '0192-aaaa' }] })
    expect(res.updated).toEqual([wx])
    expect(yaml.load(readFileSync(wx, 'utf8')).$uuid).toBe('0192-aaaa')
  })

  // ⛔ The returned document is not the author's file. It carries the serve URL the push
  // put where the author wrote a local path, and only the brief section's declared
  // fields. Rendered over the file (until 2026-09-23), a record's first push rewrote
  // its image to a backend route — measured on a live push — and, by what the renderer
  // writes, dropped every key the Model does not declare. The declaration rides in the
  // index as it did then, so this fails if the render comes back.
  const product = {
    name: '@acme/product',
    sections: {
      product: {
        brief: true,
        fields: {
          title: { type: 'string', localized: true },
          photo: { type: 'file' },
          bio: { type: 'text', format: 'markdown' },
        },
      },
    },
  }
  const returned = (fields) => [
    {
      index: 0,
      uuid: 'E0',
      changed: true,
      document: { $uuid: 'E0', $model: '@acme/product', product: { $uuid: 'rec', ...fields } },
    },
  ]

  it('⛔ a YAML record gains its `$uuid` and nothing else, whatever the returned document holds', () => {
    const wx = join(dir, 'widget-x.yml')
    writeFileSync(wx, 'title: Widget X\nphoto: /images/x.png\ncolor: red\n')
    const res = backfillEntityUuids({
      index: [{ id: 'widget-x', slug: 'widget-x', sourceFile: wx, format: 'yaml', declaration: product }],
      finalized: returned({ title: { en: 'Widget X' }, photo: '/serve/4846/base.png' }),
    })
    expect(res.updated).toEqual([wx])
    expect(readFileSync(wx, 'utf8')).toBe(
      '$uuid: E0\ntitle: Widget X\nphoto: /images/x.png\ncolor: red\n'
    )
  })

  it('⛔ a markdown record keeps its frontmatter and its body, and gains only its `$uuid`', () => {
    const md = join(dir, 'alice.md')
    const authored = '---\ntitle: Alice\nphoto: /images/x.png\n---\n\nShe builds **tools**.\n'
    writeFileSync(md, authored)
    backfillEntityUuids({
      index: [{ id: 'alice', slug: 'alice', sourceFile: md, format: 'md', declaration: product }],
      finalized: returned({
        title: { en: 'Alice' },
        photo: '/serve/4846/base.png',
        bio: 'She builds **tools**.\n',
      }),
    })
    expect(readFileSync(md, 'utf8')).toBe(authored.replace('---\n', '---\n$uuid: E0\n'))
  })

  it('warns on a finalized index with no matching submitted entity', () => {
    const res = backfillEntityUuids({ index: [], finalized: [{ index: 7, uuid: 'u' }] })
    expect(res.updated).toHaveLength(0)
    expect(res.warnings.some((w) => w.includes('index 7'))).toBe(true)
  })

  it('reports deferred when the matched entry has no source file', () => {
    const res = backfillEntityUuids({
      index: [{ id: 'a', slug: 'a', sourceFile: null }],
      finalized: [{ index: 0, uuid: 'u' }],
    })
    expect(res.deferred).toHaveLength(1)
    expect(res.deferred[0].id).toBe('a')
  })

  it('skips finalized entries that carry no uuid', () => {
    const res = backfillEntityUuids({
      index: [{ id: 'a', slug: 'a', sourceFile: join(dir, 'a.yml'), format: 'yaml' }],
      finalized: [{ index: 0 }],
    })
    expect(res.updated).toHaveLength(0)
    expect(res.warnings).toHaveLength(0)
  })
})

// ⭐ A pull writes a record in its schema's layout — by section when the schema has more
// than one section — and every section it holds, not the brief alone. ⛔ Until 2026-09-24
// it wrote the brief alone: a pulled `@std/article` markdown record came back with an empty
// body, and `article_body` gone from the file.
describe('renderEntityDocument — a record written by section comes back whole', () => {
  const articleDecl = {
    name: '@std/article',
    sections: {
      article: { brief: true, fields: { title: { type: 'string', localized: true }, date: { type: 'date' } } },
      article_body: {
        fields: {
          content: { type: 'json', format: 'richtext', localized: true },
          status: { type: 'string' },
          seo: { type: 'section', fields: { title: { type: 'string', localized: true } } },
        },
      },
    },
  }
  const doc = {
    $uuid: 'E1',
    $schema: '@std/article',
    article: { $uuid: 'r1', title: { en: 'Hello' }, date: '2026-05-12' },
    article_body: {
      $uuid: 'r2',
      status: 'draft',
      seo: { title: { en: 'SEO Hello' } },
      content: { en: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'The body.' }] }] } },
    },
  }

  it('markdown: every section by name, the body taken from the section that declares it', () => {
    const text = renderEntityDocument({ document: doc, declaration: articleDecl, format: 'md' })
    const [, front, body] = text.split('---\n')
    expect(yaml.load(front)).toEqual({
      $uuid: 'E1',
      article: { title: 'Hello', date: '2026-05-12' },
      article_body: { status: 'draft', seo: { title: 'SEO Hello' } },
    })
    expect(body.trim()).toBe('The body.')
  })

  it('yaml: the body stays a field of its section', () => {
    const obj = yaml.load(renderEntityDocument({ document: doc, declaration: articleDecl, format: 'yaml' }))
    expect(obj.article_body.content.trim()).toBe('The body.')
    expect(obj.article).toEqual({ title: 'Hello', date: '2026-05-12' })
  })

  it("a self-nesting list's `$children` come back under `children:`, each record's `$uuid` dropped", () => {
    const navDecl = {
      name: '@std/nav',
      sections: {
        items: {
          multiple: true,
          self_nesting: true,
          fields: { label: { type: 'string', localized: true }, href: { type: 'string' } },
        },
      },
    }
    const navDoc = {
      $uuid: 'N1',
      items: [
        { $uuid: 'i1', label: { en: 'Docs' }, href: '/docs', $children: [{ $uuid: 'i2', label: { en: 'API' }, href: '/api' }] },
      ],
    }
    const obj = yaml.load(renderEntityDocument({ document: navDoc, declaration: navDecl, format: 'yaml' }))
    expect(obj).toEqual({
      $uuid: 'N1',
      items: [{ label: 'Docs', href: '/docs', children: [{ label: 'API', href: '/api' }] }],
    })
  })

  it('a list of localized values is unwrapped element by element', () => {
    const decl = {
      name: '@acme/tagged',
      sections: { brief: { brief: true, fields: { labels: { type: 'string', multiple: true, localized: true } } } },
    }
    const obj = yaml.load(
      renderEntityDocument({ document: { brief: { labels: [{ en: 'one' }, { en: 'two' }] } }, declaration: decl, format: 'yaml' })
    )
    expect(obj).toEqual({ labels: ['one', 'two'] })
  })

  it("⛔ an entity holding none of its schema's sections is not written — the caller skips it", () => {
    expect(() => renderEntityDocument({ document: { $uuid: 'E9' }, declaration: articleDecl, format: 'md' })).toThrow(
      /holds none of its data schema's sections/
    )
  })
})

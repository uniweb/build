// Using Jest (built-in globals, no imports needed)
import { processQueries, writeQueryFiles } from '../src/site/query-processor.js'
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
// Derived, never re-spelled — the convention is pinned once, in
// `@uniweb/core`'s tests/data-paths.test.js.
import { DATA_DIR } from '@uniweb/core'

describe('Collection Processor', () => {
  let testDir

  beforeEach(() => {
    // Create a temporary test directory
    testDir = join(tmpdir(), `collection-test-${Date.now()}`)
    mkdirSync(testDir, { recursive: true })
  })

  afterEach(() => {
    // Clean up test directory
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true })
    }
  })

  // ⛔ THE 'NESTED RECORDS' BLOCK WAS DELETED, NOT MIGRATED. It exercised
  // recursion into subdirectories of a collection — a capability
  // `records/{schema}/` deliberately does not have, because that path declares
  // a model and nothing else. Placement moved to `records/folder.yml`, and the pool
  // reader refuses nesting outright (`entity-pool.test.js`).
  //
  // ⭐ Deleting it CLOSED a divergence rather than losing coverage: the sync lane
  // never followed that recursion, so a nested record built and rendered locally
  // while being silently absent from every push — which the sync-lane reader
  // itself warned about. One flat pool, both lanes.
  //
  // What survives is the slug-collision report, which the pool can still reach
  // via two extensions of one stem.
  describe('slug collisions inside a schema folder', () => {
    const writeRecord = (dir, name, title) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, name), `---\ntitle: ${title}\n---\n\nBody.\n`)
    }

    it('warns when two files in one schema folder share a slug', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const root = join(testDir, 'records', 'note')
      writeRecord(root, 'notes.md', 'From markdown')
      writeFileSync(join(root, 'notes.yml'), 'title: From yaml\n')
      await processQueries(testDir, { notes: { name: 'notes', schema: '@/note' } }, undefined, '/')
      const msg = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('named "notes"'))
      expect(msg).toBeTruthy()
      warn.mockRestore()
    })

    it('keeps both colliding records rather than silently dropping one', async () => {
      // Reporting is the remedy, not repair — only the author can decide which
      // record owns the slug, so the build must not choose for them.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const root = join(testDir, 'records', 'note')
      writeRecord(root, 'notes.md', 'From markdown')
      writeFileSync(join(root, 'notes.yml'), 'title: From yaml\n')
      const out = await processQueries(testDir, { notes: { name: 'notes', schema: '@/note' } }, undefined, '/')
      expect(out.notes).toHaveLength(2)
      warn.mockRestore()
    })

    it('every record in a flat pool carries the empty path', async () => {
      const root = join(testDir, 'records', 'flat')
      writeRecord(root, 'a.md', 'A')
      writeRecord(root, 'b.md', 'B')
      const out = await processQueries(
        testDir,
        { flat: { name: 'flat', schema: '@/flat' } },
        undefined,
        '/'
      )
      expect(out.flat.map((i) => i.$name).sort()).toEqual(['a', 'b'])
      expect(out.flat.every((i) => i.$branch === '')).toBe(true)
    })
  })

  describe('processQueries', () => {
    it('should process markdown files into collection items', async () => {
      // Create test library folder
      const contentDir = join(testDir, 'records', 'articles')
      mkdirSync(contentDir, { recursive: true })

      // Create test markdown file
      writeFileSync(join(contentDir, 'test-article.md'), `---
title: Test Article
date: 2025-01-15
author: Test Author
tags: [test, example]
---

## Introduction

This is a test article.
`)

      const collections = await processQueries(testDir, {
        articles: {
          schema: '@/articles',
          sort: 'date desc'
        }
      })

      expect(collections.articles).toBeDefined()
      expect(collections.articles).toHaveLength(1)

      const article = collections.articles[0]
      expect(article.$name).toBe('test-article')
      expect(article).not.toHaveProperty('slug')
      expect(article.title).toBe('Test Article')
      // The date as written — the build's YAML resolves no timestamps (it was a Date
      // until 2026-09-14, and `2025-01-15T00:00:00.000Z` once compiled)
      expect(article.date).toBe('2025-01-15')
      expect(article.author).toBe('Test Author')
      expect(article.tags).toEqual(['test', 'example'])
      expect(article.content).toBeDefined()
      expect(article.content.type).toBe('doc') // ProseMirror document
      expect(article.excerpt).toBeDefined()
    })

    it('should leave draft records out', async () => {
      const contentDir = join(testDir, 'records', 'articles')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'published.md'), `---
title: Published Article
---

Content here.
`)

      writeFileSync(join(contentDir, 'draft.md'), `---
title: Draft Article
draft: true
---

Draft content.
`)

      const collections = await processQueries(testDir, {
        articles: '@/articles'
      })

      expect(collections.articles).toHaveLength(1)
      expect(collections.articles[0].title).toBe('Published Article')
    })

    it('should apply where predicates', async () => {
      const contentDir = join(testDir, 'records', 'posts')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'post1.md'), `---
title: Post 1
category: tutorial
---
Content.
`)

      writeFileSync(join(contentDir, 'post2.md'), `---
title: Post 2
category: news
---
Content.
`)

      const collections = await processQueries(testDir, {
        posts: {
          schema: '@/posts',
          where: { category: 'tutorial' }
        }
      })

      expect(collections.posts).toHaveLength(1)
      expect(collections.posts[0].title).toBe('Post 1')
    })

    it('should sort items by field', async () => {
      const contentDir = join(testDir, 'records', 'items')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'a.md'), `---
title: A
order: 3
---
`)

      writeFileSync(join(contentDir, 'b.md'), `---
title: B
order: 1
---
`)

      writeFileSync(join(contentDir, 'c.md'), `---
title: C
order: 2
---
`)

      const collections = await processQueries(testDir, {
        items: {
          schema: '@/items',
          sort: 'order asc'
        }
      })

      expect(collections.items.map(i => i.title)).toEqual(['B', 'C', 'A'])
    })

    it('compiles every record — a query\'s limit is the runtime\'s, and its sort orders the file', async () => {
      const contentDir = join(testDir, 'records', 'posts')
      mkdirSync(contentDir, { recursive: true })

      for (let i = 1; i <= 5; i++) {
        writeFileSync(join(contentDir, `post${i}.md`), `---
title: Post ${i}
order: ${i}
---
`)
      }

      const collections = await processQueries(testDir, {
        posts: {
          schema: '@/posts',
          sort: 'order asc',
          limit: 3
        }
      })

      expect(collections.posts).toHaveLength(5)
      expect(collections.posts.map((p) => p.title)).toEqual(['Post 1', 'Post 2', 'Post 3', 'Post 4', 'Post 5'])
    })

    it('should handle missing collection folder gracefully', async () => {
      const collections = await processQueries(testDir, {
        articles: '@/nonexistent'
      })

      expect(collections.articles).toEqual([])
    })

    it('should return empty object for no collections config', async () => {
      const collections = await processQueries(testDir, null)
      expect(collections).toEqual({})
    })

    // ⛔ `route:` ON A QUERY IS RETIRED (2026-09-14): a record links to its query's page as
    // `$route`, filled at render time on every lane. The build baked `route:` into each
    // compiled record as `route` — overwriting an entity's own field of that name.
    it('⛔ refuses `route:` on a query, naming `$route` and `detailPage:`', async () => {
      await expect(processQueries(testDir, { articles: { schema: '@/articles', route: '/blog' } }))
        .rejects.toThrow(/queries\.articles: `route:` is retired\..*\$route.*detailPage/s)
    })

    it('bakes no link into a compiled record, and leaves an entity\'s own `route` field as the author wrote it', async () => {
      const contentDir = join(testDir, 'records', 'articles')
      mkdirSync(contentDir, { recursive: true })
      writeFileSync(join(contentDir, 'my-article.md'), `---\ntitle: My Article\nroute: north-trail\n---\n\nContent here.\n`)
      writeFileSync(join(contentDir, 'plain.md'), `---\ntitle: Plain\n---\n\nContent.\n`)

      const collections = await processQueries(testDir, { articles: { schema: '@/articles' } })
      const byTitle = Object.fromEntries(collections.articles.map((i) => [i.title, i]))
      expect(byTitle['My Article'].route).toBe('north-trail')
      expect(byTitle.Plain).not.toHaveProperty('route')
      expect(collections.articles.some((i) => '$route' in i)).toBe(false)
    })

    it('should not add route when route config is absent', async () => {
      const contentDir = join(testDir, 'records', 'items')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'item.md'), `---
title: Item
---

Content.
`)

      const collections = await processQueries(testDir, {
        items: '@/items'
      })

      expect(collections.items[0].route).toBeUndefined()
    })
  })

  describe('writeQueryFiles', () => {
    it('should write JSON files to public/data/', async () => {
      const collections = {
        articles: [
          { $name: 'test', title: 'Test Article' }
        ]
      }

      await writeQueryFiles(testDir, collections)

      const outputPath = join(testDir, 'public', DATA_DIR, 'articles.json')
      expect(existsSync(outputPath)).toBe(true)

      const content = JSON.parse(readFileSync(outputPath, 'utf-8'))
      expect(content).toHaveLength(1)
      expect(content[0].$name).toBe('test')
    })

    it('should handle empty collections', async () => {
      await writeQueryFiles(testDir, {})
      // Should not throw
    })

    // A static build copies public/data/ into dist/, so a query taken out of the site must take its
    // files with it, or every record in it stays published.
    describe('a query the site no longer declares', () => {
      const data = () => join(testDir, 'public', DATA_DIR)
      const both = (name) => [existsSync(join(data(), `${name}.json`)), existsSync(join(data(), name, 'a.json'))]

      it('has its list and its records removed on the next write', async () => {
        await writeQueryFiles(testDir, { alumni: [{ $name: 'a' }], people: [{ $name: 'a' }] })
        expect(both('alumni')).toEqual([true, true])

        await writeQueryFiles(testDir, { people: [{ $name: 'a' }] })
        expect(both('alumni')).toEqual([false, false])
        expect(both('people')).toEqual([true, true])
      })

      it('goes when the site declares no query at all', async () => {
        await writeQueryFiles(testDir, { alumni: [{ $name: 'a' }] })
        await writeQueryFiles(testDir, {})
        expect(both('alumni')).toEqual([false, false])
      })

      it('leaves a file no build wrote', async () => {
        mkdirSync(data(), { recursive: true })
        writeFileSync(join(data(), 'notes.json'), '{}')
        await writeQueryFiles(testDir, { people: [{ $name: 'a' }] })
        await writeQueryFiles(testDir, {})
        expect(existsSync(join(data(), 'notes.json'))).toBe(true)
      })

      it('never reaches outside public/data/, whatever the note says', async () => {
        writeFileSync(join(testDir, 'keep.json'), '{}')
        mkdirSync(join(testDir, '.uniweb'), { recursive: true })
        writeFileSync(join(testDir, '.uniweb', 'compiled-queries.json'), JSON.stringify({ queries: ['../../keep', '..'] }))
        await writeQueryFiles(testDir, { people: [{ $name: 'a' }] })
        expect(existsSync(join(testDir, 'keep.json'))).toBe(true)
        expect(existsSync(join(data(), 'people.json'))).toBe(true)
      })

      it('names, and leaves, what a query removed before the build kept its note left behind', async () => {
        mkdirSync(join(data(), 'faculty'), { recursive: true })
        writeFileSync(join(data(), 'faculty.json'), '[]')
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
          await writeQueryFiles(testDir, { people: [{ $name: 'a' }] })
          expect(warn.mock.calls.flat().join('\n')).toMatch(/holds the compiled files of "faculty", which this site doesn't declare.*delete faculty\.json and faculty\//s)
        } finally {
          warn.mockRestore()
        }
        expect(existsSync(join(data(), 'faculty.json'))).toBe(true)
      })
    })
  })

  // ⛔ A file holds ONE record, named by the file (ruled 2026-09-27 [Diego]); a list in a YAML or
  // JSON file, and a `slug:` naming a record, stop the build. Until then a list was one record per entry.
  describe('one record per file', () => {
    it('⛔ a top-level YAML list stops the build, naming the file and what to do', async () => {
      const contentDir = join(testDir, 'records', 'team')
      mkdirSync(contentDir, { recursive: true })
      writeFileSync(join(contentDir, 'all.yml'), '- name: Alice\n- name: Bob\n')
      await expect(processQueries(testDir, { team: '@/team' })).rejects.toThrow(
        /records\/team\/all\.yml holds a list of records\. A file holds one record, named by the file/
      )
    })

    it('⛔ a JSON list too', async () => {
      const contentDir = join(testDir, 'records', 'team')
      mkdirSync(contentDir, { recursive: true })
      writeFileSync(join(contentDir, 'all.json'), JSON.stringify([{ name: 'Alice' }]))
      await expect(processQueries(testDir, { team: '@/team' })).rejects.toThrow(/all\.json holds a list of records/)
    })

    it('⛔ a `slug:` that would name the record stops the build — its name is its file\'s', async () => {
      const contentDir = join(testDir, 'records', 'team')
      mkdirSync(contentDir, { recursive: true })
      writeFileSync(join(contentDir, 'alice.yml'), 'slug: alice-b\nname: Alice\n')
      await expect(processQueries(testDir, { team: '@/team' })).rejects.toThrow(
        /records\/team\/alice\.yml: `slug:` names nothing — a record's name is its file's name \("alice"\)/
      )
    })

    it('should preserve mapping-form YAML behavior (slug from filename)', async () => {
      const contentDir = join(testDir, 'records', 'team')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'alice.yml'), `name: Alice
role: engineer
`)

      const collections = await processQueries(testDir, {
        team: '@/team'
      })

      expect(collections.team).toHaveLength(1)
      expect(collections.team[0].$name).toBe('alice')
      expect(collections.team[0].name).toBe('Alice')
    })
  })

  describe('BibTeX collections', () => {
    it('should parse a .bib file into CSL-JSON items with id as slug', async () => {
      const contentDir = join(testDir, 'records', 'bibliography')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'refs.bib'), `@book{darwin1859,
  author = {Darwin, Charles},
  title = {On the Origin of Species},
  publisher = {John Murray},
  year = {1859}
}

@article{mendel1866,
  author = {Mendel, Gregor},
  title = {Versuche {\\"u}ber Pflanzenhybriden},
  journal = {Verhandlungen},
  year = {1866}
}
`)

      const collections = await processQueries(testDir, {
        bibliography: '@/bibliography'
      })

      expect(collections.bibliography).toHaveLength(2)

      const byId = Object.fromEntries(collections.bibliography.map(i => [i.id, i]))

      expect(byId.darwin1859.$name).toBe('darwin1859')
      expect(byId.darwin1859.type).toBe('book')
      expect(byId.darwin1859.title).toBe('On the Origin of Species')
      expect(byId.darwin1859.publisher).toBe('John Murray')
      expect(byId.darwin1859.author[0]).toEqual({ family: 'Darwin', given: 'Charles' })

      expect(byId.mendel1866.$name).toBe('mendel1866')
      expect(byId.mendel1866.type).toBe('article-journal')
      expect(byId.mendel1866.title).toContain('über')
    })

    it('should merge .bib and .yml entries in the same collection folder', async () => {
      const contentDir = join(testDir, 'records', 'bibliography')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'main.bib'), `@book{darwin1859,
  author = {Darwin, Charles},
  title = {On the Origin of Species},
  year = {1859}
}
`)

      writeFileSync(join(contentDir, 'wallace1858.yml'), `id: wallace1858
type: article-journal
author: "Wallace, Alfred"
title: "On the Tendency of Varieties"
year: 1858
`)

      const collections = await processQueries(testDir, {
        bibliography: '@/bibliography'
      })

      const slugs = collections.bibliography.map(i => i.$name).sort()
      expect(slugs).toEqual(['darwin1859', 'wallace1858'])
    })

    it('should merge entries from multiple .bib files in the same folder', async () => {
      const contentDir = join(testDir, 'records', 'bibliography')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'primary.bib'), `@book{darwin1859,
  author = {Darwin, Charles},
  title = {On the Origin of Species},
  year = {1859}
}
`)

      writeFileSync(join(contentDir, 'secondary.bib'), `@article{wallace1858,
  author = {Wallace, Alfred Russel},
  title = {On the Tendency of Varieties},
  journal = {Journal of the Linnean Society},
  year = {1858}
}

@book{lyell1830,
  author = {Lyell, Charles},
  title = {Principles of Geology},
  year = {1830}
}
`)

      const collections = await processQueries(testDir, {
        bibliography: '@/bibliography'
      })

      expect(collections.bibliography).toHaveLength(3)
      const slugs = collections.bibliography.map(i => i.$name).sort()
      expect(slugs).toEqual(['darwin1859', 'lyell1830', 'wallace1858'])
    })

    it('should name each BibTeX record file by its cite key', async () => {
      const contentDir = join(testDir, 'records', 'bibliography')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'refs.bib'), `@book{darwin1859,
  author = {Darwin, Charles},
  title = {On the Origin of Species},
  year = {1859}
}
`)

      const collections = await processQueries(testDir, {
        bibliography: {
          schema: '@/bibliography'
        }
      })

      await writeQueryFiles(testDir, collections, {
        bibliography: {
          schema: '@/bibliography'
        }
      })

      const recordPath = join(testDir, 'public', DATA_DIR, 'bibliography', 'darwin1859.json')
      expect(existsSync(recordPath)).toBe(true)

      const record = JSON.parse(readFileSync(recordPath, 'utf-8'))
      expect(record.author[0].family).toBe('Darwin')
    })
  })

  describe('excerpt extraction', () => {
    it('should auto-extract excerpt from content', async () => {
      const contentDir = join(testDir, 'records', 'posts')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'post.md'), `---
title: Post
---

This is the first paragraph of the article that should become the excerpt.

This is the second paragraph.
`)

      const collections = await processQueries(testDir, {
        posts: '@/posts'
      })

      expect(collections.posts[0].excerpt).toContain('first paragraph')
    })

    // ⛔ Until 2026-09-26 blocks joined with nothing: "…the excerpt.This is the second…".
    it('separates the body’s blocks with a space, and runs a paragraph’s marks on', async () => {
      const contentDir = join(testDir, 'records', 'posts')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'post.md'), `---
title: Post
---

# Flood

The river *rose*.
It was night.

- Everyone was safe.
`)

      const collections = await processQueries(testDir, {
        posts: '@/posts'
      })

      expect(collections.posts[0].excerpt).toBe('Flood The river rose. It was night. Everyone was safe.')
    })

    it('should prefer explicit excerpt from frontmatter', async () => {
      const contentDir = join(testDir, 'records', 'posts')
      mkdirSync(contentDir, { recursive: true })

      writeFileSync(join(contentDir, 'post.md'), `---
title: Post
excerpt: Custom excerpt here
---

This is the body content.
`)

      const collections = await processQueries(testDir, {
        posts: '@/posts'
      })

      expect(collections.posts[0].excerpt).toBe('Custom excerpt here')
    })
  })

  // ⭐ A question with no `sort` answers in FOLDER-TREE ORDER (ruled 2026-09-27 [Diego]) —
  // depth-first over the tree `records/folder.yml` builds, which is the tree a push places in a
  // backend's folder: each folder's records and folders as they sit, every unplaced record at the
  // top after the folders. ⛔ Until then this lane answered in directory-walk order.
  describe('folder-tree order', () => {
    const write = () => {
      const notes = join(testDir, 'records', 'note')
      mkdirSync(notes, { recursive: true })
      for (const n of ['a', 'b', 'c', 'd']) writeFileSync(join(notes, `${n}.yml`), `title: ${n.toUpperCase()}\n`)
      writeFileSync(
        join(testDir, 'records', 'folder.yml'),
        [
          '- folder: people',
          '  records:',
          '    - folder: math',
          '      records:',
          '        - note/c.yml',
          '    - note/a.yml',
          '- folder: archive',
          '  records:',
          '    - note/d.yml',
        ].join('\n') + '\n'
      )
    }

    it('answers depth-first, a folder\'s records where the folder sits, unplaced records last', async () => {
      write()
      const { notes } = await processQueries(testDir, { notes: { schema: '@/note' } }, undefined, '/')
      expect(notes.map((r) => r.$name)).toEqual(['c', 'a', 'd', 'b'])
      expect(notes.map((r) => r.$branch)).toEqual(['people/math', 'people', 'archive', ''])
    })

    it('a sort re-orders it; a limit is not baked, so the file keeps the tree order whole', async () => {
      write()
      const { first, sorted } = await processQueries(
        testDir,
        { first: { schema: '@/note', limit: 2 }, sorted: { schema: '@/note', sort: 'title' } },
        undefined,
        '/'
      )
      expect(first.map((r) => r.$name)).toEqual(['c', 'a', 'd', 'b'])
      expect(sorted.map((r) => r.$name)).toEqual(['a', 'b', 'c', 'd'])
    })
  })
})

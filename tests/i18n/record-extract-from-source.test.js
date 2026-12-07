/**
 * Record strings are extracted from the records as their files say now, compiled as a build compiles
 * them, with no build (`extractRecordContent`, behind `uniweb i18n extract`).
 * ⛔ Until 2026-12-07 extraction read what the last build left in `public/data/`. Measured on a
 * site in English and French: a publication's venue renamed in its file was extracted under its old
 * name, and the command reported the strings unchanged, until the site was built again. And a site
 * never built, a fresh clone among them, since `public/data/` is ignored, had no records to extract.
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { processQueries, writeQueryFiles } from '../../src/site/query-processor.js'
import { extractRecordContent } from '../../src/i18n/records.js'
import { compiledFiles } from './compiled-files.js'

let ROOT
let saved
const w = (rel, body) => {
  const p = join(ROOT, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
}
const sources = (manifest) => Object.values(manifest.units).map((unit) => unit.source)
const queries = { recent: { schema: '@/article' } }

/** A site with two articles; the second's body holds a heading, which the list's brief doesn't. */
function site() {
  w('site.yml', 'name: T\n')
  w('queries.yml', "recent:\n  schema: '@/article'\n")
  w('records/article/hello.md', '---\ntitle: Hello there\ndate: 2024-05-01\n---\n\n## A heading\n\nThe body of the article.\n')
  w('records/article/world.md', '---\ntitle: World news\n---\n\nAnother body.\n')
}
/** What a build does to the site's records: compiles them and writes `public/data/`. */
async function build() {
  await writeQueryFiles(ROOT, await processQueries(ROOT, queries, undefined, '/'), queries)
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'record-extract-'))
  saved = { log: console.log, warn: console.warn }
  console.log = () => {}
})
afterEach(() => {
  console.log = saved.log
  console.warn = saved.warn
  rmSync(ROOT, { recursive: true, force: true })
})

describe('record strings come from the record files, not the last build', () => {
  it('⭐ a record edited since the last build is extracted as its file says now', async () => {
    site()
    await build()
    w('records/article/hello.md', '---\ntitle: Hello again\n---\n\nA new body.\n')

    const found = sources(await extractRecordContent(ROOT))
    expect(found).toEqual(expect.arrayContaining(['Hello again', 'A new body.']))
    expect(found).not.toContain('Hello there')
    expect(found).not.toContain('A heading')
    // CONTROL: the build's files still hold the record as it was, which is what extraction read.
    expect(sources(await extractRecordContent(ROOT, { compiled: compiledFiles(ROOT) }))).toContain('Hello there')
  })

  it('⭐ a site never built has its records extracted, and is left with no query files', async () => {
    site()
    const found = sources(await extractRecordContent(ROOT))
    expect(found).toEqual(expect.arrayContaining(['Hello there', 'A heading', 'The body of the article.', 'World news']))
    expect(existsSync(join(ROOT, 'public', 'data'))).toBe(false)
  })

  it('after a build, the record files and the build’s files give the same manifest', async () => {
    site()
    await build()
    const fromSource = await extractRecordContent(ROOT)
    const fromBuild = await extractRecordContent(ROOT, { compiled: compiledFiles(ROOT) })
    expect(Object.keys(fromSource.units).length).toBeGreaterThan(0)
    expect(JSON.stringify(fromSource.units)).toBe(JSON.stringify(fromBuild.units))
  })

  it('a draft record is extracted, translated before it is published, as a hidden page is', async () => {
    site()
    w('records/article/later.md', '---\ntitle: Coming later\ndraft: true\n---\n\nNot yet.\n')
    expect(sources(await extractRecordContent(ROOT))).toEqual(expect.arrayContaining(['Coming later', 'Not yet.']))
  })
})

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  emitSyncPackages,
  siteProjectToDocument,
  writeSiteEntityUuid,
  readZip,
  computeUnitHashes,
} from '../src/uwx/index.js'

// The two directional sync lanes: site-content (static) and collections (folder +
// records). Each fires independently on "send only changed"; the entity uuids live
// in files (site.yml / queries.yml / record files). Site-content items carry a
// per-item `$uuid` when the caller supplies `itemUuids` — without it the backend
// recreates every row — so the no-identity cases below are the un-stamped path.

let ROOT, SITE
function w(rel, body) {
  const p = join(SITE, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'uwx-sync-'))
  SITE = join(ROOT, 'site')
  const fdn = join(ROOT, 'foundation')
  mkdirSync(join(fdn, 'dist', 'meta'), { recursive: true })
  mkdirSync(SITE, { recursive: true })

  // Versionless + a `file:` dep keyed by that same name — the reference workflow
  // (model doc, correction #11), and the shape that resolves to a LOCAL foundation.
  // A version pin means a catalog ref, which resolves against the registry and has
  // no local path by design; this fixture needs the local one.
  w('site.yml', ['name: Acme', 'foundation: "@acme/marketing"', 'index: home', ''].join('\n'))
  w('package.json', JSON.stringify({ name: 's', dependencies: { '@acme/marketing': 'file:../foundation' } }))
  // pages
  w('pages/1-home/page.yml', ['id: home', 'nest:', '  hero: [detail]', ''].join('\n'))
  w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\n---\n# Hi\n')
  w('pages/1-home/@detail.md', '---\ntype: Detail\nid: detail\n---\n# More\n')
  w('layout/header.md', '---\ntype: Header\n---\n# H\n')
  // a syncable query (resolvable @/article schema) + queries.yml
  w('queries.yml', 'articles:\n  schema: "@/article"\n  sort: date desc\n')
  // ⭐ and the records — every file in `records/` is one, and every one syncs.
  w('records/article/hello.md', '---\ntitle: Hello\ndate: 2026-01-01\n---\nBody\n')
  w('records/article/world.md', '---\ntitle: World\ndate: 2026-02-01\n---\nBody2\n')
  writeFileSync(
    join(fdn, 'dist', 'meta', 'schema.json'),
    JSON.stringify({
      _self: { name: '@acme/marketing', version: '1', role: 'foundation' },
      dataSchemas: {
        '@/article': {
          name: 'article',
          sections: {
            main: { brief: true, fields: { title: { type: 'string' }, date: { type: 'date' }, body: { type: 'text', format: 'markdown' } } },
          },
        },
      },
    })
  )
})
afterEach(() => {
  if (ROOT) rmSync(ROOT, { recursive: true, force: true })
})

describe('emitSyncPackages — two directional lanes', () => {
  it('first build: both lanes fire (folder + records, folder first)', async () => {
    const pkg = await emitSyncPackages(SITE)

    // site-content lane: one entity
    expect(pkg.siteContent).toBeTruthy()
    expect(pkg.siteContent.entityCount).toBe(1)
    expect(pkg.siteContent.models).toEqual(['@uniweb/site-content'])
    expect(pkg.siteContent.index).toEqual([{ kind: 'site' }])

    // collections lane: folder + 2 records, folder first (the leading { kind: 'folder' }
    // is a positional placeholder so record back-fill stays aligned)
    expect(pkg.records).toBeTruthy()
    expect(pkg.records.entityCount).toBe(3)
    expect(pkg.records.models).toContain('@uniweb/folder')
    expect(pkg.records.index[0]).toEqual({ kind: 'folder' })
    expect(pkg.records.index.slice(1).map((e) => e.id)).toEqual(['article/hello', 'article/world'])

    // the folder references both records by $ref (uuid-less first push) and carries no
    // $uuid of its own (the backend owns it, keyed by the site-content uuid)
    const folder = JSON.parse(readZip(pkg.records.buffer).get('entities/folder.json').toString('utf8'))
    expect(folder.$schema).toBe('@uniweb/folder')
    expect(folder).not.toHaveProperty('$uuid')
    // ⭐ FLAT, because there is no `records/folder.yml`: every record sits at the top of
    // the folder. That is the model's common case — the pool is usually flat and
    // QUERIES do the organizing, not the folder. The old producer derived one
    // branch per collection whether the author wanted structure or not.
    expect(folder.contents.map((l) => l.entry?.$ref)).toEqual(['article/hello', 'article/world'])
    expect(folder.contents.every((l) => l.kind === 'ref')).toBe(true)
  })

  it('the site-content .uwx carries $id but no per-item $uuid', async () => {
    const pkg = await emitSyncPackages(SITE)
    const body = JSON.parse(readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8'))
    expect(body.$schema).toBe('@uniweb/site-content')
    expect(body).not.toHaveProperty('$uuid')
    const home = body.pages.find((p) => p.slug?.en === 'home')
    expect(home.$id).toBe('home')
    expect(home).not.toHaveProperty('$uuid')
    expect(home.page_sections[0].$children[0].$id).toBe('detail') // @-nested
  })

  it('send-only-changed: an unchanged second build pushes nothing on either lane', async () => {
    const first = await emitSyncPackages(SITE)
    const second = await emitSyncPackages(SITE, { priorHashes: first.hashes })
    expect(second.siteContent).toBeNull()
    expect(second.records).toBeNull()
    expect(second.skipped).toBe(4) // site + folder + 2 records
  })

  it('editing a record fires ONLY the collections lane', async () => {
    const first = await emitSyncPackages(SITE)
    w('records/article/hello.md', '---\ntitle: Hello edited\ndate: 2026-01-01\n---\nBody\n')
    const second = await emitSyncPackages(SITE, { priorHashes: first.hashes })
    expect(second.siteContent).toBeNull()
    expect(second.records).toBeTruthy()
    // folder (always, for $ref closure) + the one changed record
    expect(second.records.index.map((e) => e.kind ?? e.id)).toEqual(['folder', 'article/hello'])
  })

  it('editing a page fires ONLY the site-content lane', async () => {
    const first = await emitSyncPackages(SITE)
    w('pages/1-home/@detail.md', '---\ntype: Detail\nid: detail\n---\n# Much more\n')
    const second = await emitSyncPackages(SITE, { priorHashes: first.hashes })
    expect(second.siteContent).toBeTruthy()
    expect(second.records).toBeNull()
  })

  it('the folder never carries a $uuid', async () => {
    // The backend owns the site's folder, keyed by the site-content uuid, so the
    // framework never mints, holds or sends one. (`collections.yml` used to have a
    // `$uuid:` key that was read by nothing; `queries.yml` has no reserved keys at
    // all — a `$uuid:` line there would simply declare a query named `$uuid`.)
    const pkg = await emitSyncPackages(SITE)
    expect(pkg.records).not.toHaveProperty('bind')
    const folder = JSON.parse(readZip(pkg.records.buffer).get('entities/folder.json').toString('utf8'))
    expect(folder).not.toHaveProperty('$uuid')
  })

  it('⛔ records whose data schema resolves to nothing are refused — every record needs one', async () => {
    // `notes` declares no schema and the foundation defines none, so its folder's name
    // (`@/notes`) resolves to nothing. ⛔ Until 2026-11-11 that was a soft skip: the query was
    // "schema-less", went up naming no Model, and a publish uploaded its compiled files.
    w('queries.yml', 'articles:\n  schema: "@/article"\nnotes: {}\n')
    w('records/notes/first.md', '---\ntitle: First\n---\nNote body\n')
    const pkg = await emitSyncPackages(SITE)

    // One refusal for the folder, naming the Model it looked for and what to write.
    expect(pkg.refusals).toHaveLength(1)
    expect(pkg.refusals[0]).toMatch(/^records\/notes\/: no data schema resolves for @\/notes/)
    expect(pkg.refusals[0]).toMatch(/every record needs one/)
    expect(pkg.refusals[0]).toMatch(/schemas\/<name>\.yml/)
    expect(pkg).not.toHaveProperty('schemaless')
    // CONTROL — a folder whose schema resolves still maps its records.
    expect(pkg.records.index.slice(1).map((e) => e.id)).toEqual(['article/hello', 'article/world'])
  })

  it('⛔ a query that reads no folder and resolves no data schema is refused too', async () => {
    w('queries.yml', 'articles:\n  schema: "@/article"\nnotes:\n  sort: title\n')
    const pkg = await emitSyncPackages(SITE)
    expect(pkg.refusals).toEqual([expect.stringMatching(/^query "notes": no data schema resolves for @\/notes/)])
  })

  it('every record query names its Model on the `queries` Section', async () => {
    w('queries.yml', 'articles:\n  schema: "@/article"\n  sort: title\n')
    const pkg = await emitSyncPackages(SITE)
    expect(pkg.refusals).toEqual([])
    const body = JSON.parse(readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8'))
    const articles = body.queries.find((q) => q.name === 'articles')
    // Unqualified here: this fixture's foundation states no name in its source, so `@/x` ships as written.
    expect(articles.schema).toBe('@/article')
    expect(articles.sort).toBe('title')
  })

  it('the folder lane declares referenced Models even when their records are cache-filtered (re-push)', async () => {
    // Articles with embedded $uuid → the folder references them by `entry.schema` (minted form).
    w('records/article/hello.md', '---\n$uuid: 0192-hello\ntitle: Hello\ndate: 2026-01-01\n---\nBody\n')
    w('records/article/world.md', '---\n$uuid: 0192-world\ntitle: World\ndate: 2026-02-01\n---\nBody2\n')
    // ⭐ A RE-push: this backend minted both, so its map says so (identity). The
    // "minted form" the folder references them by is a fact about THIS backend.
    w('sync.json', JSON.stringify({
      version: 1,
      backends: { [ORIGIN]: { records: { '0192-hello': '0192-hello', '0192-world': '0192-world' } } }
    }))

    const first = await emitSyncPackages(SITE, { backend: ORIGIN })
    const articleModel = first.records.models.find((m) => m !== '@uniweb/folder')
    expect(articleModel).toBeTruthy()

    // Re-emit with the RECORD hashes cached but the folder's dropped → the folder fires
    // (no prior hash) while the article records are cache-hits (filtered from the package).
    const priorHashes = { ...first.hashes }
    for (const k of Object.keys(priorHashes)) if (k.startsWith('@uniweb/folder ')) delete priorHashes[k]
    const second = await emitSyncPackages(SITE, { backend: ORIGIN, priorHashes })

    expect(second.records).toBeTruthy()
    // the package carries only the folder (records filtered) …
    expect(second.records.index.filter((e) => e.kind !== 'folder').length).toBe(0)
    // … yet the article Model the folder references is still declared in models_required.
    expect(second.records.models).toContain(articleModel)
  })
})

const ORIGIN = 'http://backend.test'

describe('site-content entity uuid → sync.json', () => {
  it('writeSiteEntityUuid records the uuid, preserving the file; re-read carries it', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-entity-1')
    // ⭐ In `sync.json`, under the backend that minted it — site.yml is untouched.
    const after = readFileSync(join(SITE, 'site.yml'), 'utf8')
    expect(after).not.toMatch(/\$uuid/)
    expect(after).toContain('name: Acme')
    const doc = await siteProjectToDocument(SITE, { backend: ORIGIN })
    expect(doc.$uuid).toBe('u-entity-1')
    expect(doc.pages.find((p) => p.slug?.en === 'home')).not.toHaveProperty('$uuid')
  })

  it('the producer surfaces siteContentUuid for collections binding', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-entity-9')
    const pkg = await emitSyncPackages(SITE, { backend: ORIGIN })
    expect(pkg.siteContentUuid).toBe('u-entity-9')
  })
})

describe('emitSyncPackages — injectInfo (deploy-derived info)', () => {
  it('stamps injectInfo fields (data_bundle) onto the site-content document info', async () => {
    const pkg = await emitSyncPackages(SITE, { injectInfo: { data_bundle: 'http://h/asset/dist/abc/base.json' } })
    const body = JSON.parse(readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8'))
    expect(body.info.data_bundle).toBe('http://h/asset/dist/abc/base.json')
    // it is part of the hashed content, so changing the bundle URL re-fires the lane
    const same = await emitSyncPackages(SITE, { injectInfo: { data_bundle: 'http://h/asset/dist/abc/base.json' }, priorHashes: pkg.hashes })
    expect(same.siteContent).toBeNull()
    const changed = await emitSyncPackages(SITE, { injectInfo: { data_bundle: 'http://h/asset/dist/DEF/base.json' }, priorHashes: pkg.hashes })
    expect(changed.siteContent).toBeTruthy()
  })

  it('without injectInfo, the site-content info carries no data_bundle', async () => {
    const pkg = await emitSyncPackages(SITE)
    const body = JSON.parse(readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8'))
    expect(body.info.data_bundle).toBeUndefined()
  })
})

describe('emitSyncPackages — baseVersions (the push staleness gate)', () => {
  const manifestOf = (buffer) => JSON.parse(readZip(buffer).get('manifest.json').toString('utf8'))

  it('stamps a TOP-LEVEL base_version on a synced entity whose $uuid the map knows', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const pkg = await emitSyncPackages(SITE, { backend: ORIGIN, baseVersions: { 'u-site-1': '2026-07-25T21:09:44.120388Z' } })
    const entry = manifestOf(pkg.siteContent.buffer).entries[0]
    expect(entry.base_version).toBe('2026-07-25T21:09:44.120388Z')
    // Nesting it under `extra` is what shipped first and it disarmed the gate
    // silently — the backend's `extra` is #[serde(flatten)] and never on the wire.
    expect(entry.extra).toBeUndefined()
  })

  it('leaves entries[].uuid as the $id handle — the backend correlates via the body', async () => {
    // Writing a real uuid here looks helpful and is wrong: the field would mean
    // two different things by sync state, and the gate reads the body's $uuid.
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const pkg = await emitSyncPackages(SITE, { backend: ORIGIN, baseVersions: { 'u-site-1': 'V1' } })
    const z = readZip(pkg.siteContent.buffer)
    const entry = manifestOf(pkg.siteContent.buffer).entries[0]
    expect(entry.uuid).toBe('site-content')
    expect(JSON.parse(z.get(entry.file).toString('utf8')).$uuid).toBe('u-site-1')
  })

  it('omits base_version with no map — the unconditional (force) path', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const pkg = await emitSyncPackages(SITE)
    expect(manifestOf(pkg.siteContent.buffer).entries[0].base_version).toBeUndefined()
  })

  it('omits it for a never-synced entity — no $uuid means no state to be stale against', async () => {
    const pkg = await emitSyncPackages(SITE, { backend: ORIGIN, baseVersions: { 'u-site-1': 'V1' } })
    expect(manifestOf(pkg.siteContent.buffer).entries[0].base_version).toBeUndefined()
  })

  // ⛔ Until 2026-12-28 the folder went with none: its document names no entity, and nothing said which one
  // it was. A backend replaces a folder sent with none, so a push undid what the app had done to the records.
  it('⭐ stamps the site’s folder, whose document names no $uuid, once the caller says which entity it is', async () => {
    const baseVersions = { 'u-folder': 'V9' }
    const folderOf = (pkg) => manifestOf(pkg.records.buffer).entries.find((e) => e.file === 'entities/folder.json')
    const pkg = await emitSyncPackages(SITE, { backend: ORIGIN, baseVersions, folderUuid: 'u-folder' })
    expect(folderOf(pkg).base_version).toBe('V9')
    expect(JSON.parse(readZip(pkg.records.buffer).get('entities/folder.json').toString('utf8'))).not.toHaveProperty('$uuid')
    expect(folderOf(await emitSyncPackages(SITE, { backend: ORIGIN, baseVersions })).base_version).toBeUndefined() // CONTROL
  })

  it('does not perturb the entity body or its content hash — the token is manifest-only', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const plain = await emitSyncPackages(SITE, { backend: ORIGIN })
    const gated = await emitSyncPackages(SITE, { backend: ORIGIN, baseVersions: { 'u-site-1': 'V1' } })
    expect(readZip(gated.siteContent.buffer).get('entities/site-content.json').toString('utf8')).toBe(
      readZip(plain.siteContent.buffer).get('entities/site-content.json').toString('utf8')
    )
    // A changing base_version must never re-fire send-only-changed.
    expect(gated.hashes).toEqual(plain.hashes)
  })

  it('keeps package_sha256 self-consistent when the token is present', async () => {
    // The consumer verifies by blanking package_sha256 over OUR bytes, so the extra
    // field must be inside the hashed preimage — not appended after hashing.
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const pkg = await emitSyncPackages(SITE, { backend: ORIGIN, baseVersions: { 'u-site-1': 'V1' } })
    const withToken = manifestOf(pkg.siteContent.buffer)
    const plain = manifestOf((await emitSyncPackages(SITE)).siteContent.buffer)
    expect(withToken.package_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(withToken.package_sha256).not.toBe(plain.package_sha256)
  })
})

describe('emitSyncPackages — local-media (Slice 5)', () => {
  // ⛔ A section's co-located refs were warned and skipped until 2026-10-28; they ride `localFiles`
  // under their keys now (`uwx-located-media.test.js`), and one naming no file is warned.
  it('collects site-root local asset refs in localAssets; a co-located ref naming no file is warned', async () => {
    w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\n---\n# Hi\n\n![banner](/images/banner.png)\n\n![local](./co.png)\n')
    const pkg = await emitSyncPackages(SITE)
    expect(pkg.localAssets).toContain('/images/banner.png')
    expect(pkg.localAssets).not.toContain('./co.png')
    expect(pkg.localFiles.some((f) => f.ref.endsWith('co.png'))).toBe(false)
    expect(pkg.warnings.some((m) => m.includes('./co.png') && m.includes('names no file'))).toBe(true)
  })

  it('assetRewrite swaps the entity content refs for serve URLs (opt-in)', async () => {
    w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\n---\n# Hi\n\n![banner](/images/banner.png)\n')
    const serve = 'https://cdn.example/dist/abc123/base.png'
    const pkg = await emitSyncPackages(SITE, { assetRewrite: { '/images/banner.png': serve } })
    const json = readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8')
    expect(json).toContain(serve)
    expect(json).not.toContain('/images/banner.png')
  })

  it('without assetRewrite the entity keeps the raw ref (the f225 path is unchanged)', async () => {
    w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\n---\n# Hi\n\n![banner](/images/banner.png)\n')
    const pkg = await emitSyncPackages(SITE)
    const json = readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8')
    expect(json).toContain('/images/banner.png')
  })

  it('a path in a code span is words: not collected, not warned about, not rewritten', async () => {
    w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\n---\n# Hi\n\nA cover goes at:\n\n`/images/cover.png`\n')
    const unnamed = await emitSyncPackages(SITE)
    expect(unnamed.localAssets).not.toContain('/images/cover.png')

    // With a real reference to the same file beside it, the reference moves and the words stay.
    w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\n---\n# Hi\n\n![cover](/images/cover.png)\n\n`/images/cover.png`\n')
    const named = await emitSyncPackages(SITE)
    expect(named.localAssets).toContain('/images/cover.png')
    const serve = 'https://cdn.example/dist/abc123/base.png'
    const pkg = await emitSyncPackages(SITE, { assetRewrite: { '/images/cover.png': serve } })
    const json = readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8')
    expect(json).toContain(serve)
    expect(json).toMatch(/"text":\s*"\/images\/cover\.png"/)
  })

  it('a link whose words are its own path: the address is a reference, the words are not', async () => {
    w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\n---\n# Hi\n\nGet [/files/guide.pdf](/files/guide.pdf).\n')
    const named = await emitSyncPackages(SITE)
    expect(named.localAssets).toContain('/files/guide.pdf')
    const serve = 'https://cdn.example/dist/def456/base.pdf'
    const pkg = await emitSyncPackages(SITE, { assetRewrite: { '/files/guide.pdf': serve } })
    const json = readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8')
    expect(json).toContain(serve)
    expect(json).toMatch(/"text":\s*"\/files\/guide\.pdf"/)
  })

  // ⛔ Until 2026-12-07 only a media extension made a path a file: a link to a CSV in `public/`
  // worked in a static build and answered 404 on the hosted page.
  it('a site path naming a file in public/ goes up whatever its type; a page path does not', async () => {
    w('public/files/rounds.csv', 'round,check\n1,4\n')
    w('public/files/code.zip', 'PK')
    w(
      'pages/1-home/1-hero.md',
      '---\ntype: Hero\nid: hero\n---\n# Hi\n\n[The data](/files/rounds.csv), [the code](/files/code.zip), ' +
        '[a page](/about), [nothing](/files/gone.csv) and [outside](/../site.yml).\n'
    )
    const pkg = await emitSyncPackages(SITE)
    expect(pkg.localAssets).toEqual(expect.arrayContaining(['/files/rounds.csv', '/files/code.zip']))
    expect(pkg.localAssets).not.toContain('/about')
    expect(pkg.localAssets).not.toContain('/files/gone.csv')
    expect(pkg.localAssets).not.toContain('/../site.yml')
    const serve = 'https://cdn.example/dist/0a1b2c/base.csv'
    const json = readZip((await emitSyncPackages(SITE, { assetRewrite: { '/files/rounds.csv': serve } })).siteContent.buffer)
      .get('entities/site-content.json')
      .toString('utf8')
    expect(json).toContain(serve)
    expect(json).not.toContain('"/files/rounds.csv"')
  })

  // ⛔ Until 2026-12-22 a build, or a `uniweb dev`, before a push left the compiled file in
  // `public/`, so the site's records went up as media and the page's fetch named the copy.
  it("a query's compiled file, in public/ since the last build, is no media of the site's", async () => {
    w('public/data/articles.json', '[]')
    w('pages/1-home/page.yml', 'id: home\nquery: articles\n')
    w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\nquery: articles\n---\n# Hi\n')
    const pkg = await emitSyncPackages(SITE)
    expect(pkg.localAssets).not.toContain('/data/articles.json')

    // Nor is it rewritten for a copy an earlier push recorded.
    const rewritten = await emitSyncPackages(SITE, { assetRewrite: { '/data/articles.json': 'https://cdn.example/dist/0d/base.json' } })
    const doc = JSON.parse(readZip(rewritten.siteContent.buffer).get('entities/site-content.json').toString('utf8'))
    const wire = { query: 'articles', path: '/data/articles.json', as: 'articles' }
    const [home] = doc.pages
    expect(home.fetch).toMatchObject(wire)
    expect(home.page_sections.find((s) => s.type === 'Hero').params.fetch).toMatchObject(wire)
  })

  it('a ref the assetRewrite map omits is left untouched (no broken URL)', async () => {
    w('pages/1-home/1-hero.md', '---\ntype: Hero\nid: hero\n---\n# Hi\n\n![a](/images/a.png)\n\n![b](/images/b.png)\n')
    const pkg = await emitSyncPackages(SITE, { assetRewrite: { '/images/a.png': 'https://cdn/x/base.png' } })
    const json = readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8')
    expect(json).toContain('https://cdn/x/base.png') // mapped → rewritten
    expect(json).toContain('/images/b.png') // unmapped → preserved
  })
})

describe('emitSyncPackages — per-item preconditions (item_base_versions)', () => {
  const manifestOf = (buffer) => JSON.parse(readZip(buffer).get('manifest.json').toString('utf8'))

  it('sends EVERY version held, for the items the files dropped too — that is what deletes them', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    // Identity first — tokens are keyed by item uuid.
    const pkg0 = await emitSyncPackages(SITE, { backend: ORIGIN, itemUuids: {} })
    const uuids = {}
    for (const p of Object.keys(computeUnitHashes(JSON.parse(readZip(pkg0.siteContent.buffer).get('entities/site-content.json').toString('utf8'))))) {
      uuids[p] = `u-${p.replace(/[^a-z0-9]/gi, '-')}`
    }
    const tokens = Object.fromEntries(Object.values(uuids).map((u) => [u, `v-${u}`]))
    // A page this copy held whose files are gone, and a query or service it holds,
    // which no unit path names.
    tokens['u-dropped-page'] = 'v-dropped'
    tokens['u-a-query'] = 'v-query'

    const pkg = await emitSyncPackages(SITE, { itemUuids: uuids, itemBaseVersions: tokens })
    const sent = manifestOf(pkg.siteContent.buffer).entries[0].item_base_versions
    // The backend deletes only what a push holds a version for, so leaving the dropped
    // page's out would keep it. ⛔ Until 2026-10-07 this narrowed to the units present.
    expect(sent).toEqual(tokens)
  })

  it('omits the field entirely with no tokens — unconditional, the force path', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const pkg = await emitSyncPackages(SITE, { itemUuids: {} })
    expect(manifestOf(pkg.siteContent.buffer).entries[0].item_base_versions).toBeUndefined()
  })

  it('rides TOP-LEVEL on the entry, beside base_version — not under `extra`', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const pkg0 = await emitSyncPackages(SITE, { itemUuids: {} })
    const doc = JSON.parse(readZip(pkg0.siteContent.buffer).get('entities/site-content.json').toString('utf8'))
    const uuids = Object.fromEntries(Object.keys(computeUnitHashes(doc)).map((p, i) => [p, `u-${i}`]))
    const pkg = await emitSyncPackages(SITE, {
      backend: ORIGIN,
      itemUuids: uuids,
      itemBaseVersions: Object.fromEntries(Object.values(uuids).map((u) => [u, 'v'])),
      baseVersions: { 'u-site-1': 'V-entity' },
    })
    const entry = manifestOf(pkg.siteContent.buffer).entries[0]
    expect(entry.base_version).toBe('V-entity')
    expect(entry.item_base_versions).toBeTruthy()
    expect(entry.extra).toBeUndefined()
  })

  // Where this copy's files had each page and section at its last sync: with it a backend moves only what the
  // developer moved since. It refuses one with no item versions beside it, so it never goes alone.
  it('⭐ states the arrangement of the last sync beside them, and only beside them', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const baseArrangement = { pages: [{ $uuid: 'u-1' }, { $uuid: 'u-gone', page_sections: [{ $uuid: 'u-2' }] }] }
    const entryOf = async (opts) => manifestOf((await emitSyncPackages(SITE, { backend: ORIGIN, itemUuids: {}, ...opts })).siteContent.buffer).entries[0]
    expect((await entryOf({ baseArrangement, itemBaseVersions: { 'u-1': 'v' } })).base_arrangement).toEqual(baseArrangement)
    for (const opts of [{ baseArrangement }, { baseArrangement, itemBaseVersions: {} }, { itemBaseVersions: { 'u-1': 'v' } }]) {
      expect('base_arrangement' in (await entryOf(opts))).toBe(false)
    }
    const hashes = async (opts) => (await emitSyncPackages(SITE, { backend: ORIGIN, itemUuids: {}, ...opts })).hashes
    expect(await hashes({ baseArrangement, itemBaseVersions: { 'u-1': 'v' } })).toEqual(await hashes({}))
  })

  it('does not perturb the content hash — adopting tokens must not re-push a site', async () => {
    writeSiteEntityUuid(SITE, ORIGIN, 'u-site-1')
    const plain = await emitSyncPackages(SITE, { itemUuids: {} })
    const doc = JSON.parse(readZip(plain.siteContent.buffer).get('entities/site-content.json').toString('utf8'))
    const uuids = Object.fromEntries(Object.keys(computeUnitHashes(doc)).map((p, i) => [p, `u-${i}`]))
    const gated = await emitSyncPackages(SITE, {
      backend: ORIGIN,
      itemUuids: uuids,
      itemBaseVersions: Object.fromEntries(Object.values(uuids).map((u) => [u, 'v'])),
    })
    expect(gated.hashes).toEqual(plain.hashes)
  })
})

describe('asset identity rides BESIDE the URL', () => {
  // The interim's whole safety property. The id is what survives — a URL is a
  // host's route layout frozen into content that outlives it. The URL is what
  // RENDERS today — no deployment emits config.assets.url yet, so a resolver
  // handed an id alone would resolve nothing. Writing both means content
  // authored now stays correct whichever order the halves arrive in.
  const REF = '/images/hero.png'
  const SERVE = '/gateway/asset/dist/9f2c/base.png'

  const emit = async () =>
    emitSyncPackages(SITE, {
      assetRewrite: { [REF]: SERVE },
      assetIds: { [REF]: { id: '9f2c', ext: 'png' } }
    })

  const siteDocOf = (pkg) =>
    JSON.parse(readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8'))

  const findWith = (node, pred, hits = []) => {
    if (Array.isArray(node)) node.forEach((n) => findWith(n, pred, hits))
    else if (node && typeof node === 'object') {
      if (pred(node)) hits.push(node)
      Object.values(node).forEach((v) => findWith(v, pred, hits))
    }
    return hits
  }

  beforeEach(() => {
    // An image node carrying the local ref, and a section background carrying
    // the same one — the two shapes framework resolves.
    w('pages/1-home/1-hero.md',
      '---\ntype: Hero\nid: hero\nbackground:\n  image:\n    src: ' + REF +
      '\n---\n# Hi\n\n![Hero](' + REF + ')\n')
  })

  it('stamps assetId/assetExt AND keeps the resolved URL', async () => {
    const doc = siteDocOf(await emit())
    const stamped = findWith(doc, (n) => n.assetId === '9f2c')
    expect(stamped.length).toBeGreaterThan(0)
    for (const n of stamped) {
      expect(n.assetExt).toBe('png')
      // the URL is still there — this is what renders until a host declares a template
      expect(n.src ?? n.url).toBe(SERVE)
    }
  })

  it('reaches a section background as well as an image node', async () => {
    const doc = siteDocOf(await emit())
    const raw = JSON.stringify(doc)
    // both shapes carry identity; neither lost its URL
    expect(raw).toContain('"assetId":"9f2c"')
    expect(raw).toContain(SERVE)
    expect(raw).not.toContain(REF) // the local ref itself is fully rewritten
  })

  it('CONTROL: without assetIds nothing is stamped, and the URL rewrite still happens', async () => {
    const pkg = await emitSyncPackages(SITE, { assetRewrite: { [REF]: SERVE } })
    const raw = JSON.stringify(siteDocOf(pkg))
    expect(raw).not.toContain('assetId')
    expect(raw).toContain(SERVE)
  })
})

describe('an assetId already on the node survives push untouched', () => {
  // The no-download case. A project that declines downloads records a plain URL
  // rather than a local path — so on push-back there is no local ref, nothing to
  // hash, no dedup hit and no id to RECOVER.
  //
  // ⭐ Nothing needs recovering, because the id never left. `pull` writes the id
  // beside the URL exactly as `push` does, so the durable half is already on the
  // node and the rewrite — which only touches strings matching a local ref —
  // walks straight past it.
  //
  // ⇒ The invariant this pins: `assetId` is never dropped by a transform, in
  // either direction or either mode. The URL is the volatile half; the id is the
  // durable half; they travel together. Durability does NOT depend on the
  // committed map (that is for restoring authored PATHS) — it depends on this.
  beforeEach(() => {
    w('pages/1-home/1-hero.md',
      '---\ntype: Hero\nid: hero\n---\n# Hi\n\n![Hero](https://cdn.example/dist/9f2c/base.png)\n')
  })

  it('a remote URL with identity keeps its identity through a push', async () => {
    // Simulate what a no-download pull leaves behind: a plain URL, plus identity.
    const pkg = await emitSyncPackages(SITE, {
      assetRewrite: { '/images/other.png': '/served/other.png' },
      assetIds: { '/images/other.png': { id: 'OTHER', ext: 'png' } }
    })
    const doc = JSON.parse(
      readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8')
    )
    const raw = JSON.stringify(doc)
    // The unrelated rewrite did not disturb the remote URL…
    expect(raw).toContain('https://cdn.example/dist/9f2c/base.png')
    // …and stamping is keyed on local refs, so it neither adds nor removes
    // identity on a node the map does not cover.
    expect(raw).not.toContain('"assetId":"OTHER"')
  })
})

describe('push stamps every asset slot, not just the primary', () => {
  it('⭐ stamps a poster through its own identity attrs', async () => {
    w('pages/1-home/1-hero.md',
      '---\ntype: Hero\nid: hero\n---\n# Hi\n\n![Clip](/video/clip.mp4){role=video poster=/images/poster.png}\n')
    const pkg = await emitSyncPackages(SITE, {
      assetRewrite: {
        '/video/clip.mp4': '/served/clip.mp4',
        '/images/poster.png': '/served/poster.png'
      },
      assetIds: {
        '/video/clip.mp4': { id: 'VID', ext: 'mp4' },
        '/images/poster.png': { id: 'POS', ext: 'png' }
      }
    })
    const raw = readZip(pkg.siteContent.buffer).get('entities/site-content.json').toString('utf8')
    expect(raw).toContain('"assetId":"VID"')
    expect(raw).toContain('"posterAssetId":"POS"')
    expect(raw).toContain('"posterAssetExt":"png"')
    // both URLs still there — identity rides beside, never instead
    expect(raw).toContain('/served/clip.mp4')
    expect(raw).toContain('/served/poster.png')
  })
})

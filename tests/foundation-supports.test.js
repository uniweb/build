/**
 * `uniweb.supports` — a foundation's statement of which host services it is
 * BUILT AGAINST, from `package.json` to the registry wire.
 *
 * ## What is being pinned, and why each half needs a test
 *
 * The chain is `package.json::uniweb.supports` → `loadPackageJson` →
 * `schema.json::_self.supports` → `info.supports` on the register document,
 * stripped from the opaque schema blob on the way. Every arrow is a place the
 * key can be dropped with no error: the blob is shipped whole and uninspected,
 * so a key that fails to hoist simply travels somewhere nobody reads, and a key
 * that fails to strip travels twice and drifts.
 *
 * ## ⭐ THE THREE STATES ARE THE CONTRACT
 *
 * Absent, `[]` and `['search']` are three different answers — UNKNOWN, an
 * explicit NONE, and a set. Most of these tests exist to stop the first two
 * collapsing into each other, because every natural JavaScript idiom for
 * carrying this value (`if (x)`, `x || []`, `setIf`) collapses them, and the
 * collapse is invisible: an empty array and a missing key serialize to payloads
 * that both "look fine".
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadPackageJson, buildSchema } from '../src/schema.js'
import { buildRegistryPackage } from '../src/uwx/registry-package.js'
import { foundationSchemaToEntity } from '../src/uwx/foundation-schema.js'

let dirs = []

function foundationDir(pkg) {
  const dir = mkdtempSync(join(tmpdir(), 'uw-supports-'))
  dirs.push(dir)
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'acme-foundation', version: '1.0.0', ...pkg }, null, 2)
  )
  mkdirSync(join(dir, 'sections'), { recursive: true })
  return dir
}

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})

describe('loadPackageJson — the three states', () => {
  it('omits the key entirely when nothing is declared (UNKNOWN)', async () => {
    const out = await loadPackageJson(foundationDir({}))
    expect('supports' in out).toBe(false)
  })

  it('keeps an empty array as an explicit NONE', async () => {
    const out = await loadPackageJson(foundationDir({ uniweb: { supports: [] } }))
    expect(out.supports).toEqual([])
  })

  it('carries declared names', async () => {
    const out = await loadPackageJson(
      foundationDir({ uniweb: { supports: ['search', 'submit'] } })
    )
    expect(out.supports).toEqual(['search', 'submit'])
  })

  it('sorts and de-duplicates so a re-export is byte-identical', async () => {
    const out = await loadPackageJson(
      foundationDir({ uniweb: { supports: ['submit', 'search', 'submit'] } })
    )
    expect(out.supports).toEqual(['search', 'submit'])
  })

  it('coexists with uniweb.scope in the same block — and a leftover uniweb.id is ignored, said', async () => {
    // `uniweb.id` was a registry-name override until 2026-09-21; the name lives in
    // main.js now. The build says so and reads the package name; `register` refuses it.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await loadPackageJson(
      foundationDir({ uniweb: { id: 'docs', scope: '@acme', supports: ['search'] } })
    )
    expect(out.name).toBe('acme-foundation')
    expect(out.supports).toEqual(['search'])
    expect(warn.mock.calls.flat().join(' ')).toContain('`uniweb.id` is no longer read')
    warn.mockRestore()
  })
})

describe('loadPackageJson — a malformed declaration reads as UNKNOWN, never as NONE', () => {
  it('ignores a non-array and leaves the key absent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await loadPackageJson(foundationDir({ uniweb: { supports: 'search' } }))
    // ⛔ NOT `[]`. Dropping a malformed declaration to an explicit "none" would
    // turn a typo into a statement that this foundation honours nothing.
    expect('supports' in out).toBe(false)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('drops non-name entries but keeps the valid ones', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await loadPackageJson(
      foundationDir({ uniweb: { supports: ['search', '', null, 42, '  submit  '] } })
    )
    expect(out.supports).toEqual(['search', 'submit'])
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('buildSchema — the declaration reaches _self', () => {
  it('puts supports on _self when declared', async () => {
    const schema = await buildSchema(foundationDir({ uniweb: { supports: ['backend'] } }))
    expect(schema._self.supports).toEqual(['backend'])
  })

  // ⛔ THE RENAME (2026-10-07): the site's own backend is the `backend` service. A
  // foundation claiming `api` claims a service no host offers now, so the build stops on
  // it — the same refusal `site.yml::services` makes — rather than publish the claim.
  it('⛔ stops on a renamed service, naming the new name', async () => {
    await expect(buildSchema(foundationDir({ uniweb: { supports: ['search', 'api'] } }))).rejects.toThrow(
      /`uniweb\.supports` names `api`, which is now `backend`/
    )
  })

  it('leaves _self without the key when undeclared', async () => {
    const schema = await buildSchema(foundationDir({}))
    expect('supports' in schema._self).toBe(false)
  })
})

describe('uniweb.requires — authored, normalized like supports, on _self only when declared', () => {
  it('normalizes a declared list', async () => {
    const id = await loadPackageJson(foundationDir({ uniweb: { requires: ['backend', 'backend'] } }))
    expect(id.requires).toEqual(['backend'])
  })

  it('is absent from _self when nothing is declared — the register document stays as it was', async () => {
    const schema = await buildSchema(foundationDir({}))
    expect('requires' in schema._self).toBe(false)
  })

  it('is [] on _self when declared empty — an author saying the supports beside it is complete', async () => {
    const schema = await buildSchema(foundationDir({ uniweb: { requires: [] } }))
    expect(schema._self.requires).toEqual([])
  })

  it('carries a requirement and folds it into supports', async () => {
    const schema = await buildSchema(foundationDir({ uniweb: { requires: ['backend'] } }))
    expect(schema._self.requires).toEqual(['backend'])
    expect(schema._self.supports).toEqual(['backend'])
  })

  it('⛔ stops on a renamed service, naming the new name', async () => {
    await expect(buildSchema(foundationDir({ uniweb: { requires: ['api'] } }))).rejects.toThrow(
      /`uniweb\.requires` names `api`, which is now `backend`/
    )
  })
})

// ── the register wire ────────────────────────────────────────────────────────

function schemaJson(supports, requires) {
  const self = { name: '@acme/marketing', version: '1.2.0', role: 'foundation', vars: {} }
  if (supports !== undefined) self.supports = supports
  if (requires !== undefined) self.requires = requires
  return { _self: self, Hero: { name: 'Hero', path: 'sections/Hero' } }
}

describe('buildRegistryPackage — hoisted to info, stripped from the blob', () => {
  const foundation = (doc) => doc.entities.find((e) => e.model === '@uniweb/foundation-schema')

  it('hoists a declared set onto info', () => {
    const f = foundation(buildRegistryPackage({ schema: schemaJson(['search', 'submit']) }))
    expect(f.info.supports).toEqual(['search', 'submit'])
  })

  it('hoists an explicit NONE — [] is a statement, not an absence', () => {
    const f = foundation(buildRegistryPackage({ schema: schemaJson([]) }))
    expect(f.info.supports).toEqual([])
  })

  it('omits info.supports entirely when undeclared', () => {
    const f = foundation(buildRegistryPackage({ schema: schemaJson(undefined) }))
    expect('supports' in f.info).toBe(false)
  })

  it('strips it from the opaque schema blob, so the wire carries it once', () => {
    const f = foundation(buildRegistryPackage({ schema: schemaJson(['search']) }))
    expect(f.schema._self.supports).toBeUndefined()
    // the rest of _self still rides in the blob — this strips one key, not the object
    expect(f.schema._self.vars).toEqual({})
  })
})

describe('info.requires — hoisted when the build wrote it, absent when it did not', () => {
  const foundation = (doc) => doc.entities.find((e) => e.model === '@uniweb/foundation-schema')
  const sectionData = (entity, name) => entity.items.find((i) => i.section === name).data

  it('hoists a requirement, and an empty one — [] says the supports beside it is complete', () => {
    expect(foundation(buildRegistryPackage({ schema: schemaJson(['backend'], ['backend']) })).info.requires).toEqual(['backend'])
    expect(foundation(buildRegistryPackage({ schema: schemaJson(['search'], []) })).info.requires).toEqual([])
  })

  it('omits it for a build from before the field, and strips it from the blob', () => {
    expect('requires' in foundation(buildRegistryPackage({ schema: schemaJson(['search']) })).info).toBe(false)
    expect(foundation(buildRegistryPackage({ schema: schemaJson([], []) })).schema._self.requires).toBeUndefined()
  })

  it('the other emitter agrees', () => {
    const entity = foundationSchemaToEntity(schemaJson(['backend'], ['backend']))
    expect(sectionData(entity, 'info').requires).toEqual(['backend'])
    expect(sectionData(entity, 'schema').schema._self.requires).toBeUndefined()
  })
})

describe('foundationSchemaToEntity — the other emitter agrees', () => {
  // Two emitters produce this entity. They drifting apart is exactly the class
  // of bug that makes a foundation's declaration depend on which code path
  // published it.
  const sectionData = (entity, name) => entity.items.find((i) => i.section === name).data

  it('hoists and strips identically to buildRegistryPackage', () => {
    const entity = foundationSchemaToEntity(schemaJson(['tracking']))
    expect(sectionData(entity, 'info').supports).toEqual(['tracking'])
    expect(sectionData(entity, 'schema').schema._self.supports).toBeUndefined()
  })

  it('omits the key when undeclared', () => {
    const entity = foundationSchemaToEntity(schemaJson(undefined))
    expect('supports' in sectionData(entity, 'info')).toBe(false)
  })
})

describe('uniweb.engine — the oldest engine release the foundation works with', () => {
  const foundation = (doc) => doc.entities.find((e) => e.model === '@uniweb/foundation-schema')

  it('⭐ reaches _self as written, and is absent when undeclared (no floor)', async () => {
    expect((await loadPackageJson(foundationDir({ uniweb: { engine: '1.6' } }))).engine).toBe('1.6')
    expect((await loadPackageJson(foundationDir({ uniweb: { engine: '1.6.2' } }))).engine).toBe('1.6.2')
    expect('engine' in (await loadPackageJson(foundationDir({})))).toBe(false)
    expect((await buildSchema(foundationDir({ uniweb: { engine: '1.6' } })))._self.engine).toBe('1.6')
  })

  it('⛔ stops on a floor a backend would refuse: not a MAJOR.MINOR[.PATCH] string', async () => {
    for (const engine of [1.6, '1', 'v1.6', '1.6.0+3.abc', '']) {
      await expect(loadPackageJson(foundationDir({ uniweb: { engine } }))).rejects.toThrow(/`uniweb\.engine` is .*as a string such as "1\.6"/)
    }
  })

  it('⭐ is hoisted onto info.engine and stripped from the blob, so the wire carries it once', () => {
    const schema = schemaJson(undefined)
    schema._self.engine = '1.6'
    const f = foundation(buildRegistryPackage({ schema }))
    expect(f.info.engine).toBe('1.6')
    expect(f.schema._self.engine).toBeUndefined()
    expect('engine' in foundation(buildRegistryPackage({ schema: schemaJson(undefined) })).info).toBe(false)
  })
})

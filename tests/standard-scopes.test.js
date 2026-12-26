/**
 * The two sets of standard schemas `@uniweb/schemas` ships: `@std`, for any site, and `@academic`, for
 * academic institutions. A foundation reads either with nothing installed, a register sends one set
 * under its own scope, and a type of either is a standard type wherever a site meets it.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getSchemaNames as standardNames } from '@uniweb/schemas'
import { getSchemaNames as academicNames } from '@uniweb/schemas/academic'
import { buildDataSchemaMap, collectStandaloneSchemas, resolveSchemaRef } from '../src/resolve-data-schema.js'
import { undeclaredAdvice } from '../src/site/undeclared-fields.js'
import { resolveRecordSchemas } from '../src/site/queries-config.js'
import { inStandardScope, isStandardRef, standardSet } from '../src/standard-scopes.js'
import { unresolveSelfScope } from '../src/uwx/self-scope.js'

let dir
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'standard-scopes-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'f', version: '1.0.0' }))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Installs a copy of `@uniweb/schemas` in the foundation, with these files and exports, and declares it. */
function installCopy(exports, files) {
  const at = join(dir, 'node_modules', '@uniweb', 'schemas')
  mkdirSync(at, { recursive: true })
  writeFileSync(join(at, 'package.json'), JSON.stringify({ name: '@uniweb/schemas', version: '1.0.0', type: 'module', exports }))
  for (const [file, schemas] of Object.entries(files)) {
    writeFileSync(join(at, file), `export const schemas = ${JSON.stringify(schemas)}\nexport const getSchema = (n) => schemas[n]\n`)
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'f', version: '1.0.0', devDependencies: { '@uniweb/schemas': '*' } }))
}

describe('a ref to a standard schema', () => {
  it("resolves '@academic/<name>' from a foundation that declares nothing, with every type it names", async () => {
    const map = await buildDataSchemaMap(['@academic/project'], { srcDir: dir })
    expect(Object.keys(map).sort()).toEqual(['@academic/group', '@academic/profile', '@academic/project', '@academic/publication', '@academic/unit', '@std/article'])
    expect(map['@academic/project'].sections.members.fields.member).toMatchObject({ type: 'ref', ref: '@academic/profile' })
  })

  it('keeps the two sets apart: each has a project of its own', async () => {
    const [std, academic] = [await resolveSchemaRef('@std/project', { srcDir: dir }), await resolveSchemaRef('@academic/project', { srcDir: dir })]
    expect(std.fields.client).toBeTruthy()
    expect(academic.sections.members).toBeTruthy()
    await expect(resolveSchemaRef('@academic/person', { srcDir: dir })).rejects.toThrow(/'@uniweb\/schemas\/academic' exports no schema named 'person'/)
  })

  it("reads the foundation's own copy when it has the set, and the build's when that copy is older than it", async () => {
    const own = { profile: { name: 'profile', fields: { sentinel: { type: 'string' } } } }
    installCopy({ '.': './index.js', './academic': './academic.js' }, { 'index.js': {}, 'academic.js': own })
    expect((await resolveSchemaRef('@academic/profile', { srcDir: dir })).fields.sentinel).toEqual({ type: 'string' })

    rmSync(join(dir, 'node_modules'), { recursive: true })
    installCopy({ '.': './index.js' }, { 'index.js': {} })
    expect((await resolveSchemaRef('@academic/profile', { srcDir: dir })).sections.brief).toBeTruthy()
  })

  it('resolves for a site whose foundation is not in its project', async () => {
    writeFileSync(join(dir, 'site.yml'), "name: s\nfoundation: '@acme/hub@1.0.0'\n")
    const { schemas, failures } = await resolveRecordSchemas(dir, ['@academic/group', '@acme/thing'])
    expect(failures).toEqual([])
    expect(schemas['@academic/group'].name).toBe('group')
    expect(schemas).not.toHaveProperty('@acme/thing') // the control: another org's needs the foundation
  })
})

describe('a register from @uniweb/schemas', () => {
  const checkout = fileURLToPath(new URL('../../schemas', import.meta.url))
  const names = async (scope) => Object.keys(await collectStandaloneSchemas(checkout, { scope })).map((ref) => ref.slice(2))

  it('sends the set of the scope it registers under', async () => {
    expect(await names('academic')).toEqual(academicNames())
    expect(await names('std')).toEqual(standardNames())
    expect(await names(null)).toEqual(standardNames())
  })
})

describe('whether a type is a standard one', () => {
  it('is asked by scope, or by name', () => {
    expect(['@std/article', '@std/nothing', '@academic/profile', '@acme/profile', '@/profile', null].map(inStandardScope)).toEqual([true, true, true, false, false, false])
    expect(['@std/article', '@std/nothing', '@academic/profile', '@academic/person', '@acme/profile'].map(isStandardRef)).toEqual([true, false, true, false, false])
    expect(standardSet('constructor')).toBeNull()
  })

  it("keeps its full name on a pull, where the foundation's own type of the scope takes the short one", () => {
    expect(unresolveSelfScope('@academic/profile', '@academic')).toBe('@academic/profile')
    expect(unresolveSelfScope('@academic/course', '@academic')).toBe('@/course')
    expect(unresolveSelfScope('@std/person', '@std')).toBe('@std/person')
    expect(unresolveSelfScope('@std/specimen', '@std')).toBe('@/specimen')
  })

  it('says so to an author who gives one a field it lacks', () => {
    expect(undeclaredAdvice({ type: '@academic/profile', owned: false })).toMatch(/^@academic\/profile is a standard type, and a site cannot add a field to it\./)
  })
})

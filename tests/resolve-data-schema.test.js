import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  validateAndNormalizeSchema,
  collectNestedRefs,
  buildDataSchemaMap,
  resolveSchemaRef,
} from '../src/resolve-data-schema.js'

describe('validateAndNormalizeSchema — valid', () => {
  it('normalizes the friendly type aliases to canonical kinds', () => {
    const out = validateAndNormalizeSchema(
      {
        name: 'product',
        version: '1.0.0',
        fields: {
          name: { type: 'string', required: true },
          price: { type: 'number', default: 0 },
          rank: { type: 'integer' },
          live: { type: 'boolean', default: true },
          body: { type: 'markdown' },
          photo: { type: 'image' },
          site: { type: 'url' },
          email: { type: 'email' },
        },
      },
      '@/product'
    )
    expect(out.fields.price.type).toBe('decimal')
    expect(out.fields.rank.type).toBe('int')
    expect(out.fields.live.type).toBe('bool')
    // `markdown` lowers to text + format (the retired `richtext` kind's replacement)
    expect(out.fields.body).toEqual({ type: 'text', format: 'markdown' })
    expect(out.fields.photo.type).toBe('file')
    // url/email lower to string + format
    expect(out.fields.site).toEqual({ type: 'string', format: 'url' })
    expect(out.fields.email).toEqual({ type: 'string', format: 'email' })
    // carry-through preserved
    expect(out.fields.name.required).toBe(true)
    expect(out.fields.price.default).toBe(0)
  })

  it('lowers the rich-content source alias (markdown) to text + format — and there is no html', () => {
    const out = validateAndNormalizeSchema(
      {
        fields: {
          md: { type: 'markdown' },
          // an explicit text + format passes through verbatim
          explicit: { type: 'text', format: 'markdown' },
        },
      },
      '@/x'
    )
    expect(out.fields.md).toEqual({ type: 'text', format: 'markdown' })
    expect(out.fields.explicit).toEqual({ type: 'text', format: 'markdown' })
    // Content is never markup; `html` was an alias until 2026-10-14.
    expect(() => validateAndNormalizeSchema({ fields: { page: { type: 'html' } } }, '@/x')).toThrow(/is HTML/)
  })

  it('`richtext` is the rich-document alias → json + format: richtext', () => {
    const out = validateAndNormalizeSchema({ fields: { body: 'richtext', note: { type: 'richtext' } } }, '@/x')
    expect(out.fields.body).toEqual({ type: 'json', format: 'richtext' })
    expect(out.fields.note).toEqual({ type: 'json', format: 'richtext' })
  })

  it('drops the retired `prose` alias (unknown type)', () => {
    expect(() => validateAndNormalizeSchema({ fields: { x: 'prose' } }, '@/x')).toThrow(/unknown type 'prose'/)
  })

  it('accepts a bare type-string shorthand and inline enum', () => {
    const out = validateAndNormalizeSchema(
      { fields: { slug: 'string', currency: { type: 'string', enum: ['USD', 'EUR'] } } },
      '@/x'
    )
    expect(out.fields.slug).toEqual({ type: 'string' })
    expect(out.fields.currency.enum).toEqual(['USD', 'EUR'])
  })

  it('normalizes nested object, array-of-object, and ref', () => {
    const out = validateAndNormalizeSchema(
      {
        fields: {
          location: { type: 'object', fields: { city: { type: 'string' } } },
          sessions: {
            type: 'array',
            items: { type: 'object', fields: { speaker: { type: 'ref', ref: '@/person' } } },
          },
          tags: { type: 'array', items: { type: 'string' } },
          curated: { type: 'string', options: '@/currencies' },
        },
      },
      '@/event'
    )
    expect(out.fields.location.fields.city.type).toBe('string')
    expect(out.fields.sessions.items.fields.speaker).toEqual({ type: 'ref', ref: '@/person' })
    expect(out.fields.tags.items.type).toBe('string')
    expect(out.fields.curated.options).toBe('@/currencies')
  })

  it('accepts the sections form with one brief single section', () => {
    const out = validateAndNormalizeSchema(
      {
        sections: {
          details: { kind: 'single', brief: true, fields: { title: { type: 'string' } } },
          comments: { kind: 'multi', nestable: true, fields: { body: { type: 'text' } } },
        },
      },
      '@/post'
    )
    expect(out.sections.details.brief).toBe(true)
    expect(out.sections.comments.kind).toBe('multi')
  })

  it('carries append_only on a multi section into the IR', () => {
    const out = validateAndNormalizeSchema(
      { sections: { activity: { kind: 'multi', append_only: true, fields: { event: { type: 'string' } } } } },
      '@/log'
    )
    expect(out.sections.activity.append_only).toBe(true)
  })

  // The lowering reads exactly one key (`sortDate`). Both authoring spellings must
  // normalize to it — carrying them through verbatim silently dropped an authored
  // snake_case `sort_date`, which is the spelling the format documents.
  it('normalizes both sort_date spellings to the single key the lowering reads', () => {
    const fields = { title: { type: 'string' }, published_on: { type: 'date' } }
    expect(validateAndNormalizeSchema({ sort_date: 'published_on', fields }, '@/post').sortDate).toBe('published_on')
    expect(validateAndNormalizeSchema({ sortDate: 'published_on', fields }, '@/post').sortDate).toBe('published_on')
    expect(validateAndNormalizeSchema({ fields }, '@/post').sortDate).toBeUndefined()
  })
})

describe('validateAndNormalizeSchema — friendly cardinality sugar', () => {
  it('a section is single by default; `many: true` makes it a list', () => {
    const out = validateAndNormalizeSchema(
      {
        sections: {
          identity: { brief: true, fields: { title: 'string' } },
          modules: { many: true, fields: { title: 'string' } },
        },
      },
      '@/course'
    )
    expect(out.sections.identity.kind).toBe('single')
    expect(out.sections.identity.brief).toBe(true)
    expect(out.sections.modules.kind).toBe('multi')
  })

  it('infers a binder from a section with only child sections (no fields)', () => {
    const out = validateAndNormalizeSchema(
      { sections: { contributions: { sections: { publications: { many: true, fields: { title: 'string' } } } } } },
      '@/cv'
    )
    expect(out.sections.contributions.kind).toBe('binder')
    expect(out.sections.contributions.sections.publications.kind).toBe('multi')
  })

  it('`{ ref }` infers a reference; `{ ref, many: true }` a list of refs', () => {
    const out = validateAndNormalizeSchema(
      {
        fields: {
          instructor: { ref: '@std/person' },
          prerequisites: { ref: '@/course', many: true },
        },
      },
      '@/course'
    )
    expect(out.fields.instructor).toEqual({ type: 'ref', ref: '@std/person' })
    expect(out.fields.prerequisites).toEqual({ type: 'array', items: { type: 'ref', ref: '@/course' } })
  })

  it('`{ type, many: true }` is a list of scalars; `{ options }` infers a picklist value', () => {
    const out = validateAndNormalizeSchema(
      { fields: { tags: { type: 'string', many: true }, country: { options: '@/countries' } } },
      '@/x'
    )
    expect(out.fields.tags).toEqual({ type: 'array', items: { type: 'string' } })
    expect(out.fields.country).toEqual({ type: 'string', options: '@/countries' })
  })

  it('`many` lifts collection metadata (required) onto the array, type onto items', () => {
    const out = validateAndNormalizeSchema(
      { fields: { authors: { ref: '@/person', many: true, required: true } } },
      '@/paper'
    )
    expect(out.fields.authors).toEqual({
      type: 'array',
      required: true,
      items: { type: 'ref', ref: '@/person' },
    })
  })

  it('`tree: true` on a `many` section → self-nesting (nestable IR)', () => {
    const out = validateAndNormalizeSchema(
      { sections: { outline: { many: true, tree: true, fields: { heading: 'string' } } } },
      '@/doc'
    )
    expect(out.sections.outline.kind).toBe('multi')
    expect(out.sections.outline.nestable).toBe(true)
  })

  it('rejects `tree` on a non-list section', () => {
    expect(() =>
      validateAndNormalizeSchema({ sections: { a: { tree: true, fields: { x: 'string' } } } }, '@/x')
    ).toThrow(/only a 'many: true' section can form a tree/)
  })
})

describe('validateAndNormalizeSchema — errors', () => {
  const bad = (schema, ref = '@/x') => () => validateAndNormalizeSchema(schema, ref)

  it('rejects a non-object schema', () => {
    expect(bad(null)).toThrow(/did not export a schema object/)
  })
  it('requires fields or sections', () => {
    expect(bad({ name: 'x' })).toThrow(/must declare 'fields' or 'sections'/)
  })
  it('rejects both fields and sections', () => {
    expect(bad({ fields: {}, sections: {} })).toThrow(/not both/)
  })
  it('rejects an unknown field type', () => {
    expect(bad({ fields: { x: { type: 'colour' } } })).toThrow(/unknown type 'colour'/)
  })
  it('rejects a content format on the wrong base kind (per-shape registration)', () => {
    // markdown/html only on text; prosemirror only on json (uwx-format.md §3).
    expect(bad({ fields: { x: { type: 'string', format: 'markdown' } } })).toThrow(
      /format 'markdown', valid only on a 'text' field/
    )
    expect(bad({ fields: { x: { type: 'string', format: 'richtext' } } })).toThrow(
      /format 'richtext', valid only on a 'json' field/
    )
  })
  it('requires nested fields on an object', () => {
    expect(bad({ fields: { x: { type: 'object' } } })).toThrow(/object field 'x' must declare its 'fields'/)
  })
  it('requires a target on a ref', () => {
    expect(bad({ fields: { x: { type: 'ref' } } })).toThrow(/ref field 'x' must name a target/)
  })
  it('rejects append_only on a non-multi section', () => {
    expect(
      bad({ sections: { a: { kind: 'single', append_only: true, fields: { x: { type: 'string' } } } } })
    ).toThrow(/only a 'many: true' section can be append-only/)
  })
  it('rejects a non-boolean append_only', () => {
    expect(
      bad({ sections: { a: { kind: 'multi', append_only: 'yes', fields: { x: { type: 'string' } } } } })
    ).toThrow(/'append_only' must be a boolean/)
  })
  it('rejects array-style options (steers to enum)', () => {
    expect(bad({ fields: { x: { type: 'string', options: ['a', 'b'] } } })).toThrow(/use 'enum:'/)
  })
  it('rejects a sort_date that is not a field name', () => {
    expect(bad({ sort_date: true, fields: { x: { type: 'date' } } })).toThrow(/must name a date field/)
  })
  it('rejects more than one brief section', () => {
    expect(
      bad({
        sections: {
          a: { kind: 'single', brief: true, fields: { t: 'string' } },
          b: { kind: 'single', brief: true, fields: { t: 'string' } },
        },
      })
    ).toThrow(/more than one section marked 'brief: true'/)
  })
  it('rejects a binder with fields', () => {
    expect(bad({ sections: { a: { kind: 'binder', fields: { t: 'string' } } } })).toThrow(
      /binder section .* carries only child 'sections'/
    )
  })
})

describe('collectNestedRefs', () => {
  it('finds ref and options targets across nesting', () => {
    const schema = validateAndNormalizeSchema(
      {
        fields: {
          author: { type: 'ref', ref: '@/person' },
          currency: { type: 'string', options: '@/currencies' },
          sessions: { type: 'array', items: { type: 'object', fields: { who: { type: 'ref', ref: '@std/person' } } } },
        },
      },
      '@/event'
    )
    expect(collectNestedRefs(schema).sort()).toEqual(['@/currencies', '@/person', '@std/person'])
  })
})

describe('buildDataSchemaMap — transitive resolution', () => {
  let dir
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ds-'))
    mkdirSync(join(dir, 'schemas'), { recursive: true })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const write = (name, body) => writeFileSync(join(dir, 'schemas', `${name}.yml`), body)

  it('closes the graph over ref targets', async () => {
    write('event', 'name: event\nfields:\n  speaker: { type: ref, ref: "@/person" }\n')
    write('person', 'name: person\nfields:\n  name: { type: string }\n')
    const map = await buildDataSchemaMap(new Set(['@/event']), { srcDir: dir })
    expect(Object.keys(map).sort()).toEqual(['@/event', '@/person'])
  })

  it('throws naming an unresolvable target', async () => {
    write('event', 'name: event\nfields:\n  speaker: { type: ref, ref: "@/missing" }\n')
    await expect(buildDataSchemaMap(new Set(['@/event']), { srcDir: dir })).rejects.toThrow(
      /Data schema '@\/missing' not found/
    )
  })
})

describe('resolveSchemaRef — org scope resolution', () => {
  let dir
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ds-scope-'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test-foundation', version: '1.0.0' }))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  // Install a fake '@<scope>/schemas' package into a foundation's node_modules,
  // exporting schemas the way '@uniweb/schemas' does (getSchema + schemas map).
  const installSchemaPackage = (srcDir, pkgName, schemas) => {
    const pkgDir = join(srcDir, 'node_modules', ...pkgName.split('/'))
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: pkgName, version: '1.0.0', type: 'module', main: 'index.js' })
    )
    writeFileSync(
      join(pkgDir, 'index.js'),
      `export const schemas = ${JSON.stringify(schemas)}\n` + `export function getSchema(n) { return schemas[n] }\n`
    )
  }

  // Name a package in a foundation's devDependencies, as installing it would.
  const declareDevDependency = (srcDir, pkgName) => {
    writeFileSync(
      join(srcDir, 'package.json'),
      JSON.stringify({ name: 'test-foundation', version: '1.0.0', devDependencies: { [pkgName]: '*' } })
    )
  }

  it("resolves '@org/name' from the org's '@org/schemas' package", async () => {
    installSchemaPackage(dir, '@acme/schemas', {
      person: { name: 'person', fields: { name: { type: 'string', required: true } } },
    })
    const out = await resolveSchemaRef('@acme/person', { srcDir: dir })
    expect(out.name).toBe('person')
    expect(out.fields.name).toEqual({ type: 'string', required: true })
  })

  it('lets multiple foundations share one org schema set (cross-foundation)', async () => {
    const schemas = { event: { name: 'event', fields: { title: { type: 'string' } } } }
    const foundationB = mkdtempSync(join(tmpdir(), 'ds-scope-b-'))
    writeFileSync(join(foundationB, 'package.json'), JSON.stringify({ name: 'foundation-b', version: '1.0.0' }))
    try {
      installSchemaPackage(dir, '@acme/schemas', schemas)
      installSchemaPackage(foundationB, '@acme/schemas', schemas)
      const a = await resolveSchemaRef('@acme/event', { srcDir: dir })
      const b = await resolveSchemaRef('@acme/event', { srcDir: foundationB })
      expect(a).toEqual(b)
      expect(a.name).toBe('event')
    } finally {
      rmSync(foundationB, { recursive: true, force: true })
    }
  })

  // ── The `@std` fallback ────────────────────────────────────────────────────────
  //
  // Handed over by the flows suite, and correctly: both halves run with no backend and
  // no second client, so `uniweb build` alone answers them and they belong to the lane
  // that owns the rule rather than to a cross-client suite.
  //
  // The requirement they remove is real history: until @uniweb/build@0.29.0 a foundation
  // referencing `@std/person` had to declare `@uniweb/schemas` itself or the build failed.
  // (The @std schema dependency is documented in the workspace knowledge base.)

  it("resolves '@std/<name>' from a foundation that declares NOTHING", async () => {
    // `dir` has a bare package.json and no node_modules. The foundation's own context is
    // still tried first — this asserts the fallback to @uniweb/build's own copy, which is
    // the whole point: requiring an author to install a package the resolving tool is
    // already carrying was a requirement with nothing behind it.
    const out = await resolveSchemaRef('@std/article', { srcDir: dir })
    expect(out).toBeTruthy()
    expect(out.name).toBe('article')
  })

  it("⛔ does NOT extend the fallback to '@org' — the control, and the valuable half", async () => {
    // Duplicates the assertion below on purpose, and the duplication is the point: this
    // one is here to be read NEXT TO the `@std` case. A regression that made every scope
    // fall back to the build's own copy would keep the positive test green while silently
    // resolving an `@acme` ref to the WRONG schemas package — worse than the requirement
    // that was removed, because it answers instead of refusing.
    await expect(resolveSchemaRef('@acme/thing', { srcDir: dir })).rejects.toThrow(
      /'@acme\/schemas' is not installed/
    )
  })

  it('a foundation that DOES install @uniweb/schemas gets its own copy, not ours', async () => {
    // Fallback, not redirect. Pinning and vendoring have to keep working, and the only
    // way to see the difference is to install a copy whose contents we would never ship.
    declareDevDependency(dir, '@uniweb/schemas')
    installSchemaPackage(dir, '@uniweb/schemas', {
      article: { name: 'article', fields: { sentinel: { type: 'string' } } },
    })
    const out = await resolveSchemaRef('@std/article', { srcDir: dir })
    expect(out.fields.sentinel).toEqual({ type: 'string' })
  })

  it("reads no copy of @uniweb/schemas the foundation doesn't declare, such as one an enclosing directory holds", async () => {
    // Node's lookup walks past the foundation into every enclosing node_modules. A copy
    // found there is one nobody chose for this foundation, and its definitions would meet
    // the build's own rules: a newer one is refused, an unreleased one built as published.
    const foundation = join(dir, 'project', 'foundation')
    mkdirSync(foundation, { recursive: true })
    writeFileSync(join(foundation, 'package.json'), JSON.stringify({ name: 'f', version: '1.0.0' }))
    installSchemaPackage(dir, '@uniweb/schemas', {
      article: { name: 'article', fields: { sentinel: { type: 'string' } } },
    })
    const out = await resolveSchemaRef('@std/article', { srcDir: foundation })
    expect(out.name).toBe('article')
    expect(JSON.stringify(out)).not.toContain('sentinel')

    // CONTROL: the same layout, the package declared, reads that copy, so the lookup does
    // reach it and the assertion above is not vacuous.
    declareDevDependency(foundation, '@uniweb/schemas')
    const declared = await resolveSchemaRef('@std/article', { srcDir: foundation })
    expect(declared.fields.sentinel).toEqual({ type: 'string' })
  })

  it("rejects '@uniweb/<name>' as the reserved system namespace, pointing to '@std'", async () => {
    await expect(resolveSchemaRef('@uniweb/person', { srcDir: dir })).rejects.toThrow(
      /reserved platform system namespace.*Use '@std\/person'/
    )
  })

  it('throws a clear error when the org schema package is not installed', async () => {
    await expect(resolveSchemaRef('@acme/person', { srcDir: dir })).rejects.toThrow(
      /'@acme\/schemas' is not installed/
    )
  })

  it("points at devDependencies, not dependencies — the package is needed to BUILD", async () => {
    await expect(resolveSchemaRef('@acme/person', { srcDir: dir })).rejects.toThrow(/devDependencies/)
  })

  // --- '@std' falls back to the build's own copy ------------------------------

  /**
   * ⛔ THIS ONE CANNOT RUN IN-PROCESS, AND THE REASON IS WORTH KNOWING.
   *
   * Vitest sets NODE_PATH to pnpm's flat virtual store
   * (`node_modules/.pnpm/node_modules`), which contains EVERY package in the
   * workspace. So `createRequire(<any directory>).resolve('@uniweb/schemas')`
   * succeeds under vitest even from a bare tmpdir — the primary resolution
   * never fails, and the fallback is never reached.
   *
   * ⚠️ Measured 2026-08-28: the first version of this test passed IDENTICALLY
   * with and without the fallback implemented. It asserted "the package happened
   * to be available", which is the failure a workspace sandbox hides — the same
   * trap by a different mechanism.
   *
   * A child process with NODE_PATH cleared is what a real foundation build sees.
   * The control inside it is load-bearing: it proves the child genuinely lacks
   * workspace resolution, so the '@std' result means something.
   */
  it("resolves '@std/name' with no copy installed in the foundation", () => {
    const modulePath = fileURLToPath(new URL('../src/resolve-data-schema.js', import.meta.url))
    const script = `
      import { resolveSchemaRef } from ${JSON.stringify(modulePath)}
      import { mkdtempSync, writeFileSync } from 'node:fs'
      import { tmpdir } from 'node:os'
      import { join } from 'node:path'
      const d = mkdtempSync(join(tmpdir(), 'std-fallback-'))
      writeFileSync(join(d, 'package.json'), '{"name":"f","version":"1.0.0"}')
      let control = 'RESOLVED'
      try { await resolveSchemaRef('@acme/person', { srcDir: d }) } catch { control = 'THREW' }
      const out = await resolveSchemaRef('@std/person', { srcDir: d })
      console.log(JSON.stringify({ control, name: out.name }))
    `
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, NODE_PATH: '' },
    })
    const result = JSON.parse(stdout.trim().split('\n').pop())

    // CONTROL: an '@org' ref has no fallback, so it must still throw in there.
    expect(result.control).toBe('THREW')
    expect(result.name).toBe('person')
  })

  it("prefers the foundation's own '@uniweb/schemas' — a fallback, not a redirect", async () => {
    declareDevDependency(dir, '@uniweb/schemas')
    installSchemaPackage(dir, '@uniweb/schemas', {
      person: { name: 'person', fields: { marker: { type: 'string' } } },
    })
    const out = await resolveSchemaRef('@std/person', { srcDir: dir })
    expect(out.fields.marker).toEqual({ type: 'string' })
  })
})

describe('a named data schema declares no default — ruled 2026-10-05', () => {
  // Nothing would read one: the runtime fills no field, a registry's declaration carries
  // none, and the foundation schema an editor reads leaves `dataSchemas` out.
  let dir
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ds-nodefault-'))
    mkdirSync(join(dir, 'schemas'), { recursive: true })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const write = (name, body) => writeFileSync(join(dir, 'schemas', `${name}.yml`), body)

  it('refuses a schema file whose field declares one, naming each field', async () => {
    write(
      'member',
      [
        'name: member',
        'fields:',
        '  name: { type: string }',
        '  role: { type: string, default: Member }',
        '  tags: { type: string, many: true, default: [] }',
        '  address:',
        '    type: object',
        '    fields:',
        '      country: { type: string, default: CA }',
        '',
      ].join('\n')
    )
    await expect(resolveSchemaRef('@/member', { srcDir: dir })).rejects.toThrow(
      /Data schema '@\/member': a named data schema declares no default — remove `default:` from 'role', 'tags', 'address\.country'/
    )
  })

  it('refuses one in a section of a `sections:` schema', async () => {
    write('article', 'name: article\nsections:\n  brief:\n    brief: true\n    fields:\n      title: { type: string }\n  body:\n    fields:\n      status: { type: string, default: live }\n')
    await expect(buildDataSchemaMap(new Set(['@/article']), { srcDir: dir })).rejects.toThrow(/'body\.status'/)
  })

  it('CONTROL — a field NAMED `default` is no default, and a schema without one resolves', async () => {
    write('control', 'name: control\nfields:\n  label: { type: string }\n  default: { type: json }\n')
    const out = await resolveSchemaRef('@/control', { srcDir: dir })
    expect(out.fields.default).toEqual({ type: 'json' })
  })

  it('the format itself keeps `default` — a component’s inline field map is the editor’s, and may declare one', () => {
    expect(validateAndNormalizeSchema({ fields: { cpu: { type: 'string', default: 'quad' } } }, '@/inline').fields.cpu.default).toBe('quad')
  })
})

// ⭐ A picklist that names no list is refused where the schemas resolve — the foundation build and
// `uniweb validate` — not first when the schema is registered (2026-10-15).
describe('buildDataSchemaMap — a picklist names a list of its Model', () => {
  let dir
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ds-'))
    mkdirSync(join(dir, 'schemas'), { recursive: true })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const write = (name, body) => writeFileSync(join(dir, 'schemas', `${name}.yml`), body)
  const lists = 'name: lists\nsections:\n  countries: { many: true, fields: { label: { type: string } } }\n  disciplines: { many: true, fields: { label: { type: string } } }\n  groups:\n    sections:\n      a: { many: true, fields: { label: { type: string } } }\n'

  it('resolves the Model a section path names', async () => {
    write('cv', 'name: cv\nfields:\n  discipline: { options: "@/lists/disciplines" }\n')
    write('lists', lists)
    const map = await buildDataSchemaMap(new Set(['@/cv']), { srcDir: dir })
    expect(Object.keys(map).sort()).toEqual(['@/cv', '@/lists'])
  })

  it.each([
    ['@/lists', /field 'discipline' takes its choices from '@\/lists', which holds 2 lists at its top/],
    ['@/lists/nope', /field 'discipline' takes its choices from '@\/lists\/nope', but '@\/lists' has no section 'nope'/],
    ['@/lists/groups', /field 'discipline' takes its choices from '@\/lists\/groups', a section that holds only sections/],
  ])('refuses %s, naming the schema and the field', async (options, message) => {
    write('cv', `name: cv\nfields:\n  discipline: { options: "${options}" }\n`)
    write('lists', lists)
    await expect(buildDataSchemaMap(new Set(['@/cv']), { srcDir: dir })).rejects.toThrow(message)
  })
})

// ⭐ A named schema declares only what something keeps (2026-10-15): no `help` — a registry
// refuses it and nothing reads it — and no `constraints` on a value, a section's rules.
describe('a named data schema declares only what something keeps', () => {
  let dir
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ds-'))
    mkdirSync(join(dir, 'schemas'), { recursive: true })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const write = (name, body) => writeFileSync(join(dir, 'schemas', `${name}.yml`), body)
  const resolve = () => buildDataSchemaMap(new Set(['@/cv']), { srcDir: dir })

  it('refuses `help`, pointing at `description`', async () => {
    write('cv', 'name: cv\nfields:\n  title: { type: string, help: "As on the diploma" }\n')
    await expect(resolve()).rejects.toThrow(/declares no `help` — write it as the field's `description`[\s\S]*'title'/)
  })

  it('refuses `constraints` on a value, pointing at its section', async () => {
    write('cv', 'name: cv\nfields:\n  title: { type: string, constraints: [{ kind: min_items, value: 1 }] }\n')
    await expect(resolve()).rejects.toThrow(/'title' declares `constraints` on a value — they are a section's rules/)
  })

  it('CONTROL — a list of records keeps its section rules', async () => {
    write('cv', 'name: cv\nfields:\n  degrees: { type: object, many: true, constraints: [{ kind: min_items, value: 1 }], fields: { title: { type: string } } }\n')
    const map = await resolve()
    expect(map['@/cv'].fields.degrees.constraints).toEqual([{ kind: 'min_items', value: 1 }])
  })

  it('refuses a picklist of its own sections', async () => {
    write('cv', 'name: cv\nsections:\n  brief: { brief: true, fields: { kind: { options: "@/cv/kinds" } } }\n  kinds: { many: true, fields: { label: { type: string } } }\n')
    await expect(resolve()).rejects.toThrow(/field 'brief\.kind' takes its choices from a section of its own schema/)
  })
})

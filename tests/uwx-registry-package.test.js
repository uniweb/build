import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { buildRegistryPackage, buildSchemaOnlyPackage } from '../src/uwx/registry-package.js'
import { validateAndNormalizeSchema, collectStandaloneSchemas } from '../src/resolve-data-schema.js'

// schema.json shape: _self (identity + config), dataSchemas (normalized, keyed by
// ref), component sections, _layouts. Build a realistic one.
function schemaJson() {
  return {
    _self: {
      name: '@acme/marketing',
      version: '1.2.0',
      role: 'foundation',
      description: 'Acme marketing',
      vars: { '--accent': '#09f' },
      defaultLayout: 'main',
    },
    dataSchemas: {
      '@/article': validateAndNormalizeSchema(
        { fields: { title: { type: 'string', required: true }, status: { type: 'string', enum: ['draft', 'live'] } } },
        '@/article'
      ),
      '@std/person': validateAndNormalizeSchema(
        { fields: { name: { type: 'string', required: true } } },
        '@std/person'
      ),
    },
    Hero: { name: 'Hero', path: 'sections/Hero', title: 'Hero' },
    _layouts: { main: { name: 'main', path: 'layouts/main' } },
  }
}

describe('buildRegistryPackage', () => {
  const doc = buildRegistryPackage({ schema: schemaJson(), exportedAt: '2026-05-24T00:00:00Z' })

  it('produces a uwx/1 envelope with an entities list', () => {
    expect(doc.uwx).toBe(1)
    expect(doc.exporter).toMatchObject({ tool: 'uniweb' })
    expect(doc.exported_at).toBe('2026-05-24T00:00:00Z')
    expect(Array.isArray(doc.entities)).toBe(true)
  })

  it('carries NO uuids anywhere', () => {
    const json = JSON.stringify(doc)
    expect(json).not.toMatch(/uuid/i)
    expect(json).not.toContain('model_uuid')
  })

  it('bundles a data-schema entity per DEFINED (@/) schema, not shared ones', () => {
    const dataSchemaEntities = doc.entities.filter((e) => e.model === '@uniweb/data-schema')
    expect(dataSchemaEntities).toHaveLength(1) // @/article only; @std/person not bundled
    // Under the scope in the foundation's name — `@acme/marketing` — with no `scope` given.
    expect(dataSchemaEntities[0]).toMatchObject({ model: '@uniweb/data-schema', name: '@acme/article' })
    const article = Object.values(dataSchemaEntities[0].sections).find((s) => s.brief)
    expect(article).toBeTruthy() // a single brief section
    // the lowering ran: enum stays ON the field (the backend relocates it to a
    // one_of section constraint at ingest).
    expect(article.fields.status.enum).toEqual(['draft', 'live'])
  })

  it('lists the foundation last, with data schemas first (refs resolve)', () => {
    expect(doc.entities[doc.entities.length - 1].model).toBe('@uniweb/foundation-schema')
  })

  describe('the foundation-schema entity', () => {
    const f = doc.entities.find((e) => e.model === '@uniweb/foundation-schema')

    it('decomposes identity into info', () => {
      expect(f.info).toEqual({
        name: '@acme/marketing', version: '1.2.0', role: 'foundation', description: 'Acme marketing',
      })
    })

    it('ships the schema blob WHOLE minus identity and minus dataSchemas', () => {
      expect(f.schema.Hero).toBeTruthy()
      expect(f.schema._layouts).toBeTruthy()
      expect(f.schema.dataSchemas).toBeUndefined() // excluded
      // config kept, identity dropped — and the form it is written in (format 3, normalized)
      expect(f.schema._self).toEqual({ vars: { '--accent': '#09f' }, defaultLayout: 'main', schemaFormat: 3 })
      expect(f.schema._self.name).toBeUndefined()
    })

    it('lists every rendered data schema by name (own + shared)', () => {
      expect(f['data-schemas'].refs).toEqual([{ name: '@acme/article' }, { name: '@std/person' }])
    })

    it('has an empty locales map when no i18n/ dir', () => {
      expect(f.i18n).toEqual({ locales: {} })
    })

    it('omits info.digest when no digest is supplied', () => {
      expect(f.info.digest).toBeUndefined()
    })
  })

  it('threads a supplied content digest into the foundation-schema info', () => {
    const withDigest = buildRegistryPackage({ schema: schemaJson(), digest: 'sha256:deadbeef' })
    const fe = withDigest.entities.find((e) => e.model === '@uniweb/foundation-schema')
    expect(fe.info.digest).toBe('sha256:deadbeef')
  })

  it('requires schema._self with name + version', () => {
    expect(() => buildRegistryPackage({ schema: { _self: {} } })).toThrow(/name \+ version is required/)
  })

  it('resolves item_ref options to the full @/x/<section> path (§10.1)', () => {
    const schema = {
      _self: { name: '@acme/f', version: '1.0.0' },
      dataSchemas: {
        '@/post': validateAndNormalizeSchema({ fields: { cat: { type: 'string', options: '@/categories' } } }, '@/post'),
        '@/categories': validateAndNormalizeSchema({ fields: { label: { type: 'string' } } }, '@/categories'),
      },
    }
    const post = buildRegistryPackage({ schema }).entities.find((e) => e.name === '@acme/post')
    const postBrief = Object.values(post.sections).find((s) => s.brief)
    expect(postBrief.fields.cat).toEqual({ type: 'item_ref', options: '@acme/categories/brief' })
  })
})

// ⭐ A foundation's scope is the one in its name (2026-09-22). Its data schemas register
// under it too, because a site's records name those schemas by the same scope.
// ⛔ Until then the schemas took `scope` while a scoped name kept its own, so one
// foundation registered `@acme/marketing` beside `@proximify/article`.
describe('buildRegistryPackage — the scope is the one in the name', () => {
  const withName = (name) => ({ ...schemaJson(), _self: { ...schemaJson()._self, name } })
  const namesOf = (doc) => ({
    foundation: doc.entities.at(-1).info.name,
    schemas: doc.entities.filter((e) => e.model === '@uniweb/data-schema').map((e) => e.name),
  })

  it('a scoped name registers the foundation and its schemas under that scope', () => {
    expect(namesOf(buildRegistryPackage({ schema: withName('@acme/marketing') }))).toEqual({
      foundation: '@acme/marketing',
      schemas: ['@acme/article'],
    })
  })

  it('a bare name takes `scope` — for the name and the schemas alike', () => {
    expect(namesOf(buildRegistryPackage({ schema: withName('marketing'), scope: 'acme' }))).toEqual({
      foundation: '@acme/marketing',
      schemas: ['@acme/article'],
    })
  })

  it('a bare name with no scope previews unqualified', () => {
    expect(namesOf(buildRegistryPackage({ schema: withName('marketing') }))).toEqual({
      foundation: 'marketing',
      schemas: ['@/article'],
    })
  })

  it('a `scope` that agrees with a scoped name is accepted, in either spelling', () => {
    expect(namesOf(buildRegistryPackage({ schema: withName('@acme/marketing'), scope: 'acme' })).schemas).toEqual([
      '@acme/article',
    ])
  })

  it('⛔ a `scope` that contradicts a scoped name is refused — never a split identity', () => {
    expect(() => buildRegistryPackage({ schema: withName('@acme/marketing'), scope: '@proximify' })).toThrow(
      /named @acme\/marketing, so it registers under @acme — not @proximify/
    )
  })
})

// ⭐ THE FOUNDATION SCHEMA REGISTERS NORMALIZED — format 3 (`@uniweb/schemas/foundation`, ruled
// 2026-10-01 [Diego]): one spelling per meaning, every `@/x` a `data:` key names in the scope the
// foundation registers under. ⛔ Until then the build's format 2 shipped as built, and
// `data: { team: '@/member' }` reached the editor as written.
describe('the foundation schema, as register sends it — format 3', () => {
  const built = () => ({
    _self: { name: '@globex/portal', version: '2.0.0', schemaFormat: 2, data: { profile: {} } },
    Team: { name: 'Team', path: 'sections/Team', data: { team: '@/member', posts: { schema: '@std/article', whole: true } } },
    Feed: { name: 'Feed', path: 'sections/Feed', content: [], data: { links: { label: 'string', href: { type: 'url' } } } },
    Hero: { name: 'Hero', path: 'sections/Hero', params: { variant: { type: 'select', options: ['glass', 'flat'] } } },
  })
  const blob = (schema) =>
    buildRegistryPackage({ schema, exportedAt: '2026-10-01T00:00:00Z' }).entities.find(
      (e) => e.model === '@uniweb/foundation-schema'
    ).schema

  it('qualifies @/x with the foundation\'s own scope — not @std — and keeps a standard ref', () => {
    expect(blob(built()).Team.data).toEqual({
      team: { kind: 'schema', schema: '@globex/member', single: false, whole: false },
      posts: { kind: 'schema', schema: '@std/article', single: false, whole: true },
    })
  })

  it('writes every inline shape, option and the foundation\'s own data in one spelling', () => {
    const b = blob(built())
    expect(b.Feed.data.links).toEqual({
      kind: 'fields',
      fields: { label: { type: 'string' }, href: { type: 'string', format: 'url' } },
    })
    expect(b.Hero.params.variant.options).toEqual([{ value: 'glass', label: 'glass' }, { value: 'flat', label: 'flat' }])
    expect(b._self.data).toEqual({ profile: { kind: 'untyped' } })
  })

  it('keeps [] — a component that takes no content', () => {
    expect(blob(built()).Feed.content).toEqual([])
  })

  it("writes a section type's `sticky` as { default }, with `top` when it has one", () => {
    const b = blob({
      ...built(),
      Header: { name: 'Header', path: 'sections/Header', sticky: true },
      Subnav: { name: 'Subnav', path: 'sections/Subnav', sticky: { top: ' 4rem ' } },
    })
    expect(b.Header.sticky).toEqual({ default: true })
    expect(b.Subnav.sticky).toEqual({ default: false, top: '4rem' })
    expect('sticky' in b.Team).toBe(false)
  })

  it('refuses an inline field map that is not a data schema, naming the component and the key', () => {
    const schema = { ...built(), Article: { name: 'Article', data: { articles: { content: { type: 'object' } } } } }
    expect(() => buildRegistryPackage({ schema })).toThrow(/Article: data\.articles is an inline field map that is not a valid data schema/)
  })

  it('CONTROL — the dist schema it was given is not changed', () => {
    const schema = built()
    blob(schema)
    expect(schema.Team.data.team).toBe('@/member')
    expect(schema._self.schemaFormat).toBe(2)
  })
})

// ── The foundation-LESS variant: a schemas-only package (uwx-format §2/§5) ────
// `buildSchemaOnlyPackage` shares the data-schema lowering with the foundation
// publish but emits NO foundation-schema entity — the shape `uniweb register`
// submits for a schemas package (e.g. the standards under @std).
describe('buildSchemaOnlyPackage (foundation-less — schemas only)', () => {
  // The discovery output shape: { '@/<name>': normalizedSchema }.
  function schemaMap() {
    return {
      '@/person': validateAndNormalizeSchema(
        { fields: { name: { type: 'string', required: true }, email: { type: 'email' } } },
        '@/person'
      ),
      '@/article': validateAndNormalizeSchema(
        { fields: { title: { type: 'string', required: true }, body: { type: 'markdown' } } },
        '@/article'
      ),
    }
  }

  const doc = buildSchemaOnlyPackage({
    schemas: schemaMap(),
    scope: '@std',
    exporter: { tool: 'uniweb', version: '9.9.9', instance: 'build' },
    exportedAt: '2026-05-26T00:00:00Z',
  })

  it('produces a uwx/1 envelope with an entities list', () => {
    expect(doc.uwx).toBe(1)
    expect(doc.exporter).toMatchObject({ tool: 'uniweb', version: '9.9.9' })
    expect(doc.exported_at).toBe('2026-05-26T00:00:00Z')
    expect(Array.isArray(doc.entities)).toBe(true)
  })

  it('emits ONLY @uniweb/data-schema entities — no foundation-schema', () => {
    expect(doc.entities.every((e) => e.model === '@uniweb/data-schema')).toBe(true)
    expect(doc.entities.some((e) => e.model === '@uniweb/foundation-schema')).toBe(false)
  })

  it('scopes each @/ name into the publish scope, sorted', () => {
    expect(doc.entities.map((e) => e.name)).toEqual(['@std/article', '@std/person'])
  })

  it('runs the lowering (markdown→text+format, email→format constraint)', () => {
    const article = doc.entities.find((e) => e.name === '@std/article')
    const articleBrief = Object.values(article.sections).find((s) => s.brief)
    expect(articleBrief.fields.body).toMatchObject({ type: 'text', format: 'markdown' })
    const person = doc.entities.find((e) => e.name === '@std/person')
    const personBrief = Object.values(person.sections).find((s) => s.brief)
    // format stays ON the field now (the backend relocates it to a constraint).
    expect(personBrief.fields.email).toMatchObject({ type: 'string', format: 'email' })
  })

  it('carries NO uuids / identity-in fields (name-in, like the foundation publish)', () => {
    const json = JSON.stringify(doc)
    expect(json).not.toMatch(/uuid/i)
    expect(json).not.toContain('models_required')
  })

  it('leaves @/ names unscoped when no scope is given (local preview)', () => {
    const preview = buildSchemaOnlyPackage({ schemas: schemaMap() })
    expect(preview.entities.map((e) => e.name)).toEqual(['@/article', '@/person'])
  })

  it('throws when there are no schemas to register', () => {
    expect(() => buildSchemaOnlyPackage({ schemas: {} })).toThrow(/no data schemas, mappings or compute files to register/)
    expect(() => buildSchemaOnlyPackage({})).toThrow(/no data schemas, mappings or compute files to register/)
  })
})

// The standards as `uniweb register --scope @std` sends them: the real `@uniweb/schemas`
// package, read the way register reads it, not a fixture.
describe('the @std standards, as register sends them', () => {
  let doc
  beforeAll(async () => {
    const packageDir = dirname(dirname(createRequire(import.meta.url).resolve('@uniweb/schemas')))
    doc = buildSchemaOnlyPackage({ schemas: await collectStandaloneSchemas(packageDir), scope: '@std' })
  })

  // ⛔ Until 2026-09-30 `plural` was warned about and dropped before the lowering saw it.
  it('every one carries its plural onto its entity', () => {
    expect(doc.entities.length).toBeGreaterThan(0)
    for (const entity of doc.entities) expect(typeof entity.plural, entity.name).toBe('string')
    expect(doc.entities.find((e) => e.name === '@std/person').plural).toBe('People')
  })

  // ⛔ Until 2026-10-05 `icon` was warned about and dropped the same way.
  it('every one carries its icon onto its entity', () => {
    for (const entity of doc.entities) expect(entity.icon, entity.name).toMatch(/^[a-z][a-z0-9]*-[a-z0-9-]+$/)
    expect(doc.entities.find((e) => e.name === '@std/person').icon).toBe('lu-user')
  })

  // A path in `i18n` that names no label stops the build of every foundation that uses the type.
  it('an article goes with its names in each language, its publication date as the date it sorts by, and only its title required', () => {
    const article = doc.entities.find((e) => e.name === '@std/article')
    expect(article).toMatchObject({ label: 'Article', plural: 'Articles' })
    expect(Object.keys(article.i18n).sort()).toEqual(['de', 'es', 'fr', 'zh'])
    expect(article.i18n.fr['section.brief.field.date.label']).toBe('Date de publication')
    const { fields } = article.sections.brief
    expect(fields.date).toMatchObject({ type: 'date', label: 'Publication date', sort_date: true })
    expect(Object.keys(fields).filter((name) => fields[name].sort_date)).toEqual(['date'])
    expect(Object.keys(fields).filter((name) => fields[name].required)).toEqual(['title'])
  })

  // Form and nav declare `linkable: false` (2026-09-30 [Diego]), and so does overlay (2026-11-22): a
  // block inside a section, never placed in a site's folder or referenced. Every other standard is
  // linkable by saying nothing, so it is sent with no `linkable` at all.
  it('sends form, nav and overlay as linkable: false, and the rest with no linkable', () => {
    const declared = doc.entities.filter((e) => 'linkable' in e).map((e) => [e.name, e.linkable]).sort()
    expect(declared).toEqual([['@std/form', false], ['@std/nav', false], ['@std/overlay', false]])
  })
})

// ── Regression guard: the locked `uniweb register --scope` contract ──────────
// `register` is NAME-IN — the name is the identity; the backend mints uuids and
// integer versions. It is NOT the uuid-based `content export` / restore path. So
// the scoped submission must carry concrete @org-scoped names, an exporter.version,
// and NO identity-in fields (uuid / id / models_required).
describe('register --scope output — locked contract (regression)', () => {
  // A foundation with a BARE name + one DEFINED (@/) schema + one shared (@std)
  // ref, registered under @acme — the shape `uniweb register --scope @acme` sends.
  function bareNamedSchema() {
    return {
      _self: { name: 'marketing', version: '0.1.0', role: 'foundation' },
      dataSchemas: {
        '@/event': validateAndNormalizeSchema(
          { fields: { title: { type: 'string', required: true } } },
          '@/event'
        ),
        '@std/person': validateAndNormalizeSchema({ fields: { name: { type: 'string' } } }, '@std/person'),
      },
    }
  }

  const doc = buildRegistryPackage({
    schema: bareNamedSchema(),
    scope: '@acme',
    exporter: { tool: 'uniweb', version: '9.9.9', instance: 'build' },
  })

  it('resolves the bare foundation name into the scope (marketing -> @acme/marketing)', () => {
    const f = doc.entities.find((e) => e.model === '@uniweb/foundation-schema')
    expect(f.info.name).toBe('@acme/marketing')
  })

  it('resolves DEFINED @/ schema names into the scope; leaves shared refs as-is', () => {
    const defined = doc.entities.filter((e) => e.model === '@uniweb/data-schema')
    expect(defined.map((e) => e.name)).toEqual(['@acme/event']) // @/event -> @acme/event; @std/person not bundled
    const f = doc.entities.find((e) => e.model === '@uniweb/foundation-schema')
    // foundation lists BOTH it renders, scoped: own (@acme/event) + shared (@std/person)
    expect(f['data-schemas'].refs).toEqual([{ name: '@acme/event' }, { name: '@std/person' }])
  })

  it('carries an exporter.version string', () => {
    expect(typeof doc.exporter.version).toBe('string')
    expect(doc.exporter.version).toBe('9.9.9')
  })

  it('is name-in, not identity-in: no entity carries uuid / id / models_required', () => {
    for (const entity of doc.entities) {
      expect(entity).not.toHaveProperty('uuid')
      expect(entity).not.toHaveProperty('id')
      expect(entity).not.toHaveProperty('model_uuid')
      expect(entity).not.toHaveProperty('models_required')
    }
    // belt-and-suspenders across the whole document (distinctive substrings)
    const json = JSON.stringify(doc)
    expect(json).not.toMatch(/uuid/i)
    expect(json).not.toContain('models_required')
  })
})

// ⭐ A backend installs a package's data schemas one at a time, in the order they arrive, and
// refuses a reference to a Model it does not hold yet — so a schema another one references goes
// first. Measured 2026-09-25: `exhibit` → `specimen`, sorted alphabetically, was refused whole.
describe('data schemas are listed referenced-first', () => {
  const norm = (ref, def) => validateAndNormalizeSchema(def, ref)
  const names = (schemas) =>
    buildSchemaOnlyPackage({ schemas, scope: '@acme', exportedAt: '2026-09-25T00:00:00Z' }).entities.map((e) => e.name)

  it('puts a referenced schema before the one referencing it, however they sort', () => {
    expect(
      names({
        '@/exhibit': norm('@/exhibit', { fields: { title: { type: 'string' }, specimen: { ref: '@/specimen' } } }),
        '@/specimen': norm('@/specimen', { fields: { name: { type: 'string' } } }),
      })
    ).toEqual(['@acme/specimen', '@acme/exhibit'])
  })

  it('follows references in nested sections, lists of references and item_ref options', () => {
    expect(
      names({
        '@/aaa': norm('@/aaa', {
          sections: {
            brief: { brief: true, fields: { title: { type: 'string' } } },
            rooms: { many: true, fields: { name: { type: 'string' } }, sections: { cases: { many: true, fields: { thing: { ref: '@/zzz', many: true } } } } },
          },
        }),
        '@/bbb': norm('@/bbb', { fields: { kind: { type: 'string', options: '@/yyy' } } }),
        '@/yyy': norm('@/yyy', { sections: { items: { many: true, fields: { label: { type: 'string' } } } } }),
        '@/zzz': norm('@/zzz', { fields: { name: { type: 'string' } } }),
      })
    ).toEqual(['@acme/zzz', '@acme/aaa', '@acme/yyy', '@acme/bbb'])
  })

  it('CONTROL — no references between them: alphabetical, as before', () => {
    expect(
      names({
        '@/b': norm('@/b', { fields: { x: { type: 'string' } } }),
        '@/a': norm('@/a', { fields: { x: { type: 'string' } } }),
      })
    ).toEqual(['@acme/a', '@acme/b'])
  })

  it('a schema naming itself, or a shared schema, is not a dependency', () => {
    expect(
      names({
        '@/book': norm('@/book', { fields: { title: { type: 'string' }, related: { ref: '@/book', many: true }, by: { ref: '@std/person' } } }),
        '@/author': norm('@/author', { fields: { name: { type: 'string' } } }),
      })
    ).toEqual(['@acme/author', '@acme/book'])
  })

  it('a cycle cannot be ordered — both are listed once, in a stable order', () => {
    const cycle = () => ({
      '@/author': norm('@/author', { fields: { name: { type: 'string' }, wrote: { ref: '@/book', many: true } } }),
      '@/book': norm('@/book', { fields: { title: { type: 'string' }, by: { ref: '@/author' } } }),
    })
    expect(names(cycle())).toEqual(['@acme/book', '@acme/author'])
    expect(names(cycle())).toEqual(names(cycle()))
  })
})

// ⭐ A register sends a picklist's `options` as `@scope/name/<section-path>` — a registry
// refuses a path that names no section (2026-10-15). The section is the
// one the author named, or the Model's one list for `'@/x'` alone. ⛔ Until 2026-10-15 the first
// single-or-multi section was taken, so `discipline` below went up pointing at `countries`.
describe('buildSchemaOnlyPackage — a picklist names the section of its choices', () => {
  const norm = (ref, def) => validateAndNormalizeSchema(def, ref)
  const lists = norm('@/lists', {
    sections: {
      countries: { many: true, fields: { label: 'string' }, sections: { subdivisions: { many: true, fields: { label: 'string' } } } },
      disciplines: { many: true, fields: { label: 'string' } },
    },
  })
  const fieldsOf = (cv) => {
    const doc = buildSchemaOnlyPackage({ schemas: { '@/lists': lists, '@/cv': cv }, scope: '@acme', exportedAt: '2026-10-15T00:00:00Z' })
    return doc.entities.find((e) => e.name === '@acme/cv').sections.brief.fields
  }

  it('sends the section each field names, a nested one by its path', () => {
    const fields = fieldsOf(
      norm('@/cv', {
        fields: {
          country: { options: '@/lists/countries' },
          province: { options: '@/lists/countries/subdivisions' },
          discipline: { options: '@/lists/disciplines', many: true },
        },
      })
    )
    expect(fields.country).toEqual({ type: 'item_ref', options: '@acme/lists/countries' })
    expect(fields.province).toEqual({ type: 'item_ref', options: '@acme/lists/countries/subdivisions' })
    expect(fields.discipline).toEqual({ type: 'item_ref', multiple: true, options: '@acme/lists/disciplines' })
  })

  it('refuses a Model with several lists named alone, naming the schema, the field and the lists', () => {
    expect(() => fieldsOf(norm('@/cv', { fields: { discipline: { options: '@/lists' } } }))).toThrow(
      /Data schema '@acme\/cv': field 'discipline' takes its choices from '@\/lists', which holds 2 lists at its top — name the one: '@\/lists\/countries', '@\/lists\/disciplines'/
    )
  })

  it('a Model the package does not define must have its section named', () => {
    const one = (options) => {
      const doc = buildSchemaOnlyPackage({ schemas: { '@/cv': norm('@/cv', { fields: { c: { options } } }) }, scope: '@acme' })
      return doc.entities[0].sections.brief.fields.c.options
    }
    expect(one('@std/lists/countries')).toBe('@std/lists/countries')
    expect(() => one('@std/lists')).toThrow(/a Model this package does not define — name the section that holds them: '@std\/lists\/<section>'/)
  })
})

// ⭐ Mappings ride in the register `.uwx` beside the data schemas: identity flat, the rest under
// `rules`, names in full,
// data schemas → mappings → foundation, a `keys_from` target before the mapping naming it.
describe('buildRegistryPackage — mappings', () => {
  const schema = {
    ...schemaJson(),
    _mappings: {
      '@/vehicle-to-meta': {
        label: 'Meta catalog',
        model: '@/article',
        direction: 'out',
        shape: 'list',
        format: { type: 'csv' },
        key: 'id',
        keys_from: '@/dms-inventory',
        fields: [{ title: 'listing.title' }],
      },
      '@/dms-inventory': { model: '@std/person', direction: 'in', shape: 'list', format: { type: 'csv' } },
      '@/course-import': {
        model: '@/article',
        direction: 'in',
        shape: 'set',
        format: { type: 'json' },
        parts: [
          { id: 'course', model: '@/article', path: 'courses', key: 'id', root: true, fields: [{ title: 'title' }] },
          { id: 'person', model: '@std/person', path: 'courses/people', follow: [{ c: { model: '@/article', field: 'x' } }] },
        ],
      },
      '@/submission-to-grader': {
        model: '@/article',
        follow: [
          { quiz: { field: 'identity.quiz_ref' } },
          { key: { model: '@/article', field: 'identity.quiz', names: 'quiz' } },
          { other: { model: '@std/person', field: 'identity.x' } },
        ],
      },
    },
  }
  const doc = buildRegistryPackage({ schema, exportedAt: '2026-11-11T00:00:00Z' })
  const kinds = doc.entities.map((e) => e.model)

  it('one @uniweb/mapping-schema entity per mapping, in the agreed bytes', () => {
    expect(doc.entities.find((e) => e.name === '@acme/vehicle-to-meta')).toEqual({
      model: '@uniweb/mapping-schema',
      name: '@acme/vehicle-to-meta',
      label: 'Meta catalog',
      rules: {
        model: '@acme/article',
        direction: 'out',
        shape: 'list',
        format: { type: 'csv' },
        key: 'id',
        keys_from: '@acme/dms-inventory',
        fields: [{ title: 'listing.title' }],
      },
    })
  })

  it("a reverse `follow` line's `model` is named in full; nothing else in `follow` is touched", () => {
    expect(doc.entities.find((e) => e.name === '@acme/submission-to-grader').rules.follow).toEqual([
      { quiz: { field: 'identity.quiz_ref' } },
      { key: { model: '@acme/article', field: 'identity.quiz', names: 'quiz' } },
      { other: { model: '@std/person', field: 'identity.x' } },
    ])
    expect(schema._mappings['@/submission-to-grader'].follow[1].key.model).toBe('@/article')
  })

  it("a `set`'s `parts[*].model` (and a part's reverse `follow`) is named in full; nothing else in a part is touched", () => {
    const e = doc.entities.find((x) => x.name === '@acme/course-import')
    expect(e.rules.model).toBe('@acme/article')
    expect(e.rules.parts).toEqual([
      { id: 'course', model: '@acme/article', path: 'courses', key: 'id', root: true, fields: [{ title: 'title' }] },
      { id: 'person', model: '@std/person', path: 'courses/people', follow: [{ c: { model: '@acme/article', field: 'x' } }] },
    ])
    expect(schema._mappings['@/course-import'].parts[0].model).toBe('@/article')
  })

  it('a full name passes through; an absent label stays absent', () => {
    const e = doc.entities.find((x) => x.name === '@acme/dms-inventory')
    expect(e.rules.model).toBe('@std/person')
    expect('label' in e).toBe(false)
  })

  it('data schemas, then mappings (keys_from target first), then the foundation', () => {
    expect(kinds.lastIndexOf('@uniweb/data-schema')).toBeLessThan(kinds.indexOf('@uniweb/mapping-schema'))
    expect(kinds.at(-1)).toBe('@uniweb/foundation-schema')
    const names = doc.entities.filter((e) => e.model === '@uniweb/mapping-schema').map((e) => e.name)
    expect(names).toEqual(['@acme/course-import', '@acme/dms-inventory', '@acme/submission-to-grader', '@acme/vehicle-to-meta'])
  })

  it('the foundation names them in a sorted `mappings.refs`, and its editor blob does not carry them', () => {
    const f = doc.entities.at(-1)
    expect(f.mappings).toEqual({
      refs: [{ name: '@acme/course-import' }, { name: '@acme/dms-inventory' }, { name: '@acme/submission-to-grader' }, { name: '@acme/vehicle-to-meta' }],
    })
    expect(JSON.stringify(f.schema)).not.toContain('vehicle-to-meta')
  })

  it('no @/ is left in the bytes', () => {
    expect(JSON.stringify(doc.entities.filter((e) => e.model === '@uniweb/mapping-schema'))).not.toContain('"@/')
  })

  it('a foundation with no mappings sends no `mappings` Section', () => {
    const plain = buildRegistryPackage({ schema: schemaJson() })
    expect('mappings' in plain.entities.at(-1)).toBe(false)
  })
})

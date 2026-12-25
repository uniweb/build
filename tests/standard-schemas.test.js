/**
 * Regression guard for the shipped standard schemas.
 *
 * `validateAndNormalizeSchema` is the build-time gate for the data-schema
 * authoring format: it throws on an invalid schema definition. Every standard
 * schema exported by `@uniweb/schemas` must pass that gate, so a foundation can
 * reference any of them (`@uniweb/person`, `@uniweb/event`, …) and still get a
 * clean build. This test fires if a future edit to a standard schema — or to
 * the normalizer itself — makes one of them invalid.
 *
 * It iterates the live registry rather than a hard-coded list, so a newly added
 * standard schema is covered automatically (and the explicit non-empty check
 * stops the suite from passing vacuously if the registry ever resolves empty).
 */
import { validateAndNormalizeSchema } from '../src/resolve-data-schema.js'
import { toDataSchemaDeclaration } from '../src/uwx/data-schema.js'
import { schemas, getSchemaNames } from '@uniweb/schemas'

describe('standard schemas stay valid against the data-schema normalizer', () => {
  const names = getSchemaNames()

  it('exports at least one standard schema', () => {
    expect(names.length).toBeGreaterThan(0)
  })

  it.each(names)("'%s' normalizes without throwing", (name) => {
    const schema = schemas[name]
    const out = validateAndNormalizeSchema(schema, `@std/${name}`)

    // The normalizer returns a plain object carrying exactly one of the two
    // structural forms it guarantees: fields-form (a flat field map) XOR
    // sections-form (named single/multi/binder sections).
    expect(out && typeof out === 'object' && !Array.isArray(out)).toBe(true)
    const hasFields = out.fields !== undefined
    const hasSections = out.sections !== undefined
    expect(hasFields).not.toBe(hasSections)

    // Schema identity carries through verbatim.
    if (schema.name !== undefined) expect(out.name).toBe(schema.name)
  })

  // Whoever fills in an entry reads these, in their language. The lowering refuses a translation whose
  // path names nothing it sends; this is the other half, that nothing it sends is left in English alone.
  it.each(names)("'%s' is sent with a label on everything it holds, and each in French", (name) => {
    const sent = toDataSchemaDeclaration(validateAndNormalizeSchema(schemas[name], `@std/${name}`), { name: `@std/${name}` })
    const labels = { 'model.label': sent.label }
    const visit = (path, section) => {
      labels[`section.${path}.label`] = section.label
      for (const [key, field] of Object.entries(section.fields)) {
        if (field.type === 'section') {
          visit(`${path}/${key}`, field)
          continue
        }
        labels[`section.${path}.field.${key}.label`] = field.label
        for (const choice of field.enum || []) labels[`section.${path}.field.${key}.option.${choice.value}.label`] = choice.label
      }
    }
    for (const [key, section] of Object.entries(sent.sections)) visit(key, section)
    // The one section of a `fields:` schema is made by the lowering, and its file has no place to label it.
    if (schemas[name].fields) delete labels['section.brief.label']

    for (const [path, label] of Object.entries(labels)) {
      expect(label, path).toMatch(/\S/)
      expect(sent.i18n.fr[path], path).toMatch(/\S/)
    }
  })
})

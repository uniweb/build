/**
 * The scopes whose data schemas ship in the framework's own package, `@uniweb/schemas`: `@std`, the
 * types any site may use, which the package's main entry exports, and `@academic`, the types for
 * academic institutions, at an entry of their own. Every other scope is an org's, whose schemas are in
 * that org's packages (`./resolve-data-schema.js`).
 *
 * Whatever asks whether a type is one of these asks here, so a set added to the package is known
 * everywhere at once.
 */
import * as std from '@uniweb/schemas'
import * as academic from '@uniweb/schemas/academic'

/** The package that holds them. */
export const STANDARD_PACKAGE = '@uniweb/schemas'

const SETS = {
  std: { entry: STANDARD_PACKAGE, own: std },
  academic: { entry: `${STANDARD_PACKAGE}/academic`, own: academic },
}

/**
 * The set of a scope, or null for an org's: `entry`, the module that exports its schemas, and `own`,
 * the build's own copy of that module.
 *
 * @param {string|null|undefined} scope - bare: `std`
 * @returns {{ entry: string, own: object }|null}
 */
export const standardSet = (scope) => (scope && Object.hasOwn(SETS, scope) ? SETS[scope] : null)

const split = (ref) => /^@([^/]+)\/(.+)$/.exec(typeof ref === 'string' ? ref : '') ?? []

/**
 * Whether a ref is in one of these scopes, whether or not a schema of that name exists.
 *
 * @param {unknown} ref - `@std/article`
 * @returns {boolean}
 */
export const inStandardScope = (ref) => standardSet(split(ref)[1]) !== null

/**
 * Whether a ref names a schema the package holds.
 *
 * @param {unknown} ref - `@std/article`
 * @returns {boolean}
 */
export function isStandardRef(ref) {
  const [, scope, name] = split(ref)
  const set = standardSet(scope)
  return set !== null && set.own.getSchemaNames().includes(name)
}

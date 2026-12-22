/**
 * ⭐ A PAGE THAT OWNS THE PATH BELOW ITS ADDRESS, said with the page in hand.
 *
 * A page that says `subroutes: true` answers every address below it that reaches no page below it,
 * and the code on it draws the state the rest of the address names, its subroute
 * (`@uniweb/core/resolve-route`): a members' area at `/board` shows `/board/members/42`, a document
 * viewer a document's path. A section type that reads its page's subroute declares
 * `subroutes: true` in its `meta.js`: the type says what it needs, and the page what it gives, as a
 * type's `data:` and its page's `query:` do.
 *
 * A build and a push say when the two disagree, and never stop: publishing is the author's.
 */

/**
 * Note a section that reads its page's subroute on a page that owns none, a page that owns the path
 * below it with no section reading it, and a catch-all page that says it, which owns nothing.
 *
 * @param {{ route?: string, subroutes?: boolean, sections?: Array<{ type?: string }> }} page - its route,
 *   its setting and its top-level sections, each with its `type:`
 * @param {Object|null} sectionTypes - the foundation's schema, each type's entry by name; null when it
 *   is not at hand, and then nothing is said of the types
 * @param {(message: string) => void} warn - prints one message, prefixed with the page's file
 */
export function noteSubroutes({ route, subroutes, sections }, sectionTypes, warn) {
  if (subroutes === true && typeof route === 'string' && route.endsWith('*')) {
    warn(
      'this page says `subroutes: true`, and a catch-all page owns no path below it: its parameter already takes every address there. ' +
        'Take `subroutes: true` off the page',
    )
    return
  }
  if (!sectionTypes || typeof sectionTypes !== 'object') return
  const types = (sections || []).map((section) => section?.type).filter((type) => typeof type === 'string' && type)
  const readers = types.filter((type) => sectionTypes[type]?.subroutes === true)
  if (readers.length > 0 && subroutes !== true) {
    warn(
      `\`${readers[0]}\` reads the path below its page (\`subroutes: true\` in its meta.js), and the page doesn't own it, ` +
        'so the addresses below the page are not found. Add `subroutes: true` to the page\'s settings',
    )
    return
  }
  // Said only where every section's type is known, so a type the note above would name is not missed.
  if (subroutes === true && readers.length === 0 && types.length > 0 && types.every((type) => sectionTypes[type])) {
    warn(
      'this page says `subroutes: true`, and none of its sections reads the path below it, so every address below it shows the page as it is at its own. ' +
        'Declare `subroutes: true` in the meta.js of the section type that reads it, or take it off the page',
    )
  }
}

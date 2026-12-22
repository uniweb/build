/**
 * ⭐ AN APP'S PAGE, SAID WITH THE PAGE IN HAND.
 *
 * A section type that declares `app: true` in its `meta.js` is a web app whose screens are its own
 * addresses: a members' area at `/board`, showing `/board/members/42`. Its page says `app: true`
 * too, and then that page answers every address below it that no page below it answers
 * (`@uniweb/core/resolve-route`, `appPath`). The type declares what it needs, and the page says what
 * it gives, as a type's `data:` and its page's `query:` do.
 *
 * A build and a push say when the two disagree, and never stop: publishing is the author's. The
 * composing author sees it too, where the app would be: `AppRoutes` (`@uniweb/sdk`) shows a box on a
 * page that doesn't say `app: true`.
 */

/**
 * Note an app on a page that doesn't say `app: true`, and a page that says it and holds no app.
 *
 * @param {{ app?: boolean, sections?: Array<{ type?: string }> }} page - the page's setting and its
 *   top-level sections, each with its `type:`
 * @param {Object|null} sectionTypes - the foundation's schema, each type's entry by name; null when it
 *   is not at hand, and then nothing is said
 * @param {(message: string) => void} warn - prints one message, prefixed with the page's file
 */
export function noteAppPage({ app, sections }, sectionTypes, warn) {
  if (!sectionTypes || typeof sectionTypes !== 'object') return
  const types = (sections || []).map((section) => section?.type).filter((type) => typeof type === 'string' && type)
  const apps = types.filter((type) => sectionTypes[type]?.app === true)
  if (apps.length > 0 && app !== true) {
    warn(
      `\`${apps[0]}\` is an app (\`app: true\` in its meta.js), and its page doesn't say \`app: true\`: ` +
        'the addresses below the page are not the app\'s, so its links to them are not found. Add `app: true` to the page\'s settings',
    )
    return
  }
  // Said only where every section's type is known, so a type the note above would name is not missed.
  if (app === true && apps.length === 0 && types.length > 0 && types.every((type) => sectionTypes[type])) {
    warn(
      'this page says `app: true`, and none of its sections is an app: every address below it shows this page. ' +
        'Declare `app: true` in the meta.js of the section type that is the app, or take it off the page',
    )
  }
}

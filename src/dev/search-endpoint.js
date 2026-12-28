import { asyncHandler } from './async-handler.js'

/** Where `uniweb dev` answers a site's search when it is the site's host. */
export const DEV_SEARCH_ADDRESS = '/_search'

/**
 * `uniweb dev`'s search service — offered when the dev server is a site's host (a `$devBackend`
 * with a `records` address, `./records-mount.js`). A host that publishes a services block answers
 * for every service, and one it doesn't name is off, so the dev server names search too and answers
 * it from the same index a static build makes: `GET /_search?q=&lang=&limit=&offset=` →
 * `{ results, total, next }`, each result shaped by `@uniweb/projections`' `searchResult`, as the local
 * index provider shapes its own, and `next` the `offset` of the results after these, while there are
 * more. A site whose search is off, or that names its own address, gets neither.
 *
 * ⛔ Registered SYNCHRONOUSLY, like `mountDevApi`.
 *
 * @param {import('vite').ViteDevServer} server
 * @param {object} options
 * @param {(lang: string|null) => Promise<{ entries?: object[] }|null>} options.readIndex - the
 *   site's search index in a language, as the dev server makes it
 * @returns {string} the address
 */
export function mountDevSearch(server, { readIndex }) {
  server.middlewares.use(asyncHandler(async (req, res, next) => {
    // Every request comes through here, and `new URL` throws on some, `//` for one.
    const url = req.url || ''
    const at = url.indexOf('?')
    if (!(at === -1 ? url : url.slice(0, at)).endsWith(DEV_SEARCH_ADDRESS)) return next()
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    const asked = new URLSearchParams(at === -1 ? '' : url.slice(at))
    const q = asked.get('q') || ''
    const lang = asked.get('lang') || null
    const limit = Math.max(1, Math.min(100, Number(asked.get('limit')) || 10))
    const offset = Math.max(0, Math.trunc(Number(asked.get('offset'))) || 0)

    let answer = { results: [], total: 0 }
    try {
      const index = await readIndex(lang)
      const entries = Array.isArray(index?.entries) ? index.entries : []
      if (q.trim() && entries.length) {
        const engine = await import('@uniweb/projections/search/engine')
        const ranked = engine.rankSearchEntries(engine.buildSearchStructure(entries), q, entries)
        const hits = ranked.hits.map((h) => entries[h.doc])
        const end = offset + limit
        answer = {
          results: hits.slice(offset, end).map((item) => engine.searchResult(item, { terms: ranked.terms })),
          total: hits.length,
          ...(end < hits.length && { next: end }),
        }
      }
    } catch (err) {
      res.statusCode = 500
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ error: `search failed: ${err?.message || err}` }))
    }
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(answer))
  }))
  return DEV_SEARCH_ADDRESS
}

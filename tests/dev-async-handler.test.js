/**
 * A failure in one of the dev server's handlers is that request's alone (`src/dev/async-handler.js`).
 *
 * ⛔ Until 2026-12-26 it ended `uniweb dev`: Vite awaits no handler, so what an `async` one threw was a
 * rejection nobody handled. On a real Vite server, since what is claimed is what Vite does with it.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { asyncHandler } from '../src/dev/async-handler.js'
import { siteContentPlugin } from '../src/site/plugin.js'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

describe('a dev server whose handler fails', { timeout: 20000 }, () => {
  let root
  let server
  const saved = [console.log, console.warn]
  afterEach(async () => {
    await server?.close()
    server = undefined
    if (root) rmSync(root, { recursive: true, force: true })
    root = undefined
    ;[console.log, console.warn] = saved
  })

  function write(rel, text) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }

  /** The server on a site of these files; answers with a request's status. */
  async function serve(plugin, files = {}) {
    console.log = console.warn = () => {}
    root = mkdtempSync(join(tmpdir(), 'uw-dev-handler-'))
    for (const [rel, text] of Object.entries({ 'index.html': '<!doctype html><html><head></head><body></body></html>', ...files })) write(rel, text)
    server = await createServer({ root, configFile: false, logLevel: 'silent', server: { port: 0, host: '127.0.0.1' }, plugins: [plugin] })
    await server.listen()
    const { port } = server.httpServer.address()
    return async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).status
  }

  it('⭐ answers that request with an error, and the next one as ever', async () => {
    const get = await serve({
      name: 'fails',
      configureServer: (s) => {
        s.middlewares.use(asyncHandler(async (req, res, next) => {
          if (req.url !== '/fails') return next()
          await null
          throw new Error('not foreseen')
        }))
      }
    })
    expect(await get('/fails')).toBe(500)
    expect(await get('/')).toBe(200)
  })

  it('⭐ a data file read while it is being written fails the request that reads it', async () => {
    const get = await serve(siteContentPlugin({ sitePath: './' }), {
      'site.yml': 'name: S\nindex: home\nlanguages: [en, fr]\n',
      'queries.yml': 'articles:\n  schema: "@/article"\n',
      'schemas/article.yml': 'name: article\nfields:\n  title: string\n',
      'records/article/one.yml': 'title: One\n',
      'locales/fr.json': '{}',
      'pages/home/1-hero.md': '# Home\n',
      'pages/blog/page.yml': 'title: Blog\nquery: articles\n',
      'pages/blog/[slug]/1-body.md': '# Article\n'
    })
    expect(await get('/fr/llms.txt')).toBe(200)
    const file = join(root, 'public/data/articles.json')
    const whole = readFileSync(file, 'utf8')
    writeFileSync(file, whole.slice(0, whole.length / 2))
    expect(await get('/fr/llms.txt')).toBe(500)
    writeFileSync(file, whole)
    expect(await get('/fr/llms.txt')).toBe(200)
  })
})

describe('the handlers in src/', () => {
  const handlers = readdirSync(SRC, { recursive: true })
    .filter((rel) => rel.endsWith('.js'))
    .flatMap((rel) => [...readFileSync(join(SRC, rel), 'utf8').matchAll(/middlewares\.use\((.*)/g)].map(([, given]) => ({ rel, given })))

  it('⛔ each async one is wrapped', () => {
    expect(handlers.filter(({ given }) => /\basync\b/.test(given) && !/\basyncHandler\(async\b/.test(given))).toEqual([])
    // CONTROL: it does find them.
    expect(handlers.filter(({ given }) => given.includes('asyncHandler(async')).length).toBeGreaterThan(5)
  })
})

/**
 * What a foundation takes from its host — React, `@uniweb/core` — is an import in both files it
 * ships, whoever asks for it (`foundation/config.js`, `buildEntrySSR`).
 *
 * ⛔ A package that ships only CommonJS asks with `require('react')`. Left as it is in an ES module,
 * that builds without a word and throws on the page, where nothing defines `require`. React's own
 * `use-sync-external-store` is such a package, and Tiptap, SWR and Recharts bring it, so this is
 * what a foundation with a rich-text editor or a chart meets. Real builds, and the built files run.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'
import { defineFoundationConfig } from '../src/foundation/config.js'

const HERE = resolve(fileURLToPath(import.meta.url), '..')
const CWD = process.cwd()
const dirs = []
afterEach(() => {
  vi.unstubAllEnvs()
  process.chdir(CWD)
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

/** Build a foundation whose one section draws `cjs-widget`; read and run what it ships. */
async function built(options = {}) {
  const dir = mkdtempSync(join(HERE, '.tmp-externals-'))
  dirs.push(dir)
  const files = {
    'package.json': JSON.stringify({ name: 'externals-fixture', type: 'module', main: './src/_entry.generated.js' }),
    'src/main.js': "export default { name: 'externals-fixture' }\n",
    'src/sections/Hero/index.jsx':
      "import { createWidget } from 'cjs-widget'\nimport './hero.css'\nexport default function Hero() {\n  return createWidget('drawn')\n}\n",
    'src/sections/Hero/hero.css': '.hero { color: red }\n',
    'node_modules/cjs-widget/package.json': JSON.stringify({ name: 'cjs-widget', main: 'index.js' }),
    'node_modules/cjs-widget/index.js':
      "'use strict'\nvar React = require('react')\nexports.createWidget = function (text) { return React.createElement('b', null, text) }\n",
  }
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  process.chdir(dir)
  vi.stubEnv('NODE_ENV', 'production')
  const config = await defineFoundationConfig({ tailwind: false, ...options })
  await build({ ...config, root: dir, configFile: false, logLevel: 'silent' })
  const read = (file) => readFileSync(join(dir, 'dist', file), 'utf8')
  const run = (file) => import(pathToFileURL(join(dir, 'dist', file)).href)
  return { read, run }
}

describe('a CommonJS package that asks for React', () => {
  it('⭐ draws, from the browser’s file and from the server’s', async () => {
    const { read, run } = await built()
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { createElement } = await import('react')
    for (const file of ['entry.js', 'entry-ssr.js']) {
      const { Hero } = await run(file)
      expect(renderToStaticMarkup(createElement(Hero)), file).toBe('<b>drawn</b>')
      expect(read(file), file).toMatch(/from\s*["'`]react["'`]/)
      expect(read(file), file).not.toMatch(/require\(["'`]react["'`]\)/)
    }
  })
})

describe('a project’s own bundler options', () => {
  // ⛔ Until 1.29.0 either name replaced the framework's whole set: React came inside the foundation.
  it.each(['rolldownOptions', 'rollupOptions'])('%s are added to the framework’s', async (name) => {
    const { read } = await built({ build: { [name]: { output: { banner: '/*! acme */' } } } })
    const code = read('entry.js')
    expect(code).toContain('/*! acme */')
    expect(code).toMatch(/from\s*["'`]react["'`]/)
    expect(read('assets/style.css')).toContain('.hero')
  })

  it('`externals` adds a package the host provides', async () => {
    const { read } = await built({ externals: ['cjs-widget'] })
    expect(read('entry.js')).toMatch(/from\s*["'`]cjs-widget["'`]/)
  })
})

/**
 * Whether what is installed for a foundation is what it was built with — `src/foundation/installed-record.js`.
 *
 * A foundation bundles kit and every other package it imports, so an update inside a declared range
 * makes its `dist/` old with no file of its own changed. Measured 2026-12-22: a site build then
 * prerendered pages with the old package's markup beside JavaScript with the new one's.
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { installedChanged, recordInstalled } from '../src/foundation/installed-record.js'

let ws, foundation, dist
const put = (rel, body) => {
  mkdirSync(dirname(join(ws, rel)), { recursive: true })
  writeFileSync(join(ws, rel), body)
}
beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'uw-installed-')))
  put('foundations/classic/package.json', '{}')
  foundation = join(ws, 'foundations/classic')
  dist = join(foundation, 'dist')
})
afterEach(() => rmSync(ws, { recursive: true, force: true }))
const kept = () => JSON.parse(readFileSync(join(dist, 'meta/installed.json'), 'utf8'))

for (const [pm, record] of [
  ['pnpm', 'node_modules/.pnpm/lock.yaml'],
  ['npm', 'node_modules/.package-lock.json']
]) {
  describe(`under ${pm}`, () => {
    test("⭐ it changed when the package manager's record of the install did, whatever any file's time", () => {
      put(record, 'kit 1.8.8')
      recordInstalled(foundation, dist)
      expect(kept().record).toBe(`../../${record}`)
      expect(installedChanged(foundation, dist)).toBe(false)
      put(record, 'kit 1.8.9')
      const longAgo = new Date(Date.now() - 1e9)
      utimesSync(join(ws, record), longAgo, longAgo)
      expect(installedChanged(foundation, dist)).toBe(true)
    })

    test('an install that writes the same record again changed nothing', () => {
      put(record, 'kit 1.8.8')
      recordInstalled(foundation, dist)
      rmSync(join(ws, 'node_modules'), { recursive: true })
      put(record, 'kit 1.8.8')
      expect(installedChanged(foundation, dist)).toBe(false)
    })
  })
}

test('the nearest record is the one, so a project inside another has its own', () => {
  put('node_modules/.pnpm/lock.yaml', 'the outer workspace')
  put('foundations/node_modules/.package-lock.json', 'the project')
  recordInstalled(foundation, dist)
  expect(kept().record).toBe('../node_modules/.package-lock.json')
  put('node_modules/.pnpm/lock.yaml', 'the outer workspace, changed')
  expect(installedChanged(foundation, dist)).toBe(false)
})

test('it changed when the record is gone: another package manager, say', () => {
  put('node_modules/.package-lock.json', 'kit 1.8.8')
  recordInstalled(foundation, dist)
  rmSync(join(ws, 'node_modules'), { recursive: true })
  expect(installedChanged(foundation, dist)).toBe(true)
})

test('nothing is claimed of a build that kept no record: no install this knows, or an older build', () => {
  // The temp folder may itself be inside a project; the foundation's own folder is what is asked here.
  mkdirSync(join(dist, 'meta'), { recursive: true })
  expect(installedChanged(foundation, dist)).toBe(false)
  writeFileSync(join(dist, 'meta/installed.json'), 'not JSON')
  expect(installedChanged(foundation, dist)).toBe(false)
})

test('one left by an earlier build is not kept when this one finds no record', () => {
  put('node_modules/.package-lock.json', 'kit 1.8.8')
  recordInstalled(foundation, dist)
  rmSync(join(ws, 'node_modules'), { recursive: true })
  recordInstalled(foundation, dist)
  expect(existsSync(join(dist, 'meta/installed.json'))).toBe(false)
})

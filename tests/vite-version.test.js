/**
 * A project whose Vite is older than the build needs is told so, with the command that moves it
 * (`src/vite-version.js`). Without it a foundation stops on a function Vite 7 does not have, and a
 * site's dev server starts and then refuses files its pages need.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIN_VITE, isSupportedVite, requireVite } from '../src/vite-version.js'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const CWD = process.cwd()
const dirs = []
afterEach(() => {
  process.chdir(CWD)
  vi.doUnmock('vite')
  vi.resetModules()
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

it('is the version the peer range asks for', () => {
  expect(manifest.peerDependencies.vite).toBe(`^${MIN_VITE.join('.')}.0`)
})

it.each([
  ['7.3.8', false], ['8.0.0', false], ['8.3.9', false], ['8.4.0', true], ['8.12.1', true], ['9.0.0', true],
])('Vite %s: %s', (version, supported) => expect(isSupportedVite(version)).toBe(supported))

it('hands back the project’s own when it will do', async () => {
  expect((await requireVite()).version).toBe((await import('vite')).version)
})

describe('a project with Vite 7', () => {
  const said = /needs Vite 8\.4 or later, and the project has 7\.3\.8\. Run `npx uniweb@latest update --yes`/
  const onVite7 = () => {
    vi.resetModules()
    vi.doMock('vite', async (original) => ({ ...(await original()), version: '7.3.8', esmExternalRequirePlugin: undefined }))
    const dir = mkdtempSync(join(tmpdir(), 'uw-vite7-'))
    dirs.push(dir)
    process.chdir(dir)
  }

  it('is told by the foundation’s config', async () => {
    onVite7()
    const { defineFoundationConfig } = await import('../src/foundation/config.js')
    await expect(defineFoundationConfig({ tailwind: false })).rejects.toThrow(said)
  })

  it('is told by the site’s', async () => {
    onVite7()
    const { defineSiteConfig } = await import('../src/site/config.js')
    await expect(defineSiteConfig({ tailwind: false })).rejects.toThrow(said)
  })
})

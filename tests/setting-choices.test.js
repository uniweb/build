/**
 * A setting lists its choices as `options:`, the one spelling an editor offers and `@uniweb/schemas`
 * reads. `enum:` is how a data field lists its values, so a setting that lists its choices there
 * offers none: the foundation's build stops, naming each one and what to write [Diego, 2026-11-29:
 * "let's go with stop as you recommended"]. A site reading its foundation's declarations warns.
 */

import { reportPlacementDeclarations } from '../src/schema.js'

let warnings
beforeEach(() => {
  warnings = []
  vi.spyOn(console, 'warn').mockImplementation((message) => warnings.push(String(message)))
})
afterEach(() => vi.restoreAllMocks())

/** What the build says when it stops, or null when it goes on. */
const stopsWith = (components, options) => {
  try {
    reportPlacementDeclarations(components, options)
    return null
  } catch (err) {
    return err.message
  }
}

describe("a setting's choices", () => {
  it('stops the build on a setting that lists them as enum:, naming it and the options: to write', () => {
    const text = stopsWith({
      Hero: { name: 'Hero', params: { layout: { type: 'select', enum: ['over', 'beside'], default: 'over' }, align: { enum: ['left'] } } },
    })
    expect(text).toMatch(/Hero \(meta\.js\): params\.layout lists its choices as enum:/)
    expect(text).toMatch(/Write options: \["over","beside"\] in its place\./)
    expect(text).toMatch(/params\.align lists its choices as enum:/)
  })

  it('says to remove enum: where options: already lists them', () => {
    const text = stopsWith({ Hero: { name: 'Hero', params: { layout: { options: ['over'], enum: ['over'] } } } })
    expect(text).toMatch(/Remove enum: — options: already lists them\./)
  })

  it('says nothing of a setting whose choices are options:, nor of a data field\'s enum:', () => {
    const components = {
      Hero: {
        name: 'Hero',
        params: { layout: { type: 'select', options: ['over', { value: 'beside', label: 'Beside' }] }, size: 'string' },
        data: { links: { type: { type: 'string', enum: ['plain', 'button'] } } },
      },
    }
    expect(stopsWith(components)).toBeNull()
    expect(warnings).toEqual([])
  })

  it('warns, and goes on, where a site reads its foundation', () => {
    expect(stopsWith({ Hero: { name: 'Hero', params: { layout: { enum: ['over'] } } } }, { strict: false })).toBeNull()
    expect(warnings.join('\n')).toMatch(/params\.layout lists its choices as enum:/)
  })
})

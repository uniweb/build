/**
 * `blueprint.yml` — how a backend started from a site begins (`src/uwx/blueprint.js`).
 *
 * ⭐ What is pinned here:
 *
 *   - its shape is checked early and offline, each refusal naming the key, and nothing past the
 *     shape is refused: a public query's `where`, `sort` and `limit`, and what a hook's `settings`
 *     hold, are the backend's to judge, and a type none of the site's foundations declares is a
 *     warning;
 *   - a push sends it as the `backend` row's `config.blueprint`, each `@/x` in full, on or off;
 *   - a pull writes it back with `@/x`, never into `site.yml`, and a pull of what was pushed
 *     changes no file; a row with no blueprint leaves the file alone, and says so;
 *   - a static build checks it and writes it nowhere.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import {
  readBlueprint,
  blueprintProblems,
  refuseUnreadableBlueprint,
  blueprintForWire,
  blueprintFromWire,
  blueprintWarnings,
  mappingMisfits,
  siteDeclaredTypes,
  writePulledBlueprint,
  sameBlueprint,
  liftBlueprint
} from '../src/uwx/blueprint.js'
import { siteProjectToDocument } from '../src/uwx/site.js'
import { emitSyncPackages, siteContentDocumentToProject, siteSelfScope } from '../src/uwx/index.js'
import { collectSiteContent } from '../src/site/content-collector.js'

let ROOT, SITE
beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'uw-blueprint-'))
  SITE = join(ROOT, 'site')
})
afterEach(() => rmSync(ROOT, { recursive: true, force: true }))

const BACKEND = 'http://backend.test'

const w = (rel, body) => {
  const p = join(ROOT, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body))
}
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

// The doc's example, with comments, as an author writes it.
const BLUEPRINT = `# How a backend started from this site begins
signup: invite_only

teams:
  sales: { label: Sales }   # each one starts empty
  service: { label: Service }

access:
  '@/vehicle':
    add: [sales]
    all: { sales: edit }
  '@/store':
    add: []
    all: { members: read }

publicQueries:
  '@/vehicle': { whole: true, where: { status: { in: [available, pending] } } }
  '@/store': { whole: true }
`

const SITE_YML = 'name: T\nfoundation: fnd\nservices:\n  backend:\n    grade: small\n'

/** A site on a local foundation named `@acme/fnd`, whose own data schemas are `vehicle` and `store`. */
function makeSite({ siteYml = SITE_YML, blueprint = BLUEPRINT, ownSchemas = ['vehicle', 'store'], foundationName = '@acme/fnd' } = {}) {
  w('site/site.yml', siteYml)
  if (blueprint !== null) w('site/blueprint.yml', blueprint)
  w('site/package.json', { name: 'site', dependencies: { fnd: 'file:../fdn' } })
  w('site/pages/home/index.md', '---\ntype: Hero\n---\n\n# Home\n')
  w('fdn/package.json', { name: 'fnd', type: 'module', main: './_entry.generated.js' })
  w('fdn/main.js', `export default { name: '${foundationName}' }\n`)
  for (const name of ownSchemas) w(`fdn/schemas/${name}.yml`, `name: ${name}\nfields:\n  title: { type: string }\n`)
  return SITE
}

const backendRow = (doc) => doc.services?.find((r) => r.name === 'backend')

const WIRE = {
  signup: 'invite_only',
  teams: { sales: { label: 'Sales' }, service: { label: 'Service' } },
  access: {
    '@acme/vehicle': { add: ['sales'], all: { sales: 'edit' } },
    '@acme/store': { add: [], all: { members: 'read' } }
  },
  publicQueries: {
    '@acme/vehicle': { whole: true, where: { status: { in: ['available', 'pending'] } } },
    '@acme/store': { whole: true }
  }
}

describe('blueprint.yml — its shape', () => {
  it("the doc's example is a blueprint", () => {
    expect(blueprintProblems(yaml.load(BLUEPRINT))).toEqual([])
  })

  it("takes the members' agents as the backend checks them, and sends them as written", () => {
    const agent = {
      enabled: true,
      limits: { site_month: 20000 },
      agents: { instructor: { enabled: true, who: { teams: ['instructors'] }, tools: ['draft_course'], instructions: 'Help.', model: null } },
    }
    expect(blueprintProblems({ teams: { instructors: {} }, agent })).toEqual([])
    expect(blueprintForWire({ agent }, '@acme').agent).toEqual(agent)
  })

  it('an empty file says nothing yet, and is one', () => {
    makeSite({ blueprint: '# to fill in\n' })
    expect(readBlueprint(SITE)).toEqual({})
    expect(blueprintProblems({})).toEqual([])
  })

  // Each line of the file's shape, refused by its key path — the path the backend's refusal names.
  const refused = [
    ['a key that is not one', { team: {} }, /`team` is not one of its keys/],
    ['an agent section that is not a map', { agent: [] }, /`agent` is a map/],
    ['a sign-up that is neither', { signup: 'closed' }, /`signup` is `open` or `invite_only`/],
    ['teams that are not a map', { teams: ['sales'] }, /`teams` is a map of teams by id/],
    ['a team id with capitals', { teams: { Sales: {} } }, /`teams\.Sales`: a team's id is lowercase/],
    ['`members` as a team', { teams: { members: {} } }, /`teams\.members`: `members` means every member/],
    ['a team that is not a map', { teams: { sales: null } }, /`teams\.sales` is a map — `sales: \{\}`/],
    ['a team key that is not `label`', { teams: { sales: { size: 3 } } }, /`teams\.sales\.size` is not a team's key/],
    ['a label that is no name', { teams: { sales: { label: 7 } } }, /`teams\.sales\.label` is the team's name/],
    ['two teams of one name', { teams: { sales: {}, crew: { label: 'sales' } } }, /`teams\.sales` and `teams\.crew` are both named `sales`/],
    ['a type with no `@`', { access: { vehicle: {} } }, /`access\.vehicle` names no type: .*`'@\/vehicle'`/],
    ['a line that is not a map', { access: { '@/x': null } }, /`access\.@\/x` is a map of `add`, `all` and `payments`/],
    ['a key of a line that is not one', { access: { '@/x': { delete: [] } } }, /`access\.@\/x\.delete` is not one of a type's keys/],
    ['`add` as a word', { access: { '@/x': { add: 'sales' } } }, /`access\.@\/x\.add` is `open`, a list of teams, or `\[\]`/],
    ['`add` naming members', { access: { '@/x': { add: ['members'] } } }, /write `add: open`/],
    ['`add` naming a team the file does not found', { teams: {}, access: { '@/x': { add: ['sales'] } } }, /`access\.@\/x\.add` names `sales`, which is not one of `teams`/],
    ['`all` naming no team', { teams: {}, access: { '@/x': { all: { sales: 'read' } } } }, /`access\.@\/x\.all\.sales` is neither one of `teams` nor `members`/],
    ['the old `view`', { access: { '@/x': { all: { members: 'view' } } } }, /`access\.@\/x\.all\.members` is `view`: the level that reads every entry is `read`/],
    ['`admin` for every member', { access: { '@/x': { all: { members: 'admin' } } } }, /`access\.@\/x\.all\.members` is `admin`, which every member would hold/],
    ['`payments` as a word', { teams: { staff: {} }, access: { '@/x': { payments: 'staff' } } }, /`access\.@\/x\.payments` is a list of teams/],
    ['`payments` left empty', { access: { '@/x': { payments: null } } }, /`access\.@\/x\.payments` is a list of teams.*not empty/],
    ['`payments` naming members', { access: { '@/x': { payments: ['members'] } } }, /`access\.@\/x\.payments` names `members`.*only a team/],
    ['`payments` listing what is no id', { access: { '@/x': { payments: [3] } } }, /`access\.@\/x\.payments` lists `3`, which is not a team's id/],
    ['`payments` naming a team the file does not found', { teams: { board: {} }, access: { '@/x': { payments: ['staff'] } } }, /`access\.@\/x\.payments` names `staff`, which is not one of `teams`/],
    ['`payments` in a file with no teams', { access: { '@/x': { payments: ['staff'] } } }, /`access\.@\/x\.payments` names `staff`, which is not one of `teams`/],
    ['a public query that says nothing of `whole`', { publicQueries: { '@/x': { where: { a: 1 } } } }, /`publicQueries\.@\/x` says nothing of `whole`/],
    ['`whole` as a word', { publicQueries: { '@/x': { whole: 'yes' } } }, /`publicQueries\.@\/x\.whole` is the text `yes`.*Write `whole: true`/],
    ['a public query key that is not one', { publicQueries: { '@/x': { whole: false, page: 2 } } }, /`publicQueries\.@\/x\.page` is not one of a public query's keys/],
    ['a public query that is not a map', { publicQueries: { '@/x': true } }, /`publicQueries\.@\/x` is a map that says at least `whole`/],
    ['`owners_in` naming a team the file does not found', { teams: { board: {} }, publicQueries: { '@/x': { whole: false, owners_in: 'staff' } } }, /`publicQueries\.@\/x\.owners_in` names `staff`, which is not one of `teams`/],
    ['`owners_in` in a file with no teams', { publicQueries: { '@/x': { whole: false, owners_in: 'staff' } } }, /`publicQueries\.@\/x\.owners_in` names `staff`, which is not one of `teams`/],
    ['`owners_in` naming members', { publicQueries: { '@/x': { whole: false, owners_in: 'members' } } }, /`publicQueries\.@\/x\.owners_in` names `members`.*leave `owners_in` out/],
    ['`owners_in` as a list', { teams: { a: {}, b: {} }, publicQueries: { '@/x': { whole: false, owners_in: ['a', 'b'] } } }, /`publicQueries\.@\/x\.owners_in` is one team's id/]
  ]
  for (const [what, blueprint, message] of refused) {
    it(`refuses ${what}, by its key`, () => {
      expect(() => refuseUnreadableBlueprint(blueprint)).toThrow(message)
    })
  }

  it('⭐ takes a team\'s `admin` over every entry of a type', () => {
    expect(blueprintProblems({ teams: { board: {} }, access: { '@/x': { all: { board: 'admin', members: 'read' } } } })).toEqual([])
  })

  it("⭐ takes the teams that read a type's `payments`, and sends them and pulls them back as written", () => {
    const file = {
      teams: { treasurer: { label: 'Treasurer' } },
      access: { '@/memberships-level': { all: { members: 'read', treasurer: 'admin' }, payments: ['treasurer'] } }
    }
    expect(blueprintProblems(file)).toEqual([])
    const wire = blueprintForWire(file, '@acme')
    expect(wire.access).toEqual({ '@acme/memberships-level': file.access['@/memberships-level'] })
    expect(blueprintFromWire(wire, { scope: '@acme' })).toEqual(file)
  })

  it('takes `payments` with no team, and one team twice', () => {
    expect(blueprintProblems({ access: { '@/x': { payments: [] } } })).toEqual([])
    expect(blueprintProblems({ teams: { a: {} }, access: { '@/x': { payments: ['a', 'a'] } } })).toEqual([])
  })

  it('says a refused `teams` once, not again at a `payments` naming it', () => {
    expect(blueprintProblems({ teams: ['staff'], access: { '@/x': { payments: ['staff'] } } })).toHaveLength(1)
  })

  it("⭐ leaves a public query's set to the backend: a sort with no limit, any where, any limit", () => {
    expect(
      blueprintProblems({
        publicQueries: {
          '@/x': { whole: false, sort: 'title' },
          '@/y': { whole: true, where: { 'a.b': { near: 3 } }, limit: 0 }
        }
      })
    ).toEqual([])
  })

  it("⭐ takes a public query's `owners_in`, and sends it and pulls it back as written", () => {
    const file = {
      teams: { 'members-in-good-standing': { label: 'Members in good standing', joins: { holds: ['@/memberships-level'] } } },
      publicQueries: { '@/memberships-listing': { whole: false, owners_in: 'members-in-good-standing', where: { a: { eq: true } } } }
    }
    expect(blueprintProblems(file)).toEqual([])
    const wire = blueprintForWire(file, '@acme')
    expect(wire.publicQueries).toEqual({ '@acme/memberships-listing': file.publicQueries['@/memberships-listing'] })
    expect(blueprintFromWire(wire, { scope: '@acme' })).toEqual(file)
  })

  it('says a refused `teams` once, not again at an `owners_in` naming it', () => {
    const found = blueprintProblems({ teams: ['staff'], publicQueries: { '@/x': { whole: false, owners_in: 'staff' } } })
    expect(found).toHaveLength(1)
  })

  it('says one mistake once: a team it refuses is not refused again at each line naming it', () => {
    const found = blueprintProblems({ teams: { Sales: {} }, access: { '@/x': { add: ['Sales'], all: { Sales: 'edit' } } } })
    expect(found).toHaveLength(1)
  })
})

describe('reading the file', () => {
  it('none is null', () => {
    makeSite({ blueprint: null })
    expect(readBlueprint(SITE)).toBe(null)
  })

  it('a file that is not a map is refused', () => {
    makeSite({ blueprint: '- signup\n' })
    expect(() => readBlueprint(SITE)).toThrow(/blueprint\.yml is a map of `signup`, `teams`, `access`, `publicQueries`, `store`, `integrations` and `agent`/)
  })

  it('⭐ an unquoted `@` key says to quote it — YAML names only the line', () => {
    makeSite({ blueprint: 'access:\n  @/vehicle:\n    add: open\n' })
    expect(() => readBlueprint(SITE)).toThrow(/A key that starts with `@` is quoted: `'@\/vehicle':`/)
  })
})

describe('blueprint.yml beside site.yml', () => {
  it('a `blueprint:` in site.yml is refused: the file is its one home', () => {
    expect(() =>
      refuseUnreadableBlueprint(null, { siteYml: { services: { backend: { blueprint: { signup: 'open' } } } } })
    ).toThrow(/`services\.backend\.blueprint` is not read from site\.yml.*`blueprint\.yml`/)
  })

  it('a blueprint beside a site.yml that asks for no backend is refused', () => {
    expect(() => refuseUnreadableBlueprint({ signup: 'open' }, { siteYml: { services: { search: true } } })).toThrow(
      /site\.yml asks for none\. Add `backend: true` under `services:`/
    )
    expect(() => refuseUnreadableBlueprint({ signup: 'open' }, { siteYml: {} })).toThrow(/asks for none/)
  })

  it('⭐ a backend that is off still carries it — a pull writes an off row back so', () => {
    for (const backend of [false, { enabled: false, grade: 'small' }, true, { grade: 'small' }]) {
      expect(() => refuseUnreadableBlueprint({ signup: 'open' }, { siteYml: { services: { backend } } })).not.toThrow()
    }
  })
})

describe('a push', () => {
  it('⭐ sends it as the backend row\'s `config.blueprint`, each type in full, beside the rest of the request', async () => {
    const doc = await siteProjectToDocument(makeSite())
    expect(backendRow(doc)).toEqual({ $id: 'backend', name: 'backend', config: { grade: 'small', blueprint: WIRE } })
  })

  it('CONTROL — with no blueprint the row is what it was', async () => {
    const doc = await siteProjectToDocument(makeSite({ blueprint: null }))
    expect(backendRow(doc)).toEqual({ $id: 'backend', name: 'backend', config: { grade: 'small' } })
  })

  it('an off backend carries it too', async () => {
    const doc = await siteProjectToDocument(makeSite({ siteYml: 'name: T\nfoundation: fnd\nservices:\n  backend: false\n' }))
    expect(backendRow(doc)).toEqual({ $id: 'backend', name: 'backend', enabled: false, config: { blueprint: WIRE } })
  })

  it('a type of another scope goes as written', async () => {
    const doc = await siteProjectToDocument(makeSite({ blueprint: "access:\n  '@std/person': { add: open }\n" }))
    expect(backendRow(doc).config.blueprint).toEqual({ access: { '@std/person': { add: 'open' } } })
  })

  it('⛔ two names for one type are refused: the row is a map, and one would be lost', async () => {
    makeSite({ blueprint: "access:\n  '@/vehicle': { add: open }\n  '@acme/vehicle': { add: [] }\n" })
    await expect(siteProjectToDocument(SITE)).rejects.toThrow(/`access\.@\/vehicle` and `access\.@acme\/vehicle` name one type, `@acme\/vehicle`/)
  })

  it('⛔ a malformed blueprint refuses the whole push', async () => {
    makeSite({ blueprint: "access:\n  '@/vehicle': { add: sales }\n" })
    await expect(emitSyncPackages(SITE, { backend: BACKEND })).rejects.toThrow(/`access\.@\/vehicle\.add` is `open`/)
  })

  it('⭐ warns of a type none of the foundations declares, and never refuses it', async () => {
    makeSite({ blueprint: "access:\n  '@/vehicle': { add: open }\n  '@/vehicel': { add: open }\n" })
    const pkg = await emitSyncPackages(SITE, { backend: BACKEND })
    const said = pkg.warnings.filter((m) => m.startsWith('blueprint.yml'))
    // CONTROL: the declared one is not named.
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/`access\.@\/vehicel` names a type none of this site's foundations declares/)
    expect(pkg.siteContent).not.toBe(null)
  })

  it('⭐ warns of it while the foundation has no scope, as every project has until its first register', async () => {
    makeSite({ foundationName: 'fnd', blueprint: "access:\n  '@/vehicle': { add: open }\n  '@/vehicel': { add: open }\n" })
    const pkg = await emitSyncPackages(SITE, { backend: BACKEND })
    const said = pkg.warnings.filter((m) => m.startsWith('blueprint.yml'))
    expect(said.filter((m) => /names a type none of this site's foundations declares/.test(m))).toEqual([
      expect.stringMatching(/^blueprint\.yml: `access\.@\/vehicel` names a type/)
    ])
    // …beside the push's word on each `@/x` that goes as written — the declared one included.
    expect(said.filter((m) => /has no scope yet/.test(m))).toHaveLength(2)
  })
})

describe('a pull', () => {
  /** What a backend holds after a push of these files: the document the push sent. */
  const pushed = async () => siteProjectToDocument(SITE, { backend: BACKEND })
  const pull = async (document) =>
    siteContentDocumentToProject({ document, siteRoot: SITE, backend: BACKEND, scope: await siteSelfScope(SITE) })

  it('⭐ a pull of what was pushed changes no file — comments and all', async () => {
    makeSite()
    const before = { blueprint: read('site/blueprint.yml'), site: read('site/site.yml') }
    const report = await pull(await pushed())
    expect(report.config.blueprint).toEqual({ file: 'unchanged' })
    expect(read('site/blueprint.yml')).toBe(before.blueprint)
    expect(read('site/site.yml')).toBe(before.site)
  })

  it('⭐ writes it to its own file with `@/x`, and never into site.yml', async () => {
    makeSite({ blueprint: null })
    const document = await pushed()
    backendRow(document).config.blueprint = WIRE
    const report = await pull(document)
    expect(report.config.blueprint).toEqual({ file: 'updated' })
    expect(yaml.load(read('site/blueprint.yml'))).toEqual(yaml.load(BLUEPRINT))
    expect(yaml.load(read('site/site.yml')).services).toEqual({ backend: { grade: 'small' } })
  })

  it('edits only what changed, and keeps a type the file names in full', async () => {
    makeSite({ blueprint: "# ours\nsignup: invite_only\naccess:\n  '@acme/vehicle': { add: open }   # in full\n" })
    const document = await pushed()
    backendRow(document).config.blueprint.signup = 'open'
    await pull(document)
    expect(read('site/blueprint.yml')).toBe("# ours\nsignup: open\naccess:\n  '@acme/vehicle': { add: open }   # in full\n")
  })

  it('⭐ a row with no blueprint leaves the file alone, and says the next push sends it', async () => {
    makeSite()
    const before = read('site/blueprint.yml')
    const document = await pushed()
    delete backendRow(document).config.blueprint
    const report = await pull(document)
    expect(report.config.blueprint.file).toBe('kept')
    expect(report.config.blueprint.note).toMatch(/holds no blueprint, so blueprint\.yml is left as it is\. The next push sends it/)
    expect(read('site/blueprint.yml')).toBe(before)
  })

  it('a site with no backend row leaves the file alone too, and says what the push needs', async () => {
    makeSite()
    const document = await pushed()
    document.services = document.services.filter((r) => r.name !== 'backend')
    const report = await pull(document)
    expect(report.config.blueprint.file).toBe('kept')
    expect(report.config.blueprint.note).toMatch(/asks for no backend/)
  })

  it('a document with no services says nothing of it', async () => {
    makeSite()
    const document = await pushed()
    delete document.services
    const report = await pull(document)
    expect(report.config.blueprint).toBeUndefined()
  })

  it('⭐ an off row with a blueprint, pulled into a copy whose site.yml names no backend, writes its line', async () => {
    makeSite({ siteYml: 'name: T\nfoundation: fnd\n', blueprint: null })
    const document = await siteProjectToDocument(SITE)
    document.services = [{ $id: 'backend', name: 'backend', enabled: false, config: { blueprint: WIRE } }]
    await pull(document)
    expect(yaml.load(read('site/site.yml')).services).toEqual({ backend: false })
    // …so the next push has the row to send the file on, as the site holds it.
    expect(backendRow(await siteProjectToDocument(SITE))).toEqual({ $id: 'backend', name: 'backend', enabled: false, config: { blueprint: WIRE } })
  })
})

describe('the wire, both ways', () => {
  it('names each type in full, and back as the foundation names it', () => {
    const file = yaml.load(BLUEPRINT)
    expect(blueprintForWire(file, '@acme')).toEqual(WIRE)
    expect(blueprintFromWire(WIRE, { scope: '@acme' })).toEqual(file)
  })

  it('with no scope, an `@/x` goes as written', () => {
    expect(blueprintForWire({ access: { '@/x': {} } }, null)).toEqual({ access: { '@/x': {} } })
  })

  it("a pull with no file to compare writes the site's as `@/x`", () => {
    makeSite({ blueprint: null })
    const rows = [{ name: 'backend', config: { blueprint: WIRE } }]
    expect(writePulledBlueprint({ siteRoot: SITE, rows, scope: '@acme' })).toEqual({ file: 'updated' })
    expect(yaml.load(read('site/blueprint.yml'))).toEqual(yaml.load(BLUEPRINT))
  })

  it('⭐ two blueprints say the same whatever order a backend keeps their keys in', () => {
    // A backend's status returned the starter's `signup` after its `access` (measured 2026-11-10 on a
    // local backend), so a comparison by bytes would read every pushed blueprint as changed.
    const reordered = Object.fromEntries(Object.entries(WIRE).reverse())
    expect(Object.keys(reordered)).not.toEqual(Object.keys(WIRE)) // CONTROL — the order differs
    expect(sameBlueprint(reordered, WIRE)).toBe(true)
    expect(sameBlueprint({ ...WIRE, signup: 'open' }, { ...WIRE, signup: 'invite_only' })).toBe(false)
  })

  it('a list keeps its order: teams listed in another order are another line', () => {
    expect(sameBlueprint({ access: { '@acme/x': { add: ['a', 'b'] } } }, { access: { '@acme/x': { add: ['b', 'a'] } } })).toBe(false)
  })

  it('no blueprint is never the same as one, and none is the same as none', () => {
    expect(sameBlueprint(undefined, WIRE)).toBe(false)
    expect(sameBlueprint(WIRE, null)).toBe(false)
    expect(sameBlueprint(undefined, null)).toBe(true)
  })

  it("the row's blueprint is lifted out of the `backend` row, the rest left as it was", () => {
    const rows = [{ name: 'google', config: { id: 'G-1' } }, { name: 'backend', config: { grade: 'pro', blueprint: WIRE } }]
    expect(liftBlueprint(rows)).toEqual({
      rows: [{ name: 'google', config: { id: 'G-1' } }, { name: 'backend', config: { grade: 'pro' } }],
      blueprint: WIRE,
      backend: true
    })
    expect(liftBlueprint([{ name: 'backend' }])).toEqual({ rows: [{ name: 'backend' }], blueprint: undefined, backend: true })
  })
})

describe('a static build', () => {
  it('⭐ checks it and writes it nowhere', async () => {
    makeSite()
    const content = await collectSiteContent(SITE)
    const text = JSON.stringify(content)
    for (const word of ['invite_only', 'publicQueries', 'vehicle', 'blueprint']) expect(text).not.toContain(word)
  })

  it('stops on a malformed one, as a push does', async () => {
    makeSite({ blueprint: 'signup: closed\n' })
    await expect(collectSiteContent(SITE)).rejects.toThrow(/blueprint\.yml: `signup` is `open` or `invite_only`/)
  })
})

describe('what a backend would leave out', () => {
  it('names a type the declared ones do not hold, by its key', () => {
    const declared = { types: new Set(['@acme/vehicle']) }
    expect(blueprintWarnings({ publicQueries: { '@/vehicle': { whole: true }, '@/stor': { whole: true } } }, { scope: '@acme', declared })).toEqual([
      expect.stringMatching(/^blueprint\.yml: `publicQueries\.@\/stor` names a type none of this site's foundations declares/)
    ])
  })

  it('says nothing when the declared types could not all be read', () => {
    expect(blueprintWarnings({ access: { '@/anything': {} } }, { scope: '@acme', declared: { types: null } })).toEqual([])
  })

  it('says, at a push, that an `@/x` goes as written while the foundation has no scope', () => {
    expect(blueprintWarnings({ access: { '@/vehicle': {} } }, { scope: null, declared: { types: null }, sending: true })).toEqual([
      expect.stringMatching(/the foundation has no scope yet/)
    ])
    // A build sends nothing, and a project's foundation has no scope until its first register.
    expect(blueprintWarnings({ access: { '@/vehicle': {} } }, { scope: null, declared: { types: null } })).toEqual([])
  })

  it('⭐ with no scope, still names an `@/x` the foundation does not declare — its own types are `@/x` too', () => {
    const declared = { types: new Set(['@/vehicle']) }
    const blueprint = { access: { '@/vehicle': {}, '@/vehicel': {} } }
    // CONTROL: the declared one is not named.
    expect(blueprintWarnings(blueprint, { scope: null, declared })).toEqual([
      expect.stringMatching(/^blueprint\.yml: `access\.@\/vehicel` names a type none of this site's foundations declares/)
    ])
  })

  it('reads the types a foundation with no scope declares as its own, `@/x`', async () => {
    makeSite({ foundationName: 'fnd' })
    const declared = await siteDeclaredTypes(SITE, yaml.load(read('site/site.yml')), { scope: null })
    expect([...declared.types].sort()).toEqual(['@/store', '@/vehicle'])
  })

  it("reads the types a local foundation declares from its source — its `schemas/`", async () => {
    makeSite()
    const declared = await siteDeclaredTypes(SITE, yaml.load(read('site/site.yml')), { scope: '@acme' })
    expect([...declared.types].sort()).toEqual(['@acme/store', '@acme/vehicle'])
  })

  it('cannot read a cataloged foundation\'s, and says so', async () => {
    const declared = await siteDeclaredTypes(ROOT, { foundation: '@acme/fnd@1.0.0' }, { scope: '@acme' })
    expect(declared.types).toBe(null)
    expect(declared.unread[0]).toMatch(/`@acme\/fnd@1\.0\.0`, is not in this project/)
  })

  it("an extension it cannot read leaves the types unchecked", async () => {
    makeSite()
    const siteYml = { ...yaml.load(read('site/site.yml')), extensions: ['https://cdn.example.com/fx/entry.js'] }
    const declared = await siteDeclaredTypes(SITE, siteYml, { scope: '@acme' })
    expect(declared.types).toBe(null)
    expect(declared.unread).toEqual(['the extension `https://cdn.example.com/fx/entry.js` is not in this project'])
  })

  it('CONTROL — the file exists in the fixture', () => {
    makeSite()
    expect(existsSync(join(SITE, 'blueprint.yml'))).toBe(true)
  })
})

// ⭐ `integrations:` — what a backend started from the site begins connected to, by one of the
// foundation's mappings. Its shape is checked exactly as a backend checks it; its `mapping:` is
// named in full, and nothing in a `filter` is touched.
describe('integrations', () => {
  const FILE = {
    integrations: {
      'meta-catalog': { label: 'Meta catalog', mapping: '@/vehicle-to-meta', channel: 'feed', trigger: 'on_fetch', enabled: true },
      'dms-sold': { label: 'Sold to the DMS', mapping: '@/vehicle-to-dms', channel: 'http', trigger: 'on_match', filter: { where: { status: 'sold' } } },
      'by-hand': { mapping: '@other/thing', channel: 'file', trigger: 'manual' },
      'auto-grade': {
        mapping: '@/submission-to-grader', channel: 'http', trigger: 'on_change',
        reply: '@/grade-back', reply_about: 'identity.submission',
      },
      // A hook: the other system posts its events to the integration's own address, each written
      // through the line's inbound mapping. No `enabled`: it starts off until its key is set.
      'stock-arrivals': { label: 'Arrivals from inventory', mapping: '@/stock-arrivals', channel: 'hook', trigger: 'on_event' },
    },
  }
  const WIRE_I = {
    integrations: {
      'meta-catalog': { ...FILE.integrations['meta-catalog'], mapping: '@acme/vehicle-to-meta' },
      'dms-sold': { ...FILE.integrations['dms-sold'], mapping: '@acme/vehicle-to-dms' },
      'by-hand': FILE.integrations['by-hand'],
      'auto-grade': { ...FILE.integrations['auto-grade'], mapping: '@acme/submission-to-grader', reply: '@acme/grade-back' },
      'stock-arrivals': { ...FILE.integrations['stock-arrivals'], mapping: '@acme/stock-arrivals' },
    },
  }

  it('the example is taken', () => {
    expect(blueprintProblems(FILE)).toEqual([])
  })

  it('refuses what a backend refuses, naming the line', () => {
    const found = blueprintProblems({
      integrations: {
        Bad_Id: { mapping: '@/x', channel: 'file', trigger: 'manual' },
        a: { mapping: '@/x', channel: 'feed', trigger: 'on_fetch', url: 'https://x' },
        b: { channel: 'file', trigger: 'manual' },
        c: { mapping: '@/x', channel: 'ftp', trigger: 'manual' },
        d: { mapping: '@/x', channel: 'feed', trigger: 'manual' },
        e: { mapping: '@/x', channel: 'http', trigger: 'on_create', enabled: true },
        f: { mapping: '@/x', channel: 'file', trigger: 'manual', enabled: false },
        g: { mapping: '@/x', channel: 'file', trigger: 'manual', filter: 'sold' },
        h: { mapping: '@/x', channel: 'feed', trigger: 'on_change' },
        i: { mapping: '@/x', channel: 'email', trigger: 'on_create', reply: '@/y' },
        j: { mapping: '@/x', channel: 'http', trigger: 'on_create', reply_about: 'identity.x' },
        k: { mapping: '@/x', channel: 'http', trigger: 'on_create', reply: '@/y', reply_about: 'submission' },
        l: { mapping: '@/x', channel: 'http', trigger: 'on_create', reply: 'y' },
        m: { mapping: '@/x', channel: 'hook', trigger: 'on_change' },
        n: { mapping: '@/x', channel: 'http', trigger: 'on_event' },
        o: { mapping: '@/x', channel: 'hook', trigger: 'on_event', enabled: true },
        p: { mapping: '@/x', channel: 'hook', trigger: 'on_event', enabled: false },
      },
    })
    expect(found).toEqual([
      expect.stringMatching(/^`integrations\.Bad_Id`: an integration's id is lowercase/),
      expect.stringMatching(/^`integrations\.a\.url` is not one of an integration's keys/),
      expect.stringMatching(/^`integrations\.b` names no `mapping`/),
      expect.stringMatching(/^`integrations\.c\.channel` is one of/),
      expect.stringMatching(/^`integrations\.d`: a `feed` integration's trigger is one of `on_fetch` — not `manual`/),
      expect.stringMatching(/^`integrations\.e\.enabled`: a `http` integration is switched on by its owner/),
      expect.stringMatching(/^`integrations\.f\.enabled` is `true`, or left out/),
      expect.stringMatching(/^`integrations\.g\.filter` is a map/),
      expect.stringMatching(/^`integrations\.h`: a `feed` integration's trigger is one of `on_fetch` — not `on_change`/),
      expect.stringMatching(/^`integrations\.i\.reply`: only an `http` integration is answered/),
      expect.stringMatching(/^`integrations\.j\.reply_about` names a field of the reply's type, so it goes with a `reply`/),
      expect.stringMatching(/^`integrations\.k\.reply_about` is a field of the reply's type, `section\.field`/),
      expect.stringMatching(/^`integrations\.l\.reply` names no mapping/),
      expect.stringMatching(/^`integrations\.m`: a `hook` integration's trigger is one of `on_event` — not `on_change`/),
      expect.stringMatching(/^`integrations\.n`: a `http` integration's trigger is one of .* — not `on_event`/),
      expect.stringMatching(/^`integrations\.o\.enabled`: a `hook` integration starts switched off/),
      expect.stringMatching(/^`integrations\.p\.enabled`: a `hook` integration starts switched off/),
    ])
  })

  it('names each mapping in full on the wire, and back as the file spells it', () => {
    expect(blueprintForWire(FILE, '@acme')).toEqual(WIRE_I)
    expect(blueprintFromWire(WIRE_I, { scope: '@acme' })).toEqual(FILE)
    expect(sameBlueprint(blueprintForWire(FILE, '@acme'), WIRE_I)).toBe(true)
  })

  it('a pull keeps a full name the file already wrote for the same mapping', () => {
    const local = { integrations: { x: { mapping: '@acme/vehicle-to-meta', channel: 'feed', trigger: 'on_fetch' } } }
    const wire = { integrations: { x: { mapping: '@acme/vehicle-to-meta', channel: 'feed', trigger: 'on_fetch' } } }
    expect(blueprintFromWire(wire, { scope: '@acme', local })).toEqual(local)
  })

  it('warns of a mapping the site\'s foundations do not declare, never refuses it', () => {
    const declared = { types: new Set(), mappings: new Set(['@acme/vehicle-to-meta']) }
    const blueprint = { integrations: { a: FILE.integrations['meta-catalog'], b: { ...FILE.integrations['meta-catalog'], mapping: '@/typo' } } }
    expect(blueprintWarnings(blueprint, { scope: '@acme', declared })).toEqual([
      expect.stringMatching(/^blueprint\.yml: `integrations\.b\.mapping` names a mapping none of this site's foundations declares/),
    ])
    expect(blueprintWarnings(blueprint, { scope: '@acme', declared: { types: null, mappings: null } })).toEqual([])
    const replying = { integrations: { g: { ...FILE.integrations['auto-grade'], mapping: '@/vehicle-to-meta' } } }
    expect(blueprintWarnings(replying, { scope: '@acme', declared })).toEqual([
      expect.stringMatching(/^blueprint\.yml: `integrations\.g\.reply` names a mapping none of this site's foundations declares/),
    ])
  })
})

// ⭐ `vendor:` — a compute function the platform runs in place of an address, on an `http` line:
// `'@/courses#grade'`, a compute file the site's foundations carry and the function it exports. The
// file is named in full on the wire as a mapping is; the `#export` never moves.
describe('integrations — vendor:', () => {
  const FILE = {
    integrations: {
      'auto-grade': {
        mapping: '@/submission-to-grader', channel: 'http', trigger: 'on_change', vendor: '@/courses#grade',
        reply: '@/grade-back', reply_about: 'identity.submission', enabled: true,
      },
      shared: { mapping: '@/x', channel: 'http', trigger: 'on_create', vendor: '@lib/grading#score' },
    },
  }
  const WIRE_V = {
    integrations: {
      'auto-grade': { ...FILE.integrations['auto-grade'], mapping: '@acme/submission-to-grader', reply: '@acme/grade-back', vendor: '@acme/courses#grade' },
      shared: { ...FILE.integrations.shared, mapping: '@acme/x' },
    },
  }

  it('the example is taken — and only a line naming a vendor switches an http line on', () => {
    expect(blueprintProblems(FILE)).toEqual([])
  })

  it('refuses a vendor that is not a file and a function, or not on an http line', () => {
    const found = blueprintProblems({
      integrations: {
        a: { mapping: '@/x', channel: 'http', trigger: 'on_create', vendor: '@/courses' },
        b: { mapping: '@/x', channel: 'http', trigger: 'on_create', vendor: 'courses#grade' },
        c: { mapping: '@/x', channel: 'http', trigger: 'on_create', vendor: '@/courses#not-a-name' },
        d: { mapping: '@/x', channel: 'email', trigger: 'on_create', vendor: '@/courses#grade' },
        e: { mapping: '@/x', channel: 'http', trigger: 'on_create', vendor: 3 },
      },
    })
    expect(found).toEqual([
      expect.stringMatching(/^`integrations\.a\.vendor` is a compute file and the function it exports/),
      expect.stringMatching(/^`integrations\.b\.vendor` names no compute file/),
      expect.stringMatching(/^`integrations\.c\.vendor` is a compute file and the function it exports/),
      expect.stringMatching(/^`integrations\.d\.vendor`: a compute function answers, so it sits on an `http` integration — not a `email` one/),
      expect.stringMatching(/^`integrations\.e\.vendor` is a compute file and the function it exports/),
    ])
  })

  it('names the file in full on the wire, the function as written, and back as the file spells it', () => {
    expect(blueprintForWire(FILE, '@acme')).toEqual(WIRE_V)
    expect(blueprintFromWire(WIRE_V, { scope: '@acme' })).toEqual(FILE)
    const local = { integrations: { x: { mapping: '@/x', channel: 'http', trigger: 'on_create', vendor: '@acme/courses#grade' } } }
    const wire = { integrations: { x: { mapping: '@acme/x', channel: 'http', trigger: 'on_create', vendor: '@acme/courses#grade' } } }
    expect(blueprintFromWire(wire, { scope: '@acme', local }).integrations.x.vendor).toBe('@acme/courses#grade')
  })

  it('warns of a file no foundation carries, or a function it does not export — never refuses', () => {
    const declared = {
      types: new Set(),
      mappings: new Set(['@acme/submission-to-grader', '@acme/grade-back', '@acme/x']),
      vendors: new Map([['@acme/courses', new Set(['grade', 'eligible'])]]),
    }
    const blueprint = {
      integrations: {
        ok: FILE.integrations['auto-grade'],
        typo: { ...FILE.integrations['auto-grade'], vendor: '@/courses#grde' },
        none: { ...FILE.integrations['auto-grade'], vendor: '@/nope#grade' },
      },
    }
    expect(blueprintWarnings(blueprint, { scope: '@acme', declared })).toEqual([
      expect.stringMatching(/^blueprint\.yml: `integrations\.typo\.vendor` names the function `grde`, which `@\/courses` does not export — it exports `grade`, `eligible`/),
      expect.stringMatching(/^blueprint\.yml: `integrations\.none\.vendor` names a compute file none of this site's foundations carries/),
    ])
    expect(blueprintWarnings(blueprint, { scope: '@acme', declared: { types: null, mappings: null, vendors: null } })).toEqual([])
  })
})

describe('a team the backend keeps by condition — `joins`', () => {
  const FILE = {
    teams: { 'paid-members': { label: 'Paid members', joins: { holds: ['@/membership', '@std/pass'] } } },
    access: { '@/photo': { add: ['paid-members'] } },
  }

  it('is a team, which `access` names like any other', () => {
    expect(blueprintProblems(FILE)).toEqual([])
  })

  const refused = [
    ['`joins` that is no map', { joins: ['@/membership'] }, /`teams\.t\.joins` says who the backend keeps in the team/],
    ['`joins` with nothing in it', { joins: {} }, /`teams\.t\.joins` says who the backend keeps in the team/],
    ['a condition a blueprint does not name', { joins: { signed_up: true } }, /`teams\.t\.joins\.signed_up` is not a condition a blueprint names/],
    ['`holds` as one word', { joins: { holds: '@/membership' } }, /`teams\.t\.joins\.holds` is a list of types/],
    ['`holds` naming a record', { joins: { holds: ['0b1e6a2c-1d1f-4b8e-9c33-6e1c1a2b3c4d'] } }, /a blueprint names types .* a condition on one record is set in the Admin App/i],
  ]
  for (const [what, team, message] of refused) {
    it(`refuses ${what}`, () => {
      expect(blueprintProblems({ teams: { t: team } }).join('\n')).toMatch(message)
    })
  }

  it('sends each type in full, and a pull writes the file back', () => {
    const wire = blueprintForWire(FILE, '@acme')
    expect(wire.teams['paid-members'].joins.holds).toEqual(['@acme/membership', '@std/pass'])
    expect(blueprintFromWire(wire, { scope: '@acme' })).toEqual(FILE)
  })

  it('keeps the spelling the file already gives', () => {
    const local = { teams: { t: { joins: { holds: ['@acme/membership'] } } } }
    const wire = blueprintForWire(local, '@acme')
    expect(blueprintFromWire(wire, { scope: '@acme', local })).toEqual(local)
  })

  it('warns of a type no foundation declares, by where it is named', () => {
    const declared = { types: new Set(['@acme/membership']) }
    expect(blueprintWarnings({ teams: { t: { joins: { holds: ['@/membership', '@/memebrship'] } } } }, { scope: '@acme', declared })).toEqual([
      expect.stringMatching(/^blueprint\.yml: `teams\.t\.joins\.holds` names `@\/memebrship`, a type none of this site's foundations declares/),
    ])
  })
})

// ⭐ What the solution sells [agreed with backend, 2026-12-09]: a hint for where the owner picks what
// to sell, never a refusal at checkout. Types, since no record exists when a backend starts.
describe('the types the solution sells — `store.sells`', () => {
  const FILE = { store: { sells: ['@/course', '@std/pass'] } }

  it('takes a list of types', () => {
    expect(blueprintProblems(FILE)).toEqual([])
  })

  const refused = [
    ['a `store` that is no map', ['@/course'], /`store` is a map/],
    ['a key the store has not', { sells: ['@/course'], price: 10 }, /`store\.price` is not one of the store's keys/],
    ['`sells` as one word', { sells: '@/course' }, /`store\.sells` is a list of the types the solution sells/],
    ['`sells` with nothing in it', { sells: [] }, /`store\.sells` is a list of the types the solution sells/],
    ['a name that is no type', { sells: ['course'] }, /`store\.sells` names no type/],
    ['a type named twice', { sells: ['@/course', '@/course'] }, /`store\.sells` names `@\/course` twice/],
  ]
  for (const [what, store, message] of refused) {
    it(`refuses ${what}`, () => {
      expect(blueprintProblems({ store }).join('\n')).toMatch(message)
    })
  }

  it('sends each type in full, and a pull writes the file back', () => {
    const wire = blueprintForWire(FILE, '@acme')
    expect(wire.store.sells).toEqual(['@acme/course', '@std/pass'])
    expect(blueprintFromWire(wire, { scope: '@acme' })).toEqual(FILE)
  })

  it('keeps the spelling the file already gives', () => {
    const local = { store: { sells: ['@acme/course'] } }
    const wire = blueprintForWire(local, '@acme')
    expect(blueprintFromWire(wire, { scope: '@acme', local })).toEqual(local)
  })

  it('warns of a type no foundation declares', () => {
    const declared = { types: new Set(['@acme/course']) }
    expect(blueprintWarnings({ store: { sells: ['@/course', '@/cuorse'] } }, { scope: '@acme', declared })).toEqual([
      expect.stringMatching(/^blueprint\.yml: `store\.sells` names `@\/cuorse`, a type none of this site's foundations declares/),
    ])
  })

  it('says a push sends an `@/x` as written while the foundation has no scope', () => {
    expect(blueprintWarnings(FILE, { scope: null, declared: { types: null }, sending: true })).toEqual([
      expect.stringMatching(/`store\.sells` names the foundation's own type `@\/course`, and the foundation has no scope yet/),
    ])
  })
})

// ⭐ One offering at a time [tianyu, 2026-12-14, with backend]: a buyer holds at most one offering
// of each type `one_of` names, and buying another changes their subscription at its period's end.
describe('the types a buyer holds one of — `store.one_of`', () => {
  const FILE = { store: { sells: ['@/level'], one_of: ['@/level', '@std/pass'] } }

  it('takes a list of types, with or without `sells`', () => {
    expect(blueprintProblems(FILE)).toEqual([])
    expect(blueprintProblems({ store: { one_of: ['@/level'] } })).toEqual([])
  })

  const refused = [
    ['`one_of` as one word', { one_of: '@/level' }, /`store\.one_of` is a list of the types a buyer holds at most one offering of/],
    ['`one_of` with nothing in it', { one_of: [] }, /`store\.one_of` is a list of the types a buyer holds/],
    ['a name that is no type', { one_of: ['level'] }, /`store\.one_of` names no type/],
    ['a type named twice', { one_of: ['@/level', '@/level'] }, /`store\.one_of` names `@\/level` twice/],
  ]
  for (const [what, store, message] of refused) {
    it(`refuses ${what}`, () => {
      expect(blueprintProblems({ store }).join('\n')).toMatch(message)
    })
  }

  it('sends each type in full, and a pull writes the file back', () => {
    const wire = blueprintForWire(FILE, '@acme')
    expect(wire.store).toEqual({ sells: ['@acme/level'], one_of: ['@acme/level', '@std/pass'] })
    expect(blueprintFromWire(wire, { scope: '@acme' })).toEqual(FILE)
  })

  it('warns of a type no foundation declares', () => {
    const declared = { types: new Set(['@acme/level']) }
    expect(blueprintWarnings({ store: { one_of: ['@/level', '@/lvel'] } }, { scope: '@acme', declared })).toEqual([
      expect.stringMatching(/^blueprint\.yml: `store\.one_of` names `@\/lvel`, a type none of this site's foundations declares/),
    ])
  })
})

// ⭐ A line's mapping fits its channel [Diego, 2026-11-28: "yes, have the push refuse a mismatched
// mapping"]: a feed serves an outbound `list`, an email or http line sends an outbound `document`, a
// hook writes what the other system posts through an inbound `list`. A push and a build refuse a
// misfit, naming the line; a `file` line, and a mapping read nowhere here, are not judged.
describe('integrations — a mapping that fits its channel', () => {
  const fits = new Map([
    ['@acme/out-list', { direction: 'out', shape: 'list' }],
    ['@acme/out-doc', { direction: 'out', shape: 'document' }],
    ['@acme/in-list', { direction: 'in', shape: 'list' }],
    ['@acme/in-doc', { direction: 'in', shape: 'document' }],
    ['@acme/in-set', { direction: 'in', shape: 'set' }],
  ])
  const line = (channel, trigger, mapping) => ({ mapping, channel, trigger })
  /** A mapping file a foundation can register: `@/vehicle` is the fixture foundation's own type. */
  const MAPPING = (direction, shape) =>
    `model: '@/vehicle'\ndirection: ${direction}\nshape: ${shape}\nformat: { type: csv }\nkey: id\nfields:\n  - { title: identity.title }\n`

  it('takes each channel with the mapping it writes through, and leaves a file line and an unread mapping alone', () => {
    const blueprint = {
      integrations: {
        a: line('feed', 'on_fetch', '@/out-list'),
        b: line('email', 'on_create', '@/out-doc'),
        c: line('http', 'on_match', '@/out-doc'),
        d: line('hook', 'on_event', '@/in-list'),
        e: line('file', 'manual', '@/in-doc'),
        f: line('hook', 'on_event', '@other/read-nowhere-here'),
      },
    }
    expect(mappingMisfits(blueprint, { scope: '@acme', fits })).toEqual([])
  })

  it('names each line whose mapping goes the wrong way, holds the wrong amount, or both', () => {
    const blueprint = {
      integrations: {
        a: line('feed', 'on_fetch', '@/in-list'),
        b: line('http', 'on_create', '@/out-list'),
        c: line('hook', 'on_event', '@/out-doc'),
      },
    }
    expect(mappingMisfits(blueprint, { scope: '@acme', fits })).toEqual([
      expect.stringMatching(/^`integrations\.a\.mapping`: a `feed` integration takes an outbound `list` mapping, and `@\/in-list` goes `direction: in`\./),
      expect.stringMatching(/^`integrations\.b\.mapping`: an `http` integration takes an outbound `document` mapping, and `@\/out-list` is `shape: list`\./),
      expect.stringMatching(/^`integrations\.c\.mapping`: a `hook` integration takes an inbound `list` mapping, and `@\/out-doc` goes `direction: out` and is `shape: document`\./),
    ])
  })

  it("takes an http line's reply through an inbound document or list, and names one that goes out or reads a set", () => {
    const http = (reply) => ({ ...line('http', 'on_change', '@/out-doc'), reply })
    const fitting = { integrations: { a: http('@/in-doc'), b: http('@/in-list') } }
    expect(mappingMisfits(fitting, { scope: '@acme', fits })).toEqual([])
    const blueprint = { integrations: { c: http('@/out-doc'), d: http('@/in-set') } }
    expect(mappingMisfits(blueprint, { scope: '@acme', fits })).toEqual([
      expect.stringMatching(/^`integrations\.c\.reply`: an `http` integration reads its answer through an inbound `document` or `list` mapping, and `@\/out-doc` goes `direction: out`\. Name one that fits\.$/),
      expect.stringMatching(/^`integrations\.d\.reply`: an `http` integration reads its answer through an inbound `document` or `list` mapping, and `@\/in-set` is `shape: set`\. Name one that fits\.$/),
    ])
  })

  it('judges a mapping only by what it states: one with no `direction` or `shape` is register\'s to refuse', () => {
    const partial = new Map([['@acme/no-shape', { direction: 'in', shape: null }], ['@acme/no-direction', { direction: null, shape: 'document' }]])
    const blueprint = { integrations: { a: line('hook', 'on_event', '@/no-shape'), b: line('hook', 'on_event', '@/no-direction') } }
    expect(mappingMisfits(blueprint, { scope: '@acme', fits: partial })).toEqual([
      expect.stringMatching(/^`integrations\.b\.mapping`: a `hook` integration takes an inbound `list` mapping, and `@\/no-direction` is `shape: document`\./),
    ])
  })

  it("reads each mapping a local foundation declares, with its direction and shape, whatever else it couldn't read", async () => {
    makeSite({ blueprint: null })
    w('fdn/mappings/stock-arrivals.yml', MAPPING('in', 'list'))
    const declared = await siteDeclaredTypes(SITE, yaml.load(read('site/site.yml')), { scope: '@acme' })
    expect(declared.fits.get('@acme/stock-arrivals')).toEqual({ direction: 'in', shape: 'list' })
    const withUnread = { ...yaml.load(read('site/site.yml')), extensions: ['https://cdn.example.com/fx/entry.js'] }
    const partly = await siteDeclaredTypes(SITE, withUnread, { scope: '@acme' })
    expect(partly.types).toBe(null)
    expect(partly.fits.get('@acme/stock-arrivals')).toEqual({ direction: 'in', shape: 'list' })
  })

  it('⭐ a push and a build refuse a hook line over an outbound mapping, and take it over an inbound one', async () => {
    makeSite({ blueprint: "integrations:\n  stock-arrivals: { label: Arrivals, mapping: '@/stock-arrivals', channel: hook, trigger: on_event }\n" })
    w('fdn/mappings/stock-arrivals.yml', MAPPING('out', 'list'))
    const said = /`integrations\.stock-arrivals\.mapping`: a `hook` integration takes an inbound `list` mapping, and `@\/stock-arrivals` goes `direction: out`/
    await expect(emitSyncPackages(SITE, { backend: BACKEND })).rejects.toThrow(said)
    await expect(collectSiteContent(SITE)).rejects.toThrow(said)
    // CONTROL: the same line over an inbound `list` mapping is taken by both.
    w('fdn/mappings/stock-arrivals.yml', MAPPING('in', 'list'))
    await expect(emitSyncPackages(SITE, { backend: BACKEND })).resolves.toBeTruthy()
    await expect(collectSiteContent(SITE)).resolves.toBeTruthy()
  })
})

// ⭐ Two keys a backend added to a line, taken here as a backend takes them: `settings` on a hook's
// line, how its sender signs, and `requires_role` on a line a person runs. What a hook's settings
// hold is the backend's to judge at the push, so nothing in them is refused here.
describe("integrations — a hook's settings, and the role a run needs", () => {
  const SHOPIFY = { signature: 'hmac_sha256', signature_header: 'X-Shopify-Hmac-Sha256', id_header: 'X-Shopify-Webhook-Id' }
  const FILE = {
    integrations: {
      'shop-products': { label: 'Products from Shopify', mapping: '@/shopify-product', channel: 'hook', trigger: 'on_event', settings: SHOPIFY },
      'stock-import': { mapping: '@/stock-in', channel: 'file', trigger: 'manual', requires_role: 'content_editor' },
      'lead-by-hand': { mapping: '@/lead-out', channel: 'email', trigger: 'manual', requires_role: 'unit_admin' },
      'post-by-hand': { mapping: '@/lead-out', channel: 'http', trigger: 'manual', requires_role: 'user' },
    },
  }
  const pushed = async () => siteProjectToDocument(SITE, { backend: BACKEND })
  const pull = async (document) =>
    siteContentDocumentToProject({ document, siteRoot: SITE, backend: BACKEND, scope: await siteSelfScope(SITE) })

  it('the examples are taken', () => {
    expect(blueprintProblems(FILE)).toEqual([])
  })

  it('refuses settings off a hook or not a map, and a role on a line that runs by itself or that is no role', () => {
    const found = blueprintProblems({
      integrations: {
        a: { mapping: '@/x', channel: 'feed', trigger: 'on_fetch', settings: SHOPIFY },
        b: { mapping: '@/x', channel: 'hook', trigger: 'on_event', settings: 'hmac_sha256' },
        c: { mapping: '@/x', channel: 'hook', trigger: 'on_event', settings: ['hmac_sha256'] },
        d: { mapping: '@/x', channel: 'http', trigger: 'on_create', requires_role: 'content_editor' },
        e: { mapping: '@/x', channel: 'hook', trigger: 'on_event', requires_role: 'content_editor' },
        f: { mapping: '@/x', channel: 'feed', trigger: 'on_fetch', requires_role: 'user' },
        g: { mapping: '@/x', channel: 'file', trigger: 'manual', requires_role: 'editor' },
        h: { mapping: '@/x', channel: 'email', trigger: 'manual', requires_role: true },
      },
    })
    expect(found).toEqual([
      expect.stringMatching(/^`integrations\.a\.settings` says how a hook's sender signs, so only a `hook` integration takes it — not a `feed` one\.$/),
      expect.stringMatching(/^`integrations\.b\.settings` is a map — `settings: \{ signature: hmac_sha256, .* — not the text `hmac_sha256`\.$/),
      expect.stringMatching(/^`integrations\.c\.settings` is a map — .* — not a list\.$/),
      expect.stringMatching(/^`integrations\.d\.requires_role` names who may run the integration, so only one a person runs takes it — .* and a `http` one on `on_create` runs by itself\.$/),
      expect.stringMatching(/^`integrations\.e\.requires_role` names who may run the integration, .* a `hook` one on `on_event` runs by itself\.$/),
      expect.stringMatching(/^`integrations\.f\.requires_role` names who may run the integration, .* a `feed` one on `on_fetch` runs by itself\.$/),
      expect.stringMatching(/^`integrations\.g\.requires_role` is one of `system_admin`, `unit_admin`, `content_editor`, `content_reader` and `user` — not the text `editor`\.$/),
      expect.stringMatching(/^`integrations\.h\.requires_role` is one of .* — not `true`\.$/),
    ])
  })

  it("⭐ leaves what a hook's settings hold to the backend: a way of signing unknown here is taken", () => {
    // A newer backend may read a scheme or a setting this CLI never heard of, and refusing one here
    // would stop the whole push. The backend refuses, at the push, what its hook's check doesn't read.
    const line = { mapping: '@/x', channel: 'hook', trigger: 'on_event', settings: { signature: 'ed25519', tolerance: 300 } }
    expect(blueprintProblems({ integrations: { a: line } })).toEqual([])
  })

  it('both travel as written, and come back as the file wrote them', () => {
    const wire = blueprintForWire(FILE, '@acme')
    expect(wire.integrations['shop-products'].settings).toEqual(SHOPIFY)
    expect(wire.integrations['stock-import'].requires_role).toBe('content_editor')
    expect(blueprintFromWire(wire, { scope: '@acme' })).toEqual(FILE)
    expect(sameBlueprint(blueprintForWire(FILE, '@acme'), wire)).toBe(true)
  })

  it('⭐ a push sends both, and a pull of what was pushed changes no file', async () => {
    const text = [
      'integrations:',
      '  shop-products:',
      "    mapping: '@/shopify-product'",
      '    channel: hook',
      '    trigger: on_event',
      '    settings: { signature: hmac_sha256, signature_header: X-Shopify-Hmac-Sha256, id_header: X-Shopify-Webhook-Id }   # as Shopify signs',
      "  stock-import: { mapping: '@/stock-in', channel: file, trigger: manual, requires_role: content_editor }",
      '',
    ].join('\n')
    makeSite({ blueprint: text })
    const document = await pushed()
    expect(backendRow(document).config.blueprint.integrations).toEqual({
      'shop-products': { mapping: '@acme/shopify-product', channel: 'hook', trigger: 'on_event', settings: SHOPIFY },
      'stock-import': { mapping: '@acme/stock-in', channel: 'file', trigger: 'manual', requires_role: 'content_editor' },
    })
    expect((await pull(document)).config.blueprint).toEqual({ file: 'unchanged' })
    expect(read('site/blueprint.yml')).toBe(text)
  })

  it("a pull writes the settings a backend holds into the file, and the next push sends them", async () => {
    makeSite({ blueprint: "integrations:\n  shop-products: { mapping: '@/shopify-product', channel: hook, trigger: on_event }\n" })
    const document = await pushed()
    backendRow(document).config.blueprint.integrations['shop-products'].settings = SHOPIFY
    expect((await pull(document)).config.blueprint).toEqual({ file: 'updated' })
    expect(yaml.load(read('site/blueprint.yml')).integrations['shop-products'].settings).toEqual(SHOPIFY)
    expect(backendRow(await pushed()).config.blueprint.integrations['shop-products'].settings).toEqual(SHOPIFY)
  })
})

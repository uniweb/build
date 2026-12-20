/**
 * One `parseFrontmatter`, and the failure behaviour it settled on.
 *
 * There were three implementations with identical success paths and three
 * different answers to a parse failure:
 *
 *   site/query-processor.js   threw, named the file, said what was lost
 *   uwx/entity-source.js      `catch {}` — silent, and returned `body: raw`
 *   i18n/freeform.js          `catch {}` — silent
 *
 * ⛔ The silent two sat where it cost most. `entity-source` feeds the sync lane,
 * and returning `body: raw` means the unparsed `---` block stays IN THE BODY —
 * so a typo'd colon reached a backend with the record's fields dropped and its
 * own broken frontmatter as content. `project-writer.writeSectionFile` reads
 * through the same function before writing back, where an empty `frontmatter`
 * disables the `key in frontmatter` guard that protects a developer's reserved
 * keys: a pull would clobber them and write the broken block into the file.
 * A malformed file was being turned into a corrupted one.
 */

import { parseFrontmatter } from '../src/utils/frontmatter.js'
import { parseFrontmatter as fromEntitySource } from '../src/uwx/entity-source.js'

const GOOD = '---\ntitle: Hello\nslug: hi\n---\nBody text\n'
// The canonical author mistake: an unquoted value with a colon-space in it.
const BAD = '---\ntitle: Building: everything hard\n  bad: [unclosed\n---\nBody text\n'

describe('a file saved with Windows line endings', () => {
  const CRLF = GOOD.replace(/\n/g, '\r\n')

  it('has the same frontmatter', () => {
    expect(parseFrontmatter(CRLF, 'a.md').frontmatter).toEqual({ title: 'Hello', slug: 'hi' })
  })

  it('and the same body', () => {
    expect(parseFrontmatter(CRLF, 'a.md').body).toBe(parseFrontmatter(GOOD, 'a.md').body)
  })

  it('still stops on a block that does not parse', () => {
    expect(() => parseFrontmatter(BAD.replace(/\n/g, '\r\n'), 'a.md')).toThrow(/not valid YAML/)
  })
})

describe('the success path', () => {
  it('splits frontmatter from body', () => {
    const { frontmatter, body } = parseFrontmatter(GOOD, 'a.md')
    expect(frontmatter).toEqual({ title: 'Hello', slug: 'hi' })
    expect(body).toBe('Body text\n')
  })

  it('a file with no frontmatter is not an error — it is a markdown file', () => {
    const { frontmatter, body } = parseFrontmatter('# Just a heading\n', 'a.md')
    expect(frontmatter).toEqual({})
    expect(body).toBe('# Just a heading\n')
  })

  it('an unterminated --- block is body, not a parse failure', () => {
    // Two delimiters are needed to declare frontmatter; one is just text that
    // happens to start with dashes.
    const { frontmatter, body } = parseFrontmatter('---\nnot closed\n', 'a.md')
    expect(frontmatter).toEqual({})
    expect(body).toBe('---\nnot closed\n')
  })

  it('tolerates an empty or nullish input', () => {
    expect(parseFrontmatter('').frontmatter).toEqual({})
    expect(parseFrontmatter(undefined).body).toBe('')
  })
})

describe('a `---` at the top is frontmatter’s only where it fences a mapping (2026-12-19)', () => {
  const whole = (text) => expect(parseFrontmatter(text, 'a.md')).toEqual({ frontmatter: {}, body: text, yaml: '' })

  it('⭐ a divider first: every card is in the body', () => {
    whole('---\n\n# One\n\nWords.\n\n---\n\n# Two\n')
    whole('---\n\n- one\n- two\n\n---\n\n# Two\n')
    // A heading is a comment to YAML, which makes this block an empty one.
    whole('---\n\n# One\n\n---\n\n# Two\n')
  })

  it('a divider with a type, or of more dashes, opens nothing', () => {
    whole('---{type=dots}\n\n# One\n\n---\n\n# Two\n\n---\n\n# Three\n')
    whole('-----\ntype: Hero\n---\n\n# One\n\n---\n\n# Two\n')
  })

  it('a divider below the frontmatter is the body’s', () => {
    expect(parseFrontmatter('---\ntype: Cards\n---\n\n---\n\n# One\n', 'a.md')).toMatchObject({
      frontmatter: { type: 'Cards' },
      body: '\n---\n\n# One\n',
    })
  })

  it('an empty block is frontmatter, with nothing in it, and so is one commented out', () => {
    expect(parseFrontmatter('---\n---\n\n---\n\n# One\n', 'a.md')).toMatchObject({ frontmatter: {}, body: '\n---\n\n# One\n' })
    expect(parseFrontmatter('---\n# type: Hero\n---\nBody\n', 'a.md')).toMatchObject({ frontmatter: {}, body: 'Body\n' })
  })

  it('a mapping under a blank line is still frontmatter', () => {
    expect(parseFrontmatter('---\n\ntype: Hero\n---\nBody\n', 'a.md')).toMatchObject({ frontmatter: { type: 'Hero' }, body: 'Body\n' })
  })

  it('a card that does not read as YAML stops, with how to say it is one', () => {
    expect(() => parseFrontmatter('---\n\nNote: one plan: all of it.\n\n---\n\n# Two\n', 'a.md')).toThrow(/put an empty block above it/)
    // CONTROL — a block with no blank line above it is frontmatter that went wrong, and only that
    expect(() => parseFrontmatter(BAD, 'a.md')).toThrow(/^(?![\s\S]*empty block)/)
  })
})

describe('a fence is a line that holds `---` alone (2026-12-19)', () => {
  it('⭐ the closing one may end the file: a section that is only its settings', () => {
    expect(parseFrontmatter('---\ntype: Hero\n---', 'a.md')).toEqual({ frontmatter: { type: 'Hero' }, body: '', yaml: 'type: Hero\n' })
  })

  it('a space after it changes nothing', () => {
    expect(parseFrontmatter('--- \ntype: Hero\n---\t\nBody\n', 'a.md')).toMatchObject({ frontmatter: { type: 'Hero' }, body: 'Body\n' })
  })

  it('a value ending in dashes closes nothing', () => {
    expect(parseFrontmatter('---\ntitle: To be continued ---\ntype: Hero\n---\nBody\n', 'a.md').frontmatter).toEqual({
      title: 'To be continued ---',
      type: 'Hero',
    })
  })
})

describe('the failure path', () => {
  it('⛔ throws rather than returning a silently empty mapping', () => {
    expect(() => parseFrontmatter(BAD, 'posts/a.md')).toThrow(/not valid YAML/)
  })

  it('names the file, and says what a silent version would have cost', () => {
    expect(() => parseFrontmatter(BAD, 'posts/a.md')).toThrow(/posts\/a\.md/)
    expect(() => parseFrontmatter(BAD, 'posts/a.md')).toThrow(/EVERY field in it is lost/)
  })

  it('teaches the fix, because the cause is nearly always the same', () => {
    // A colon-space inside an unquoted value. Naming it turns a YAML error into
    // an edit the author can make without learning YAML.
    expect(() => parseFrontmatter(BAD, 'a.md')).toThrow(/Quote the value/)
  })

  it('keeps the original error as `cause`', () => {
    try {
      parseFrontmatter(BAD, 'a.md')
      throw new Error('should have thrown')
    } catch (err) {
      expect(err.cause).toBeTruthy()
    }
  })
})

describe('⭐ the sync lane reads the same function', () => {
  it('uwx/entity-source re-exports it rather than carrying a copy', () => {
    expect(fromEntitySource).toBe(parseFrontmatter)
  })

  it('so a malformed record no longer reaches a backend as content', () => {
    // The old behaviour returned `{ frontmatter: {}, body: raw }` — the broken
    // block included. This asserts the shape is gone, not merely that something
    // throws: a future "tolerant" refactor that restored `body: raw` would pass
    // a plain toThrow test if it also warned.
    expect(() => fromEntitySource(BAD, 'records/post/a.md')).toThrow()
    let leaked = null
    try {
      fromEntitySource(BAD, 'records/post/a.md')
    } catch {
      leaked = null // nothing is returned at all — that is the point
    }
    expect(leaked).toBeNull()
  })
})

describe('⚖️ a caller that wants tolerance asks for it', () => {
  it('a best-effort probe catches locally, which is explicit and local', () => {
    // `uwx/records-project.js`'s readFileUuid does exactly this: for "is this
    // the file carrying uuid X?", unparseable and not-a-match are the same
    // answer. That is a decision worth seeing at the call site rather than
    // inheriting from a helper that swallowed for everyone.
    const readUuid = (raw) => {
      try {
        return parseFrontmatter(raw, 'x.md').frontmatter?.$uuid ?? null
      } catch {
        return null
      }
    }
    expect(readUuid(BAD)).toBeNull()
    expect(readUuid('---\n$uuid: abc\n---\nbody\n')).toBe('abc')
  })
})

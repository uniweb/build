// The compiled records a test wrote where a build writes them, `public/data/`, in the shape record
// extraction takes them (`extractRecordContent`'s `compiled`): each query's list, by its file's
// name, and each record whole from the files beside it. For a test whose records are given as a
// build's output, which extraction no longer reads: it compiles the site's record files itself.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function compiledFiles(root) {
  const dataDir = join(root, 'public', 'data')
  const compiled = new Map()
  if (!existsSync(dataDir)) return compiled
  for (const file of readdirSync(dataDir).filter((name) => name.endsWith('.json')).sort()) {
    const name = file.slice(0, -'.json'.length)
    let list
    try {
      list = JSON.parse(readFileSync(join(dataDir, file), 'utf8'))
    } catch {
      continue
    }
    if (!Array.isArray(list)) continue
    const dir = join(dataDir, name)
    const wholes = existsSync(dir) && statSync(dir).isDirectory()
      ? readdirSync(dir)
          .filter((entry) => entry.endsWith('.json'))
          .sort()
          .map((entry) => JSON.parse(readFileSync(join(dir, entry), 'utf8')))
      : []
    compiled.set(name, { list, wholes })
  }
  return compiled
}

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const root = fileURLToPath(new URL('../../../', import.meta.url))

function sourceFiles(directory: string): Array<string> {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name)
    return entry.isDirectory() ? sourceFiles(path) : /\.[cm]?[jt]sx?$/.test(path) ? [path] : []
  })
}

test('tests import other workspace packages through their public entries', () => {
  const owners = ['packages', 'tests'].flatMap((directory) =>
    readdirSync(resolve(root, directory), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => resolve(root, directory, entry.name)),
  )
  const violations: Array<string> = []
  for (const owner of owners) {
    if (!readdirSync(owner).includes('test')) continue
    for (const file of sourceFiles(resolve(owner, 'test'))) {
      const source = readFileSync(file, 'utf8')
      const imports = source.matchAll(
        /\b(?:from\s*|import\s*\(\s*|import\s*|new\s+URL\s*\(\s*)['"](\.[^'"]+)['"]/g,
      )
      for (const match of imports) {
        const specifier = match[1]
        if (specifier == null) continue
        const target = resolve(dirname(file), specifier)
        const targetOwner = owners.find((candidate) => target.startsWith(candidate + sep))
        if (targetOwner != null && targetOwner !== owner) {
          violations.push(`${relative(root, file)} -> ${specifier}`)
        }
      }
    }
  }
  expect(violations).toEqual([])
  const oracle = readFileSync(
    resolve(root, 'packages/mls-testing/src/sender-data-oracle.ts'),
    'utf8',
  )
  expect(oracle.match(/node:module|createRequire|ts-mls\/|import\s*\(|\.\.\//)).toBeNull()
})

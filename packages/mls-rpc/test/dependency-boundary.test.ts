import { readdirSync, readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

test('the CAS generation witness uses static public package imports', () => {
  const source = readFileSync(new URL('./commit-cas-generation.test.ts', import.meta.url), 'utf8')
  expect(source.match(/node:module|createRequire|privateMessage\.js|import\s*\(/)).toBeNull()
  expect(source.match(/['"]\.\.\/\.\.\/rpc\//)).toBeNull()
  const author = readFileSync(new URL('./fixtures/bound-group.ts', import.meta.url), 'utf8')
  expect(author.match(/mls\/(test|src)\//)).toBeNull()
  const helpers = readFileSync(new URL('./standalone-helpers.test.ts', import.meta.url), 'utf8')
  expect(helpers.match(/from ['"]ts-mls/)).toBeNull()
})

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm
const specifiers = (source: string): Array<string> =>
  [...source.matchAll(SPECIFIER)].map((match) => match[1] as string)

test('the registry stays above access and the GroupMLS port', () => {
  for (const file of ['access.ts', 'mls.ts', 'crypto.ts']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    for (const specifier of specifiers(source)) {
      expect(specifier).not.toMatch(/group-handle-registry|registry-crypto|group-handle-access/)
    }
  }
})

test('registry tests reach nothing internal', () => {
  const files = readdirSync(new URL('./', import.meta.url)).filter((name) =>
    name.startsWith('registry-'),
  )
  files.push('fixtures/registry-world.ts')
  for (const file of files) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const specifier of specifiers(source)) {
      expect(specifier).not.toMatch(/^(node:)?module$|\/(src|lib)\/|^(\.\.\/){2,}/)
    }
    expect(source).not.toMatch(/\bcreateRequire\b/)
    expect(source).not.toMatch(/\brequire\s*\(/)
  }
})

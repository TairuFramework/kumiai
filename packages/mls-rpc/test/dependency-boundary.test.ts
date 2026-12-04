import { readFileSync } from 'node:fs'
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

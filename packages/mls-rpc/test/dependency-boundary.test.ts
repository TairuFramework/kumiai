import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

test('the CAS generation witness uses static public package imports', () => {
  const source = readFileSync(new URL('./commit-cas-generation.test.ts', import.meta.url), 'utf8')
  expect(source.match(/node:module|createRequire|privateMessage\.js|import\s*\(/)).toBeNull()
  expect(source.match(/['"]\.\.\/\.\.\/rpc\//)).toBeNull()
  const oracle = readFileSync(new URL('./fixtures/sender-data-oracle.ts', import.meta.url), 'utf8')
  expect(oracle.match(/node:module|createRequire|ts-mls\/|import\s*\(|\.\.\//)).toBeNull()
})

import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'

test.each([
  '../../../packages/mls-rpc/test/commit-cas-generation.test.ts',
  './gap-hub.ts',
  './recovery-ledger-preservation.test.ts',
])('hub fixtures use static public imports in %s', async (path) => {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  expect(source).not.toMatch(/new URL\([^\n]*(?:rpc\/test\/fixtures|\$\{name\})/)
  expect(source).toContain("from '@kumiai/rpc/testing'")
})

test.each(['../../../packages/rpc/test/hub-conformance.test.ts', './gap-hub.ts'])(
  'hub composition owns its facade in %s',
  async (path) => {
    const source = await readFile(new URL(path, import.meta.url), 'utf8')
    expect(source).not.toMatch(/Object\.assign\(/)
  },
)

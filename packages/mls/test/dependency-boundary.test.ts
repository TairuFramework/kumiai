import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

test('the sender compatibility policy reads repository metadata', () => {
  const source = readFileSync(
    new URL('./advance-sender-generation.test.ts', import.meta.url),
    'utf8',
  )
  expect(source.match(/node:module|createRequire|node_modules/)).toBeNull()
  expect(source).toContain('pnpm-workspace.yaml')
  expect(source).toContain('pnpm-lock.yaml')
})

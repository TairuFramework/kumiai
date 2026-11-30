import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

test('anchor recovery imports its event encoder from the public broadcast entry', () => {
  const source = readFileSync(
    new URL('./anchor-rotation-recovery.test.ts', import.meta.url),
    'utf8',
  )
  expect(source).toMatch(/import\s*\{\s*encodeEventFrame\s*\}\s*from\s*'@kumiai\/broadcast'/)
  expect(source).not.toMatch(/import\s*\(/)
})

test('integration declares its broadcast dependency', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  expect(manifest.devDependencies['@kumiai/broadcast']).toBe('workspace:^')
})

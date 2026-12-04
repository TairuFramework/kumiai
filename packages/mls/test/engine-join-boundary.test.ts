import { readdirSync, readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

const modules = [
  'group-create',
  'group-welcome',
  'group-device',
  'group-info',
  'group-context',
  'recovery',
  'head',
  'anchor',
  'types',
  'index',
]

test.each(modules)('%s keeps vendor imports behind the engine', (name) => {
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8')
  expect(source).not.toMatch(/from ['"]ts-mls['"]/)
})

test('create and welcome use the internal asynchronous handle factory', () => {
  for (const name of ['group-create', 'group-welcome']) {
    const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8')
    expect(source).not.toContain('GroupHandle.create(')
    expect(source).toContain('createGroupHandle(')
  }
  for (const name of readdirSync(new URL('../src/', import.meta.url))) {
    if (!name.endsWith('.ts')) continue
    const source = readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
    expect(source, name).not.toMatch(
      /\.(ratchetTree|privatePath|signaturePrivateKey|groupContext|keySchedule|secretTree|unappliedProposals|groupActiveState)\b/,
    )
  }
})

import * as controller from '@kokuin/controller'
import { nobleCrypto } from '@kokuin/crypto'
import { expect, test, vi } from 'vitest'

import { ControllerHeadCache } from '../src/embedded-resolver.js'

vi.mock('@kokuin/controller', async (importOriginal) => {
  const actual = await importOriginal<typeof controller>()
  return { ...actual, digestOf: vi.fn(actual.digestOf) }
})

test('recorded prefix lookup digests its input and target once', async () => {
  const seed = new Uint8Array(32).fill(73)
  const inception = await controller.createInception({ seed, profile: 0 })
  const did = controller.didFromInception(inception.event)
  const rotation = await controller.createRotate({
    seed,
    profile: 0,
    did,
    prior: inception.event,
    snapshot: { members: [], deny: [] },
  })
  const next = await controller.createRotate({
    seed,
    profile: 0,
    did,
    prior: rotation.event,
    snapshot: { members: [], deny: [] },
  })
  const log = { chain: [inception, rotation, next], events: [] }
  const result = await controller.foldLog({ did, input: log })
  expect(result.ok).toBe(true)
  const cache = new ControllerHeadCache()
  cache.rememberRecordedFold({
    did,
    log,
    digest: controller.digestOf(log),
    crypto: nobleCrypto,
    result,
  })
  const input = structuredClone({ chain: [inception, rotation], events: [] })
  vi.mocked(controller.digestOf).mockClear()
  const folded = await cache.fold({ did, input })
  expect(folded.ok).toBe(true)
  if (!folded.ok) throw new Error(folded.reason)
  expect(folded.head.digest).toBe(controller.digestOf(rotation.event))
  const calls = vi.mocked(controller.digestOf).mock.calls
  expect(calls.filter(([value]) => value === input)).toHaveLength(1)
  expect(calls.filter(([value]) => value === input.chain[1]?.event)).toHaveLength(1)
  const changed = input.chain[1]
  if (changed === undefined) throw new Error('missing rotation')
  changed.event.s = 19
  expect((await cache.fold({ did, input })).ok).toBe(false)
})

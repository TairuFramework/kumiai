import type { ControlBuildPort, Operation } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { createControlBuildPort } from '../src/control-build.js'
import { createGatedRegistryFixture as createRegistryFixture } from './fixtures/registry.js'
import { testRegistryBackgroundWarmup } from './fixtures/registry-maintenance.js'

for (const mode of ['real-mls', 'double'] as const) {
  test(`managed consumer reads copied data without a callback (${mode})`, async () => {
    const groupID = crypto.randomUUID()
    const f = await createRegistryFixture({ mode, groupID, setup: 'seeded' })
    try {
      const access = await f.registry.access(groupID)
      const result = await access.readControl()
      expect(result.snapshot.source.key).toEqual(access.key)
      expect(result.control.commitOnce).toBeNull()
      expect(result).not.toHaveProperty('handle')
      result.snapshot.ledger.push('host mutation')
      expect((await access.read()).ledger).toEqual([])
      for (const method of ['replace', 'mutate', 'open']) expect(access).not.toHaveProperty(method)
    } finally {
      await f.close()
    }
  })

  test(`registry build releases reads before callbacks and retries identical bytes (${mode})`, async () => {
    const groupID = crypto.randomUUID()
    const f = await createRegistryFixture({ mode, groupID, setup: 'seeded' })
    try {
      const access = await f.registry.access(groupID)
      const control = f.device.groups.ports(access.key).control
      const intent: Operation & { stage: 'intent' } = {
        id: 'rotation',
        kind: 'rotation',
        revokes: false,
        body: new Uint8Array(),
        seq: 1,
        enqueuedAt: 1,
        deadline: 30_001,
        stage: 'intent',
      }
      await control.apply({ putOperations: [intent] }, 'enqueue')
      const resolveBuild = vi.fn(async () => {
        await control.load()
        return { kind: 'rotation' as const }
      })
      const port = createControlBuildPort({
        access,
        control,
        resolveBuild,
        now: () => 10,
        newID: () => crypto.randomUUID(),
      })
      const frame = vi.fn<Parameters<ControlBuildPort['prepareBuild']>[1]>(
        async (built, entries) => {
          expect(built).not.toHaveProperty('journal')
          await control.apply({}, 'head-only-move')
          return { payload: entries.sealed, publishID: 'publish', expectedHead: null }
        },
      )
      expect((await port.prepareBuild(intent, frame)).kind).toBe('saved')
      expect((await control.load()).commitOnce?.payload).toEqual(
        (await frame.mock.results[0]?.value)?.payload,
      )
      expect(resolveBuild).toHaveBeenCalledOnce()
      expect(frame).toHaveBeenCalledOnce()
    } finally {
      await f.close()
    }
  })

  test(`registry consumer adopts accepted candidates and retains public control (${mode})`, async () => {
    const groupID = crypto.randomUUID()
    const f = await createRegistryFixture({ mode, groupID, setup: 'seeded' })
    try {
      const access = await f.registry.access(groupID)
      const accepted = await f.acceptedOrdinary(access)
      expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe(
        'installed',
      )
      expect((await access.read()).epoch).toBe(1)
      expect((await access.readControl()).control.commitOnce).toBeNull()
      expect((await access.readControl()).control.applied).toHaveLength(1)
      expect(await f.device.groups.resolve(groupID, accepted.write.mutationID)).toBe('committed')
    } finally {
      await f.close()
    }
  })
}

testRegistryBackgroundWarmup('consumer-access')

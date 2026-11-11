import { AppFrameStorageError, isAppFrameStorageError } from '@kumiai/rpc'
import {
  testGroupCryptoConformance,
  testPendingGroupCryptoConformance,
  testRegistryCryptoConformance,
} from '@kumiai/rpc-conformance'
import { expect, test, vi } from 'vitest'

import { entryCapability } from '../src/entry-capability.js'
import { sourceResultBinding } from '../src/registry/source-crypto-commands.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import type { RegistryFixture } from './fixtures/registry.js'
import * as registryFixtures from './fixtures/registry.js'
import {
  createRegistryCryptoFixture,
  createRegistryCryptoGroup,
  createRegistryPendingCryptoFixture,
} from './fixtures/registry-crypto.js'
import { testRegistryBackgroundWarmup } from './fixtures/registry-maintenance.js'

for (const mode of ['real-mls', 'double'] as const) {
  test(`managed crypto bytes retain their originating source binding (${mode})`, async () => {
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
    })
    try {
      const commands = vi.spyOn(
        registrySourceExecutor(group.fixture().registry).executor,
        'execute',
      )
      const crypto = group.receiver()
      const sealed = await crypto.wrap({ bytes: new Uint8Array([1]) })
      expect(sourceResultBinding(sealed)?.key).toEqual(group.key)
      const entries = await crypto.sealEntries(new Uint8Array([2]))
      expect(sourceResultBinding(entries.sealed)?.key).toEqual(group.key)
      expect(await crypto.openEntries(entries.sealed)).toEqual(new Uint8Array([2]))
      await crypto.exportSecret({ label: 'host-owned' })
      expect(commands.mock.calls.map(([request]) => request.command)).toEqual([
        'app.seal',
        'crypto.sealEntries',
        'crypto.openEntries',
        'crypto.export',
      ])
      expect(commands.mock.calls.at(-1)?.[0].input).toEqual({ label: 'host-owned', length: 32 })
    } finally {
      await group.close()
    }
  })
  test(`invalid-position unwrap leaves persistence faults for write-staging calls (${mode})`, async () => {
    const original = registryFixtures.createRegistryFixture
    let arm: { mock: { calls: Array<unknown> } } | undefined
    const factory = vi
      .spyOn(registryFixtures, 'createRegistryFixture')
      .mockImplementation(async (params) => {
        const fixture = await original(params)
        arm = vi.spyOn(fixture, 'armNextWorkFault')
        return fixture
      })
    try {
      const fixture = await createRegistryPendingCryptoFixture(mode, 'invalid-position-fault', {
        backgroundMaintenance: 'gated',
      })
      const payload = fixture.encode?.('retry')
      if (payload === undefined) throw new Error('Missing event encoder')
      const sealed = await fixture.sender.wrap({ bytes: payload })
      const frame = fixture.frame?.(sealed, {
        groupID: 'pending-group',
        incarnation: 1,
        id: 'invalid-position',
        topicID: 'app-topic',
        protocol: 'chat',
        segment: 1,
        position: '',
      })
      if (frame === undefined || arm === undefined) throw new Error('Missing fault instrumentation')
      const calls = fixture.persistCalls()
      fixture.failPersist(true)
      await expect(fixture.receiver.unwrap({ bytes: sealed, frame })).rejects.toThrow(
        'invalid-position',
      )
      expect(arm.mock.calls).toHaveLength(0)
      expect(fixture.persistCalls()).toBe(calls)
      expect(await fixture.receiver.pending.list()).toEqual([])
      const valid = { ...frame, position: '000000000001' }
      await expect(fixture.receiver.unwrap({ bytes: sealed, frame: valid })).rejects.toBeInstanceOf(
        AppFrameStorageError,
      )
      expect(arm.mock.calls).toHaveLength(1)
      expect(fixture.persistCalls()).toBe(calls)
      expect(await fixture.receiver.pending.list()).toEqual([])
      fixture.failPersist(false)
      expect(await fixture.receiver.unwrap({ bytes: sealed, frame: valid })).toMatchObject({
        payload,
      })
      expect(fixture.persistCalls()).toBe(calls + 1)
    } finally {
      factory.mockRestore()
    }
  })

  for (const context of ['supplied', 'absent'] as const) {
    const options = () => ({
      backgroundMaintenance: 'gated' as const,
      ownershipContext: context === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
    })

    test.each(['registry', 'pending', 'group'] as const)(
      `%s crypto fixture preserves after-await ownership diagnostics (${mode} / ownership context ${context})`,
      async (kind) => {
        const original = registryFixtures.createRegistryFixture
        let captured: { fixture: RegistryFixture; groupID: string } | undefined
        const factory = vi
          .spyOn(registryFixtures, 'createRegistryFixture')
          .mockImplementation(async (params) => {
            const fixture = await original(params)
            captured = { fixture, groupID: params.groupID }
            return fixture
          })
        try {
          if (kind === 'registry') await createRegistryCryptoFixture(mode, 'ownership', options())
          else if (kind === 'pending')
            await createRegistryPendingCryptoFixture(mode, 'ownership', options())
          else await createRegistryCryptoGroup(mode, 'ownership', 2, options())
          factory.mockRestore()
          if (captured === undefined) throw new Error('Missing registry fixture')
          const { fixture, groupID } = captured
          const entry = entryCapability(fixture.device.groups)
          if (entry === null) throw new Error('Missing entry capability')
          let nested: Promise<string> | undefined
          await entry.read(groupID, async () => {
            await Promise.resolve()
            // D8 permits this unawaited root to escape diagnosis without the port.
            nested = fixture.device.groups.load(groupID).then(
              () => 'completed',
              (error: unknown) => (error instanceof Error ? error.name : String(error)),
            )
          })
          expect(await nested, 'crypto after-await root outcome').toBe(
            context === 'supplied' ? 'ReentrantOwnershipError' : 'completed',
          )
        } finally {
          factory.mockRestore()
          await captured?.fixture.close()
        }
      },
    )

    testRegistryCryptoConformance({
      label: `registry / ${mode} / ownership context ${context}`,
      createFixture: (id) => createRegistryCryptoFixture(mode, id, options()),
    })

    testGroupCryptoConformance({
      label: `registry / ${mode} / ownership context ${context}`,
      createGroup: async ({ size, id }) => {
        const group = await createRegistryCryptoGroup(mode, id, size, options())
        return {
          members: group.members,
          setEpochHintOffset: group.setEpochHintOffset,
          advance: () => group.advance(),
          removeMember: (index) => group.advance(index),
          dispose: group.close,
        }
      },
    })

    testPendingGroupCryptoConformance({
      label: `registry / ${mode} / ownership context ${context}`,
      isStorageError: isAppFrameStorageError,
      createFixture: async (id) => {
        const fixture = await createRegistryPendingCryptoFixture(mode, id, options())
        expect(
          fixture.unnamedSender,
          'registry pending crypto must exercise unnamed-sender refusal',
        ).toBeTypeOf('function')
        return fixture
      },
    })
  }
}

testRegistryBackgroundWarmup('crypto-conformance')

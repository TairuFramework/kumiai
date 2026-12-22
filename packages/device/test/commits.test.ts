import { createMultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { commitLedgerEntries, createGroup, signLedgerEntry } from '@kumiai/mls'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createDevice } from '../src/device.js'

for (const custom of [false, true]) {
  test(`local ledger commits install with their app effect, custom ${custom}`, async () => {
    const storage = await createMemoryDeviceWorld().open()
    const identity = await createMultiKeyIdentity({
      writeSeed: crypto.getRandomValues(new Uint8Array(32)),
      authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
      agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
    })
    const device = await createDevice({
      identity,
      storage,
      runtime: createRuntime(),
      protocols: {},
      handlers: () => ({}),
      hooks: {
        stateChanged: async (tx, change) => {
          expect(change.cause).toBe('ownCommit')
          expect(change.controllerChains).toEqual([])
          expect(change.appData).toEqual(new Uint8Array([6]))
          await (await storage.device(tx)).hubs.setServerDID({
            hubURL: 'effect',
            expected: null,
            serverDID: 'applied',
          })
        },
      },
    })
    try {
      const group = await device.createGroup()
      const before = await group.snapshot()
      const token = await signLedgerEntry({
        identity,
        entry: { type: 'app.value', groupID: group.id, subject: identity.id, value: 'value' },
      })
      if (custom)
        await group.commit({
          appData: new Uint8Array([6]),
          controllerChains: [],
          build: async ({ group }) => ({
            kind: 'ledger',
            result: await commitLedgerEntries({ group, identity, tokens: [token] }),
          }),
        })
      else
        await group.commitLedger({
          tokens: [token],
          appData: new Uint8Array([6]),
          controllerChains: [],
        })
      expect((await group.snapshot()).epoch).toBe(before.epoch + 1)
      expect(await (await storage.device(storage.base)).hubs.getServerDID('effect')).toBe('applied')
      const record = await (await storage.device(storage.base)).groups.get(group.id)
      expect(record?.installedPublishID).toBeTypeOf('string')
      expect(record?.receipts).toEqual([])
      expect(await (await storage.group(storage.base, group.id)).commitJournal.get()).toBeNull()
    } finally {
      await device.dispose()
    }
  }, 30_000)
}

test('a custom candidate with another anchor is rejected before journalling', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const device = await createDevice({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
  })
  try {
    const group = await device.createGroup()
    await expect(
      group.commit({
        build: async () => {
          const foreignIdentity = await createMultiKeyIdentity({
            writeSeed: crypto.getRandomValues(new Uint8Array(32)),
            authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
            agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
          })
          const foreign = await createGroup({
            identity: foreignIdentity,
            groupID: group.id,
            now: Date.now,
          })
          const token = await signLedgerEntry({
            identity: foreignIdentity,
            entry: {
              type: 'app.value',
              groupID: group.id,
              subject: foreignIdentity.id,
              value: 'foreign',
            },
          })
          return {
            kind: 'ledger',
            result: await commitLedgerEntries({
              group: foreign.group,
              identity: foreignIdentity,
              tokens: [token],
            }),
          }
        },
      }),
    ).rejects.toThrow()
    expect((await (await storage.group(storage.base, group.id)).commitJournal.get()) == null).toBe(
      true,
    )
  } finally {
    await device.dispose()
  }
}, 30_000)

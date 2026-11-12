import { expect, test } from 'vitest'

import { createLedgerEntrySlot, createRegistryGroupMLS } from '../src/index.js'
import { createRegistryFixture } from './fixtures/registry.js'

test('captured recovery reply accepts partial registry key retention options', async () => {
  const key = { groupID: 'recovery-partial-retention', incarnation: 1 }
  const keyRetention = { retainKeysForGenerations: 1500, maximumForwardRatchetSteps: 2000 }
  const fixture = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'seeded',
    groupID: key.groupID,
    options: { keyRetention },
  })
  try {
    // Hosts pass the same partial options to the registry and its recovery port.
    const recovery = {
      ...fixture.environment,
      options: { ...fixture.environment.options, keyRetention },
    }
    const mls = await createRegistryGroupMLS({
      registry: fixture.registry,
      key,
      recovery,
      identity: fixture.identity,
      entrySlot: createLedgerEntrySlot(),
      target: { targetID: 'destination-hub', topicID: 'destination-commits' },
    })
    const requestID = 'partial-retention-capture'
    const { request, requestKey } = await mls.createRecoveryRequest({ requestID })
    const reply = mls.sealGroupInfo(request, null)
    await expect(
      reply,
      'scoped recovery seals a reply with registry retention defaults',
    ).resolves.toBeInstanceOf(Uint8Array)
    expect(
      await mls.capturedRecovery?.inspectCapture({
        sealed: await reply,
        requestID,
        requestKey,
        epochFloor: null,
      }),
      'the sealed reply authenticates the installed group and epoch',
    ).toMatchObject({ groupID: key.groupID, epoch: 0 })
    expect(keyRetention).toEqual({
      retainKeysForGenerations: 1500,
      maximumForwardRatchetSteps: 2000,
    })
  } finally {
    await fixture.close()
  }
})

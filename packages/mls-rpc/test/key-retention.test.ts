import { randomIdentity } from '@kokuin/token'
import { createGroup, restoreGroup } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGatedRegistryFixture } from './fixtures/registry.js'

test('simpleHandleAccess captures retainKeysForEpochs from the handle config', async () => {
  const { group } = await createGroup({
    identity: randomIdentity(),
    groupID: crypto.randomUUID(),
    keyRetention: { retainKeysForEpochs: 4 },
  })
  let source = group
  const access = simpleHandleAccess({
    key: { groupID: group.groupID, incarnation: 1 },
    stateVersion: () => 0,
    handle: () => source,
    adopt: () => {},
  })
  const cryptoPort = createGroupCrypto({ access })
  source = await restoreGroup({
    state: group.state,
    credential: group.credential,
    ledgerEntries: group.ledgerTokens,
    options: { keyRetention: { retainKeysForEpochs: 5 } },
  })
  expect(access.keyRetention).toBe(4)
  expect(cryptoPort.keyRetention).toBe(4)
  expect(createGroupCrypto({ access }).keyRetention).toBe(4)
})

test('replacement with different retention is refused', async () => {
  const { group } = await createGroup({
    identity: randomIdentity(),
    groupID: crypto.randomUUID(),
    keyRetention: { retainKeysForEpochs: 4 },
  })
  const next = await restoreGroup({
    state: group.state,
    credential: group.credential,
    ledgerEntries: group.ledgerTokens,
    options: { keyRetention: { retainKeysForEpochs: 5 } },
  })
  let installed = group
  const persist = vi.fn()
  const prepare = vi.fn(async () => true)
  const access = simpleHandleAccess({
    key: { groupID: group.groupID, incarnation: 1 },
    stateVersion: () => 0,
    handle: () => installed,
    adopt: (handle) => {
      installed = handle
    },
    persist,
  })
  const replacing = access.replace(next, undefined, prepare)
  await expect(replacing).rejects.toBeInstanceOf(TypeError)
  await expect(replacing).rejects.toThrow('Replacement key retention differs')
  expect(installed).toBe(group)
  expect(access.keyRetention).toBe(4)
  expect(createGroupCrypto({ access }).keyRetention).toBe(4)
  expect(persist).not.toHaveBeenCalled()
  expect(prepare).not.toHaveBeenCalled()
  await access.replace(group)
  expect(installed).toBe(group)
  expect(persist).toHaveBeenCalledOnce()
})

for (const mode of ['real-mls', 'double'] as const) {
  test.each([undefined, 7])(
    `managed access and crypto capture the normalized registry retention (${mode}, %s)`,
    async (retention) => {
      const groupID = crypto.randomUUID()
      const fixture = await createGatedRegistryFixture({
        mode,
        groupID,
        setup: 'seeded',
        options: { keyRetention: { retainKeysForEpochs: retention } },
      })
      try {
        const access = await fixture.registry.access(groupID)
        expect(access.keyRetention).toBe(retention ?? 4)
        expect(createGroupCrypto({ access }).keyRetention).toBe(retention ?? 4)
      } finally {
        await fixture.close()
      }
    },
  )
}

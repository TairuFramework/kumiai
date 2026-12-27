import { sha256 } from '@noble/hashes/sha2.js'
import { expect, test } from 'vitest'

import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  joinGroupExternal,
  processWelcome,
} from '../src/group.js'
import {
  mergeReceiveState,
  readGroupStateSummary,
  restoreGroupState,
  serializeGroupState,
} from '../src/group-state.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'

async function fixture(permission: 'member' | 'admin' = 'admin') {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const options = {
    resolveControllerChain: fixtureResolveControllerChain,
    resolveLedgerEntries: async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error('Missing fixture token')
        return token
      }),
  }
  const { group: created } = await createGroup({
    ...options,
    now: Date.now,
    identity: alice,
    groupID: 'recovery-receipts',
  })
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission,
  })
  const bundle = await createKeyPackageBundle({ ...options, now: Date.now, identity: bob })
  const added = await commitInvite({
    group: created,
    identity: identityForGroup(created),
    now: Date.now,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: welcome } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options,
  })
  const helper = added.newGroup
  const joined = await joinGroupExternal({
    identity: bob,
    credential: welcome.credential,
    groupInfo: (await exportGroupInfo({ group: helper })).groupInfo,
    now: Date.now,
    resync: true,
    ledgerEntries: helper.ledgerTokens,
    options,
  })
  return { created, helper, welcome, joined, bob, options, tokens }
}

test('an external rejoin carries the digest of its commit', async () => {
  const { created, helper, welcome, joined } = await fixture()
  expect(joined.group.recoveryReceipts).toEqual([sha256(joined.commitMessage)])
  expect(joined.group.joinReceipt).toEqual(sha256(joined.commitMessage))
  for (const group of [created, helper, welcome]) {
    expect(group.recoveryReceipts).toEqual([])
    expect(group.joinReceipt).toBeNull()
  }
})

test.each([
  'own commit',
  'received commit',
  'received proposal',
  'reservation',
  'send',
  'ledger completion',
  'clone',
  'restore',
] as const)('receipts survive later epochs: %s', async (kind) => {
  const { joined, helper, bob, options, tokens } = await fixture(
    kind === 'received proposal' ? 'member' : 'admin',
  )
  let group = joined.group
  const expected = [sha256(joined.commitMessage)]
  await helper.processMessage({ message: joined.commitMessage })
  if (kind === 'own commit' || kind === 'received commit') {
    const source = kind === 'own commit' ? group : helper
    const token = await signLedgerEntry({
      identity: kind === 'own commit' ? bob : identityForGroup(helper),
      entry: { type: 'app.receipt', groupID: group.groupID, subject: bob.id, value: true },
    })
    tokens.set(ledgerEntryDigest(token), token)
    const result = await commitLedgerEntries({
      group: source,
      identity: identityForGroup(source),
      tokens: [token],
    })
    if (kind === 'own commit') group = result.newGroup
    else await group.processMessage({ message: result.commitMessage })
    expect(group.epoch).toBe(joined.group.epoch + (kind === 'own commit' ? 1n : 0n))
  } else if (kind === 'received proposal') {
    const proposal = await group.proposeSelfRemoval({ persist: () => {} })
    helper.retainRecoveryReceipts(expected)
    group = helper
    await group.processMessage({ message: proposal.frame })
  } else if (kind === 'reservation') await group.reserveHandshakeGeneration(() => {})
  else if (kind === 'send') await group.encrypt({ plaintext: new Uint8Array([1]) })
  else if (kind === 'ledger completion')
    await group.bootstrapLedger({ tokens: helper.ledgerTokens })
  else if (kind === 'clone') {
    group = group.clone()
    expect(group.joinReceipt).toEqual(expected[0])
  } else {
    group = await restoreGroupState({ ...options, serialized: serializeGroupState(group) })
    expect(group.joinReceipt).toBeNull()
  }
  expect(group.recoveryReceipts).toEqual(expected)
  expect(readGroupStateSummary(serializeGroupState(group)).recoveryReceipts).toEqual(expected)
})

test('a staged open keeps the receipts', async () => {
  const { joined, helper, options } = await fixture()
  await helper.processMessage({ message: joined.commitMessage })
  const group = joined.group
  const expected = group.recoveryReceipts
  const durable = serializeGroupState(group)
  await group.decryptStaged({
    message: await helper.encrypt({ plaintext: new Uint8Array([7]) }),
    opts: {},
    persist: async (staged) => {
      const restored = await restoreGroupState({
        ...options,
        serialized: { ...durable, mlsState: staged },
      })
      expect(restored.recoveryReceipts).toEqual(expected)
      expect(readGroupStateSummary(mergeReceiveState(durable, staged)).recoveryReceipts).toEqual(
        expected,
      )
    },
  })
  expect(group.recoveryReceipts).toEqual(expected)
})

test('a rejoin keeps the receipts of the state it replaces', async () => {
  const { joined } = await fixture()
  const older = new Uint8Array(32).fill(9)
  joined.group.retainRecoveryReceipts([older])
  expect(joined.group.recoveryReceipts).toEqual([sha256(joined.commitMessage), older])
})

test('the seventeenth receipt removes the oldest', async () => {
  const { joined } = await fixture()
  const older = Array.from({ length: 16 }, (_, index) => new Uint8Array(32).fill(index))
  joined.group.retainRecoveryReceipts(older)
  expect(joined.group.recoveryReceipts).toEqual([
    sha256(joined.commitMessage),
    ...older.slice(0, 15),
  ])
})

test('receipts are computed from the replaced state each time', async () => {
  const { joined } = await fixture()
  joined.group.retainRecoveryReceipts([new Uint8Array(32).fill(1)])
  const held = [new Uint8Array(32).fill(2)]
  joined.group.retainRecoveryReceipts(held)
  expect(joined.group.recoveryReceipts).toEqual([sha256(joined.commitMessage), ...held])
})

test('a handle that did not rejoin takes exactly the list of the replaced state', async () => {
  const { welcome } = await fixture()
  welcome.retainRecoveryReceipts([new Uint8Array(32).fill(1)])
  const held = [new Uint8Array(32).fill(2)]
  welcome.retainRecoveryReceipts(held)
  expect(welcome.recoveryReceipts).toEqual(held)
})

test('returned receipts are copies', async () => {
  const { joined } = await fixture()
  const held = [new Uint8Array(32).fill(5)]
  joined.group.retainRecoveryReceipts(held)
  held[0]?.fill(0)
  joined.group.recoveryReceipts[0]?.fill(0)
  joined.group.recoveryReceipts[1]?.fill(0)
  joined.group.joinReceipt?.fill(0)
  expect(joined.group.joinReceipt).toEqual(sha256(joined.commitMessage))
  expect(joined.group.recoveryReceipts).toEqual([
    sha256(joined.commitMessage),
    new Uint8Array(32).fill(5),
  ])
})

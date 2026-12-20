import { nobleCrypto } from '@kokuin/crypto'
import type { MultiKeyIdentity } from '@kokuin/token'
import { ed25519 } from '@noble/curves/ed25519.js'
import { describe, expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
  removeMember,
} from '../src/group.js'
import {
  deriveHubEpochKey,
  type GroupHandleExportSecretParams,
  HUB_EPOCH_KEY_LABEL,
} from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'

const LABEL = 'kumiai/app-topic/v1'
const CONTEXT = new TextEncoder().encode('room')

async function threeMemberGroup(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const carol = await randomIdentity()
  const tokens = new Map<string, string>()
  const publish = (invite: Invite) => {
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  }
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })

  const { group: created } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries,
  })

  const join = async (
    admin: GroupHandle,
    identity: MultiKeyIdentity,
  ): Promise<{ adminGroup: GroupHandle; joined: GroupHandle; commit: Uint8Array }> => {
    const { invite } = await createInvite({
      group: admin,
      identity: alice,
      recipientDID: identity.id,
      permission: 'member',
    })
    publish(invite)
    const bundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
    })
    const added = await commitInvite({
      identity: identityForGroup(admin),
      now: Date.now,
      group: admin,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const { group: joined } = await processWelcome({
      identity,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
    })
    return { adminGroup: added.newGroup, joined, commit: added.commitMessage }
  }

  const addBob = await join(created, bob)
  const addCarol = await join(addBob.adminGroup, carol)
  await addBob.joined.processMessage({ message: addCarol.commit })

  return {
    alice,
    aliceGroup: addCarol.adminGroup,
    bobGroup: addBob.joined,
    carolGroup: addCarol.joined,
  }
}

describe('MLS exporter secret', () => {
  test('every member at an epoch exports the same secret; a member at another epoch does not', async () => {
    const { aliceGroup, bobGroup, carolGroup } = await threeMemberGroup('exporter-agreement')

    expect(aliceGroup.epoch).toBe(2n)
    expect(bobGroup.epoch).toBe(2n)
    expect(carolGroup.epoch).toBe(2n)

    const fromAlice = await aliceGroup.exportSecret({ label: LABEL, context: CONTEXT })
    expect(await bobGroup.exportSecret({ label: LABEL, context: CONTEXT })).toEqual(fromAlice)
    expect(await carolGroup.exportSecret({ label: LABEL, context: CONTEXT })).toEqual(fromAlice)
    expect(fromAlice.length).toBe(32)

    const removed = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: 1,
    })
    await carolGroup.processMessage({ message: removed.commitMessage })
    expect(removed.newGroup.epoch).toBe(3n)
    expect(carolGroup.epoch).toBe(3n)
    expect(bobGroup.epoch).toBe(2n)

    const atFour = await removed.newGroup.exportSecret({ label: LABEL, context: CONTEXT })
    expect(await carolGroup.exportSecret({ label: LABEL, context: CONTEXT })).toEqual(atFour)
    expect(atFour).not.toEqual(fromAlice)

    expect(await bobGroup.exportSecret({ label: LABEL, context: CONTEXT })).toEqual(fromAlice)
    expect(await bobGroup.exportSecret({ label: LABEL, context: CONTEXT })).not.toEqual(atFour)
  })

  test('the label and the context each separate the secret', async () => {
    const { aliceGroup } = await threeMemberGroup('exporter-domain-separation')

    const base = await aliceGroup.exportSecret({ label: LABEL, context: CONTEXT })
    expect(
      await aliceGroup.exportSecret({ label: 'kumiai/inbox/v1', context: CONTEXT }),
    ).not.toEqual(base)
    expect(
      await aliceGroup.exportSecret({ label: LABEL, context: new TextEncoder().encode('other') }),
    ).not.toEqual(base)
    expect(
      await aliceGroup.exportSecret({ label: LABEL, context: CONTEXT, length: 64 }),
    ).toHaveLength(64)
  })
})

describe('hub epoch key', () => {
  test('keeps the call-time epoch when the handle advances during export', async () => {
    const exported = Promise.withResolvers<Uint8Array>()
    const handle = {
      epoch: 2n,
      exportSecret: () => exported.promise,
    } satisfies Pick<GroupHandle, 'exportSecret' | 'epoch'>

    const pending = deriveHubEpochKey({ handle })

    handle.epoch = 3n
    exported.resolve(new Uint8Array(32).fill(7))

    expect((await pending).epoch).toBe(2)
  })

  test('derives the key from each exported secret, never from the epoch alone', async () => {
    const secrets = [
      new Uint8Array(32).fill(1),
      new Uint8Array(32).fill(1),
      new Uint8Array(32).fill(2),
      new Uint8Array(32).fill(1),
    ]
    const hashed: Array<number> = []
    const handle = {
      epoch: 4n,
      exportSecret: async () => secrets.shift() ?? new Uint8Array(32),
      crypto: {
        ...nobleCrypto,
        blake3: async (params: { input: Uint8Array; dkLen: number }) => {
          hashed.push(params.dkLen)
          return await nobleCrypto.blake3(params)
        },
      },
    }

    const first = await deriveHubEpochKey({ handle })
    first.publicKey.fill(0)
    const repeated = await deriveHubEpochKey({ handle })
    const forked = await deriveHubEpochKey({ handle })
    const restored = await deriveHubEpochKey({ handle })

    expect(repeated.publicKey).toEqual(ed25519.getPublicKey(new Uint8Array(32).fill(1)))
    expect(forked.epoch).toBe(4)
    expect(forked.publicKey).toEqual(ed25519.getPublicKey(new Uint8Array(32).fill(2)))
    expect(restored.publicKey).toEqual(repeated.publicKey)
    expect(restored.publicKey).not.toBe(repeated.publicKey)
    expect(hashed).toEqual([32, 32, 32, 32])
  })

  test('members at one epoch derive one key, a speculative handle derives the next, and it moves', async () => {
    const { aliceGroup, bobGroup, carolGroup } = await threeMemberGroup('hub-epoch-key')
    const alice = await deriveHubEpochKey({ handle: aliceGroup })

    expect(alice.epoch).toBe(2)
    expect(alice.publicKey).toEqual(
      ed25519.getPublicKey(
        await aliceGroup.exportSecret({
          label: 'kumiai/hub-epoch-key/v1',
          context: new Uint8Array(0),
          length: 32,
        }),
      ),
    )
    expect(HUB_EPOCH_KEY_LABEL).toBe('kumiai/hub-epoch-key/v1')

    const calls: Array<GroupHandleExportSecretParams> = []
    const recording = {
      epoch: aliceGroup.epoch,
      exportSecret: async (params: GroupHandleExportSecretParams) => {
        calls.push(params)
        return await aliceGroup.exportSecret(params)
      },
    }

    expect(await deriveHubEpochKey({ handle: recording })).toEqual(alice)
    expect(calls).toEqual([
      { label: 'kumiai/hub-epoch-key/v1', context: new Uint8Array(0), length: 32 },
    ])
    expect(await deriveHubEpochKey({ handle: bobGroup })).toEqual(alice)
    expect(await deriveHubEpochKey({ handle: carolGroup })).toEqual(alice)

    const removed = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: 1,
    })
    const speculative = await deriveHubEpochKey({ handle: removed.newGroup })

    expect(speculative.epoch).toBe(3)
    expect(speculative.publicKey).not.toEqual(alice.publicKey)

    await carolGroup.processMessage({ message: removed.commitMessage })

    expect(await deriveHubEpochKey({ handle: carolGroup })).toEqual(speculative)
    expect(await deriveHubEpochKey({ handle: bobGroup })).toEqual(alice)
  })
})

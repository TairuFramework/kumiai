import { type ClientState, nodeTypes } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineState } from './fixtures/engine.js'

const INFO = new TextEncoder().encode('sealed-reply')

function leafNodeIndex(leafIndex: number): number {
  return leafIndex * 2
}

function leafPublicKey(state: ClientState, leafIndex: number): Uint8Array {
  const node = state.ratchetTree[leafNodeIndex(leafIndex)]
  if (node == null || node.nodeType !== nodeTypes.leaf) {
    throw new Error(`no leaf node at leaf index ${leafIndex}`)
  }
  return node.leaf.hpkePublicKey
}

function ownLeafPrivateKey(state: ClientState): Uint8Array {
  const key = state.privatePath.privateKeys[leafNodeIndex(state.privatePath.leafIndex)]
  if (key == null) {
    throw new Error('client state holds no private key for its own leaf')
  }
  return key
}

type Sealed = { ct: Uint8Array; enc: Uint8Array }

type SealToLeafKeyParams = {
  group: GroupHandle
  publicKey: Uint8Array
  plaintext: Uint8Array
}

async function sealToLeafKey({
  group,
  publicKey,
  plaintext,
}: SealToLeafKeyParams): Promise<Sealed> {
  const { hpke } = engineContext(group).cipherSuite
  return await hpke.seal(await hpke.importPublicKey(publicKey), plaintext, INFO)
}

type OpenWithLeafKeyParams = {
  group: GroupHandle
  privateKey: Uint8Array
  sealed: Sealed
}

async function openWithLeafKey({
  group,
  privateKey,
  sealed,
}: OpenWithLeafKeyParams): Promise<Uint8Array> {
  const { hpke } = engineContext(group).cipherSuite
  return await hpke.open(await hpke.importPrivateKey(privateKey), sealed.enc, sealed.ct, INFO)
}

async function twoMemberGroup(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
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
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  publish(invite)
  const bobBundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
  const addBob = await commitInvite({
    identity: identityForGroup(created),
    now: Date.now,
    group: created,
    keyPackage: bobBundle.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: addBob.welcomeMessage,
    keyPackageBundle: bobBundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })

  return { alice, aliceGroup: addBob.newGroup, bobGroup, publish }
}

describe('leaf HPKE key rotation on commit', () => {
  test('a commit rotates its author leaf HPKE key, stranding the pre-commit private key', async () => {
    const { alice, aliceGroup, bobGroup, publish } = await twoMemberGroup('rotation-committer')

    const preCommitPublicKey = leafPublicKey(engineState(aliceGroup), 0)
    const preCommitPrivateKey = ownLeafPrivateKey(engineState(aliceGroup))

    const carol = await randomIdentity()
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publish(invite)
    const carolBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
    })
    const commit = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolBundle.publicPackage,
      invite,
    })

    await bobGroup.processMessage({ message: commit.commitMessage })
    expect(bobGroup.epoch).toBe(2n)
    const postCommitPublicKey = leafPublicKey(engineState(bobGroup), 0)

    expect(postCommitPublicKey).not.toEqual(preCommitPublicKey)

    const plaintext = new TextEncoder().encode('sealed to the committer leaf')
    const sealed = await sealToLeafKey({
      group: bobGroup,
      publicKey: postCommitPublicKey,
      plaintext,
    })
    await expect(
      openWithLeafKey({ group: aliceGroup, privateKey: preCommitPrivateKey, sealed }),
    ).rejects.toThrow()

    const postCommitPrivateKey = ownLeafPrivateKey(engineState(commit.newGroup))
    expect(postCommitPrivateKey).not.toEqual(preCommitPrivateKey)
    await expect(
      openWithLeafKey({ group: aliceGroup, privateKey: postCommitPrivateKey, sealed }),
    ).resolves.toEqual(plaintext)

    await expect(aliceGroup.processMessage({ message: commit.commitMessage })).rejects.toThrow(
      'No overlap between provided private keys and update path',
    )
    expect(aliceGroup.epoch).toBe(1n)
    expect(ownLeafPrivateKey(engineState(aliceGroup))).toEqual(preCommitPrivateKey)
  })

  test('someone else commit leaves a non-committing member leaf HPKE key intact', async () => {
    const { alice, aliceGroup, bobGroup, publish } = await twoMemberGroup('rotation-bystander')

    const bobPreCommitPublicKey = leafPublicKey(engineState(bobGroup), 1)
    const bobPreCommitPrivateKey = ownLeafPrivateKey(engineState(bobGroup))

    const carol = await randomIdentity()
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publish(invite)
    const carolBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
    })
    const commit = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolBundle.publicPackage,
      invite,
    })
    await bobGroup.processMessage({ message: commit.commitMessage })

    const bobPostCommitPublicKey = leafPublicKey(engineState(commit.newGroup), 1)
    expect(bobPostCommitPublicKey).toEqual(bobPreCommitPublicKey)

    const plaintext = new TextEncoder().encode('sealed to a bystander leaf')
    const sealed = await sealToLeafKey({
      group: commit.newGroup,
      publicKey: bobPostCommitPublicKey,
      plaintext,
    })
    await expect(
      openWithLeafKey({ group: bobGroup, privateKey: bobPreCommitPrivateKey, sealed }),
    ).resolves.toEqual(plaintext)
  })
})

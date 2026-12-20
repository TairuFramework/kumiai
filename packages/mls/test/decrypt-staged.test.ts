import { nodeTypes } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import type { NativeContext as EngineContext } from '../src/engine/native-state.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { deviceDenyHolderFor } from '../src/group-context.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  decodeEngine,
  encodeEngine,
  engineCheckpoint,
  engineContext,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'

const utf8 = new TextEncoder()

async function fixture(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const publish = (invite: Invite) => {
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  }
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
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
  const added = await commitInvite({
    identity: identityForGroup(created),
    now: Date.now,
    group: created,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: receiver } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })
  const sealed = await added.newGroup.encrypt({
    plaintext: utf8.encode('staged payload'),
    aad: utf8.encode('app topic'),
  })
  const restore = async (encoded: Uint8Array) => {
    const checkpoint = decodeEngine(encoded)
    if (checkpoint == null) throw new Error('failed to decode stored state')
    return restoreFromState({ ...checkpoint, credential: receiver.credential })
  }
  return { alice, receiver, sealed, restore }
}

describe('GroupHandle.decryptStaged', () => {
  test('wrong AAD does not spend the key before a correct staged open', async () => {
    const { receiver, sealed } = await fixture('staged-aad')
    const persist = vi.fn(async () => {})
    await expect(
      receiver.decryptStaged({
        message: sealed,
        opts: { expectedAAD: utf8.encode('wrong') },
        persist,
      }),
    ).rejects.toThrow(/authenticated data/)
    expect(persist).not.toHaveBeenCalled()
    const opened = await receiver.decryptStaged({
      message: sealed,
      opts: { expectedAAD: utf8.encode('app topic') },
      persist,
    })
    expect(new TextDecoder().decode(opened.payload)).toBe('staged payload')
    expect(persist).toHaveBeenCalledTimes(1)
  })
  test('persists an openable post-state before adopting it, without replacing the deny provider', async () => {
    const { alice, receiver, sealed, restore } = await fixture('staged-success')
    const before = encodeEngine(engineCheckpoint(receiver))
    const holder = deviceDenyHolderFor(engineContext(receiver) as EngineContext)
    const liveProvider = holder?.provider
    expect(liveProvider).toBeDefined()
    const oldSecrets = [
      ...Object.values(engineState(receiver).secretTree.intermediateNodes),
      ...Object.values(engineState(receiver).secretTree.leafNodes).flatMap(
        ({ handshake, application }) => [handshake.secret, application.secret],
      ),
    ].map((bytes) => ({ bytes, original: bytes.slice() }))
    let saved: Uint8Array | undefined

    const opened = await receiver.decryptStaged({
      message: sealed,
      opts: { expectedAAD: utf8.encode('app topic') },
      persist: async (state, result) => {
        expect(encodeEngine(engineCheckpoint(receiver))).toEqual(before)
        expect(holder?.provider).toBe(liveProvider)
        expect(result).toEqual({
          payload: utf8.encode('staged payload'),
          senderDID: alice.id,
          aad: utf8.encode('app topic'),
        })
        saved = state
      },
    })

    expect(opened.senderDID).toBe(alice.id)
    expect(saved).toBeDefined()
    expect(saved).not.toEqual(before)
    expect(encodeEngine(engineCheckpoint(receiver))).toEqual(saved)
    expect(holder?.provider).toBe(liveProvider)
    expect(
      oldSecrets.some(
        ({ bytes, original }) =>
          original.some((byte) => byte !== 0) && bytes.every((byte) => byte === 0),
      ),
    ).toBe(true)
    await expect(receiver.decrypt({ message: sealed })).rejects.toThrow()
    await expect(
      (await restore(saved as Uint8Array)).decrypt({ message: sealed }),
    ).rejects.toThrow()
  })

  test('a failed persist leaves both the live and stored pre-open states able to open', async () => {
    const { receiver, sealed, restore } = await fixture('staged-failure')
    const before = encodeEngine(engineCheckpoint(receiver))
    const holder = deviceDenyHolderFor(engineContext(receiver) as EngineContext)
    const liveProvider = holder?.provider
    const persist = vi.fn(async () => {
      throw new Error('storage unavailable')
    })

    await expect(receiver.decryptStaged({ message: sealed, opts: {}, persist })).rejects.toThrow(
      'storage unavailable',
    )
    expect(persist).toHaveBeenCalledOnce()
    expect(encodeEngine(engineCheckpoint(receiver))).toEqual(before)
    expect(holder?.provider).toBe(liveProvider)
    await expect((await restore(before)).decrypt({ message: sealed })).resolves.toMatchObject({
      payload: utf8.encode('staged payload'),
    })
    await expect(receiver.decrypt({ message: sealed })).resolves.toMatchObject({
      payload: utf8.encode('staged payload'),
    })
  })

  test.each(['not-json-garbage', JSON.stringify({ id: '' })])(
    'an unnamed sender fails before persistence and does not consume the frame (%s)',
    async (identity) => {
      const { alice, receiver, sealed, restore } = await fixture('staged-unnamed')
      const tree = engineState(receiver).ratchetTree
      const aliceLeaf = receiver.listMembers().find((member) => member.id === alice.id)?.leafIndex
      if (aliceLeaf == null) throw new Error('missing sender leaf')
      const node = tree[aliceLeaf * 2]
      if (
        node == null ||
        node.nodeType !== nodeTypes.leaf ||
        !('identity' in node.leaf.credential)
      ) {
        throw new Error('missing sender credential')
      }
      const credential = node.leaf.credential
      const originalIdentity = credential.identity
      credential.identity = utf8.encode(identity)
      const persist = vi.fn(async () => {})
      const before = encodeEngine(engineCheckpoint(receiver))
      if (identity === 'not-json-garbage') {
        await expect(restore(before)).rejects.toThrow('Invalid MLS credential')
        expect(persist).not.toHaveBeenCalled()
        expect(encodeEngine(engineCheckpoint(receiver))).toEqual(before)
        credential.identity = originalIdentity
        await expect(receiver.decrypt({ message: sealed })).resolves.toMatchObject({
          senderDID: alice.id,
        })
        return
      }
      const restored = await restore(before)

      await expect(restored.decryptStaged({ message: sealed, opts: {}, persist })).rejects.toThrow(
        'sender',
      )
      expect(persist).not.toHaveBeenCalled()
      expect(encodeEngine(engineCheckpoint(restored))).toEqual(before)
      expect(encodeEngine(engineCheckpoint(receiver))).toEqual(before)
      credential.identity = originalIdentity
      await expect(receiver.decrypt({ message: sealed })).resolves.toMatchObject({
        senderDID: alice.id,
      })
    },
  )

  test('decrypt omits the sender DID for an empty identity', async () => {
    const { alice, receiver, sealed } = await fixture('empty-sender')
    const aliceLeaf = receiver.listMembers().find((member) => member.id === alice.id)?.leafIndex
    if (aliceLeaf == null) throw new Error('missing sender leaf')
    const node = engineState(receiver).ratchetTree[aliceLeaf * 2]
    if (node == null || node.nodeType !== nodeTypes.leaf || !('identity' in node.leaf.credential)) {
      throw new Error('missing sender credential')
    }
    node.leaf.credential.identity = utf8.encode(JSON.stringify({ id: '' }))
    const opened = await receiver.decrypt({ message: sealed })
    expect(opened.payload).toEqual(utf8.encode('staged payload'))
    expect(opened).not.toHaveProperty('senderDID')
  })
})

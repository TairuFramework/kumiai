import { capabilityDigest } from '@kokuin/capability'
import {
  commitInvite,
  createInvite,
  createKeyPackageBundle,
  mintLeafCapability,
  processWelcome,
  renewLeaf,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { decode, mlsMessageDecoder, wireformats } from 'ts-mls'
import { expect, test } from 'vitest'

import { encodeJournal, makeMember } from './app-lane-e2e.js'
import {
  fixtureChain,
  fixtureHead,
  fixtureResolveControllerChain,
} from './fixtures/controller-head.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'
import { agent, trustedGrant } from './fixtures/lifecycle.js'
import type { WireHub } from './log-hub-over-wire.js'
import { createWireHub } from './log-hub-over-wire.js'

test('two peers add a controller-bound delegated leaf through the hub and retain equal token digests', async () => {
  const f = await createDelegatedGroup()
  const wire = createWireHub({ authorize: () => true })
  const frames: Array<Uint8Array> = []
  const hub: WireHub = {
    dispose: wire.dispose,
    connect: (identity) => {
      const connection = wire.connect(identity)
      return {
        ...connection,
        publish: async (params) => {
          frames.push(params.payload.slice())
          return await connection.publish(params)
        },
      }
    },
  }
  const alice = makeMember({
    hub,
    identity: f.creator,
    group: f.source,
    entrySlot: createLedgerEntrySlot(),
  })
  const bob = makeMember({
    hub,
    identity: f.identity,
    group: f.member,
    entrySlot: createLedgerEntrySlot(),
  })
  try {
    await alice.peer.resync()
    await bob.peer.resync()
    const identity = await agent(81)
    const creator = alice.handle().bindingOfDID(f.creator.id)
    if (creator?.capabilityDigest == null || creator.head == null || creator.controller == null)
      throw new Error('Missing creator binding')
    const parent = alice.handle().capabilityTokens.get(creator.capabilityDigest)
    if (parent == null) throw new Error('Missing parent grant')
    const holder = await trustedGrant(identity, fixtureChain(creator.head))
    const capability = await mintLeafCapability({
      now: Date.now,
      signer: f.creator,
      controllerID: creator.controller,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      parent,
      exp: Math.floor(Date.now() / 1000) + 1000,
    })
    const binding = {
      id: creator.controller,
      head: fixtureHead(fixtureChain(creator.head)),
      capabilityDigest: capabilityDigest(capability),
      holderGrantDigest: capabilityDigest(holder),
    }
    const capabilityTokens = [capability, holder, parent]
    const bundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
      controller: binding,
      capabilityTokens,
    })
    const { invite } = await createInvite({
      group: alice.handle(),
      identity: f.creator,
      recipientDID: identity.id,
    })
    const added = await commitInvite({
      identity: f.creator,
      now: Date.now,
      group: alice.handle(),
      invite,
      keyPackage: bundle.publicPackage,
    })
    await alice.peer.commit({
      build: async () => ({
        commit: added.commitMessage,
        bodies: added.newGroup.ledgerTokens.filter(
          (token) => !alice.handle().ledgerTokens.includes(token),
        ),
        tokens: added.carriedTokens,
        kind: 'invite',
        journal: encodeJournal(added.newGroup),
        hubWitness: null,
        onDiscarded: () => {},
        onAccepted: async () => alice.adopt(added.newGroup),
      }),
    })
    await bob.peer.resync()
    expect(bob.handle().findMemberLeafIndex(identity.id)).not.toBeNull()
    expect(bob.handle().capabilityTokenDigests().sort()).toEqual(
      alice.handle().capabilityTokenDigests().sort(),
    )
    const joined = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity,
      invite: added.invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
    })
    expect(joined.group.capabilityTokenDigests().sort()).toEqual(
      alice.handle().capabilityTokenDigests().sort(),
    )
    const renewedToken = await mintLeafCapability({
      now: Date.now,
      signer: f.creator,
      controllerID: creator.controller,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      parent,
      exp: Math.floor(Date.now() / 1000) + 2000,
    })
    const renewed = await renewLeaf({
      identity,
      now: Date.now,
      group: joined.group,
      binding: { ...binding, capabilityDigest: capabilityDigest(renewedToken) },
      capabilityTokens: [renewedToken, holder, parent],
    })
    const carol = makeMember({
      hub,
      identity,
      group: joined.group,
      entrySlot: createLedgerEntrySlot(),
    })
    try {
      await carol.peer.resync()
      await carol.peer.commit({
        build: async () => ({
          commit: renewed.commitMessage,
          bodies: renewed.newGroup.ledgerTokens.filter(
            (token) => !joined.group.ledgerTokens.includes(token),
          ),
          tokens: renewed.carriedTokens,
          kind: 'ledger',
          journal: encodeJournal(renewed.newGroup),
          hubWitness: null,
          onDiscarded: () => {},
          onAccepted: async () => carol.adopt(renewed.newGroup),
        }),
      })
      await alice.peer.resync()
      await bob.peer.resync()
      expect(decode(mlsMessageDecoder, renewed.commitMessage)?.wireformat).toBe(
        wireformats.mls_private_message,
      )
      expect(frames.length).toBeGreaterThan(0)
      for (const token of [...capabilityTokens, renewedToken]) {
        const bytes = Buffer.from(token, 'utf8')
        expect(Buffer.from(renewed.commitMessage).includes(bytes)).toBe(false)
        for (const frame of frames) expect(Buffer.from(frame).includes(bytes)).toBe(false)
      }
      expect(alice.handle().bindingOfDID(identity.id)?.capabilityDigest).toBe(
        capabilityDigest(renewedToken),
      )
      expect(bob.handle().capabilityTokenDigests().sort()).toEqual(
        alice.handle().capabilityTokenDigests().sort(),
      )
    } finally {
      await carol.peer.dispose()
      await carol.disconnect()
    }
  } finally {
    await alice.peer.dispose()
    await bob.peer.dispose()
    await alice.disconnect()
    await bob.disconnect()
    await hub.dispose()
  }
})

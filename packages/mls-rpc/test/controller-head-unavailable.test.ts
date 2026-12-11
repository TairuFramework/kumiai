import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  serializeGroupState,
} from '@kumiai/mls'
import {
  commitTopic,
  createGroupPeer,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { agent, bindingFor } from './fixtures/controller.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'

test('an unavailable head stays unprocessed and leaves the receive cursor unmoved', async () => {
  const alice = agent(41)
  const bob = agent(51)
  const carol = agent(61)
  const entrySlot = createLedgerEntrySlot()
  const { group: initial } = await createGroup({
    identity: alice,
    now: Date.now,
    groupID: 'unavailable-head',
    resolveControllerChain: fixtureResolveControllerChain,
  })
  const carolBundle = await createKeyPackageBundle({ identity: carol, now: Date.now })
  const firstInvite = await createInvite({
    group: initial,
    identity: alice,
    recipientDID: carol.id,
    permission: 'member',
  })
  const firstCommit = await commitInvite({
    now: Date.now,
    group: initial,
    invite: firstInvite.invite,
    keyPackage: carolBundle.publicPackage,
  })
  const { group: receiverGroup } = await processWelcome({
    identity: carol,
    keyPackageBundle: carolBundle,
    invite: firstInvite.invite,
    welcome: firstCommit.welcomeMessage,
    options: { resolveLedgerEntries: entrySlot.resolve, resolveControllerChain: async () => null },
  })
  const group = firstCommit.newGroup
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob,
      controller: await bindingFor({ identity: bob }),
    }),
  )
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const committed = await commitInvite({
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const receiver = receiverGroup.clone({ resolveControllerChain: async () => null })
  const before = serializeGroupState(receiver)
  const adopted = vi.fn()
  const secret = new Uint8Array(32).fill(0x6b)
  const access = simpleHandleAccess({ handle: () => receiver, adopt: adopted })
  const mls = createGroupMLS({
    recoverySecret: async () => secret,
    identity: carol,
    access,
    entrySlot,
  })
  await expect(
    mls.processCommit({
      commit: committed.commitMessage,
      context: {
        resolveLedgerEntries: async () => committed.newGroup.ledgerTokens,
        resolveCarriedTokens: async () => committed.carriedTokens,
      },
    }),
  ).rejects.toMatchObject({ reason: 'controller-head-unavailable' })
  const crypto = createGroupCrypto({ access })
  const sealed = await crypto.sealEntries(
    encodeLedgerEntries({
      entries: committed.newGroup.ledgerTokens,
      tokens: committed.carriedTokens,
    }),
  )
  const hub = new FakeHub()
  const appOutbox = createMemoryAppOutbox()
  const processed = Promise.withResolvers<unknown>()
  const peer = createGroupPeer({
    hub,
    crypto,
    mls: {
      ...mls,
      processCommit: async (params) => {
        try {
          return await mls.processCommit(params)
        } catch (error) {
          processed.resolve(error)
          throw error
        }
      },
    },
    localDID: carol.id,
    protocols: {},
    handlers: {},
    journal: createMemoryCommitJournal(),
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    appOutbox,
    appOutboxLimit: 128,
    adoptJournalled: async () => {},
  })
  try {
    await peer.resync()
    const cursor = await appOutbox.getCommitCursor()
    await hub.publish({
      senderDID: alice.id,
      topicID: commitTopic(secret),
      retain: 'log',
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({
          commit: committed.commitMessage,
          sealedEntries: sealed.sealed,
        }),
      }),
    })
    expect(await processed.promise).toMatchObject({ reason: 'controller-head-unavailable' })
    await peer.resync()
    expect(await appOutbox.getCommitCursor()).toEqual(cursor)
    expect(adopted).not.toHaveBeenCalled()
    expect(serializeGroupState(receiver)).toEqual(before)
  } finally {
    await peer.dispose()
  }
})

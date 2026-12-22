import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  resolveControllerHead,
  serializeGroupState,
} from '@kumiai/mls'
import {
  commitTopic,
  createCommitEntryResolvers,
  createGroupPeer,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { agent, bindingFor } from './fixtures/controller.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'

test.each([
  'validation',
  'persistence',
  'evidence',
  'companion',
  'tampered',
  'wrong',
  'short',
] as const)('commit companion head resolution: %s', async (phase) => {
  const alice = await agent(41)
  const bob = await agent(51)
  const carol = await agent(61)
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
    identity: alice,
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
    options: {
      resolveLedgerEntries: entrySlot.resolve,
      resolveControllerChain: async () => null,
    },
  })
  const group = firstCommit.newGroup
  const binding = await bindingFor({ identity: bob })
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob,
      controller: binding,
    }),
  )
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const committed = await commitInvite({
    identity: alice,
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const evidence = fixtureChain(binding.head)
  const last = evidence.at(-1)
  if (last == null) throw new Error('Missing evidence')
  if (phase === 'tampered') {
    const signature = last.sigs[0]
    if (signature == null) throw new Error('Missing signature')
    last.sigs[0] = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`
  }
  if (phase === 'wrong') last.event.crit = !last.event.crit
  if (phase === 'short') last.event.s++
  const controllerChains = ['evidence', 'companion', 'tampered', 'wrong', 'short'].includes(phase)
    ? [evidence]
    : []
  const receiver = receiverGroup.clone({
    resolveControllerChain:
      phase === 'persistence' ? fixtureResolveControllerChain : async () => null,
  })
  const before = serializeGroupState(receiver)
  const registry = structuredClone(receiver.registry)
  const admission = receiver.sendAdmission()
  let original: unknown
  const adopted = vi.fn()
  const secret = new Uint8Array(32).fill(0x6b)
  const access = simpleHandleAccess({
    handle: () => receiver,
    adopt: adopted,
    ...(phase === 'persistence' && {
      persist: async () => {
        expect(receiver.epoch).toBe(receiverGroup.epoch + 1n)
        try {
          await resolveControllerHead({
            controllerID: binding.id,
            head: binding.head,
            resolveControllerChain: async () => null,
          })
        } catch (error) {
          original = error
          throw error
        }
      },
    }),
  })
  let mutating = false
  const receivedChains = vi.fn(async () => {
    expect(mutating).toBe(true)
  })
  const mls = createGroupMLS({
    onControllerChains: receivedChains,
    recoverySecret: async () => secret,
    identity: carol,
    access: {
      ...access,
      mutate: (fn) =>
        access.mutate(async (handle, persist) => {
          mutating = true
          try {
            return await fn(handle, persist)
          } finally {
            mutating = false
          }
        }),
    },
    entrySlot,
  })
  if (phase === 'evidence' || phase === 'companion') {
    const crypto = createGroupCrypto({ access })
    const { sealed } = await crypto.sealEntries(
      encodeLedgerEntries({
        entries: committed.newGroup.ledgerTokens,
        tokens: committed.carriedTokens,
        controllerChains,
      }),
    )
    const openEntries = vi.fn(crypto.openEntries)
    const resolvers = createCommitEntryResolvers({ sealedEntries: sealed, openEntries })
    const result = await mls.processCommit({
      commit: committed.commitMessage,
      context: {
        ...resolvers,
        ...(phase === 'evidence' && {
          resolveLedgerEntries: async () => committed.newGroup.ledgerTokens,
          resolveCarriedTokens: async () => committed.carriedTokens,
        }),
      },
    })
    expect(openEntries).toHaveBeenCalledOnce()
    expect(result.advanced).toBe(true)
    expect(result.controllerChains).toEqual(controllerChains)
    expect(receivedChains).toHaveBeenCalledExactlyOnceWith(controllerChains)
    expect(receiver.registry).toEqual(registry)
    expect(receiver.listMembers().some((member) => member.id === bob.id)).toBe(true)
    return
  }
  await expect(
    mls.processCommit({
      commit: committed.commitMessage,
      context: {
        resolveControllerChains: async () => controllerChains,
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
      controllerChains,
    }),
  )
  const hub = new FakeHub()
  const appOutbox = createMemoryAppOutbox()
  const processed = Promise.withResolvers<unknown>()
  const peer = createGroupPeer({
    logSource: 'loopback:test',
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
    recoveryJournal: createMemoryRecoveryJournal(),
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
    const error = await processed.promise
    expect(error).toMatchObject({ reason: 'controller-head-unavailable' })
    if (phase === 'persistence') expect(error).toBe(original)
    await peer.resync()
    expect(await appOutbox.getCommitCursor()).toEqual(cursor)
    expect(adopted).not.toHaveBeenCalled()
    expect(serializeGroupState(receiver)).toEqual(before)
    expect(receiver.registry).toEqual(registry)
    expect(receiver.sendAdmission()).toEqual(admission)
  } finally {
    await peer.dispose()
  }
})

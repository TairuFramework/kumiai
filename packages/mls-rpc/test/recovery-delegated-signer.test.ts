import {
  deriveBoundTopicID,
  deriveChainID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { createHandlers, createMemoryStore, HubClientRegistry } from '@kumiai/hub-server'
import { deriveHubEpochKey } from '@kumiai/mls'
import { buildRealCommit, createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import {
  createGroupMLS,
  createGroupMLSWithKeySource,
  createLedgerEntrySlot,
  createRecoveryPending,
} from '../src/mls.js'
import { createRealBoundRecovery } from './fixtures/bound-group.js'

const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey
const chainID = deriveChainID(genesisKey)

for (const yielding of [true, false]) {
  test(`delegated recovery signs once and erases its key with yielding ${yielding}`, async () => {
    const real = await createRealGroupFactory(createLedgerEntrySlot, {
      hub: { genesisKey, initialControllerKey: null },
      ...(yielding ? {} : { yield: false }),
    })(1, 'delegated')
    const member = real.members[0]
    if (member == null) throw new Error('Missing member')
    const key = hubKeyPairFromSeed(new Uint8Array(32).fill(7))
    const delegatePublicKey = key.publicKey.slice()
    const erase = vi.spyOn(key.secretKey, 'fill')
    const requester = createGroupMLSWithKeySource({
      keySource: () => key,
      params: {
        access: simpleHandleAccess({
          handle: () => member.handle,
          adopt: (next) => {
            member.handle = next
          },
        }),
        identity: member.identity,
        entrySlot: member.slot,
      },
    })
    await buildRealCommit(real)
    const responder = createGroupMLS({
      access: simpleHandleAccess({ handle: () => real.committer.handle, adopt: () => {} }),
      identity: real.committer.identity,
      entrySlot: real.committer.slot,
    })
    const requestID = 'delegated-request'
    const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
    expect(await requester.applyRecovery({ requestID, sealed: new Uint8Array([0]) })).toBeNull()
    expect(key.secretKey.some((byte) => byte !== 0)).toBe(true)
    const pending = await requester.applyRecovery({
      requestID,
      sealed: await responder.sealGroupInfo(request),
    })
    if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    if (pending.delegated == null) throw new Error('Missing delegation')
    const commitTag = 'A'.repeat(43)
    const commitTopic = deriveBoundTopicID({ chainID, tag: commitTag })
    const transcript = {
      chainID,
      committerDID: member.identity.id,
      commitTopic,
      expectedHead: null,
      publishID: 'delegated-publication',
    }
    const results = await Promise.allSettled([
      pending.signRotation(transcript),
      pending.signRotation(transcript),
    ])
    if (results[0]?.status === 'rejected') throw results[0].reason
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const signed = results[0]
    if (signed?.status !== 'fulfilled') throw new Error('First signature failed')
    expect(
      verifyHubStatement({
        signed: signed.value.signed,
        publicKey: delegatePublicKey,
        kind: 'rotation',
      }).childKey,
    ).toEqual(pending.delegated?.childKey)
    expect(key.secretKey.every((byte) => byte === 0)).toBe(true)
    const rootKey = await deriveHubEpochKey({ handle: real.committer.handle })
    const store = createMemoryStore()
    const handlers = createHandlers({
      store,
      registry: new HubClientRegistry(),
      serverDID: 'did:key:hub',
      now: () => Math.floor(Date.now() / 1000),
    })
    const genesis = signHubStatement({
      secretKey: hubKeyPairFromSeed(new Uint8Array(32).fill(9)).secretKey,
      statement: {
        kind: 'genesis',
        chainID,
        rootEpoch: rootKey.epoch,
        rootKey: rootKey.publicKey,
        rendezvousKey: genesisKey,
        initialControllerKey: null,
        commitTag,
        rendezvousTag: toB64U(genesisKey),
      },
    })
    rootKey.secretKey.fill(0)
    await handlers['hub/v1/chain/register']({
      param: { genesisKey: toB64(genesisKey), genesis: toB64(encodeSignedHubStatement(genesis)) },
      message: { payload: { iss: member.identity.id } },
    } as never)
    const position = await handlers['hub/v1/publish']({
      param: {
        topicID: commitTopic,
        payload: toB64(pending.commit),
        publishID: transcript.publishID,
        expectedHead: null,
        retain: 'log',
        rotation: toB64(encodeSignedHubStatement(signed.value.signed)),
        delegation: toB64(pending.delegated.delegation),
      },
      message: { payload: { iss: member.identity.id } },
    } as never)
    expect(position).toHaveProperty('sequenceID')
    await pending.onAccepted()
    pending.onDiscarded()
    pending.onDiscarded()
    requester.discardRecoveryRequest(requestID)
    expect(erase).toHaveBeenCalledTimes(1)
    erase.mockRestore()
    const candidateKey = await deriveHubEpochKey({ handle: member.handle })
    expect(pending.delegated?.childKey).toEqual(candidateKey.publicKey)
    candidateKey.secretKey.fill(0)
  })
}

for (const exit of [
  'discard',
  'acceptance',
  'unusable reply then request discard',
  'request discard',
  'replacement',
  'signing failure',
  'discard during signing',
  'wrong chain',
  'wrong DID',
  'ledger',
] as const) {
  test(`delegate key ownership ends on ${exit}`, async () => {
    const real = await createRealGroupFactory(createLedgerEntrySlot, {
      hub: { genesisKey, initialControllerKey: null },
    })(1, `delegate-${exit}`)
    const member = real.members[0]
    if (member == null) throw new Error('Missing member')
    const keys: Array<Uint8Array> = []
    const requester = createGroupMLSWithKeySource({
      keySource: () => {
        const key = hubKeyPairFromSeed(new Uint8Array(32).fill(8))
        keys.push(key.secretKey)
        return key
      },
      params: {
        access: simpleHandleAccess({
          handle: () => member.handle,
          adopt: (next) => {
            member.handle = next
          },
        }),
        identity:
          exit === 'signing failure'
            ? {
                ...member.identity,
                signAuthorityToken: async () => {
                  throw new Error('Signing failed')
                },
              }
            : member.identity,
        entrySlot: member.slot,
      },
    })
    const requestID = 'lifecycle'
    if (exit === 'signing failure') {
      await expect(
        requester.createRecoveryRequest({ requestID, purpose: 'rejoin' }),
      ).rejects.toThrow('Signing failed')
    } else {
      const request = await requester.createRecoveryRequest({
        requestID,
        purpose: exit === 'ledger' ? 'ledger' : 'rejoin',
      })
      if (exit === 'ledger') {
        expect(keys).toHaveLength(0)
        requester.discardRecoveryRequest(requestID)
        return
      }
      if (exit === 'request discard') {
        requester.discardRecoveryRequest(requestID)
        requester.discardRecoveryRequest(requestID)
      } else if (exit === 'replacement') {
        await requester.createRecoveryRequest({ requestID, purpose: 'rejoin' })
        expect(keys[0]?.every((byte) => byte === 0)).toBe(true)
        requester.discardRecoveryRequest(requestID)
      } else if (exit === 'unusable reply then request discard') {
        expect(await requester.applyRecovery({ requestID, sealed: new Uint8Array([0]) })).toBeNull()
        expect(keys[0]?.some((byte) => byte !== 0)).toBe(true)
        requester.discardRecoveryRequest(requestID)
      } else {
        const responder = createGroupMLS({
          access: simpleHandleAccess({ handle: () => real.committer.handle, adopt: () => {} }),
          identity: real.committer.identity,
          entrySlot: real.committer.slot,
        })
        const pending = await requester.applyRecovery({
          requestID,
          sealed: await responder.sealGroupInfo(request),
        })
        if (pending == null || 'renewalRequired' in pending) throw new Error('Missing recovery')
        if (exit === 'acceptance') await pending.onAccepted()
        else if (exit === 'discard') pending.onDiscarded()
        else {
          const signing = pending.signRotation({
            chainID: exit === 'wrong chain' ? new Uint8Array(32) : chainID,
            committerDID: exit === 'wrong DID' ? real.committer.identity.id : member.identity.id,
            commitTopic: 'A'.repeat(43),
            expectedHead: null,
            publishID: 'recovery',
          })
          if (exit === 'discard during signing') pending.onDiscarded()
          await expect(signing).rejects.toThrow()
        }
      }
    }
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) expect(key.every((byte) => byte === 0)).toBe(true)
  })
}

test('request expiry erases both keys and honours the requested deadline', () => {
  let now = 0
  const pending = createRecoveryPending({ ttlMS: 10, monotonicNow: () => now })
  const ephemeralPrivateKey = new Uint8Array(32).fill(4)
  const delegate = hubKeyPairFromSeed(new Uint8Array(32).fill(5))
  pending.put({ requestID: 'expiry', ephemeralPrivateKey, delegate, deadlineMs: 50 })
  now = 11
  expect(pending.get('expiry')).toBe(ephemeralPrivateKey)
  expect(delegate.secretKey.some((byte) => byte !== 0)).toBe(true)
  now = 50
  expect(pending.get('expiry')).toBeNull()
  expect(ephemeralPrivateKey.every((byte) => byte === 0)).toBe(true)
  expect(delegate.secretKey.every((byte) => byte === 0)).toBe(true)
})

test('a renewal-required application erases its delegate key', async () => {
  const keys: Array<Uint8Array> = []
  const fixture = await createRealBoundRecovery({
    hub: { genesisKey, initialControllerKey: null },
    recoveryDelegateKey: () => {
      const key = hubKeyPairFromSeed(new Uint8Array(32).fill(6))
      keys.push(key.secretKey)
      return key
    },
  })
  const requestID = 'renewal'
  const request = await fixture.requester.createRecoveryRequest({ requestID, purpose: 'rejoin' })
  const first = await fixture.requester.applyRecovery({
    requestID,
    sealed: await fixture.responder.sealGroupInfo(request),
  })
  if (first == null || 'renewalRequired' in first) throw new Error('Missing recovery')
  first.markBindingUnusable()
  first.onDiscarded()
  const replacement = await fixture.requester.createRecoveryRequest({
    requestID,
    purpose: 'rejoin',
  })
  expect(
    await fixture.requester.applyRecovery({
      requestID,
      sealed: await fixture.responder.sealGroupInfo(replacement),
    }),
  ).toEqual({ renewalRequired: true })
  expect(keys).toHaveLength(2)
  for (const key of keys) expect(key.every((byte) => byte === 0)).toBe(true)
})

test('delegation expiry uses the responder runtime clock', async () => {
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    hub: { genesisKey, initialControllerKey: null },
  })(1, 'responder-clock')
  const member = real.members[0]
  if (member == null) throw new Error('Missing member')
  const now = Math.floor(Date.now() / 1000) * 1000 + 301_000
  const responder = createGroupMLS({
    runtime: createRuntime({ now: () => now }),
    identity: real.committer.identity,
    access: simpleHandleAccess({ handle: () => real.committer.handle, adopt: () => {} }),
    entrySlot: real.committer.slot,
  })
  const requester = createGroupMLS({
    identity: member.identity,
    access: simpleHandleAccess({ handle: () => member.handle, adopt: () => {} }),
    entrySlot: member.slot,
  })
  const requestID = 'responder-clock'
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const candidate = await requester.applyRecovery({
    requestID,
    sealed: await responder.sealGroupInfo(request),
  })
  if (candidate == null || 'renewalRequired' in candidate) throw new Error('Missing candidate')
  expect(candidate.delegated?.notAfter).toBe(Math.floor(now / 1000) + 600)
  candidate.onDiscarded()
})

test('delegated recovery resolves original leaf heads from the reply ledger when the host has no chain', async () => {
  const fixture = await createRealBoundRecovery({
    hub: { genesisKey, initialControllerKey: null },
    recoveryDelegateKey: () => hubKeyPairFromSeed(new Uint8Array(32).fill(6)),
    makeAccess: async (member) => {
      member.handle = member.handle.clone({ resolveControllerChain: async () => null })
      return simpleHandleAccess({
        handle: () => member.handle,
        adopt: (next) => {
          member.handle = next
        },
      })
    },
  })
  const requestID = 'ledger-controller-head'
  const request = await fixture.requester.createRecoveryRequest({ requestID, purpose: 'rejoin' })
  const pending = await fixture.requester.applyRecovery({
    requestID,
    sealed: await fixture.responder.sealGroupInfo(request),
  })
  expect(pending).not.toBeNull()
  if (pending == null || 'renewalRequired' in pending) throw new Error('Missing recovery candidate')
  expect(pending.delegated).not.toBeNull()
  pending.onDiscarded()
})

test('a request discarded while its reply is being applied erases the delegation key', async () => {
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    hub: { genesisKey, initialControllerKey: null },
    yield: false,
  })(1, 'discard-during-reply')
  const member = real.members[0]
  if (member == null) throw new Error('Missing member')
  const key = hubKeyPairFromSeed(new Uint8Array(32).fill(17))
  const original = simpleHandleAccess({ handle: () => member.handle, adopt: () => {} })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let hold = false
  const access = {
    ...original,
    async read<TValue>(
      fn: (handle: import('@kumiai/mls').GroupHandle) => TValue | Promise<TValue>,
    ): Promise<TValue> {
      const result = await original.read(fn)
      if (hold) {
        hold = false
        entered.resolve()
        await release.promise
      }
      return result
    },
  }
  const requester = createGroupMLSWithKeySource({
    keySource: () => key,
    params: {
      access,
      identity: member.identity,
      entrySlot: member.slot,
    },
  })
  const responder = createGroupMLS({
    access: simpleHandleAccess({ handle: () => real.committer.handle, adopt: () => {} }),
    identity: real.committer.identity,
    entrySlot: real.committer.slot,
  })
  const requestID = 'discard-during-reply'
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const sealed = await responder.sealGroupInfo(request)
  hold = true
  const applying = requester.applyRecovery({ sealed, requestID })
  await entered.promise
  requester.discardRecoveryRequest(requestID)
  release.resolve()
  expect(await applying).toBeNull()
  expect(key.secretKey.every((byte) => byte === 0)).toBe(true)
})

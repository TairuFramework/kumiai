import * as tokenModule from '@kokuin/token'
import {
  type AuthenticationResult,
  defaultKeyPackageEqualityConfig,
  defaultKeyRetentionConfig,
  defaultLifetimeConfig,
  defaultPaddingConfig,
  getOwnLeafNode,
} from 'ts-mls'
import { afterEach, describe, expect, test, vi } from 'vitest'

import type {
  NativeContext as EngineContext,
  NativeState as EngineState,
} from '../src/engine/native-state.js'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { deviceDenyHolderFor } from '../src/group-context.js'
import { emitterOf, mutexFor, VERIFIED_LEDGER_TOKEN_CACHE_SIZE } from '../src/group-handle.js'
import { serializeGroupState } from '../src/group-state.js'
import * as ledgerModule from '../src/ledger.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
} from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  constructFromEngine,
  decodeEngine,
  reconstructGroup as deriveGroup,
  encodeEngine,
  engineCheckpoint,
  engineContext,
  engineKeyPackage,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'

vi.mock('@kokuin/token', { spy: true })

const utf8 = new TextEncoder()
afterEach(() => vi.restoreAllMocks())

async function fixture() {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error('Missing entry')
      return token
    })
  const onLedgerEntries = vi.fn()
  const commitPolicy = vi.fn(() => 'accept' as const)
  const { group: created } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID: 'clone',
      resolveLedgerEntries,
      onLedgerEntries,
      commitPolicy,
    }),
  )
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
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
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries,
      onLedgerEntries,
      commitPolicy,
    },
  })
  added.newGroup.confirmAdopted()
  return { sender: added.newGroup, receiver, alice, bob, tokens }
}

function objects(value: unknown, seen = new Set<object>()): Set<object> {
  if (value == null || typeof value !== 'object' || seen.has(value)) return seen
  seen.add(value)
  if (ArrayBuffer.isView(value)) objects(value.buffer, seen)
  else if (value instanceof Map) {
    for (const [key, item] of value) {
      objects(key, seen)
      objects(item, seen)
    }
  } else if (value instanceof Set) {
    for (const item of value) objects(item, seen)
  } else {
    for (const item of Object.values(value)) objects(item, seen)
  }
  return seen
}

describe('GroupHandle.clone', () => {
  test('matches a serialized restore and shares no mutable state objects or buffers', async () => {
    const { receiver } = await fixture()
    const checkpoint = decodeEngine(encodeEngine(engineCheckpoint(receiver)))
    if (checkpoint == null) throw new Error('Missing state')
    const restored = await restoreFromState({
      ...checkpoint,
      credential: receiver.credential,
      ledgerEntries: [...receiver.ledgerTokens],
    })
    const clone = receiver.clone()
    expect(clone.epoch).toBe(restored.epoch)
    expect(clone.listMembers()).toEqual(restored.listMembers())
    expect(clone.roster).toEqual(restored.roster)
    expect(clone.registry).toEqual(restored.registry)
    expect(clone.ledgerTokens).toEqual(restored.ledgerTokens)
    expect(clone.sendAdmission()).toEqual(receiver.sendAdmission())
    expect(encodeEngine(engineCheckpoint(clone))).toEqual(encodeEngine(engineCheckpoint(restored)))
    const originalObjects = objects({
      state: engineState(receiver),
      credential: receiver.credential,
      anchor: receiver.anchor,
      ledger: receiver.ledger,
      roster: receiver.roster,
      registry: receiver.registry,
    })
    for (const object of objects({
      state: engineState(clone),
      credential: clone.credential,
      anchor: clone.anchor,
      ledger: clone.ledger,
      roster: clone.roster,
      registry: clone.registry,
    }))
      expect(originalObjects.has(object) && !Object.isFrozen(object)).toBe(false)
  })

  test.each(['original', 'clone'])(
    'deep-copies populated proposals, history, keys and reservation when mutating the %s',
    async (side) => {
      const { sender, receiver } = await fixture()
      const proposal = await receiver.proposeSelfRemoval({ persist: () => {} })
      await sender.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(proposal.frame),
        message: proposal.frame,
      })
      await sender.reserveHandshakeGeneration(() => {})
      expect(sender.pendingProposals().length).toBeGreaterThan(0)
      expect(engineState(sender).historicalReceiverData.size).toBeGreaterThan(0)
      const clone = sender.clone()
      expect(engineState(clone)).toEqual(
        decodeEngine(encodeEngine(engineCheckpoint(sender)))?.state,
      )
      expect(engineCheckpoint(clone).reservation).toEqual(engineCheckpoint(sender).reservation)
      const originalObjects = objects(engineState(sender))
      for (const object of objects(engineState(clone)))
        expect(originalObjects.has(object)).toBe(false)
      const mutated = side === 'original' ? sender : clone
      const untouched = side === 'original' ? clone : sender
      const before = encodeEngine(engineCheckpoint(untouched))
      for (const object of objects(engineState(mutated))) {
        if (object instanceof Uint8Array) object.fill(0)
      }
      engineState(mutated).unappliedProposals = {}
      engineState(mutated).historicalReceiverData.clear()
      const reservation = engineCheckpoint(mutated).reservation
      if (reservation != null) {
        reservation.consumed = true
      }
      expect(encodeEngine(engineCheckpoint(untouched))).toEqual(before)
    },
  )

  test('isolates receive and send ratchets in both directions, including erased secrets', async () => {
    const { sender, receiver } = await fixture()
    const clone = receiver.clone()
    const before = encodeEngine(engineCheckpoint(receiver))
    const first = await sender.encrypt({ plaintext: utf8.encode('first') })
    await expect(clone.decrypt({ message: first })).resolves.toMatchObject({
      payload: utf8.encode('first'),
    })
    expect(encodeEngine(engineCheckpoint(receiver))).toEqual(before)
    await expect(receiver.decrypt({ message: first })).resolves.toMatchObject({
      payload: utf8.encode('first'),
    })
    const clonedBefore = encodeEngine(engineCheckpoint(clone))
    const second = await sender.encrypt({ plaintext: utf8.encode('second') })
    await receiver.decrypt({ message: second })
    expect(encodeEngine(engineCheckpoint(clone))).toEqual(clonedBefore)
    await expect(clone.decrypt({ message: second })).resolves.toMatchObject({
      payload: utf8.encode('second'),
    })
    const receiverBeforeSend = encodeEngine(engineCheckpoint(receiver))
    const sent = await clone.encrypt({ plaintext: utf8.encode('reply') })
    expect(encodeEngine(engineCheckpoint(receiver))).toEqual(receiverBeforeSend)
    await expect(sender.decrypt({ message: sent })).resolves.toMatchObject({
      payload: utf8.encode('reply'),
    })
    const cloneBeforeSend = encodeEngine(engineCheckpoint(clone))
    await receiver.encrypt({ plaintext: utf8.encode('independent reply') })
    expect(encodeEngine(engineCheckpoint(clone))).toEqual(cloneBeforeSend)
  })

  test.each(['original', 'clone'])(
    'isolates commits and ledger appends on the %s',
    async (side) => {
      const { sender, receiver, alice, bob, tokens } = await fixture()
      const clone = receiver.clone()
      const advanced = side === 'original' ? receiver : clone
      const untouched = side === 'original' ? clone : receiver
      const before = encodeEngine(engineCheckpoint(untouched))
      const ledger = untouched.ledgerTokens
      const role = await signLedgerEntry({
        identity: alice,
        entry: {
          type: 'kumiai.role',
          groupID: sender.groupID,
          subject: bob.id,
          value: 'admin',
        },
      })
      tokens.set(ledgerEntryDigest(role), role)
      const commit = await commitLedgerEntries({
        identity: identityForGroup(sender),
        group: sender,
        tokens: [role],
      })
      await advanced.processMessage({
        resolveCarriedTokens: async () => commit.carriedTokens,
        message: commit.commitMessage,
      })
      expect(advanced.epoch).toBe(untouched.epoch + 1n)
      expect(advanced.ledgerTokens).toHaveLength(ledger.length + 1)
      expect(untouched.ledgerTokens).toEqual(ledger)
      expect(encodeEngine(engineCheckpoint(untouched))).toEqual(before)
      await untouched.processMessage({
        resolveCarriedTokens: async () => commit.carriedTokens,
        message: commit.commitMessage,
      })
      const sealed = await commit.newGroup.encrypt({ plaintext: utf8.encode('after commit') })
      await expect(receiver.decrypt({ message: sealed })).resolves.toMatchObject({
        payload: utf8.encode('after commit'),
      })
      await expect(clone.decrypt({ message: sealed })).resolves.toMatchObject({
        payload: utf8.encode('after commit'),
      })
    },
  )

  test('isolates events, mutexes, deny holders and context configuration', async () => {
    const { receiver } = await fixture()
    engineContext(receiver).clientConfig = {
      keyRetentionConfig: { ...defaultKeyRetentionConfig },
      keyPackageEqualityConfig: { ...defaultKeyPackageEqualityConfig },
      lifetimeConfig: { ...defaultLifetimeConfig },
      paddingConfig: { ...defaultPaddingConfig },
    }
    engineContext(receiver).externalPsks = { example: new Uint8Array([1, 2]) }
    const holder = deviceDenyHolderFor(engineContext(receiver) as EngineContext)
    const provider = holder?.provider
    const clone = receiver.clone()
    expect(deviceDenyHolderFor(engineContext(clone) as EngineContext)).not.toBe(holder)
    expect(holder?.provider).toBe(provider)
    const originalDeny = new Set(['did:example:original'])
    const clonedDeny = new Set(['did:example:clone'])
    vi.spyOn(receiver, 'currentDenySet').mockReturnValue(originalDeny)
    vi.spyOn(clone, 'currentDenySet').mockReturnValue(clonedDeny)
    expect(holder?.provider()).toBe(originalDeny)
    expect(deviceDenyHolderFor(engineContext(clone) as EngineContext)?.provider()).toBe(clonedDeny)
    const cloneContext = engineContext(clone)
    if (cloneContext.clientConfig == null) throw new Error('Missing config')
    const bundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: await randomIdentity() }),
    )
    const equality = cloneContext.clientConfig.keyPackageEqualityConfig
    expect(
      equality.compareKeyPackages(
        engineKeyPackage(bundle.publicPackage),
        engineKeyPackage(bundle.publicPackage),
      ),
    ).toBe(true)
    expect(
      equality.compareKeyPackageToLeafNode(
        engineKeyPackage(bundle.publicPackage),
        engineKeyPackage(bundle.publicPackage).leafNode,
      ),
    ).toBe(true)
    equality.compareKeyPackages = () => false
    expect(
      engineContext(receiver).clientConfig?.keyPackageEqualityConfig.compareKeyPackages(
        engineKeyPackage(bundle.publicPackage),
        engineKeyPackage(bundle.publicPackage),
      ),
    ).toBe(true)
    cloneContext.clientConfig.keyRetentionConfig.retainKeysForEpochs = 99
    expect(engineContext(receiver).clientConfig?.keyRetentionConfig.retainKeysForEpochs).toBe(4)
    engineContext(clone).externalPsks?.example?.fill(0)
    expect(engineContext(receiver).externalPsks?.example).toEqual(new Uint8Array([1, 2]))
    expect(mutexFor(clone)).not.toBe(mutexFor(receiver))
    const originalEvent = vi.fn()
    const clonedEvent = vi.fn()
    receiver.events.on('controllerBeaconChanged', originalEvent)
    clone.events.on('controllerBeaconChanged', clonedEvent)
    const event = { controller: receiver.credential.id, logLength: 1, headDigest: 'head' }
    emitterOf(clone).fire('controllerBeaconChanged', event)
    expect(clonedEvent).toHaveBeenCalledOnce()
    expect(originalEvent).not.toHaveBeenCalled()
    emitterOf(receiver).fire('controllerBeaconChanged', event)
    expect(originalEvent).toHaveBeenCalledOnce()
    expect(clonedEvent).toHaveBeenCalledOnce()
  })

  test('preserves externally supplied authentication behaviour in a fresh service wrapper', async () => {
    const { receiver } = await fixture()
    const authService = {
      batchSize: 2,
      validateCredentialBatch: vi.fn(
        async (): Promise<AuthenticationResult> => ({ kind: 'error', error: 'rejected' }),
      ),
    }
    const external = await constructFromEngine({
      state: structuredClone(engineState(receiver)),
      credential: structuredClone(receiver.credential),
      context: { ...engineContext(receiver), authService },
      ledger: receiver.ledger,
    })
    const clone = external.clone()
    expect(engineContext(clone)).not.toBe(engineContext(external))
    expect(engineContext(clone).authService).not.toBe(authService)
    const leaf = getOwnLeafNode(engineState(clone))
    await expect(
      engineContext(clone).authService.validateCredentialBatch([
        [{ credential: leaf.credential, signaturePublicKey: leaf.signaturePublicKey }],
      ]),
    ).resolves.toEqual({ kind: 'error', error: 'rejected' })
    expect(authService.validateCredentialBatch).toHaveBeenCalledOnce()
    await expect(
      engineContext(clone.clone()).authService.validateCredentialBatch([
        [{ credential: leaf.credential, signaturePublicKey: leaf.signaturePublicKey }],
      ]),
    ).resolves.toEqual({ kind: 'error', error: 'rejected' })
    engineContext(clone).authService.validateCredentialBatch = async () => ({ kind: 'ok' })
    await expect(
      engineContext(external).authService.validateCredentialBatch([
        [{ credential: leaf.credential, signaturePublicKey: leaf.signaturePublicKey }],
      ]),
    ).resolves.toEqual({ kind: 'error', error: 'rejected' })
  })

  test('inherits callbacks, supports overrides, and starts non-speculative', async () => {
    const { receiver } = await fixture()
    const staged = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: receiver,
      state: structuredClone(engineState(receiver)) as EngineState,
    })
    const beacon = {
      issuer: receiver.credential.id,
      entry: {
        type: 'kumiai.device',
        groupID: receiver.groupID,
        subject: receiver.credential.id,
        value: { op: 'beacon', logLength: 1, headDigest: 'head' },
      },
    }
    staged.emitControlEvents([beacon])
    const clone = staged.clone()
    expect(clone.commitPolicy).toBe(receiver.commitPolicy)
    expect(clone.resolveLedgerEntries).toBe(receiver.resolveLedgerEntries)
    expect(clone.onLedgerEntries).toBe(receiver.onLedgerEntries)
    const resolveLedgerEntries = vi.fn(async () => [])
    const onLedgerEntries = vi.fn()
    const overridden = receiver.clone({ resolveLedgerEntries, onLedgerEntries })
    expect(overridden.resolveLedgerEntries).toBe(resolveLedgerEntries)
    expect(overridden.onLedgerEntries).toBe(onLedgerEntries)
    const event = vi.fn()
    clone.events.on('controllerBeaconChanged', event)
    clone.confirmAdopted()
    expect(event).not.toHaveBeenCalled()
    const sourceEvent = vi.fn()
    staged.events.on('controllerBeaconChanged', sourceEvent)
    staged.confirmAdopted()
    expect(sourceEvent).toHaveBeenCalledOnce()
    expect(event).not.toHaveBeenCalled()
    clone.emitControlEvents([beacon])
    expect(event).toHaveBeenCalledOnce()
    clone.confirmAdopted()
    expect(event).toHaveBeenCalledOnce()
  })

  test('does no token decode, verification, digest or time-claim work', async () => {
    const { receiver } = await fixture()
    const decode = vi.mocked(tokenModule.decodeSignedToken).mockClear()
    const time = vi.mocked(tokenModule.assertTimeClaimsValid).mockClear()
    const verify = vi.spyOn(ledgerModule, 'verifyLedgerEntry')
    const digest = vi.spyOn(ledgerModule, 'ledgerEntryDigest')
    const clone = await receiver.clone()
    expect(clone.ledgerTokens).toEqual(receiver.ledgerTokens)
    expect(decode).not.toHaveBeenCalled()
    expect(time).not.toHaveBeenCalled()
    expect(verify).not.toHaveBeenCalled()
    expect(digest).not.toHaveBeenCalled()
  })

  test('retains verification provenance independently of exposed claims', async () => {
    const { receiver, alice } = await fixture()
    const { group: filler } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'clone-cache-eviction',
      }),
    )
    const verify = vi.spyOn(ledgerModule, 'verifyLedgerEntry').mockResolvedValue({
      issuer: alice.id,
      entry: { type: 'app.record', groupID: 'cache-eviction-only', subject: alice.id, value: 0 },
    })
    const fillers = Array.from(
      { length: VERIFIED_LEDGER_TOKEN_CACHE_SIZE + 1 },
      (_, index) => `filler-${index}`,
    )
    await filler.applyLedgerEntries(fillers, { yield: false })
    expect(verify).toHaveBeenCalledTimes(fillers.length)
    expect(filler.ledger).toHaveLength(0)
    verify.mockRestore()
    const clone = receiver.clone()
    const held = clone.ledger[0]
    if (held == null) throw new Error('Missing entry')
    const originalSubject = held.verified.entry.subject
    expect(() => {
      held.verified.entry.subject = 'did:example:tampered'
    }).toThrow(TypeError)
    expect(receiver.ledger[0]?.verified.entry.subject).toBe(originalSubject)
    const tokens = clone.ledgerTokens
    const reverify = vi.spyOn(ledgerModule, 'verifyLedgerEntry')
    await clone.applyLedgerEntries(tokens)
    expect(clone.ledger.at(-1)?.verified.entry.subject).toBe(originalSubject)
    expect(reverify).not.toHaveBeenCalled()
  })
})

test.each(['source', 'clone'])(
  'a clone shares no state with its source when advancing the %s',
  async (side) => {
    const { sender, alice } = await fixture()
    await sender.reserveHandshakeGeneration(() => {})
    const clone = sender.clone()
    expect(engineCheckpoint(clone).reservation).toEqual(engineCheckpoint(sender).reservation)
    const changed = side === 'source' ? sender : clone
    const held = side === 'source' ? clone : sender
    const bytes = serializeGroupState(held).mlsState
    const generation = held.senderGeneration()
    const epoch = held.epoch
    await changed.encrypt({ plaintext: utf8.encode('isolated') })
    expect(held.senderGeneration()).toBe(generation)
    expect(serializeGroupState(held).mlsState).toEqual(bytes)
    const token = await signLedgerEntry({
      identity: alice,
      entry: { type: 'app.record', groupID: changed.groupID, subject: alice.id, value: 'clone' },
    })
    const commit = await commitLedgerEntries({
      identity: identityForGroup(changed),
      group: changed,
      tokens: [token],
    })
    expect(commit.newGroup.epoch).toBeGreaterThan(epoch)
    expect(held.epoch).toBe(epoch)
    expect(serializeGroupState(held).mlsState).toEqual(bytes)
  },
)

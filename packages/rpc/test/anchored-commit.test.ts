import {
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { HUB_ERROR_CODES, hubErrorFromCode } from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import { isHeadMismatch } from '../src/commit.js'
import { createAnchoredCommitHarness as fixture } from './fixtures/adoption-write-ahead.js'
import { deferred } from './fixtures/single-connection-host.js'

test('normal rotations use explicit parent CAS and duty write ahead', async () => {
  const h = fixture()
  const live = await h.hub.fetchTopic({
    subscriberDID: h.hub.chain?.audience ?? '',
    topicID: h.identity.commitTopicID,
    liveHead: true,
  })
  expect(new Set([h.cachedInfo.head, live.head, h.parentInfo.head]).size).toBe(3)
  const transcript = await h.lane.prepare({
    pending: h.pending,
    publishID: 'publish',
    builtEpoch: 0,
  })
  h.order.push('prepare.return')
  expect(h.cachedInfo.head).not.toBe(h.parentInfo.head)
  expect(h.hub.chain?.info).toHaveBeenCalledExactlyOnceWith({
    chainID: h.identity.chainID,
    nodes: [h.parentInfo.nodeID],
  })
  expect(h.pending.signRotation).toHaveBeenCalledExactlyOnceWith({
    chainID: deriveChainID(h.identity.anchor.genesisKey),
    committerDID: h.hub.chain?.audience,
    commitTopic: h.identity.commitTopicID,
    expectedHead: h.parentInfo.head,
    publishID: 'publish',
  })
  expect(transcript.expectedHead).toBe(h.parentInfo.head)
  expect(h.order).toEqual([
    'checkInLane',
    'installedStatus',
    'parentInfo',
    'signRotation',
    'obligation.put',
    'prepare.return',
  ])
  expect((await h.obligations.list())[0]).toMatchObject({
    publishID: 'publish',
    parentNodeID: h.parentInfo.nodeID,
    childNodeID: toB64U(h.child),
    signerKey: { alg: 'Ed25519', bytes: h.controller.publicKey },
    signerIndex: 0,
  })
  expect(transcript.transition?.rotation).toBeInstanceOf(Uint8Array)
  if (transcript.transition == null) throw new Error('Missing signed transition')
  expect(
    verifyHubStatement({
      signed: decodeSignedHubStatement(transcript.transition.rotation),
      publicKey: h.parentKey.publicKey,
      kind: 'rotation',
    }).expectedHead,
  ).toBe(h.parentInfo.head)
  expect(await h.journal.get()).toBeNull()
})

test('an epoch advanced by the in-lane adoption check rebases instead of signing a stale rotation', async () => {
  const h = fixture()
  h.checkInLane.mockImplementationOnce(async () => {
    h.order.push('checkInLane')
    h.installChild()
    return { state: 'ready' as const, pending: 0 }
  })
  const error = await h.lane
    .prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
    .catch((e) => e)
  expect(isHeadMismatch(error)).toBe(true)
  expect(h.pending.signRotation).not.toHaveBeenCalled()
  expect(await h.obligations.list()).toEqual([])
  expect(await h.journal.get()).toBeNull()
})

test('a commit built before the installed epoch advanced rebases instead of signing', async () => {
  const h = fixture()
  h.installChild()
  const error = await h.lane
    .prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
    .catch((e) => e)
  expect(isHeadMismatch(error)).toBe(true)
  expect(h.pending.signRotation).not.toHaveBeenCalled()
  expect(await h.obligations.list()).toEqual([])
})

test.each(['signer', 'witness'] as const)(
  'missing anchored %s metadata is a port error',
  async (missing) => {
    const h = fixture()
    if (missing === 'signer') h.pending.signRotation = undefined
    else h.pending.hubWitness = null
    await expect(
      h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 }),
    ).rejects.toThrow()
    expect(await h.obligations.list()).toEqual([])
  },
)

test('held duty prevents prepare from returning journal fields', async () => {
  const h = fixture()
  const held = deferred<void>()
  const entered = deferred<void>()
  h.obligations.put.mockImplementation(async (record) => {
    entered.resolve()
    await held.promise
    await h.storage.port.put(record)
  })
  let returned = false
  const work = h.lane
    .prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
    .then(() => {
      returned = true
    })
  await entered.promise
  expect(returned).toBe(false)
  held.resolve()
  await work
})

test.each(['sign', 'put', 'landed put', 'prove', 'save'] as const)(
  'commit helper faults retain duty and exact transition evidence',
  async (fault) => {
    const h = fixture()
    if (fault === 'sign')
      h.pending.signRotation = async () => {
        throw new Error('fault')
      }
    if (fault === 'put' || fault === 'landed put')
      h.obligations.put.mockImplementation(async (record) => {
        if (fault === 'landed put') await h.storage.port.put(record)
        throw new Error('fault')
      })
    if (fault === 'sign' || fault === 'put' || fault === 'landed put') {
      await expect(
        h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 }),
      ).rejects.toThrow('fault')
      expect(await h.obligations.list()).toHaveLength(fault === 'landed put' ? 1 : 0)
      expect(await h.journal.get()).toBeNull()
      return
    }
    const fields = await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
    await h.journal.put({ ...h.entry, ...fields })
    const journalBefore = await h.journal.get()
    const dutyBefore = await h.obligations.list()
    h.installChild()
    if (fault === 'prove') h.prove.mockRejectedValue(new Error(fault))
    else h.slotStore.save.mockRejectedValue(new Error(fault))
    await expect(h.lane.adopted()).rejects.toThrow(fault)
    expect(await h.journal.get()).toEqual(journalBefore)
    expect(await h.obligations.list()).toEqual(dutyBefore)
    expect(h.prepareAfterAdvance).not.toHaveBeenCalled()
  },
)

test('adopted helper proves saves classifies and prepares installed state', async () => {
  const h = fixture()
  h.installChild()
  await h.lane.adopted()
  expect((await h.slotStore.load()).proved).toEqual({
    audience: h.hub.chain?.audience,
    chainID: h.identity.chainID,
    nodeID: toB64U(h.child),
    epoch: 1,
  })
  expect(h.installedStatus).toHaveBeenCalledExactlyOnceWith()
  await expect(h.installedStatus.mock.results[0]?.value).resolves.toEqual(h.childInfo)
  expect(h.childInfo.nodeID).toBe(toB64U(h.child))
  expect(h.order).toEqual(['prove', 'slot.save', 'installedStatus', 'prepare'])
})

test('removed members derive and prove no unavailable child key', async () => {
  const h = fixture()
  h.mls.rosterEntries = async () => []
  await h.lane.adopted()
  expect(h.prove).not.toHaveBeenCalled()
  expect(h.slotStore.save).not.toHaveBeenCalled()
  expect(h.crypto.hubEpochKey).not.toHaveBeenCalled()
  expect(h.prepareAfterAdvance).not.toHaveBeenCalled()
})

test.each([true, false])(
  'definite head mismatch clears journal before signer and duty',
  async (live) => {
    const h = fixture()
    const clearOrder: Array<string> = []
    h.journal.clear = async () => {
      clearOrder.push('journal')
    }
    h.pending.onDiscarded = () => {
      clearOrder.push('discard')
    }
    h.checkInLane.mockImplementation(async () => {
      clearOrder.push('duty')
      return { state: 'ready', pending: 0 }
    })
    await h.lane.rejectHead({ entry: h.entry, ...(live ? { pending: h.pending } : {}) })
    expect(clearOrder).toEqual(live ? ['journal', 'discard', 'duty'] : ['journal', 'duty'])
  },
)

test('crash between rejection clears retains safe duty and lost intent', async () => {
  const h = fixture()
  await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
  await h.journal.put(h.entry)
  h.pending.onDiscarded = () => {
    throw new Error('crash')
  }
  await expect(h.lane.rejectHead({ entry: h.entry, pending: h.pending })).rejects.toThrow('crash')
  expect(await h.journal.get()).toBeNull()
  expect(await h.obligations.list()).toHaveLength(1)
})

test.each([
  [HUB_ERROR_CODES.rateLimited, 'same'],
  [HUB_ERROR_CODES.staleEpoch, 'refresh'],
  [HUB_ERROR_CODES.controllerStale, 'refresh'],
  [HUB_ERROR_CODES.nodeUnknown, 'refresh'],
  [HUB_ERROR_CODES.topicNotBound, 'refresh'],
  [HUB_ERROR_CODES.invalidStatement, 'blocked'],
  [HUB_ERROR_CODES.epochKeyMismatch, 'blocked'],
  [HUB_ERROR_CODES.superseded, 'lost'],
  [HUB_ERROR_CODES.headMismatch, 'lost'],
] as const)(
  'replay refusal kinds preserve ambiguous and security evidence',
  async (code, expectedDecision) => {
    const h = fixture()
    await h.journal.put(h.entry)
    const originalJournal = await h.journal.get()
    const decision = await h.lane.replayRefusal({
      entry: h.entry,
      error: hubErrorFromCode({ code, message: code }),
    })
    expect(decision).toBe(expectedDecision)
    if (expectedDecision !== 'lost') {
      const ambiguousJournal = await h.journal.get()
      expect(ambiguousJournal).toEqual(originalJournal)
    } else {
      expect(await h.journal.get()).toBeNull()
      expect(h.checkInLane).toHaveBeenCalledWith({ trigger: 'hostRequest' })
    }
  },
)

test.each([
  'chainID',
  'parent',
  'child',
  'childKey',
  'epoch',
  'committerDID',
  'commitTopic',
  'expectedHead',
  'publishID',
  'handover',
] as const)('rejects inconsistent signed rotation %s', async (field) => {
  const h = fixture()
  const original = h.pending.signRotation
  if (original == null) throw new Error('missing fixture signer')
  h.pending.signRotation = async (transcript) => {
    const signed = await original(transcript)
    if (field === 'child') return { ...signed, child: signed.parent }
    if (field === 'childKey') return { ...signed, childKey: h.controller.publicKey }
    const statement = {
      ...transcript,
      kind: 'rotation' as const,
      parent: signed.parent,
      epoch: signed.epoch,
      childKey: signed.childKey,
      handover: null,
    }
    const changed = {
      ...statement,
      [field]: ['committerDID', 'commitTopic', 'expectedHead', 'publishID'].includes(field)
        ? 'different'
        : field === 'epoch'
          ? 7
          : new Uint8Array(32).fill(7),
    }
    return {
      ...signed,
      signed: signHubStatement({ secretKey: h.parentKey.secretKey, statement: changed }),
    }
  }
  await expect(
    h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 }),
  ).rejects.toThrow()
  expect(await h.obligations.list()).toEqual([])
})

test('preserves exact signed handover and successor duty evidence', async () => {
  const h = fixture()
  const successor = hubKeyPairFromSeed(new Uint8Array(32).fill(10))
  const handover = signHubStatement({
    secretKey: h.controller.secretKey,
    statement: {
      kind: 'controllerHandover',
      chainID: deriveChainID(h.identity.anchor.genesisKey),
      epoch: 0,
      index: 1,
      controllerKey: successor.publicKey,
    },
  })
  const pending: typeof h.pending = {
    ...h.pending,
    signRotation: async (transcript) => {
      const parent = h.parentKey.publicKey
      const chainID = transcript.chainID
      const childKey = hubKeyPairFromSeed(new Uint8Array(32).fill(4)).publicKey
      const parentNode = deriveNodeID({ chainID, publicKey: parent })
      return {
        parent: parentNode,
        child: h.child,
        childKey,
        epoch: 1,
        handover,
        signed: signHubStatement({
          secretKey: h.parentKey.secretKey,
          statement: {
            ...transcript,
            kind: 'rotation',
            parent: parentNode,
            epoch: 1,
            childKey,
            handover: digestSignedHubStatement(handover),
          },
        }),
      }
    },
  }
  const fields = await h.lane.prepare({ pending, publishID: 'publish', builtEpoch: 0 })
  expect(fields.transition?.handover).toEqual(encodeSignedHubStatement(handover))
  expect((await h.obligations.list())[0]?.handover).toEqual({
    index: 1,
    successorKey: { alg: 'Ed25519', bytes: successor.publicKey },
  })
})

test('controllerless anchors still write required duties', async () => {
  const h = fixture()
  h.mls.hubController = async () => null
  h.info.controllerKey = null
  await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
  expect((await h.obligations.list())[0]).toMatchObject({
    signerKey: null,
    signerIndex: 0,
    handover: null,
  })
})

test('rotations without a duty retain signed transition fields', async () => {
  const h = fixture()
  h.pending.hubWitness = { needsController: false }
  const fields = await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
  expect(fields.transition?.rotation).toBeInstanceOf(Uint8Array)
  expect(await h.obligations.list()).toEqual([])
})

test.each(['superseded', 'dead', null] as const)(
  'new publication requires live installed status: %s',
  async (state) => {
    const h = fixture()
    h.cachedInfo.state = state
    await expect(
      h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 }),
    ).rejects.toThrow()
    expect(h.pending.signRotation).not.toHaveBeenCalled()
  },
)

test('replay inspection bypasses ordinary publication readiness', async () => {
  const h = fixture()
  h.checkInLane.mockRejectedValue(new Error('blocked'))
  h.installedStatus.mockRejectedValue(new Error('dead'))
  await h.journal.put(h.entry)
  expect(await h.lane.replayRefusal({ entry: h.entry, error: new Error('lost reply') })).toBe(
    'same',
  )
  expect(h.checkInLane).not.toHaveBeenCalled()
  expect(h.installedStatus).not.toHaveBeenCalled()
  expect(await h.journal.get()).toEqual(h.entry)
})

test('parent duty uses local controller evidence while the hub lags in matching history', async () => {
  const h = fixture()
  const current = hubKeyPairFromSeed(new Uint8Array(32).fill(11)).publicKey
  h.mls.hubController = async () => ({
    key: current,
    index: 1,
    history: [h.controller.publicKey, current],
  })
  await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
  expect((await h.obligations.list())[0]).toMatchObject({
    signerKey: { alg: 'Ed25519', bytes: current },
    signerIndex: 1,
  })
})

test.each(['installedStatus', 'prepare'] as const)(
  'adopted %s failure retains journal and duty',
  async (fault) => {
    const h = fixture()
    const fields = await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
    await h.journal.put({ ...h.entry, ...fields })
    const journalBefore = await h.journal.get()
    const dutyBefore = await h.obligations.list()
    h.installChild()
    if (fault === 'installedStatus') h.installedStatus.mockRejectedValue(new Error(fault))
    else h.prepareAfterAdvance.mockRejectedValue(new Error(fault))
    await expect(h.lane.adopted()).rejects.toThrow(fault)
    expect(await h.journal.get()).toEqual(journalBefore)
    expect(await h.obligations.list()).toEqual(dutyBefore)
  },
)

test('repeated preparation preserves one duty and rejects conflicting signer evidence', async () => {
  const h = fixture()
  await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
  const original = await h.obligations.list()
  await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
  expect(await h.obligations.list()).toEqual(original)
  expect(original).toHaveLength(1)
  const current = hubKeyPairFromSeed(new Uint8Array(32).fill(11)).publicKey
  h.mls.hubController = async () => ({
    key: current,
    index: 1,
    history: [h.controller.publicKey, current],
  })
  await expect(
    h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 }),
  ).rejects.toThrow('conflict')
  expect(await h.obligations.list()).toEqual(original)
})

test('clearing a prepared duty preserves other publication evidence', async () => {
  const h = fixture()
  await h.lane.prepare({ pending: h.pending, publishID: 'publish', builtEpoch: 0 })
  await h.lane.prepare({ pending: h.pending, publishID: 'other', builtEpoch: 0 })
  const other = (await h.obligations.list()).find((record) => record.publishID === 'other')
  expect(other).toBeDefined()
  await h.obligations.clear('publish')
  expect(await h.obligations.list()).toEqual([other])
})

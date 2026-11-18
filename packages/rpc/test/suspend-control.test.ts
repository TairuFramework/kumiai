import { setImmediate as nextTurn } from 'node:timers/promises'
import { encodeEventFrame, encodeFrame } from '@kumiai/broadcast'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { afterEach, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { CheckpointRecord, CheckpointService } from '../src/checkpoint-types.js'
import type { OperationRequest } from '../src/control/types.js'
import { asLogPosition } from '../src/cursor.js'
import { GroupQuiescedError } from '../src/errors.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { createHostBoundary, peerHostFields, wrapPeerHost } from '../src/host-boundary.js'
import { encodeLedgerRequest, encodeRecoveryRequest } from '../src/recovery.js'
import type { CapturedRejoinRecord } from '../src/recovery-types.js'
import { checkpointTopic, commitTopic, protocolTopic, rendezvousTopic } from '../src/topic.js'
import { encodeSignedRecoveryConfirmation, publishCommit } from './fixtures/commits.js'
import { createDurableTestCrypto, createFakeCrypto } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import {
  buildLegacyRejoinRecord,
  makeMLSPeer,
  seedBuiltOperation,
  type TestPeer,
} from './fixtures/peer.js'

const secret = new Uint8Array(32).fill(0x63)
const peers: Array<TestPeer> = []
const request = (): OperationRequest => ({
  id: crypto.randomUUID(),
  kind: 'rotation' as const,
  body: new TextEncoder().encode(JSON.stringify({ tokens: [] })),
  revokes: false,
})
function member(hub: FakeHub, options: Parameters<typeof makeMLSPeer>[3] = {}) {
  const value = makeMLSPeer(hub, 'alice', secret, { members: ['alice', 'bob'], ...options })
  peers.push(value)
  return value
}
afterEach(async () => {
  await Promise.all(peers.map(({ peer }) => peer.dispose()))
  await Promise.all(peers.splice(0).map(({ peer }) => peer.drained()))
  vi.restoreAllMocks()
})

async function seed(options: Parameters<typeof makeMLSPeer>[3] = {}) {
  const hub = new FakeHub()
  const original = member(hub, options)
  await original.peer.replay()
  await original.peer.dispose()
  await original.peer.drained()
  return { hub, original }
}

test('new control enqueue is refused before writing an intent', async () => {
  const hub = new FakeHub()
  const s = member(hub, { suspendControl: true })
  await s.peer.outcomes()
  const apply = vi.spyOn(s.control, 'apply')
  const result = await s.peer.enqueue(request()).then(
    () => 'accepted',
    (error: unknown) => error,
  )
  expect((await s.control.load()).operations).toHaveLength(0)
  expect(apply).toHaveBeenCalledTimes(0)
  expect(result).toMatchObject({ name: 'GroupQuiescedError' })
})

test('suspended source refuses dropping a saved frame without changing pending rows or cursor', async () => {
  const topicID = 'suspended-source-topic'
  const position = '000000000002'
  const crypto = createDurableTestCrypto({ localDID: 'alice', epoch: 1 })
  const aad = encodeAppAAD({ topicID, intent: 'log' })
  const bytes = await createFakeCrypto({ localDID: 'bob', epoch: 1 }).wrap({
    bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'keep saved plaintext' } }),
    aad,
  })
  await crypto.unwrap({
    bytes,
    expectedAAD: aad,
    frame: {
      groupID: 'memory-group',
      incarnation: 1,
      id: 'saved-suspended-frame',
      topicID,
      protocol: 'chat',
      segment: 1,
      position,
    },
  })
  const s = member(new FakeHub(), { crypto, suspendControl: true })
  await s.appCursorStore.save({ topicID, position: '000000000001' })
  await s.peer.outcomes()
  const before = structuredClone(await s.crypto.pending?.list())
  expect(before).toHaveLength(1)
  const cursor = await s.appCursorStore.load(topicID)
  expect(cursor).toBe('000000000001')
  const result = await s.peer.dropAppFrame({ topicID, position }).then(
    () => 'dropped',
    (error: unknown) => error,
  )
  expect(result).toBeInstanceOf(GroupQuiescedError)
  expect(result).toMatchObject({ message: 'Source control is suspended' })
  expect(await s.crypto.pending?.list()).toEqual(before)
  expect(await s.appCursorStore.load(topicID)).toBe(cursor)
})

test.each(['intent', 'built', 'accepted'] as const)(
  'saved %s cannot build or adopt control',
  async (stage) => {
    const { hub, original } = await seed()
    const op = request()
    if (stage === 'intent')
      await original.control.apply(
        {
          putOperations: [
            {
              ...op,
              seq: 1,
              enqueuedAt: Date.now(),
              stage: 'intent',
              deadline: Date.now() + 60000,
            },
          ],
        },
        crypto.randomUUID(),
      )
    else {
      const built = await seedBuiltOperation(
        original,
        op,
        stage === 'accepted' ? '000000000001' : undefined,
      )
      if (stage === 'accepted')
        await hub.publish({
          senderDID: 'alice',
          topicID: commitTopic(secret),
          payload: built.slot.payload,
          retain: 'log',
        })
    }
    const publications = hub.published.filter((row) => row.topicID === commitTopic(secret)).length
    const before = await original.control.load()
    const build = vi.fn(original.buildOperation)
    const adopt = vi.fn(original.mls.adoptOperation.bind(original.mls))
    const s = member(hub, { restartOf: original, suspendControl: true, build, adopt })
    await s.peer.replay()
    expect(build).toHaveBeenCalledTimes(0)
    expect(adopt).toHaveBeenCalledTimes(0)
    expect(s.mls.epoch()).toBe(original.mls.epoch())
    expect((await s.control.load()).commitOnce).toEqual(before.commitOnce)
    expect(hub.published.filter((row) => row.topicID === commitTopic(secret))).toHaveLength(
      publications,
    )
  },
)

test('Welcome delivery stays suspended with the saved obligation intact', async () => {
  const { hub, original } = await seed()
  const owed = { opID: crypto.randomUUID(), welcome: new Uint8Array([1]), recipients: ['bob'] }
  await original.control.apply({ putWelcomes: [owed] }, crypto.randomUUID())
  const deliverWelcome = vi.fn(async () => {})
  const s = member(hub, { restartOf: original, suspendControl: true, deliverWelcome })
  await s.peer.replay()
  expect(deliverWelcome).toHaveBeenCalledTimes(0)
  expect((await s.control.load()).welcomes).toEqual([owed])
})

test('recovery requests stay suspended', async () => {
  const s = member(new FakeHub(), { suspendControl: true })
  await s.peer.outcomes()
  const createRequest = vi.spyOn(s.mls, 'createRecoveryRequest')
  const result = await s.peer.recover().then(
    () => 'recovered',
    (error: unknown) => error,
  )
  expect(createRequest).toHaveBeenCalledTimes(0)
  expect(result).toMatchObject({ name: 'GroupQuiescedError' })
})

test('recovery replies stay suspended', async () => {
  const s = member(new FakeHub(), { suspendControl: true })
  await s.peer.outcomes()
  const sealReply = vi.spyOn(s.mls, 'sealGroupInfo')
  await s.controlWalk
    .replyWithCapturedGroupInfo({ requestID: 'suspended-request', request: new Uint8Array([1]) })
    .catch(() => false)
  expect(sealReply).toHaveBeenCalledTimes(0)
})

test('automatic rotation cannot enqueue a new intent', async () => {
  let enqueue: ((value: ReturnType<typeof request>) => Promise<void>) | undefined
  const producer = {
    bind: vi.fn((port) => {
      enqueue = port.enqueue
    }),
    onOutcome: vi.fn(async () => {}),
  }
  const s = member(new FakeHub(), { suspendControl: true, internalOperations: producer })
  await s.peer.outcomes()
  if (enqueue === undefined) throw new Error('Missing producer binding')
  const result = await enqueue({ ...request(), id: 'kumiai/internal/suspended-rotation' }).then(
    () => 'accepted',
    (error: unknown) => error,
  )
  expect((await s.control.load()).operations).toHaveLength(0)
  expect(result).toMatchObject({ name: 'GroupQuiescedError' })
})

test.each(['chat/posted', 'chat/changed'] as const)(
  'new app publication stays suspended: %s',
  async (prc) => {
    const hub = new FakeHub()
    const s = member(hub, { suspendControl: true })
    await s.peer.outcomes()
    const put = vi.spyOn(s.appOutbox, 'put')
    const prepare = vi.spyOn(s.appPublication, 'prepare')
    const published = hub.published.length
    const result = await s.peer
      .protocol('chat')
      .dispatch(prc, { data: { text: 'forbidden' } })
      .then(
        () => 'accepted',
        (error: unknown) => error,
      )
    expect(put).toHaveBeenCalledTimes(0)
    expect(prepare).toHaveBeenCalledTimes(0)
    expect(hub.published).toHaveLength(published)
    expect(result).toMatchObject({ name: 'GroupQuiescedError' })
  },
)

test('confirmed record untouched while source anchors and app subscriptions are restored', async () => {
  const { original } = await seed({ handlers: { 'chat/posted': () => {} } })
  const hub = new FakeHub()
  const { source, conflictEpoch: _conflict, ...common } = await buildLegacyRejoinRecord(original)
  const record: CapturedRejoinRecord = {
    ...common,
    format: 2,
    stage: 'confirmed',
    position: asLogPosition('000000000001'),
    source: {
      key: source.key,
      identity: { ...source.key, epoch: source.epoch, authenticator: source.authenticator },
      stateVersion: 1,
      lifetimeRevision: 1,
      trust: { retained: new Uint8Array([1]) },
      trustDigest: 'd'.repeat(43),
    },
    target: {
      targetID: 'recovery-hub',
      topicID: commitTopic(secret),
      groupInfoEpoch: source.epoch,
      groupInfoAuthenticator: source.authenticator.slice(),
      captureHead: null,
    },
    captureHead: null,
    searchFrom: null,
    trigger: 'automatic',
    authorisationID: null,
    switchMutationID: crypto.randomUUID(),
    destinationKey: null,
  }
  const topicID = (await original.appPublication.snapshot('chat'))?.topicID
  if (topicID === undefined) throw new Error('Missing saved source topic')
  const aad = encodeAppAAD({ topicID, intent: 'log' })
  const ciphertext = await createFakeCrypto({ localDID: 'bob', epoch: original.mls.epoch() }).wrap({
    bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'saved plaintext' } }),
    aad,
  })
  await original.crypto.unwrap({
    bytes: ciphertext,
    expectedAAD: aad,
    frame: {
      ...original.control.key,
      id: 'saved-source-record',
      topicID,
      protocol: 'chat',
      segment: original.peer.anchorEpoch(),
      position: '000000000001',
    },
  })
  expect(await original.crypto.pending?.list()).toHaveLength(1)
  await original.control.apply({ putRejoin: record }, crypto.randomUUID())
  const anchor = await original.anchorStore.load()
  const exportSecret = vi.spyOn(original.crypto, 'exportSecret')
  const recovered = vi.fn()
  const delivered: Array<unknown> = []
  const s = member(hub, {
    onRecovery: recovered,
    restartOf: original,
    suspendControl: true,
    handlers: {
      'chat/posted': (context: { data: unknown }) => {
        delivered.push(context.data)
      },
    },
  })
  const requests = vi.spyOn(s.mls, 'createRecoveryRequest')
  await s.peer.replay()
  expect((await s.control.load()).rejoin).toEqual(record)
  expect(await s.anchorStore.load()).toEqual(anchor)
  expect(s.peer.anchorEpoch()).toBe(anchor?.anchor.epoch)
  expect(exportSecret).toHaveBeenCalledTimes(0)
  const topic = (await s.appPublication.snapshot('chat'))?.topicID
  if (topic === undefined) throw new Error('Missing source topic')
  expect(hub.subscriberCount(topic)).toBe(1)
  const drained = await s.peer.drainSource({
    key: s.control.key,
    lifecycleGeneration: 0,
    transition: record.switchMutationID ?? record.id,
    path: 'replacement',
    fromEpoch: 1,
    toEpoch: 2,
    removal: false,
    evicted: [1],
  })
  expect(drained.kind).toBe('proven')
  await vi.waitFor(() => expect(delivered).toEqual([{ text: 'saved plaintext' }]))
  expect(await s.crypto.pending?.list()).toEqual([])
  expect(requests).toHaveBeenCalledTimes(0)
  expect(recovered).toHaveBeenCalledTimes(0)
  expect((await s.control.load()).rejoin).toEqual(record)
})

test('suspension crosses the host boundary as data', () => {
  expect(Reflect.get(peerHostFields, 'suspendControl')).toBe('data')
  const boundary = createHostBoundary()
  const host = wrapPeerHost(boundary, { suspendControl: true as const })
  expect(host.suspendControl).toBe(true)
  boundary.close()
  expect(host.suspendControl).toBe(true)
})

function checkpointService(key: { groupID: string; incarnation: number }): CheckpointService {
  let records: Array<CheckpointRecord> = [
    {
      kind: 'fact',
      id: 'source-fact',
      key,
      epoch: 1,
      canonical: new Uint8Array([1]),
      supersededAt: null,
    },
    {
      kind: 'publication',
      id: 'source-publication',
      key,
      factID: 'source-fact',
      frame: null,
      publishID: null,
      accepted: false,
      nextHeartbeatAt: null,
    },
  ]
  return {
    signInstalled: vi.fn(async () => {
      const debt = records.find((row) => row.kind === 'publication')
      if (debt?.kind !== 'publication') return null
      debt.frame = new Uint8Array([1])
      debt.publishID = 'checkpoint-debt'
      return debt.frame
    }),
    compare: async () => ({ kind: 'invalid' }),
    exportCheckpoints: async () => [],
    checkpointFact: async () => null,
    checkpointCoverage: async (groupID) => ({
      groupID,
      current: null,
      retained: [],
      effectiveFloor: null,
      gaps: [],
    }),
    importCheckpoint: async () => {},
    forkNotices: async () => [],
    ackForkNotice: async () => {},
    events: async () => [],
    readRecords: async () => structuredClone(records),
    updateRecords: async ({ put = [], remove = [] }) => {
      records = records.filter(
        (row) => !remove.includes(row.id) && !put.some((next) => next.id === row.id),
      )
      records.push(...structuredClone(put))
    },
  }
}
test('checkpoint publication allowed', async () => {
  const hub = new FakeHub()
  const { original } = await seed()
  const checkpoints = checkpointService(original.control.key)
  const s = member(hub, { restartOf: original, suspendControl: true, checkpoints })
  await s.peer.outcomes()
  s.peer.reauthorize()
  await vi.waitFor(() =>
    expect(hub.published.filter((row) => row.topicID === checkpointTopic(secret))).toHaveLength(1),
  )
  expect(checkpoints.signInstalled).toHaveBeenCalled()
})

test('received commits cannot adopt while control is suspended', async () => {
  const hub = new FakeHub()
  const s = member(hub, { suspendControl: true })
  await s.peer.outcomes()
  const process = vi.spyOn(s.mls, 'processCommit')
  await publishCommit({
    hub,
    senderDID: 'bob',
    authenticator: s.mls.authenticator(),
    recoverySecret: secret,
    epoch: s.mls.epoch(),
  })
  await s.peer.replay()
  await s.peer.retryAppDelivery()
  expect(process).toHaveBeenCalledTimes(0)
  expect(s.mls.epoch()).toBe(1)
})

test.each(['request', 'ledger', 'confirm'] as const)(
  'suspended inbound recovery handler refuses %s',
  async (kind) => {
    const hub = new FakeHub()
    const jitter = vi.fn(() => 0)
    const s = member(hub, { suspendControl: true, recovery: { getDelayMs: jitter } })
    await s.peer.replay()
    const bob = createMemoryGroupMLS({
      localDID: 'bob',
      members: ['alice', 'bob'],
      recoverySecret: secret,
    })
    const requestID = `suspended-${kind}`
    const signed = await bob.createRecoveryRequest({ requestID })
    const verify = vi.spyOn(s.mls, 'verifyRecoveryRequest')
    const groupInfo = vi.spyOn(s.mls, 'sealGroupInfo')
    const ledger = vi.spyOn(s.mls, 'sealLedger')
    const topicID = rendezvousTopic(secret)
    await s.peer.mailbox.subscribe({ subscriberDID: 'alice', topicID })
    const subscription = s.peer.mailbox.receive({ subscriberDID: 'alice', topicID })
    let received = false
    void subscription[Symbol.asyncIterator]()
      .next()
      .then(() => {
        received = true
      })
    try {
      const payload =
        kind === 'confirm'
          ? await encodeSignedRecoveryConfirmation(bob, {
              requestID,
              request: signed.request,
              position: '000000000001',
              commitDigest: 'suspended-confirm',
              commit: new Uint8Array([1]),
            })
          : kind === 'ledger'
            ? encodeLedgerRequest({ requestID, request: signed.request })
            : encodeRecoveryRequest({ requestID, request: signed.request })
      await hub.publish({
        senderDID: 'bob',
        topicID,
        payload: encodeHandshakeFrame({
          kind:
            kind === 'confirm'
              ? HANDSHAKE_KIND.recoveryConfirmRequest
              : kind === 'ledger'
                ? HANDSHAKE_KIND.ledgerRequest
                : HANDSHAKE_KIND.recoveryRequest,
          payload,
        }),
      })
      await vi.waitFor(() => expect(received).toBe(true))
      expect(jitter).toHaveBeenCalledTimes(0)
      expect(verify).toHaveBeenCalledTimes(0)
      expect(groupInfo).toHaveBeenCalledTimes(0)
      expect(ledger).toHaveBeenCalledTimes(0)
    } finally {
      await subscription.return?.()
    }
  },
)

test('suspended responder refuses its reply without an unhandled rejection or stuck inbound lane', async () => {
  const hub = new FakeHub()
  const gate = createMemorySourceWire()
  const attempts = vi.fn()
  const handled = vi.fn(() => ({}))
  const errors: Array<unknown> = []
  const onRejection = (error: unknown) => {
    errors.push(error)
  }
  process.on('unhandledRejection', onRejection)
  const s = member(hub, {
    suspendControl: true,
    handlers: { 'chat/echo': handled },
    sourceWire: {
      ...gate,
      assertInvocation(use) {
        gate.assertInvocation(use)
        if (use === undefined) attempts()
      },
    },
  })
  try {
    await s.peer.replay()
    const exported = await s.crypto.exportSecret({ label: 'kumiai/app-topic/v1' })
    const topicID = protocolTopic({
      secret: exported.secret,
      epoch: exported.epoch,
      protocol: 'chat',
    })
    const sender = createFakeCrypto({ localDID: 'bob', epoch: 1 })
    const payload = await sender.wrap({
      bytes: encodeFrame({
        payload: {
          typ: 'ctrl',
          prc: 'chat/echo',
          data: { kind: 'req', rid: 'suspended-reply', prm: {}, gather: true },
        },
      }),
      aad: encodeAppAAD({ topicID, intent: 'ephemeral' }),
    })
    await hub.publish({ senderDID: 'bob', topicID, payload })
    await vi.waitFor(() => expect(attempts).toHaveBeenCalledTimes(1))
    await nextTurn()
    expect(handled).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([])
    expect(hub.published.filter((row) => row.senderDID === 'alice')).toEqual([])
    // A second genuine frame proves the first open did not keep the inbound path occupied.
    const second = await sender.wrap({
      bytes: encodeFrame({
        payload: {
          typ: 'ctrl',
          prc: 'chat/echo',
          data: { kind: 'req', rid: 'suspended-reply-next', prm: {}, gather: true },
        },
      }),
      aad: encodeAppAAD({ topicID, intent: 'ephemeral' }),
    })
    await hub.publish({ senderDID: 'bob', topicID, payload: second })
    await vi.waitFor(() => expect(handled).toHaveBeenCalledTimes(2))
    await nextTurn()
    expect(errors).toEqual([])
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})

test('a suspended delivery handler observes dispatch refusal and completes the retained frame', async () => {
  const hub = new FakeHub()
  const refusals: Array<unknown> = []
  const errors: Array<unknown> = []
  const onRejection = (error: unknown) => {
    errors.push(error)
  }
  process.on('unhandledRejection', onRejection)
  let s: TestPeer
  const delivered: Array<unknown> = []
  s = member(hub, {
    suspendControl: true,
    handlers: {
      'chat/posted': async (context: { data: unknown }) => {
        const result = await s.peer
          .protocol('chat')
          .dispatch('chat/changed', { data: {} })
          .then(
            () => 'sent',
            (error: unknown) => error,
          )
        refusals.push(result)
        delivered.push(context.data)
      },
    },
  })
  const wraps = vi.spyOn(s.crypto, 'wrap')
  try {
    await s.peer.replay()
    const exported = await s.crypto.exportSecret({ label: 'kumiai/app-topic/v1' })
    const topicID = protocolTopic({
      secret: exported.secret,
      epoch: exported.epoch,
      protocol: 'chat',
    })
    const payload = await createFakeCrypto({ localDID: 'bob', epoch: 1 }).wrap({
      bytes: encodeEventFrame({
        prc: 'chat/posted',
        data: { text: 'delivered despite outbound refusal' },
      }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    await hub.publish({ senderDID: 'bob', topicID, payload, retain: 'log' })
    await vi.waitFor(() => expect(delivered).toHaveLength(1))
    await vi.waitFor(async () => expect(await s.crypto.pending?.list()).toEqual([]))
    await nextTurn()
    expect(refusals).toEqual([expect.objectContaining({ name: 'GroupQuiescedError' })])
    expect(errors).toEqual([])
    expect(wraps).toHaveBeenCalledTimes(0)
    expect(hub.published.filter((row) => row.senderDID === 'alice')).toEqual([])
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})

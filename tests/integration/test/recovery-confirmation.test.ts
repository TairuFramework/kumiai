import { createHash } from 'node:crypto'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  commitKeyRotation,
  confirmationTag,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  GroupHandle,
  ledgerEntryDigest,
  processWelcome,
  removeMember,
  sealRecoveryVerdict,
  signLedgerEntry,
} from '@kumiai/mls'
import { createGroupMLS, createLedgerEntrySlot, deriveEntryKey, sealEntries } from '@kumiai/mls-rpc'
import {
  commitTopic,
  decodeCommitFrame,
  decodeHandshakeFrame,
  decodeRecoveryConfirmRequest,
  digestAppliedCommit,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  encodeRecoveryConfirmRequest,
  encodeRecoveryVerdict,
  type GroupPeer,
  HANDSHAKE_KIND,
  PeerDisposedError,
  type RecoveryConfirmRequest,
  type RecoveryEvent,
} from '@kumiai/rpc'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'

import { testAdmission } from '../../../packages/mls-rpc/test/fixtures/admission.js'
import { sealDeliveredEntries } from '../../../packages/mls-rpc/test/fixtures/delivered-entries.js'
import { bareTestHandle } from '../../../packages/mls-rpc/test/fixtures/real-group.js'
import {
  chat,
  createDurableGroupCrypto,
  createDurableHandleAccess,
  createOperationHost,
  encodeJournal,
  groupMLSDependencies,
  operationRequest,
  type Protocols,
} from './app-lane-e2e.js'
import { drainUntil } from './fixtures/drain.js'
import { createCapturedRecoveryFixture } from './fixtures/fork-halt.js'
import { openedDeliveryContext } from './fixtures/opened-delivery.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'
import { createWireHub } from './log-hub-over-wire.js'

// Recovery windows here are tens of milliseconds, so verification has to run on the native provider.
const crypto = createNapiCrypto()

beforeAll(async () => {
  expect(crypto.backend).toBe('napi')
  await import(new URL('../../../packages/mls/src/recovery.ts', import.meta.url).href)
})

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()))
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function gate() {
  let release = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function controlRecoveryClock() {
  const immediateTimeout = globalThis.setTimeout
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    shouldClearNativeTimers: true,
  })
  const timedTimeout = globalThis.setTimeout
  // Zero-delay replies remain live while deadline timers wait for explicit clock advances.
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    return delay === 0
      ? immediateTimeout(callback, delay, ...args)
      : timedTimeout(callback, delay, ...args)
  })
}

async function setup(options: { third?: boolean; deadlineMs?: number; timeoutMs?: number } = {}) {
  const hub = createWireHub()
  const subscribes: Array<Promise<unknown>> = []
  const connect = (identity: OwnIdentity) => {
    const connection = hub.connect(identity)
    const subscribe = connection.subscribe.bind(connection)
    connection.subscribe = (...args) => {
      const subscribed = Promise.resolve(subscribe(...args))
      subscribes.push(subscribed)
      return subscribed
    }
    return connection
  }
  const aliceID = randomIdentity({ crypto })
  const bobID = randomIdentity({ crypto })
  let aliceGroup = (await createGroup({ identity: aliceID, groupID: 'confirmation', crypto })).group
  const bundle = await createKeyPackageBundle({ identity: bobID })
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: aliceID,
    recipientDID: bobID.id,
    permission: 'member',
  })
  const added = await commitInvite({ group: aliceGroup, keyPackage: bundle.publicPackage, invite })
  aliceGroup = added.newGroup
  const bobSlot = createLedgerEntrySlot()
  bobSlot.install(async (ids) =>
    ids.map((id) => {
      const token = aliceGroup.ledgerTokens.find((token) => ledgerEntryDigest(token) === id)
      if (token == null) throw new Error('Missing fixture ledger entry')
      return token
    }),
  )
  let bobGroup = (
    await processWelcome({
      identity: bobID,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { crypto, resolveLedgerEntries: bobSlot.resolve },
    })
  ).group
  const carolID = randomIdentity({ crypto })
  let carolGroup: GroupHandle | undefined
  if (options.third) {
    const material = await createKeyPackageBundle({ identity: carolID })
    const offered = await createInvite({
      group: aliceGroup,
      identity: aliceID,
      recipientDID: carolID.id,
      permission: 'member',
    })
    const commit = await commitInvite({
      group: aliceGroup,
      keyPackage: material.publicPackage,
      invite: offered.invite,
    })
    aliceGroup = commit.newGroup
    await bobGroup.processMessage({ message: commit.commitMessage })
    carolGroup = (
      await processWelcome({
        identity: carolID,
        invite: offered.invite,
        welcome: commit.welcomeMessage,
        keyPackageBundle: material,
        options: { crypto },
      })
    ).group
  }
  const initial = bobGroup
  const aliceAccess = await createDurableHandleAccess({
    handle: () => aliceGroup,
    adopt: (next) => {
      aliceGroup = next
    },
  })
  const bobAccess = await createDurableHandleAccess({
    handle: () => bobGroup,
    adopt: (next) => {
      bobGroup = next
    },
  })
  const aliceMLS = createGroupMLS({
    ...groupMLSDependencies(aliceAccess),
    identity: aliceID,
    entrySlot: createLedgerEntrySlot(),
  })
  const aliceHost = createOperationHost(aliceAccess, aliceID)
  const bobMLS = createGroupMLS({
    ...groupMLSDependencies(bobAccess),
    identity: bobID,
    entrySlot: bobSlot,
  })
  const aliceConnection = hub.connect(aliceID)
  const bobConnection = hub.connect(bobID)
  const events: Array<RecoveryEvent> = []
  const published: Array<number> = []
  const publish = bobConnection.publish.bind(bobConnection)
  bobConnection.publish = async (value) => {
    try {
      published.push(decodeHandshakeFrame(value.payload).kind)
    } catch {}
    return publish(value)
  }
  const received: Array<string> = []
  const strands: Array<unknown> = []
  function peer(
    identity: typeof aliceID,
    access: typeof aliceAccess,
    mls: typeof aliceMLS,
    connection: typeof aliceConnection,
  ) {
    const operationHost = access === aliceAccess ? aliceHost : createOperationHost(access, identity)
    return createGroupPeer<Protocols>({
      sourceWire: createMemorySourceWire(),
      openedDeliveryContext,
      appOutboxLimit: 128,
      hub: connection,
      crypto: createDurableGroupCrypto(access),
      mls,
      localDID: identity.id,
      protocols: { chat },
      handlers: {
        chat: {
          'chat/changed': () => {},
          'chat/double': () => ({}),
          'chat/posted': ({ data }) => {
            if (typeof data.text === 'string') received.push(data.text)
          },
        },
      },
      ...operationHost,
      onRecovery: (event) => {
        events.push(event)
      },
      onStrand: (event) => {
        strands.push(event)
      },
      // A responder is expected to answer inside this window, so a CI stall must not exhaust it.
      recovery: {
        timeoutMs: options.timeoutMs ?? 1000,
        deadlineMs: options.deadlineMs ?? 450,
        getDelayMs: () => 0,
      },
    })
  }
  const alice = peer(aliceID, aliceAccess, aliceMLS, aliceConnection)
  const bob = peer(bobID, bobAccess, bobMLS, bobConnection)
  const carolAccess =
    carolGroup == null
      ? undefined
      : await createDurableHandleAccess({
          handle: () => {
            if (carolGroup == null) throw new Error('No carol')
            return carolGroup
          },
          adopt: (next) => {
            carolGroup = next
          },
        })
  const carolMLS =
    carolAccess == null
      ? undefined
      : createGroupMLS({
          ...groupMLSDependencies(carolAccess),
          identity: carolID,
          entrySlot: createLedgerEntrySlot(),
        })
  const carol =
    carolMLS == null || carolAccess == null
      ? undefined
      : peer(carolID, carolAccess, carolMLS, connect(carolID))
  cleanup.push(async () => {
    await Promise.all([alice.dispose(), bob.dispose(), carol?.dispose()])
    await hub.dispose()
  })
  await Promise.all([alice.resync(), bob.resync(), carol?.resync()])
  // Resync does not wait for the rendezvous subscribe, and a mailbox subscriber only sees later
  // publishes: a request sent first reaches nobody and fails as no-responder.
  await Promise.all(subscribes)
  async function waitForRecovery(done: () => boolean, description: string) {
    await drainUntil(async () => {
      if (done()) return true
      // Keep confirmation deadlines frozen while explicitly retrying source app drains.
      await Promise.all([
        alice.retryAppDelivery(),
        bob.retryAppDelivery(),
        carol?.retryAppDelivery(),
      ])
      return done()
    }, description)
  }
  async function completeRecovery(recovery: ReturnType<GroupPeer<Protocols>['recover']>) {
    let settled = false
    const completion = recovery.finally(() => {
      settled = true
    })
    void completion.catch(() => {})
    await waitForRecovery(() => settled, 'recovery settlement')
    return completion
  }
  return {
    completeRecovery,
    waitForRecovery,
    aliceHost,
    alice,
    bob,
    carol,
    aliceMLS,
    bobMLS,
    carolMLS,
    carolID,
    carolGroup: () => carolGroup,
    aliceAccess,
    bobAccess,
    aliceID,
    aliceConnection,
    bobConnection,
    events,
    published,
    received,
    strands,
    initial,
    aliceGroup: () => aliceGroup,
    bobGroup: () => bobGroup,
    bobID,
  }
}

test('publication keeps the old handle until a survivor confirms, then delivers at the confirmed epoch', async () => {
  controlRecoveryClock()
  const s = await setup({ deadlineMs: 10_000, timeoutMs: 60 })
  const pause = gate()
  cleanup.push(async () => pause.release())
  const seal = s.aliceMLS.sealRecoveryVerdict.bind(s.aliceMLS)
  const sealing = vi
    .spyOn(s.aliceMLS, 'sealRecoveryVerdict')
    .mockImplementation(async (...args) => {
      await pause.promise
      return seal(...args)
    })
  const recovery = s.bob.recover()
  void recovery.catch(() => {})
  await drainUntil(() => sealing.mock.calls.length > 0, 'survivor confirmation')
  expect(s.published).toContain(HANDSHAKE_KIND.commit)
  expect(s.bobGroup()).toBe(s.initial)
  expect(s.bob.anchorEpoch()).toBe(Number(s.initial.epoch))
  let pulledWakeup = false
  const topicID = commitTopic(await s.bobMLS.exportRecoverySecret())
  const fetch = s.bobConnection.fetchTopic.bind(s.bobConnection)
  s.bobConnection.fetchTopic = async (params) => {
    const result = await fetch(params)
    if (
      params.topicID === topicID &&
      result.messages.some((message) => message.payload.length === 1 && message.payload[0] === 0)
    )
      pulledWakeup = true
    return result
  }
  await s.aliceConnection.publish({
    senderDID: s.aliceID.id,
    topicID,
    payload: new Uint8Array([0]),
    // Retention lets the pull prove this wakeup arrived without an elapsed-time assumption.
    retain: 'log',
  })
  await drainUntil(() => pulledWakeup, 'pending recovery commit pull')
  await s.bob.resync()
  expect(s.strands).toHaveLength(0)
  expect(s.bobGroup()).toBe(s.initial)
  pause.release()
  expect(await s.completeRecovery(recovery)).toEqual({ advanced: true, reenact: [] })
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.recoveryRequest)).toHaveLength(1)
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.commit)).toHaveLength(1)
  expect(
    s
      .aliceGroup()
      .listMembers()
      .filter((member) => member.id === s.bobID.id),
  ).toHaveLength(1)
  await s.bob.protocol('chat').dispatch('chat/posted', { data: { text: 'confirmed delivery' } })
  await drainUntil(() => s.received.includes('confirmed delivery'), 'confirmed delivery')
})

test('lost confirmations through the deadline leave an orphan which the next rejoin collects', async () => {
  controlRecoveryClock()
  const s = await setup({ timeoutMs: 60 })
  const publish = s.aliceConnection.publish.bind(s.aliceConnection)
  let dropping = true
  let dropped = false
  s.aliceConnection.publish = async (value) => {
    if (dropping && decodeHandshakeFrame(value.payload).kind === HANDSHAKE_KIND.recoveryVerdict) {
      dropped = true
      return publish({ ...value, payload: new Uint8Array([0]) })
    }
    return publish(value)
  }
  const recovery = s.bob.recover()
  void recovery.catch(() => {})
  await drainUntil(() => dropped, 'recovery request drop')
  await vi.advanceTimersByTimeAsync(450)
  expect((await recovery).advanced).toBe(false)
  expect(s.events).toContainEqual(
    expect.objectContaining({ phase: 'failed', reason: 'unconfirmed', advisory: [] }),
  )
  expect(s.bobGroup()).toBe(s.initial)
  expect(
    s
      .aliceGroup()
      .listMembers()
      .filter((member) => member.id === s.bobID.id),
  ).toHaveLength(1)
  dropping = false
  await vi.advanceTimersByTimeAsync(1000)
  await s.waitForRecovery(
    () => s.events.some((event) => event.phase === 'succeeded'),
    'recovery success event',
  )
  expect(s.bobGroup().epoch).toBe(s.aliceGroup().epoch)
  expect(s.events).toContainEqual(expect.objectContaining({ phase: 'succeeded' }))
  expect(
    s
      .aliceGroup()
      .listMembers()
      .filter((member) => member.id === s.bobID.id),
  ).toHaveLength(1)
})

test('simultaneous recovery releases both lanes while a third member confirms', async () => {
  controlRecoveryClock()
  const s = await setup({ third: true, deadlineMs: 10_000, timeoutMs: 60 })
  const pause = gate()
  cleanup.push(async () => pause.release())
  const fetch = s.bobConnection.fetchTopic.bind(s.bobConnection)
  let waiting = false
  let held = false
  const topicID = commitTopic(await s.bobMLS.exportRecoverySecret())
  s.bobConnection.fetchTopic = async (params) => {
    if (!held && params.topicID === topicID && params.limit === 1) {
      held = true
      waiting = true
      await pause.promise
    }
    return fetch(params)
  }
  const recoveringBob = s.bob.recover()
  void recoveringBob.catch(() => {})
  await drainUntil(() => waiting, 'Bob recovery head read')
  const alice = await s.completeRecovery(s.alice.recover())
  pause.release()
  const bob = await s.completeRecovery(recoveringBob)
  expect(alice.advanced).toBe(true)
  expect(bob.advanced).toBe(true)
  await s.alice.resync()
  await s.bob.resync()
  expect(s.aliceGroup().epoch).toBe(s.bobGroup().epoch)
  expect(
    s
      .aliceGroup()
      .listMembers()
      .filter((member) => member.id === s.bobID.id),
  ).toHaveLength(1)
  await s.alice.protocol('chat').dispatch('chat/posted', { data: { text: 'both confirmed' } })
  await drainUntil(() => s.received.includes('both confirmed'), 'both confirmed delivery')
})

test('stale GroupInfo external commit is rejected while the survivor progresses', async () => {
  controlRecoveryClock()
  const s = await setup({ deadlineMs: 10_000, timeoutMs: 60 })
  const source = s.aliceGroup()
  const stalePort = createGroupMLS({
    ...groupMLSDependencies(
      await createDurableHandleAccess({ handle: () => source, adopt: () => {} }),
    ),
    identity: s.aliceID,
    entrySlot: createLedgerEntrySlot(),
  })
  const carol = randomIdentity({ crypto })
  const material = await createKeyPackageBundle({ identity: carol })
  const offered = await createInvite({
    group: source,
    identity: s.aliceID,
    recipientDID: carol.id,
    permission: 'member',
  })
  // Alice rotates through her lane, so her walker holds the applied record the stale external
  // commit is judged against.
  const request = operationRequest('invite', { material: offered.invite })
  const host = s.aliceHost
  let localDigest: string | undefined
  host.builders.set(request.id, async (_op, supplied) => {
    const rotated = await commitInvite({
      group: supplied,
      keyPackage: material.publicPackage,
      invite: offered.invite,
    })
    localDigest = createHash('sha256').update(rotated.commitMessage).digest('base64url')
    return {
      commit: rotated.commitMessage,
      bodies: offered.invite.ledgerEntries,
      welcome: { bytes: rotated.welcomeMessage, recipients: [offered.invite.recipientDID] },
      epoch: Number(source.epoch),
      authenticatorBefore: source.state.keySchedule.epochAuthenticator.slice(),
      incarnation: 1,
      digest: digestAppliedCommit(rotated.commitMessage),
      journal: encodeJournal(rotated.newGroup),
    }
  })
  await s.alice.commit(request)
  const alicePublished = vi.spyOn(s.aliceConnection, 'publish')
  let staleCommit: { position: string; digest: string; commit: Uint8Array } | undefined
  const publish = s.bobConnection.publish.bind(s.bobConnection)
  vi.spyOn(s.bobConnection, 'publish').mockImplementation(async (value) => {
    const frame = decodeHandshakeFrame(value.payload)
    const result = await publish(value)
    if (frame.kind === HANDSHAKE_KIND.commit) {
      staleCommit = {
        position: result.sequenceID,
        commit: decodeCommitFrame(frame.payload).commit,
        digest: createHash('sha256')
          .update(decodeCommitFrame(frame.payload).commit)
          .digest('base64url'),
      }
    }
    return result
  })
  const seal = s.aliceMLS.sealGroupInfo.bind(s.aliceMLS)
  vi.spyOn(s.aliceMLS, 'sealGroupInfo')
    .mockImplementationOnce((request) => stalePort.sealGroupInfo(request))
    .mockImplementation(seal)
  const adopted: Array<number> = []
  const replace = s.bobAccess.replace.bind(s.bobAccess)
  vi.spyOn(s.bobAccess, 'replace').mockImplementation(async (...args) => {
    const [group] = args
    adopted.push(Number(group.epoch))
    await replace(...args)
  })
  let supersededOpened = false
  const open = s.bobMLS.openRecoveryVerdict.bind(s.bobMLS)
  vi.spyOn(s.bobMLS, 'openRecoveryVerdict').mockImplementation(async (...args) => {
    const opened = await open(...args)
    if (opened?.verdict.verdict === 'superseded') supersededOpened = true
    return opened
  })
  const recovery = s.bob.recover()
  void recovery.catch(() => {})
  await drainUntil(() => staleCommit !== undefined, 'stale recovery commit publication', 1000)
  expect(localDigest).toBeTypeOf('string')
  expect(staleCommit).toBeDefined()
  expect(staleCommit?.digest).not.toBe(localDigest)
  await s.alice.resync()
  const before = await s.aliceHost.control.load()
  expect(before.forkHalt).toBeNull()
  expect(s.aliceGroup().epoch).toBe(2n)
  expect(before.applied).toHaveLength(1)
  expect(before.applied[0]?.digest).toBe(localDigest)
  if (staleCommit === undefined) throw new Error('Missing stale external commit')
  await expect(s.aliceGroup().processMessage({ message: staleCommit.commit })).rejects.toThrow()
  expect(s.aliceGroup().epoch).toBe(2n)
  expect((await s.aliceHost.control.load()).applied).toEqual(before.applied)
  await vi.advanceTimersByTimeAsync(60)
  await s.alice.outcomes()
  expect(supersededOpened).toBe(false)
  expect(adopted).not.toContain(2)
  const next = operationRequest('rotation', {})
  host.builders.set(next.id, async (_op, group) => {
    const rotated = await commitKeyRotation(group)
    return {
      commit: rotated.commitMessage,
      bodies: [],
      welcome: null,
      epoch: Number(group.epoch),
      authenticatorBefore: group.state.keySchedule.epochAuthenticator.slice(),
      incarnation: 1,
      digest: digestAppliedCommit(rotated.commitMessage),
      journal: encodeJournal(rotated.newGroup),
    }
  })
  await s.alice.commit(next)
  expect(s.aliceGroup().epoch).toBe(3n)
  const after = await s.aliceHost.control.load()
  expect(after.forkHalt).toBeNull()
  expect(after.applied[0]).toEqual(before.applied[0])
  expect(alicePublished).toHaveBeenCalled()
  await expect(
    s.alice.protocol('chat').dispatch('chat/changed', { data: {} }),
  ).resolves.toBeUndefined()
  await s.bob.dispose()
  await expect(recovery).rejects.toBeInstanceOf(PeerDisposedError)
})

test('an invalid verdict envelope and a copied request for another position suppress nothing', async () => {
  const s = await setup({ deadlineMs: 10_000 })
  let previous: RecoveryConfirmRequest | undefined
  const publish = s.bobConnection.publish.bind(s.bobConnection)
  s.bobConnection.publish = async (value) => {
    const frame = decodeHandshakeFrame(value.payload)
    if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest)
      previous = decodeRecoveryConfirmRequest(frame.payload)
    return publish(value)
  }
  expect((await s.bob.recover()).advanced).toBe(true)
  if (previous == null) throw new Error('No first confirmation request')
  const earlier = previous
  let injected = false
  s.bobConnection.publish = async (value) => {
    const frame = decodeHandshakeFrame(value.payload)
    if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest && !injected) {
      injected = true
      const request = decodeRecoveryConfirmRequest(frame.payload)
      await s.aliceConnection.publish({
        senderDID: s.aliceID.id,
        topicID: value.topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryVerdict,
          payload: encodeRecoveryVerdict({
            requestID: request.requestID,
            sealed: new Uint8Array([0]),
          }),
        }),
      })
      await publish({
        ...value,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryConfirmRequest,
          payload: encodeRecoveryConfirmRequest({
            ...request,
            position: earlier.position,
            commitDigest: earlier.commitDigest,
          }),
        }),
      })
      await publish({
        ...value,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryConfirmRequest,
          payload: encodeRecoveryConfirmRequest({ ...request, commitDigest: 'wrong-digest' }),
        }),
      })
    }
    return publish(value)
  }
  expect((await s.bob.recover()).advanced).toBe(true)
  expect(injected).toBe(true)
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.commit)).toHaveLength(2)
})

test('forged confirmations are ignored and an unknown signer refusal is advisory', async () => {
  controlRecoveryClock()
  const s = await setup({ timeoutMs: 60 })
  const outsider = randomIdentity({ crypto })
  const { sealRealRecoveryVerdict } = (await import(
    new URL('../../../packages/mls-rpc/test/fixtures/real-group.ts', import.meta.url).href
  )) as {
    sealRealRecoveryVerdict: (
      member: { identity: OwnIdentity; handle: GroupHandle },
      request: Uint8Array,
      verdict: Record<string, unknown>,
    ) => Promise<Uint8Array>
  }
  let refusalOpened = false
  const open = s.bobMLS.openRecoveryVerdict.bind(s.bobMLS)
  vi.spyOn(s.bobMLS, 'openRecoveryVerdict').mockImplementation(async (...args) => {
    const opened = await open(...args)
    if (opened?.signer === outsider.id && opened.verdict.verdict === 'refused') {
      refusalOpened = true
    }
    return opened
  })
  const seal = s.aliceMLS.sealRecoveryVerdict.bind(s.aliceMLS)
  vi.spyOn(s.aliceMLS, 'sealRecoveryVerdict').mockImplementation(async ({ request, verdict }) => {
    if (verdict.verdict !== 'confirmed') return seal({ request, verdict })
    const refusal = {
      ...verdict,
      verdict: 'refused',
      reason: 'policy',
      refusalAuthority: 'authenticated-commit',
    }
    return sealRealRecoveryVerdict({ identity: outsider, handle: s.aliceGroup() }, request, refusal)
  })
  const publish = s.bobConnection.publish.bind(s.bobConnection)
  s.bobConnection.publish = async (value) => {
    const frame = decodeHandshakeFrame(value.payload)
    if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest) {
      const request = decodeRecoveryConfirmRequest(frame.payload)
      const forged = await seal({
        request: request.request,
        verdict: {
          groupID: s.aliceGroup().groupID,
          requestID: request.requestID,
          position: request.position,
          commitDigest: request.commitDigest,
          verdict: 'confirmed',
          epoch: Number(s.aliceGroup().epoch),
          tag: confirmationTag({ key: new Uint8Array(32), requestID: request.requestID }),
        },
      })
      await s.aliceConnection.publish({
        senderDID: s.aliceID.id,
        topicID: value.topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryVerdict,
          payload: encodeRecoveryVerdict({ requestID: request.requestID, sealed: forged }),
        }),
      })
    }
    return publish(value)
  }
  const recovery = s.bob.recover()
  void recovery.catch(() => {})
  await drainUntil(() => refusalOpened, 'refusal ledger open')
  await vi.advanceTimersByTimeAsync(450)
  expect((await recovery).advanced).toBe(false)
  const outcome = s.events.find(
    (event) => event.phase === 'failed' && event.reason === 'unconfirmed',
  )
  expect(outcome).toMatchObject({
    advisory: [
      expect.objectContaining({
        signer: outsider.id,
        verdict: expect.objectContaining({ verdict: 'refused', reason: 'policy' }),
      }),
    ],
  })
  expect(s.bobGroup()).toBe(s.initial)
  vi.mocked(s.aliceMLS.sealRecoveryVerdict).mockRestore()
  vi.mocked(s.bobMLS.openRecoveryVerdict).mockRestore()
  expect((await s.completeRecovery(s.bob.recover())).advanced).toBe(true)
})

test('a ratchet of the old handle while pending invalidates adoption on revalidation', async () => {
  const s = await setup({ deadlineMs: 10_000 })
  const source = s.aliceGroup()
  const carol = randomIdentity({ crypto })
  const bundle = await createKeyPackageBundle({ identity: carol })
  const offered = await createInvite({
    group: source,
    identity: s.aliceID,
    recipientDID: carol.id,
    permission: 'member',
  })
  const alternative = await commitInvite({
    group: await bareTestHandle(source),
    keyPackage: bundle.publicPackage,
    invite: offered.invite,
  })
  const pause = gate()
  cleanup.push(async () => pause.release())
  const seal = s.aliceMLS.sealRecoveryVerdict.bind(s.aliceMLS)
  const sealing = vi
    .spyOn(s.aliceMLS, 'sealRecoveryVerdict')
    .mockImplementation(async (...args) => {
      await pause.promise
      return seal(...args)
    })
  const pending = s.bob.recover()
  void pending.catch(() => {})
  await vi.waitFor(() => expect(sealing).toHaveBeenCalled())
  expect(
    (
      await s.bobMLS.processCommit({
        commit: alternative.commitMessage,
        context: {
          sealedEntries: await sealDeliveredEntries(s.bobAccess, alternative.newGroup.ledgerTokens),
        },
      })
    ).advanced,
  ).toBe(true)
  const oldRatchet = s.bobGroup()
  pause.release()
  expect((await pending).advanced).toBe(false)
  expect(s.bobGroup()).toBe(oldRatchet)
  expect(s.events).toContainEqual(
    expect.objectContaining({
      phase: 'failed',
      reason: 'invalidated',
      anchorRecovery: false,
      blockingPosition: null,
    }),
  )
})

test('confirmation requests received during another recovery preflight pull after the lane releases', async () => {
  controlRecoveryClock()
  const s = await setup({ third: true, deadlineMs: 10_000, timeoutMs: 60 })
  const pause = gate()
  cleanup.push(async () => pause.release())
  const prepare = s.bobMLS.prepareRecovery.bind(s.bobMLS)
  const preparing = vi.spyOn(s.bobMLS, 'prepareRecovery').mockImplementationOnce(async () => {
    await pause.promise
    return prepare()
  })
  const bob = s.bob.recover()
  void bob.catch(() => {})
  await drainUntil(() => preparing.mock.calls.length > 0, 'Bob recovery preflight')
  expect((await s.completeRecovery(s.alice.recover())).advanced).toBe(true)
  pause.release()
  await s.completeRecovery(bob)
  expect((await s.completeRecovery(s.bob.recover())).advanced).toBe(true)
  await s.alice.resync()
  expect(s.aliceGroup().epoch).toBe(s.bobGroup().epoch)
})

test.each(['policy', 'invalid'] as const)(
  'authoritative %s refusal holds until explicit recovery',
  async (reason) => {
    const s = await setup({ deadlineMs: 10_000 })
    const process = s.aliceMLS.processCommit.bind(s.aliceMLS)
    vi.spyOn(s.aliceMLS, 'processCommit').mockImplementation(async () => {
      const epoch = await s.aliceMLS.readEpoch()
      return {
        applied: false,
        advanced: false,
        epochBefore: epoch,
        epochAfter: epoch,
        refusal: reason,
        refusalAuthority: 'authenticated-commit',
      }
    })
    const validation = vi
      .spyOn(s.aliceMLS, 'validateRecoveryCommit')
      .mockImplementation(async () => ({
        epoch: await s.aliceMLS.readEpoch(),
        refusal: reason,
        refusalAuthority: 'authenticated-commit',
      }))
    expect(await s.bob.recover()).toEqual({ advanced: false, reenact: [] })
    expect(s.bobGroup()).toBe(s.initial)
    expect(s.events).toContainEqual(
      expect.objectContaining({ phase: 'failed', reason: 'refused', refusal: reason }),
    )
    const requests = s.published.filter((kind) => kind === HANDSHAKE_KIND.recoveryRequest).length
    await s.aliceConnection.publish({
      senderDID: s.aliceID.id,
      topicID: commitTopic(await s.bobMLS.exportRecoverySecret()),
      payload: new Uint8Array([0]),
    })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.recoveryRequest)).toHaveLength(
      requests,
    )
    vi.spyOn(s.aliceMLS, 'processCommit').mockImplementation(process)
    validation.mockRestore()
    expect((await s.bob.recover()).advanced).toBe(true)
  },
)

test.each([false, true])(
  'a removed last-known signer is advisory with survivors silent: %s',
  async (silent) => {
    const s = await setup({
      third: true,
      deadlineMs: silent ? 2000 : 10_000,
    })
    const removedGroup = s.carolGroup()
    if (removedGroup == null || s.carol == null) throw new Error('Missing third member')
    await s.carol.dispose()
    const leaf = s.aliceGroup().findMemberLeafIndex(s.carolID.id)
    if (leaf == null) throw new Error('Missing removed leaf')
    const removal = await removeMember({
      group: await bareTestHandle(s.aliceGroup()),
      leafIndex: leaf,
    })
    await expect(
      s.aliceAccess.replace(removal.newGroup, undefined, undefined, testAdmission),
    ).resolves.toBeUndefined()
    expect(s.bobGroup().findMemberLeafIndex(s.carolID.id)).toBeDefined()
    expect(s.aliceGroup().findMemberLeafIndex(s.carolID.id)).toBeUndefined()
    const { sealRealRecoveryVerdict } = await import(
      new URL('../../../packages/mls-rpc/test/fixtures/real-group.ts', import.meta.url).href
    )
    const publish = s.bobConnection.publish.bind(s.bobConnection)
    let injected = false
    s.bobConnection.publish = async (value) => {
      const frame = decodeHandshakeFrame(value.payload)
      if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest && !injected) {
        injected = true
        const request = decodeRecoveryConfirmRequest(frame.payload)
        const sealed = await sealRealRecoveryVerdict(
          { identity: s.carolID, handle: removedGroup },
          request.request,
          {
            groupID: removedGroup.groupID,
            requestID: request.requestID,
            position: request.position,
            commitDigest: request.commitDigest,
            verdict: 'refused',
            reason: 'policy',
            refusalAuthority: 'authenticated-commit',
          },
        )
        await s.aliceConnection.publish({
          senderDID: s.aliceID.id,
          topicID: value.topicID,
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.recoveryVerdict,
            payload: encodeRecoveryVerdict({ requestID: request.requestID, sealed }),
          }),
        })
      }
      return publish(value)
    }
    if (silent) {
      let requestKey: Uint8Array = new Uint8Array()
      const createRequest = s.bobMLS.createRecoveryRequest.bind(s.bobMLS)
      vi.spyOn(s.bobMLS, 'createRecoveryRequest').mockImplementation(async (...args) => {
        const minted = await createRequest(...args)
        requestKey = minted.requestKey
        return minted
      })
      const publishVerdict = s.aliceConnection.publish.bind(s.aliceConnection)
      s.aliceConnection.publish = async (value) => {
        const frame = decodeHandshakeFrame(value.payload)
        if (frame.kind === HANDSHAKE_KIND.recoveryVerdict) {
          const { sealed, requestID } = (await import('@kumiai/rpc')).decodeRecoveryVerdict(
            frame.payload,
          )
          const opened = await s.bobMLS.openRecoveryVerdict({ sealed, requestID, requestKey })
          if (opened?.signer === s.aliceID.id)
            return publishVerdict({ ...value, payload: new Uint8Array([0]) })
        }
        return publishVerdict(value)
      }
    }
    expect((await s.bob.recover()).advanced).toBe(!silent)
    expect(injected).toBe(true)
    if (silent) {
      expect(s.bobGroup()).toBe(s.initial)
      expect(s.events).toContainEqual(
        expect.objectContaining({
          phase: 'failed',
          reason: 'unconfirmed',
          advisory: [
            expect.objectContaining({
              signer: s.carolID.id,
              verdict: expect.objectContaining({ verdict: 'refused', reason: 'policy' }),
            }),
          ],
        }),
      )
    } else {
      expect(s.bobGroup().epoch).toBe(s.aliceGroup().epoch)
      expect(s.events.some((event) => event.phase === 'failed')).toBe(false)
    }
  },
)

test.each(['policy', 'invalid'] as const)(
  'real adapter classifies external recovery rejection as %s',
  async (reason) => {
    const s = await setup({ deadlineMs: 10_000 })
    const original = s.aliceGroup()
    if (reason === 'policy') {
      const rejector = await GroupHandle.create({
        state: original.state,
        context: original.context,
        credential: original.credential,
        commitPolicy: () => 'reject',
        crypto,
      })
      await rejector.bootstrapLedger({ tokens: original.ledgerTokens })
      await expect(
        s.aliceAccess.replace(rejector, undefined, undefined, testAdmission),
      ).resolves.toBeUndefined()
    } else {
      const { lowLevelExternal } = await import(
        new URL('../../../packages/mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
      )
      const malformed = await lowLevelExternal({
        group: original,
        identity: s.bobID,
        resync: false,
      })
      const apply = s.bobMLS.applyRecovery.bind(s.bobMLS)
      vi.spyOn(s.bobMLS, 'applyRecovery').mockImplementation(async (...args) => {
        const pending = await apply(...args)
        if (pending == null || 'renewalRequired' in pending) return pending
        return { ...pending, commit: malformed }
      })
    }
    const process = vi.spyOn(s.aliceMLS, 'processCommit')
    expect((await s.bob.recover()).advanced).toBe(false)
    expect(process).toHaveReturned()
    expect(await process.mock.results[0]?.value).toMatchObject({ advanced: false, refusal: reason })
    expect(s.events).toContainEqual(
      expect.objectContaining({
        phase: 'failed',
        reason: 'refused',
        refusal: reason,
        responder: s.aliceID.id,
      }),
    )
    expect(s.bobGroup()).toBe(s.initial)
    expect(s.aliceGroup().epoch).toBe(original.epoch)
  },
)

test('a lost verdict is retransmitted using the cached seal', async () => {
  const s = await setup({ deadlineMs: 10_000 })
  const publish = s.aliceConnection.publish.bind(s.aliceConnection)
  let lost = false
  const verdicts: Array<Uint8Array> = []
  s.aliceConnection.publish = async (value) => {
    if (decodeHandshakeFrame(value.payload).kind === HANDSHAKE_KIND.recoveryVerdict) {
      verdicts.push(value.payload)
      if (!lost) {
        lost = true
        return publish({ ...value, payload: new Uint8Array([0]) })
      }
    }
    return publish(value)
  }
  expect((await s.bob.recover()).advanced).toBe(true)
  expect(verdicts.length).toBeGreaterThanOrEqual(2)
  expect(verdicts[1]).toEqual(verdicts[0])
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.commit)).toHaveLength(1)
})

test('a signed blob-negative verdict remains advisory before the genuine confirmation', async () => {
  const s = await setup({ deadlineMs: 10_000 })
  const confirmation = gate()
  cleanup.push(async () => confirmation.release())
  let openedNegative = false
  const open = s.bobMLS.openRecoveryVerdict.bind(s.bobMLS)
  vi.spyOn(s.bobMLS, 'openRecoveryVerdict').mockImplementation(async (...args) => {
    const opened = await open(...args)
    if (opened?.verdict.verdict === 'refused') openedNegative = true
    return opened
  })
  const publish = s.bobConnection.publish.bind(s.bobConnection)
  let injected = false
  vi.spyOn(s.bobConnection, 'publish').mockImplementation(async (params) => {
    const frame = decodeHandshakeFrame(params.payload)
    if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest && !injected) {
      injected = true
      const request = decodeRecoveryConfirmRequest(frame.payload)
      const sealed = await sealRecoveryVerdict({
        group: s.aliceGroup(),
        identity: s.aliceID,
        request: new TextDecoder().decode(request.request),
        verdict: {
          groupID: s.initial.groupID,
          requestID: request.requestID,
          position: request.position,
          commitDigest: request.commitDigest,
          verdict: 'refused',
          reason: 'invalid',
        },
      })
      await s.aliceConnection.publish({
        senderDID: s.aliceID.id,
        topicID: params.topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryVerdict,
          payload: encodeRecoveryVerdict({ requestID: request.requestID, sealed }),
        }),
      })
      await vi.waitFor(() => expect(openedNegative).toBe(true))
      // An adverse verdict would settle after one confirmation timeout.
      await new Promise((resolve) => setTimeout(resolve, 120))
      confirmation.release()
    }
    if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest) await confirmation.promise
    return publish(params)
  })
  expect((await s.bob.recover()).advanced).toBe(true)
  expect(openedNegative).toBe(true)
  expect(s.events.some((event) => event.phase === 'failed')).toBe(false)
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.commit)).toHaveLength(1)
  expect(s.bobGroup().epoch).toBe(s.aliceGroup().epoch)
})

test.each(['re-encoded no-entry', 'valid swapped named-entry'] as const)(
  'real own %s copy lands saved work once and agrees with the receiver',
  async (copy) => {
    const s = await createCapturedRecoveryFixture()
    cleanup.push(() => s.close())
    const _access = await s.alice.fixture.registry.access(s.alice.key.groupID)
    const source = await s.alice.fixture.restoreHostSender(s.alice.key.groupID)
    const token = await signLedgerEntry({
      identity: s.alice.identity,
      entry: {
        type: 'note',
        groupID: source.groupID,
        subject: s.alice.identity.id,
        value: 'recognised work',
      },
    })
    s.real.bodies.set(ledgerEntryDigest(token), token)
    const key = await deriveEntryKey({ handle: source })
    let savedDigest: string | undefined
    let savedPayloadDigest: string | undefined
    let deliveries = 0
    const publish = s.hub.publish.bind(s.hub)
    vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      if (
        params.senderDID !== s.alice.identity.id ||
        params.topicID !== s.topicID ||
        params.retain !== 'log'
      )
        return publish(params)
      deliveries++
      const saved = (await s.alice.control.load()).commitOnce
      expect(saved).not.toBeNull()
      savedDigest = saved?.digest
      savedPayloadDigest = saved?.payloadDigest
      const frame = decodeCommitFrame(decodeHandshakeFrame(params.payload).payload)
      const original = frame.commit
      if ((original[4] ?? 64) >= 64) throw new Error('Fixture requires a short MLS group ID')
      const commit =
        copy === 're-encoded no-entry'
          ? new Uint8Array([
              ...original.subarray(0, 4),
              0x40,
              original[4] ?? 0,
              ...original.subarray(5),
            ])
          : original
      const blob =
        copy === 'valid swapped named-entry'
          ? sealEntries({ key, entries: encodeLedgerEntries(['unrelated body', token]) })
          : new Uint8Array([99, 42])
      return publish({
        ...params,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({ commit, sealedEntries: blob }),
        }),
      })
    })
    const request = operationRequest('rotation', {
      tokens: copy === 'valid swapped named-entry' ? [token] : [],
    })
    expect((await s.alice.peer.commit(request)).position).toBeTypeOf('string')
    expect((await s.alice.control.load()).outcomes).toContainEqual(
      expect.objectContaining({ opID: request.id, kind: 'landed' }),
    )
    await s.bob.peer.replay()
    expect(deliveries).toBe(1)
    expect((await s.alice.control.load()).applied).toContainEqual(
      expect.objectContaining({
        opID: request.id,
        digest: savedDigest,
        payloadDigest: savedPayloadDigest,
      }),
    )
    const own = await s.alice.fixture.safety().epochAuthenticator(s.alice.key)
    const received = await s.bob.fixture.safety().epochAuthenticator(s.bob.key)
    expect(own?.authenticator).toEqual(received?.authenticator)
    expect(await s.alice.mls.readEpoch()).toBe(Number(source.epoch) + 1)
    if (copy === 'valid swapped named-entry') expect(await s.bob.mls.getLedger()).toContain(token)
    expect((await s.alice.control.load()).forkHalt).toBeNull()
    expect((await s.bob.control.load()).controlHold).toBeNull()
  },
)

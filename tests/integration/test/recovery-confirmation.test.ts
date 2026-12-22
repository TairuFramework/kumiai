import { createNapiCrypto } from '@kokuin/crypto-napi'
import type { MultiKeyIdentity } from '@kokuin/token'
import type { AuthorizeHook } from '@kumiai/hub-server'
import {
  commitInvite,
  confirmationTag,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  ledgerEntryDigest,
  processWelcome,
  removeMember,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { independentPeer, sealRealRecoveryVerdict } from '@kumiai/mls-rpc-testing'
import {
  commitTopic,
  createGroupPeer,
  decodeHandshakeFrame,
  decodeRecoveryConfirmRequest,
  encodeHandshakeFrame,
  encodeRecoveryConfirmRequest,
  encodeRecoveryVerdict,
  type GroupPeer,
  HANDSHAKE_KIND,
  type RecoveryConfirmRequest,
  type RecoveryEvent,
} from '@kumiai/rpc'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'

import {
  chat,
  createMemoryAnchorStore,
  createMemoryAppCursorStore,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  encodeJournal,
  type Protocols,
} from './app-lane-e2e.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { deviceIdentity } from './fixtures/device.js'
import { drainUntil } from './fixtures/drain.js'
import { createWireHub } from './log-hub-over-wire.js'

const crypto = createNapiCrypto()

beforeAll(async () => {
  expect(crypto.backend).toBe('napi')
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

let pendingRequests = 0

async function trackRequest<T>(request: () => T | Promise<T>): Promise<T> {
  pendingRequests++
  try {
    return await request()
  } finally {
    pendingRequests--
  }
}

async function advanceWhenIdle(ms: number) {
  await drainUntil({ done: () => pendingRequests === 0, description: 'hub requests to settle' })
  await vi.advanceTimersByTimeAsync(ms)
}

function controlRecoveryClock() {
  const immediateTimeout = globalThis.setTimeout
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    shouldClearNativeTimers: true,
  })
  const timedTimeout = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    return delay === 0
      ? immediateTimeout(callback, delay, ...args)
      : timedTimeout(callback, delay, ...args)
  })
}

async function completeRecovery(recovery: ReturnType<GroupPeer<Protocols>['recover']>) {
  let settled = false
  const completion = recovery.finally(() => {
    settled = true
  })
  void completion.catch(() => {})
  await drainUntil({ done: () => settled, description: 'recovery settlement' })
  return completion
}

async function setup(
  options: {
    authorize?: AuthorizeHook
    third?: boolean
    deadlineMs?: number
    timeoutMs?: number
  } = {},
) {
  const hub = createWireHub({ authorize: options.authorize })
  const subscribes: Array<Promise<unknown>> = []
  const connect = (identity: MultiKeyIdentity) => {
    const connection = hub.connect(identity)
    const publish = connection.publish.bind(connection)
    connection.publish = (params) => trackRequest(() => publish(params))
    const fetchTopic = connection.fetchTopic.bind(connection)
    connection.fetchTopic = (params) => trackRequest(() => fetchTopic(params))
    const subscribe = connection.subscribe.bind(connection)
    connection.subscribe = (...args) => {
      const subscribed = trackRequest(() => subscribe(...args))
      subscribes.push(subscribed)
      return subscribed
    }
    return connection
  }
  const aliceID = await deviceIdentity({ crypto })
  const bobID = await deviceIdentity({ crypto })
  let aliceGroup = (
    await createGroup(
      fixtureOptions({ now: Date.now, identity: aliceID, groupID: 'confirmation', crypto }),
    )
  ).group
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bobID }))
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: aliceID,
    recipientDID: bobID.id,
    permission: 'member',
  })
  const added = await commitInvite({
    identity: aliceID,
    now: Date.now,
    group: aliceGroup,
    keyPackage: bundle.publicPackage,
    invite,
  })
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
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        crypto,
        resolveLedgerEntries: bobSlot.resolve,
      },
    })
  ).group
  const carolID = await deviceIdentity({ crypto })
  let carolGroup: GroupHandle | undefined
  if (options.third) {
    const material = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: carolID }),
    )
    const offered = await createInvite({
      group: aliceGroup,
      identity: aliceID,
      recipientDID: carolID.id,
      permission: 'member',
    })
    const commit = await commitInvite({
      identity: aliceID,
      now: Date.now,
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
        options: { resolveControllerChain: fixtureResolveControllerChain, crypto },
      })
    ).group
  }
  const initial = bobGroup
  const aliceAccess = simpleHandleAccess({
    handle: () => aliceGroup,
    adopt: (next) => {
      aliceGroup = next
    },
  })
  const bobAccess = simpleHandleAccess({
    handle: () => bobGroup,
    adopt: (next) => {
      bobGroup = next
    },
  })
  const aliceMLS = createGroupMLS({
    access: aliceAccess,
    identity: aliceID,
    entrySlot: createLedgerEntrySlot(),
  })
  const bobMLS = createGroupMLS({ access: bobAccess, identity: bobID, entrySlot: bobSlot })
  const aliceConnection = connect(aliceID)
  const bobConnection = connect(bobID)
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
  type PeerParams = {
    identity: typeof aliceID
    access: typeof aliceAccess
    mls: typeof aliceMLS
    connection: typeof aliceConnection
  }

  function peer({ identity, access, mls, connection }: PeerParams) {
    return createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      hub: connection,
      crypto: createGroupCrypto({ access }),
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
      recoveryJournal: createMemoryRecoveryJournal(),
      journal: createMemoryCommitJournal(),
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      adoptJournalled: async () => {},
      onRecovery: (event) => {
        events.push(event)
      },
      onStrand: (event) => {
        strands.push(event)
      },
      recovery: {
        timeoutMs: options.timeoutMs ?? 1000,
        deadlineMs: options.deadlineMs ?? 450,
        getDelayMs: () => 0,
      },
    })
  }
  const alice = peer({
    identity: aliceID,
    access: aliceAccess,
    mls: aliceMLS,
    connection: aliceConnection,
  })
  const bob = peer({ identity: bobID, access: bobAccess, mls: bobMLS, connection: bobConnection })
  const carolAccess =
    carolGroup == null
      ? undefined
      : simpleHandleAccess({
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
          access: carolAccess,
          identity: carolID,
          entrySlot: createLedgerEntrySlot(),
        })
  const carol =
    carolMLS == null || carolAccess == null
      ? undefined
      : peer({
          identity: carolID,
          access: carolAccess,
          mls: carolMLS,
          connection: connect(carolID),
        })
  cleanup.push(async () => {
    await Promise.all([alice.dispose(), bob.dispose(), carol?.dispose()])
    await hub.dispose()
  })
  await Promise.all([alice.resync(), bob.resync(), carol?.resync()])
  await Promise.all(subscribes)
  return {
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
  const s = await setup({ authorize: () => true, deadlineMs: 10_000, timeoutMs: 60 })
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
  await drainUntil({
    done: () => sealing.mock.calls.length > 0,
    description: 'survivor confirmation',
  })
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
    retain: 'log',
  })
  await drainUntil({ done: () => pulledWakeup, description: 'pending recovery commit pull' })
  await s.bob.resync()
  expect(s.strands).toHaveLength(0)
  expect(s.bobGroup()).toBe(s.initial)
  pause.release()
  expect(await completeRecovery(recovery)).toEqual({ advanced: true, reenact: [] })
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.recoveryRequest)).toHaveLength(1)
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.commit)).toHaveLength(1)
  expect(
    s
      .aliceGroup()
      .listMembers()
      .filter((member) => member.id === s.bobID.id),
  ).toHaveLength(1)
  await s.bob.protocol('chat').dispatch('chat/posted', { data: { text: 'confirmed delivery' } })
  await drainUntil({
    done: () => s.received.includes('confirmed delivery'),
    description: 'confirmed delivery',
  })
})

test('lost confirmations through the deadline leave an orphan which the next rejoin collects', async () => {
  controlRecoveryClock()
  const s = await setup({ authorize: () => true, timeoutMs: 60 })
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
  await drainUntil({ done: () => dropped, description: 'recovery request drop' })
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
  await drainUntil({
    done: () => s.events.some((event) => event.phase === 'succeeded'),
    description: 'recovery success event',
  })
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
  const s = await setup({ authorize: () => true, third: true, deadlineMs: 10_000, timeoutMs: 60 })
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
  await drainUntil({ done: () => waiting, description: 'Bob recovery head read' })
  const alice = await completeRecovery(s.alice.recover())
  pause.release()
  const bob = await completeRecovery(recoveringBob)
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
  await drainUntil({
    done: () => s.received.includes('both confirmed'),
    description: 'both confirmed delivery',
  })
})

test('stale GroupInfo is superseded and retried without adopting the stale candidate', async () => {
  controlRecoveryClock()
  const s = await setup({ authorize: () => true, deadlineMs: 10_000, timeoutMs: 60 })
  const source = s.aliceGroup()
  const stalePort = createGroupMLS({
    access: simpleHandleAccess({ handle: () => source, adopt: () => {} }),
    identity: s.aliceID,
    entrySlot: createLedgerEntrySlot(),
  })
  const carol = await deviceIdentity({ crypto })
  const material = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
  const offered = await createInvite({
    group: source,
    identity: s.aliceID,
    recipientDID: carol.id,
    permission: 'member',
  })
  await s.alice.commit({
    build: async () => {
      const rotated = await commitInvite({
        identity: s.aliceID,
        now: Date.now,
        group: source,
        keyPackage: material.publicPackage,
        invite: offered.invite,
      })
      return {
        commit: rotated.commitMessage,
        tokens: [],
        bodies: offered.invite.ledgerEntries,
        kind: 'invite',
        journal: encodeJournal(rotated.newGroup),
        hubWitness: null,
        onDiscarded: () => {},
        onAccepted: () => guardedReplace({ access: s.aliceAccess, next: rotated.newGroup }),
      }
    },
  })
  const seal = s.aliceMLS.sealGroupInfo.bind(s.aliceMLS)
  vi.spyOn(s.aliceMLS, 'sealGroupInfo')
    .mockImplementationOnce((request) => stalePort.sealGroupInfo(request))
    .mockImplementation(seal)
  const adopted: Array<number> = []
  const replace = s.bobAccess.replace.bind(s.bobAccess)
  vi.spyOn(s.bobAccess, 'replace').mockImplementation(async ({ next: group, guard }) => {
    adopted.push(Number(group.epoch))
    await replace({ next: group, guard })
  })
  let supersededOpened = false
  const open = s.bobMLS.openRecoveryVerdict.bind(s.bobMLS)
  vi.spyOn(s.bobMLS, 'openRecoveryVerdict').mockImplementation(async (...args) => {
    const opened = await open(...args)
    if (opened?.verdict.verdict === 'superseded') supersededOpened = true
    return opened
  })
  let settled = false
  const recovery = s.bob.recover().finally(() => {
    settled = true
  })
  void recovery.catch(() => {})
  await drainUntil({ done: () => supersededOpened, description: 'superseded ledger open' })
  await vi.advanceTimersByTimeAsync(60)
  await drainUntil({ done: () => settled, description: 'recovery settlement' })
  expect((await recovery).advanced).toBe(true)
  expect(adopted).toEqual([3])
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.commit)).toHaveLength(2)
  expect(
    s
      .aliceGroup()
      .listMembers()
      .filter((member) => member.id === s.bobID.id),
  ).toHaveLength(1)
})

test('an invalid verdict envelope and a copied request for another position suppress nothing', async () => {
  const s = await setup({ authorize: () => true, deadlineMs: 10_000 })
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
  const s = await setup({ authorize: () => true, timeoutMs: 60 })
  const outsider = await deviceIdentity({ crypto })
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
    const refusal = { ...verdict, verdict: 'refused', reason: 'policy' }
    return sealRealRecoveryVerdict({
      member: {
        identity: outsider,
        handle: s.aliceGroup(),
        peer: await independentPeer(
          fixtureOptions({
            identity: outsider,
            lifetime: {
              notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
              notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
            },
          }),
        ),
      },
      request,
      verdict: refusal,
    })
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
  await drainUntil({ done: () => refusalOpened, description: 'refusal ledger open' })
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
  await vi.advanceTimersByTimeAsync(450)
  expect((await completeRecovery(s.bob.recover())).advanced).toBe(true)
})

test('a ratchet of the old handle while pending invalidates adoption on revalidation', async () => {
  const s = await setup({ authorize: () => true, deadlineMs: 10_000 })
  const source = s.aliceGroup()
  const carol = await deviceIdentity({ crypto })
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
  const offered = await createInvite({
    group: source,
    identity: s.aliceID,
    recipientDID: carol.id,
    permission: 'member',
  })
  const alternative = await commitInvite({
    identity: s.aliceID,
    now: Date.now,
    group: source,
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
          resolveLedgerEntries: async (ids) =>
            ids.map((id) => {
              const token = alternative.newGroup.ledgerTokens.find(
                (token) => ledgerEntryDigest(token) === id,
              )
              if (token == null) throw new Error('No alternative entry')
              return token
            }),
        },
      })
    ).advanced,
  ).toBe(true)
  const oldRatchet = s.bobGroup()
  pause.release()
  expect((await pending).advanced).toBe(false)
  expect(s.bobGroup()).toBe(oldRatchet)
  expect(s.events).toContainEqual(
    expect.objectContaining({ phase: 'failed', reason: 'unconfirmed' }),
  )
})

test('confirmation requests received during another recovery preflight pull after the lane releases', async () => {
  controlRecoveryClock()
  const s = await setup({ authorize: () => true, third: true, deadlineMs: 10_000, timeoutMs: 60 })
  const pause = gate()
  cleanup.push(async () => pause.release())
  const prepare = s.bobMLS.prepareRecovery.bind(s.bobMLS)
  const preparing = vi.spyOn(s.bobMLS, 'prepareRecovery').mockImplementationOnce(async () => {
    await pause.promise
    return prepare()
  })
  const bob = s.bob.recover()
  void bob.catch(() => {})
  await drainUntil({
    done: () => preparing.mock.calls.length > 0,
    description: 'Bob recovery preflight',
  })
  expect((await completeRecovery(s.alice.recover())).advanced).toBe(true)
  pause.release()
  await completeRecovery(bob)
  expect((await completeRecovery(s.bob.recover())).advanced).toBe(true)
  await s.alice.resync()
  expect(s.aliceGroup().epoch).toBe(s.bobGroup().epoch)
})

test.each(['policy', 'invalid'] as const)(
  'authoritative %s refusal holds until explicit recovery',
  async (reason) => {
    const s = await setup({ authorize: () => true, deadlineMs: 10_000 })
    const process = s.aliceMLS.processCommit.bind(s.aliceMLS)
    vi.spyOn(s.aliceMLS, 'processCommit').mockImplementation(async () => {
      const epoch = await s.aliceMLS.readEpoch()
      return { advanced: false, epochBefore: epoch, epochAfter: epoch, refusal: reason }
    })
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
    expect((await s.bob.recover()).advanced).toBe(true)
  },
)

test.each([false, true])(
  'a removed last-known signer is advisory with survivors silent: %s',
  async (silent) => {
    const s = await setup({
      authorize: () => true,
      third: true,
      deadlineMs: silent ? 2000 : 10_000,
    })
    const removedGroup = s.carolGroup()
    if (removedGroup == null || s.carol == null) throw new Error('Missing third member')
    await s.carol.dispose()
    const leaf = s.aliceGroup().findMemberLeafIndex(s.carolID.id)
    if (leaf == null) throw new Error('Missing removed leaf')
    const removal = await removeMember({
      identity: s.aliceID,
      group: s.aliceGroup(),
      leafIndex: leaf,
    })
    await guardedReplace({ access: s.aliceAccess, next: removal.newGroup })
    expect(s.bobGroup().findMemberLeafIndex(s.carolID.id)).toBeDefined()
    expect(s.aliceGroup().findMemberLeafIndex(s.carolID.id)).toBeUndefined()
    const publish = s.bobConnection.publish.bind(s.bobConnection)
    let injected = false
    s.bobConnection.publish = async (value) => {
      const frame = decodeHandshakeFrame(value.payload)
      if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest && !injected) {
        injected = true
        const request = decodeRecoveryConfirmRequest(frame.payload)
        const sealed = await sealRealRecoveryVerdict({
          member: {
            identity: s.carolID,
            handle: removedGroup,
            peer: await independentPeer(
              fixtureOptions({
                identity: s.carolID,
                lifetime: {
                  notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
                  notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
                },
              }),
            ),
          },
          request: request.request,
          verdict: {
            groupID: removedGroup.groupID,
            requestID: request.requestID,
            position: request.position,
            commitDigest: request.commitDigest,
            verdict: 'refused',
            reason: 'policy',
          },
        })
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
      const publishVerdict = s.aliceConnection.publish.bind(s.aliceConnection)
      s.aliceConnection.publish = async (value) => {
        const frame = decodeHandshakeFrame(value.payload)
        if (frame.kind === HANDSHAKE_KIND.recoveryVerdict) {
          const { sealed, requestID } = (await import('@kumiai/rpc')).decodeRecoveryVerdict(
            frame.payload,
          )
          const opened = await s.bobMLS.openRecoveryVerdict({ sealed, requestID })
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
  'real adapter refuses external recovery rejected by %s checks',
  async (reason) => {
    const s = await setup({ authorize: () => true, deadlineMs: 10_000 })
    const original = s.aliceGroup()
    if (reason === 'policy') {
      const rejector = original.clone()
      const process = rejector.processMessage.bind(rejector)
      vi.spyOn(rejector, 'processMessage').mockImplementation((params) =>
        process({ ...params, commitPolicy: () => 'reject' }),
      )
      await guardedReplace({ access: s.aliceAccess, next: rejector })
    } else {
      const { lowLevelExternal } = await import('./fixtures/lifecycle.js')
      const malformed = await lowLevelExternal({
        group: original,
        identity: s.bobID,
        resync: false,
      })
      const header = await original.readCommitHeader(malformed)
      expect(header?.external).toBe(true)
      expect(header?.committerDID).toBeUndefined()
      expect(await s.aliceMLS.processCommit({ commit: malformed, context: {} })).toMatchObject({
        advanced: false,
        refusal: 'invalid',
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
    if (reason === 'policy') {
      expect(process).toHaveReturned()
      expect(await process.mock.results[0]?.value).toMatchObject({
        advanced: false,
        refusal: reason,
      })
      expect(s.events).toContainEqual(
        expect.objectContaining({
          phase: 'failed',
          reason: 'refused',
          refusal: reason,
          responder: s.aliceID.id,
        }),
      )
    } else {
      expect(process).not.toHaveBeenCalled()
      expect(s.events).toContainEqual(
        expect.objectContaining({ phase: 'failed', reason: 'unconfirmed' }),
      )
    }
    expect(s.bobGroup()).toBe(s.initial)
    expect(s.aliceGroup().epoch).toBe(original.epoch)
  },
)

test('a lost verdict is retransmitted using the cached seal', async () => {
  const s = await setup({ authorize: () => true, deadlineMs: 10_000 })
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

test('an expired unconfirmed request recovers after the responder advances without a restart', async () => {
  controlRecoveryClock()
  const s = await setup({ authorize: () => true, timeoutMs: 60 })
  const publish = s.aliceConnection.publish.bind(s.aliceConnection)
  let dropping = true
  let verdicts = 0
  s.aliceConnection.publish = async (value) => {
    if (decodeHandshakeFrame(value.payload).kind === HANDSHAKE_KIND.recoveryVerdict) {
      verdicts++
      if (dropping) return publish({ ...value, payload: new Uint8Array([0]) })
    }
    return publish(value)
  }
  const first = s.bob.recover()
  await drainUntil({ done: () => verdicts > 0, description: 'first lost verdict' })
  await vi.advanceTimersByTimeAsync(450)
  expect((await first).advanced).toBe(false)
  const identity = await deviceIdentity({ crypto })
  const material = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity }))
  const offered = await createInvite({
    group: s.aliceGroup(),
    identity: s.aliceID,
    recipientDID: identity.id,
    permission: 'member',
  })
  await s.alice.commit({
    build: async () => {
      const rotated = await commitInvite({
        identity: s.aliceID,
        now: Date.now,
        group: s.aliceGroup(),
        keyPackage: material.publicPackage,
        invite: offered.invite,
      })
      return {
        commit: rotated.commitMessage,
        tokens: [],
        bodies: offered.invite.ledgerEntries,
        kind: 'invite',
        journal: encodeJournal(rotated.newGroup),
        hubWitness: null,
        onDiscarded: () => {},
        onAccepted: () => guardedReplace({ access: s.aliceAccess, next: rotated.newGroup }),
      }
    },
  })
  for (let elapsed = 0; elapsed < 121_000; elapsed += 1_000) await advanceWhenIdle(1_000)
  dropping = false
  const requests = () =>
    s.published.filter((kind) => kind === HANDSHAKE_KIND.recoveryRequest).length
  expect(requests()).toBe(1)
  let expired = false
  const expiring = s.bob.recover().finally(() => {
    expired = true
  })
  void expiring.catch(() => {})
  await drainUntil({
    done: async () => {
      if (!expired && requests() === 1) await advanceWhenIdle(10)
      return expired
    },
    description: 'unconfirmed recovery expires',
  })
  expect((await expiring).advanced).toBe(false)
  expect((await completeRecovery(s.bob.recover())).advanced).toBe(true)
  expect(requests()).toBe(2)
  expect(s.bobGroup().epoch).toBe(s.aliceGroup().epoch)
  expect(s.events.some((event) => event.phase === 'succeeded')).toBe(true)
  expect(s.published.filter((kind) => kind === HANDSHAKE_KIND.commit)).toHaveLength(2)
})

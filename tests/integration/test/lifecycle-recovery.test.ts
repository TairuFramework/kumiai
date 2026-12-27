import { audienceConfirmation } from '@kokuin/capability'
import {
  type ControllerLog,
  createAdd,
  digestOf,
  epochHeads,
  foldLog,
  type SignedEvent,
} from '@kokuin/controller'
import { encodePublicKey, type MultiKeyIdentity, stringifyToken } from '@kokuin/token'
import {
  type ControllerBinding,
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type DeviceRegistry,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  parseMLSCredentialIdentity,
  processWelcome,
  publishControllerLog,
  recordedController,
  renewLeaf,
  revokeWithProof,
  signLedgerEntry,
  type TreeView,
  verifyLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  type HandleAccess,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import {
  commitTopic,
  createGroupPeer,
  encodeCommitFrame,
  encodeHandshakeFrame,
  type GroupMLS,
  HANDSHAKE_KIND,
  type RecoveryEvent,
} from '@kumiai/rpc'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import {
  chat,
  createMemoryAnchorStore,
  createMemoryAppCursorStore,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  type Protocols,
} from './app-lane-e2e.js'
import {
  fixtureExternalOptions,
  fixtureOptions,
  fixtureRecoveryBinding,
  fixtureToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { attestPublicGroupInfo } from './fixtures/recovery-wire.js'
import { createWireHub, type WireHub } from './log-hub-over-wire.js'

const fixture = (await import('./fixtures/lifecycle.js')) as {
  inception: SignedEvent
  agent: (byte: number) => Promise<MultiKeyIdentity>
  controllerID: string
  controllerSeed: Uint8Array
  resetPrefix: () => Promise<Array<SignedEvent>>
  oversizedBinding: (params: {
    identity: MultiKeyIdentity
    iat: number
    exp: number
  }) => Promise<ControllerBinding>
  timedBinding: (params: {
    identity: MultiKeyIdentity
    iat: number
    exp: number
    parent?: string
    issuer?: MultiKeyIdentity
    prefix?: Array<SignedEvent>
  }) => Promise<ControllerBinding>
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

type Setup = {
  alice: MultiKeyIdentity
  bob: MultiKeyIdentity
  cached: ControllerBinding
  mls: GroupMLS
  responder: GroupMLS
  access: HandleAccess
  aliceGroup: () => GroupHandle
  bobGroup: () => GroupHandle
  installAlice: (next: GroupHandle) => void
}

async function setup(
  host?: (request: {
    groupID: string
    controllerID: string
    current: ControllerBinding
  }) => Promise<ControllerBinding | null>,
  options: { bobIat?: number; clock?: number; aliceExp?: number } = {},
): Promise<Setup> {
  vi.spyOn(Date, 'now').mockReturnValue((options.clock ?? 150) * 1000)
  const alice = await fixture.agent(41)
  const bob = await fixture.agent(61)
  let aliceGroup = (
    await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'lifecycle-recovery',
        controllerLog: { chain: [fixture.inception], events: [] },
        controller: await fixture.timedBinding({
          identity: alice,
          iat: 100,
          exp: options.aliceExp ?? 200,
        }),
      }),
    )
  ).group
  const cached = await fixture.timedBinding({ identity: bob, iat: options.bobIat ?? 100, exp: 200 })
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: bob, controller: cached }),
  )
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: alice,
    recipientDID: bob.id,
  })
  const added = await commitInvite({
    identity: alice,
    now: Date.now,
    group: aliceGroup,
    keyPackage: bundle.publicPackage,
    invite,
  })
  aliceGroup = added.newGroup
  const slot = createLedgerEntrySlot()
  let bobGroup = (
    await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: slot.resolve,
      },
    })
  ).group
  const access = simpleHandleAccess({
    handle: () => bobGroup,
    adopt: (next) => {
      bobGroup = next
    },
  })
  const mls = createGroupMLS({
    access,
    identity: bob,
    entrySlot: slot,
    recoveryBinding: fixtureRecoveryBinding(host),
  })
  const responder = createGroupMLS({
    access: simpleHandleAccess({
      handle: () => aliceGroup,
      adopt: (next) => {
        aliceGroup = next
      },
    }),
    identity: alice,
    entrySlot: createLedgerEntrySlot(),
  })
  return {
    alice,
    bob,
    cached,
    mls,
    responder,
    access,
    aliceGroup: () => aliceGroup,
    bobGroup: () => bobGroup,
    installAlice: (next: GroupHandle) => {
      aliceGroup = next
    },
  }
}

async function installFloor(s: Setup, time: number): Promise<GroupHandle> {
  const elevated = await renewLeaf(
    fixtureOptions({
      identity: s.alice,
      now: Date.now,
      group: s.aliceGroup(),
      binding: await fixture.timedBinding({ identity: s.alice, iat: time, exp: time + 100 }),
    }),
  )
  const trusted = await fixture.agent(65)
  const parent = await fixture.timedBinding({ identity: trusted, iat: 90, exp: time + 200 })
  const delegated = await fixture.timedBinding({
    identity: s.alice,
    iat: time,
    exp: time + 100,
    parent: fixtureToken(parent.capabilityDigest),
    issuer: trusted,
  })
  const lowered = await renewLeaf(
    fixtureOptions({
      identity: s.alice,
      now: Date.now,
      group: elevated.newGroup,
      binding: delegated,
    }),
  )
  expect(lowered.newGroup.registry.controllers.get(fixture.controllerID)?.timeFloor).toBe(time)
  return lowered.newGroup
}

function recoveryPeer(params: {
  hub: WireHub
  identity: MultiKeyIdentity
  access: HandleAccess
  mls: GroupMLS
  onRecovery?: (event: RecoveryEvent) => void
  deadlineMs?: number
  timeoutMs?: number
}) {
  const { hub, identity, access, mls, onRecovery } = params
  return createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    hub: hub.connect(identity),
    crypto: createGroupCrypto({ access }),
    mls,
    localDID: identity.id,
    recoveryJournal: createMemoryRecoveryJournal(),
    journal: createMemoryCommitJournal(),
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    protocols: { chat },
    handlers: {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
    },
    adoptJournalled: async () => {},
    onRecovery,
    recovery: {
      timeoutMs: params.timeoutMs ?? 100,
      deadlineMs: params.deadlineMs ?? 1000,
      getDelayMs: () => 0,
    },
  })
}

async function buildRecovery(s: Setup) {
  const request = await s.mls.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'bound-recovery',
  })
  return s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID: 'bound-recovery',
  })
}

test('recovery reuses a valid cached binding without consulting the host', async () => {
  const host = vi.fn(async () => null)
  const s = await setup(host)
  expect(await s.mls.prepareRecovery()).toBe('ready')
  const pending = await buildRecovery(s)
  expect(pending).not.toBeNull()
  if (pending == null || 'renewalRequired' in pending) throw new Error('Expected pending recovery')
  expect(s.bobGroup().epoch).toBe(1n)
  await s.aliceGroup().processMessage({ message: pending.commit })
  await pending.onAccepted()
  expect(s.bobGroup().epoch).toBe(s.aliceGroup().epoch)
  expect(host).toHaveBeenCalledTimes(0)
})

test('binding invalidation remembers the replacement leaf rather than a subsequently mutated host object', async () => {
  let offered: ControllerBinding
  const host = vi.fn(async () => offered)
  const s = await setup(host, { aliceExp: 500 })
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  offered = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
  expect(await s.mls.prepareRecovery()).toBe('ready')
  const pending = await buildRecovery(s)
  if (pending == null || 'renewalRequired' in pending) throw new Error('No bound candidate')
  vi.spyOn(Date, 'now').mockReturnValue(270_000)
  offered.capabilityDigest = (
    await fixture.timedBinding({ identity: s.bob, iat: 260, exp: 360 })
  ).capabilityDigest
  pending.markBindingUnusable()
  expect(await s.mls.prepareRecovery()).toBe('ready')
  expect(host).toHaveBeenCalledTimes(2)
})

test('recovery replaces an expired cached binding with one host call', async () => {
  let fresh: ControllerBinding
  const host = vi.fn(async () => fresh)
  const s = await setup(host)
  const recorded = await recordedController(s.bobGroup())
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  fresh = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
  expect(await s.mls.prepareRecovery()).toBe('ready')
  s.installAlice(await installFloor(s, 250))
  const pending = await buildRecovery(s)
  if (pending == null || 'renewalRequired' in pending) throw new Error('Expected pending recovery')
  const retained = pending as typeof pending & {
    sourceTree: TreeView
    group: GroupHandle
    groupInfo: Uint8Array
    knownRegistry: DeviceRegistry
    replyLedger: Array<string>
    signer: string
  }
  const source = retained.sourceTree.leaf(1)
  if (source == null) throw new Error('Missing source leaf')
  expect(
    fixtureToken(parseMLSCredentialIdentity(source.identity).controller?.capabilityDigest),
  ).toBe(fixtureToken(s.cached.capabilityDigest))
  expect(retained.groupInfo).toBeInstanceOf(Uint8Array)
  expect(retained.group).not.toBe(s.bobGroup())
  expect(retained.knownRegistry.controllers.get(fixture.controllerID)?.timeFloor).toBe(250)
  expect(retained.replyLedger).toEqual(s.aliceGroup().ledgerTokens)
  expect(
    await Promise.all(retained.replyLedger.map((token) => verifyLedgerEntry({ token }))),
  ).toMatchObject([
    { entry: { value: { op: 'seed' } } },
    { entry: { value: { op: 'clock', time: 250 } } },
  ])
  expect(retained.replyLedger).toHaveLength(2)
  expect(retained.signer).toBe(s.alice.id)
  await s.aliceGroup().processMessage({ message: pending.commit })
  await pending.onAccepted()
  expect(host).toHaveBeenCalledTimes(1)
  expect(host).toHaveBeenCalledWith({
    groupID: 'lifecycle-recovery',
    controllerID: fixture.controllerID,
    current: s.cached,
    recorded,
  })
  expect(recorded).toMatchObject({ head: { sequence: 0 }, generation: 0 })
  expect(await s.mls.prepareRecovery()).toBe('ready')
  expect(host).toHaveBeenCalledTimes(1)
})

test.each(['absent', 'null', 'expired', 'foreign', 'lower-time'] as const)(
  'unusable %s recovery binding requires renewal before requesting GroupInfo',
  async (kind) => {
    let replacement: ControllerBinding | null = null
    const host = vi.fn(async () => replacement)
    const s = await setup(kind === 'absent' ? undefined : host)
    vi.spyOn(Date, 'now').mockReturnValue(250_000)
    replacement = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
    if (kind === 'null') replacement = null
    if (kind === 'expired') replacement = s.cached
    if (kind === 'foreign') replacement = { ...s.cached, id: 'did:kokuin:foreign' }
    if (kind === 'lower-time')
      replacement = await fixture.timedBinding({ identity: s.bob, iat: 90, exp: 350 })
    const requests = vi.spyOn(s.mls, 'createRecoveryRequest')
    expect(await s.mls.prepareRecovery()).toBe('renewal-required')
    expect(requests).toHaveBeenCalledTimes(0)
    expect(host).toHaveBeenCalledTimes(kind === 'absent' ? 0 : 1)
  },
)

test('a tree-lapsed present leaf can external-renew with a fresh binding', async () => {
  let fresh: ControllerBinding
  const host = vi.fn(async () => fresh)
  const s = await setup(host)
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: s.alice,
      now: Date.now,
      group: s.aliceGroup(),
      binding: await fixture.timedBinding({ identity: s.alice, iat: 250, exp: 350 }),
    }),
  )
  s.installAlice(renewed.newGroup)
  await s.bobGroup().processMessage({
    message: renewed.commitMessage,
    resolveCarriedTokens: async () => renewed.carriedTokens,
  })
  expect(s.bobGroup().sendAdmission()).toMatchObject({ admissible: false, reason: 'lapsed' })
  fresh = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
  await expect(
    commitLedgerEntries({
      identity: s.bob,
      group: s.bobGroup(),
      tokens: [
        await signLedgerEntry({
          identity: s.bob,
          entry: {
            groupID: 'lifecycle-recovery',
            type: 'note',
            subject: s.bob.id,
            value: 'lapsed',
          },
        }),
      ],
    }),
  ).rejects.toThrow()
  expect(await s.mls.prepareRecovery()).toBe('ready')
  const pending = await buildRecovery(s)
  if (pending == null || 'renewalRequired' in pending) throw new Error('Expected pending recovery')
  await s.aliceGroup().processMessage({ message: pending.commit })
  await pending.onAccepted()
  expect(s.bobGroup().sendAdmission().admissible).toBe(true)
})

test('a reply time floor prevents an external commit and asks the host at most once', async () => {
  const host = vi.fn(async () => null)
  const s = await setup(host)
  expect(await s.mls.prepareRecovery()).toBe('ready')
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  s.installAlice(await installFloor(s, 250))
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const before = s.bobGroup()
  expect(await buildRecovery(s)).toEqual({ renewalRequired: true })
  expect(s.bobGroup()).toBe(before)
  expect(host).toHaveBeenCalledTimes(1)
})

test('a responder floor refusal discards the candidate, requires renewal and invalidates the refused binding', async () => {
  let offered: ControllerBinding | null = null
  const host = vi.fn(async () => offered)
  const s = await setup(host)
  const hub = createWireHub({ authorize: () => true })
  const events: Array<RecoveryEvent> = []
  const aliceAccess = simpleHandleAccess({ handle: s.aliceGroup, adopt: s.installAlice })
  const alice = recoveryPeer({ hub, identity: s.alice, access: aliceAccess, mls: s.responder })
  const bob = recoveryPeer({
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    timeoutMs: 1000,
    deadlineMs: 10_000,
    onRecovery: (event) => {
      events.push(event)
    },
  })
  const before = s.bobGroup()
  vi.spyOn(s.responder, 'processCommit').mockResolvedValue({
    advanced: false,
    epochBefore: 1,
    epochAfter: 1,
    refusal: 'floor',
  })
  try {
    await Promise.all([alice.resync(), bob.resync()])
    expect((await bob.recover()).advanced).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'failed', reason: 'renewal-required' }),
    )
    expect(s.bobGroup()).toBe(before)
    offered = s.cached
    expect(await s.mls.prepareRecovery()).toBe('renewal-required')
    expect(host).toHaveBeenCalledTimes(1)
    offered = await fixture.timedBinding({ identity: s.bob, iat: 150, exp: 250 })
    expect(await s.mls.prepareRecovery()).toBe('ready')
    expect(host).toHaveBeenCalledTimes(2)
  } finally {
    await Promise.all([alice.dispose(), bob.dispose()])
    await hub.dispose()
  }
})

test('an authoritative invalid refusal holds automatic recovery until explicit recover', async () => {
  const s = await setup()
  const hub = createWireHub({ authorize: () => true })
  const events: Array<RecoveryEvent> = []
  const alice = recoveryPeer({
    hub,
    identity: s.alice,
    access: simpleHandleAccess({ handle: s.aliceGroup, adopt: s.installAlice }),
    mls: s.responder,
  })
  const bob = recoveryPeer({
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    timeoutMs: 1000,
    deadlineMs: 10_000,
    onRecovery: (event) => {
      events.push(event)
    },
  })
  const process = vi
    .spyOn(s.responder, 'processCommit')
    .mockResolvedValue({ advanced: false, epochBefore: 1, epochAfter: 1, refusal: 'invalid' })
  const requests = vi.spyOn(s.mls, 'createRecoveryRequest')
  try {
    await Promise.all([alice.resync(), bob.resync()])
    expect((await bob.recover()).advanced).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'failed', reason: 'refused', refusal: 'invalid' }),
    )
    const count = requests.mock.calls.length
    await bob.resync()
    expect(requests).toHaveBeenCalledTimes(count)
    process.mockRestore()
    expect((await bob.recover()).advanced).toBe(true)
  } finally {
    await Promise.all([alice.dispose(), bob.dispose()])
    await hub.dispose()
  }
})

test('renewal-required suppresses subsequent automatic triggers and explicit recover reopens one attempt', async () => {
  let fresh: ControllerBinding | null = null
  const host = vi.fn(async () => fresh)
  const s = await setup(host, { aliceExp: 350 })
  const hub = createWireHub({ authorize: () => true })
  const events: Array<RecoveryEvent> = []
  const aliceAccess = simpleHandleAccess({ handle: s.aliceGroup, adopt: s.installAlice })
  const aliceMLS = createGroupMLS({
    access: aliceAccess,
    identity: s.alice,
    entrySlot: createLedgerEntrySlot(),
  })
  const firstToken = await signLedgerEntry({
    identity: s.alice,
    entry: {
      groupID: 'lifecycle-recovery',
      type: 'note',
      subject: s.alice.id,
      value: 'first',
    },
  })
  const first = await commitLedgerEntries({
    identity: s.alice,
    group: s.aliceGroup(),
    tokens: [firstToken],
  })
  const second = await commitLedgerEntries({
    identity: s.alice,
    group: first.newGroup,
    tokens: [
      await signLedgerEntry({
        identity: s.alice,
        entry: {
          groupID: 'lifecycle-recovery',
          type: 'note',
          subject: s.alice.id,
          value: 'second',
        },
      }),
    ],
  })
  s.installAlice(second.newGroup)
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  const alicePeer = recoveryPeer({ hub, identity: s.alice, access: aliceAccess, mls: aliceMLS })
  const connection = hub.connect(await fixture.agent(75))
  const topicID = commitTopic(await s.mls.exportRecoverySecret())
  await connection.publish({
    senderDID: (await fixture.agent(75)).id,
    topicID,
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit: second.commitMessage, sealedEntries: new Uint8Array() }),
    }),
    retain: 'log',
  })
  const requests = vi.spyOn(s.mls, 'createRecoveryRequest')
  const bobPeer = recoveryPeer({
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    onRecovery: (event) => events.push(event),
  })
  try {
    await alicePeer.resync()
    await bobPeer.resync()
    await vi.waitFor(() =>
      expect(
        events.some((event) => event.phase === 'failed' && event.reason === 'renewal-required'),
      ).toBe(true),
    )
    expect(requests).toHaveBeenCalledTimes(0)
    expect(host).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 3; i++) await bobPeer.resync()
    expect(host).toHaveBeenCalledTimes(1)
    expect(requests).toHaveBeenCalledTimes(0)
    expect(
      (
        await s.mls.processCommit({
          commit: first.commitMessage,
          context: {
            resolveLedgerEntries: async () => [firstToken],
          },
        })
      ).advanced,
    ).toBe(true)
    const third = await commitLedgerEntries({
      identity: s.alice,
      group: s.aliceGroup(),
      tokens: [
        await signLedgerEntry({
          identity: s.alice,
          entry: {
            groupID: 'lifecycle-recovery',
            type: 'note',
            subject: s.alice.id,
            value: 'third',
          },
        }),
      ],
    })
    await guardedReplace({ access: aliceAccess, next: third.newGroup })
    await connection.publish({
      senderDID: (await fixture.agent(75)).id,
      topicID,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({
          commit: third.commitMessage,
          sealedEntries: new Uint8Array(),
        }),
      }),
      retain: 'log',
    })
    await bobPeer.resync()
    await vi.waitFor(() => expect(host).toHaveBeenCalledTimes(2))
    expect(requests).toHaveBeenCalledTimes(0)
    fresh = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
    expect(await bobPeer.recover()).toMatchObject({ advanced: true })
    expect(host).toHaveBeenCalledTimes(3)
    expect(
      events.filter((event) => event.phase === 'started' && event.trigger === 'consumer'),
    ).toHaveLength(1)
    expect(
      s
        .bobGroup()
        .listMembers()
        .filter((leaf) => leaf.id === s.bob.id),
    ).toHaveLength(1)
  } finally {
    await bobPeer.dispose()
    await alicePeer.dispose()
    await hub.dispose()
  }
}, 10_000)

test('a correctly signed reply with a ledger that misses the GroupInfo head returns null', async () => {
  const s = await setup()
  const entry = await signLedgerEntry({
    identity: s.alice,
    entry: {
      groupID: 'lifecycle-recovery',
      type: 'note',
      subject: s.alice.id,
      value: 'authenticated-ledger',
    },
  })
  s.installAlice(
    (await commitLedgerEntries({ identity: s.alice, group: s.aliceGroup(), tokens: [entry] }))
      .newGroup,
  )
  expect(await s.mls.prepareRecovery()).toBe('ready')
  vi.spyOn(s.aliceGroup(), 'getLedger').mockResolvedValue([])
  expect(await buildRecovery(s)).toBeNull()
  expect(s.bobGroup().epoch).toBe(1n)
})

test('standard group preparation never calls the lifecycle binding host', async () => {
  const identity = await fixture.agent(44)
  const group = (
    await createGroup(fixtureOptions({ now: Date.now, identity, groupID: 'standard-recovery' }))
  ).group
  const host = vi.fn(async () => null)
  const mls = createGroupMLS({
    access: simpleHandleAccess({ handle: () => group, adopt: () => {} }),
    identity,
    entrySlot: createLedgerEntrySlot(),
    recoveryBinding: fixtureRecoveryBinding(host),
  })
  expect(await mls.prepareRecovery()).toBe('ready')
  expect(host).toHaveBeenCalledTimes(0)
  expect(group.epoch).toBe(0n)
})

test('a fresh binding supplied in preflight is not replaced a second time for a newer reply floor', async () => {
  let fresh: ControllerBinding
  const host = vi.fn(async () => fresh)
  const s = await setup(host)
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  fresh = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
  expect(await s.mls.prepareRecovery()).toBe('ready')
  vi.spyOn(Date, 'now').mockReturnValue(400_000)
  s.installAlice(await installFloor(s, 400))
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  expect(await buildRecovery(s)).toEqual({ renewalRequired: true })
  expect(host).toHaveBeenCalledTimes(1)
  expect(s.bobGroup().epoch).toBe(1n)
})

test('a delegated replacement that lowers tree time requires renewal before requesting', async () => {
  let replacement: ControllerBinding | null = null
  const host = vi.fn(async () => replacement)
  const s = await setup(host, { bobIat: 180, clock: 190 })
  const trusted = await fixture.agent(65)
  const parent = await fixture.timedBinding({ identity: trusted, iat: 90, exp: 400 })
  const pipeline = (await import('./fixtures/lifecycle.js')) as {
    timedBinding: (params: {
      identity: MultiKeyIdentity
      iat: number
      exp: number
      parent: string
      issuer: MultiKeyIdentity
    }) => Promise<ControllerBinding>
  }
  if (fixtureToken(parent.capabilityDigest) == null) throw new Error('Missing parent capability')
  replacement = await pipeline.timedBinding({
    identity: s.bob,
    iat: 250,
    exp: 350,
    parent: fixtureToken(parent.capabilityDigest),
    issuer: trusted,
  })
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  expect(await s.mls.prepareRecovery()).toBe('renewal-required')
  expect(host).toHaveBeenCalledTimes(1)
})

test('a generation floor in the reply ledger prevents publication of a cached pre-reset binding', async () => {
  const host = vi.fn(async () => null)
  const s = await setup(host)
  const prefix = await fixture.resetPrefix()
  const replacement = await joinGroupExternal(
    fixtureExternalOptions({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: s.bob,
      groupInfo: (await exportGroupInfo({ group: s.aliceGroup() })).groupInfo,
      credential: s.bobGroup().credential,
      resync: true,
      controller: await fixture.timedBinding({ identity: s.bob, iat: 100, exp: 200, prefix }),
    }),
  )
  await s.aliceGroup().processMessage({ message: replacement.commitMessage })
  s.installAlice(
    (
      await renewLeaf(
        fixtureOptions({
          identity: s.alice,
          now: Date.now,
          group: s.aliceGroup(),
          binding: await fixture.timedBinding({ identity: s.alice, iat: 100, exp: 200, prefix }),
        }),
      )
    ).newGroup,
  )
  const reset = await revokeWithProof({
    identity: s.alice,
    group: s.aliceGroup(),
    reset: true,
    log: { chain: prefix, events: [] },
  })
  if (reset.status !== 'built') throw new Error('Expected reset commit')
  s.installAlice(reset.result.newGroup)
  expect(s.aliceGroup().registry.controllers.get(fixture.controllerID)?.genFloor).toBe(1)
  expect(await s.mls.prepareRecovery()).toBe('ready')
  expect(await buildRecovery(s)).toEqual({ renewalRequired: true })
  expect(host).toHaveBeenCalledTimes(1)
  expect(s.bobGroup().epoch).toBe(1n)
})

test.each(['expired', 'future', 'malformed'] as const)(
  'an unusable %s host replacement after the reply requires renewal',
  async (kind) => {
    let replacement: ControllerBinding
    const host = vi.fn(async () => replacement)
    const s = await setup(host)
    replacement =
      kind === 'expired'
        ? await fixture.timedBinding({ identity: s.bob, iat: 100, exp: 140 })
        : await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
    if (kind === 'malformed')
      replacement = {
        ...s.cached,
        capabilityDigest: rememberToken(`${fixtureToken(s.cached.capabilityDigest)}x`),
      }
    expect(await s.mls.prepareRecovery()).toBe('ready')
    vi.spyOn(Date, 'now').mockReturnValue(250_000)
    s.installAlice(await installFloor(s, 250))
    vi.spyOn(Date, 'now').mockReturnValue(150_000)
    expect(await buildRecovery(s)).toEqual({ renewalRequired: true })
    expect(host).toHaveBeenCalledTimes(1)
  },
)

test('a lifecycle GroupInfo reply requires a requester leaf in the responder tree', async () => {
  const s = await setup()
  const outsider = await fixture.agent(66)
  const group = (
    await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: outsider,
        groupID: 'lifecycle-recovery',
        controllerLog: { chain: [fixture.inception], events: [] },
        controller: await fixture.timedBinding({ identity: outsider, iat: 100, exp: 200 }),
      }),
    )
  ).group
  const mls = createGroupMLS({
    access: simpleHandleAccess({ handle: () => group, adopt: () => {} }),
    identity: outsider,
    entrySlot: createLedgerEntrySlot(),
  })
  const request = await mls.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'outsider-request',
  })
  await expect(s.responder.sealGroupInfo(request)).rejects.toMatchObject({ reason: 'not-a-member' })
})

test('a reply-ledger floor ends peer recovery without publication and holds later automatic triggers', async () => {
  let replacement: ControllerBinding | null = null
  const host = vi.fn(async () => replacement)
  const s = await setup(host)
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  s.installAlice(await installFloor(s, 250))
  const ahead = await commitLedgerEntries({
    identity: s.alice,
    group: s.aliceGroup(),
    tokens: [
      await signLedgerEntry({
        identity: s.alice,
        entry: {
          groupID: 'lifecycle-recovery',
          type: 'note',
          subject: s.alice.id,
          value: 'ahead',
        },
      }),
    ],
  })
  s.installAlice(ahead.newGroup)
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const immediateTimeout = globalThis.setTimeout
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
  })
  const timedTimeout = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) =>
    delay === 0
      ? immediateTimeout(callback, delay, ...args)
      : timedTimeout(callback, delay, ...args),
  )
  const hub = createWireHub({ authorize: () => true })
  const events: Array<RecoveryEvent> = []
  const aliceAccess = simpleHandleAccess({ handle: s.aliceGroup, adopt: s.installAlice })
  const alicePeer = recoveryPeer({
    hub,
    identity: s.alice,
    access: aliceAccess,
    mls: createGroupMLS({
      access: aliceAccess,
      identity: s.alice,
      entrySlot: createLedgerEntrySlot(),
    }),
  })
  const bobPeer = recoveryPeer({
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    onRecovery: (event) => events.push(event),
  })
  const identity = await fixture.agent(75)
  const connection = hub.connect(identity)
  const topicID = commitTopic(await s.mls.exportRecoverySecret())
  await connection.subscribe({ subscriberDID: identity.id, topicID })
  const requests = vi.spyOn(s.mls, 'createRecoveryRequest')
  try {
    await alicePeer.resync()
    await bobPeer.resync()
    expect(await bobPeer.recover()).toMatchObject({ advanced: false })
    expect(
      events.some((event) => event.phase === 'failed' && event.reason === 'renewal-required'),
    ).toBe(true)
    expect(host).toHaveBeenCalledTimes(1)
    expect(requests).toHaveBeenCalledTimes(1)
    expect(
      (await connection.fetchTopic({ subscriberDID: identity.id, topicID })).messages,
    ).toHaveLength(0)
    await connection.publish({
      senderDID: identity.id,
      topicID,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({
          commit: ahead.commitMessage,
          sealedEntries: new Uint8Array(),
        }),
      }),
      retain: 'log',
    })
    for (let i = 0; i < 3; i++) await bobPeer.resync()
    expect(host).toHaveBeenCalledTimes(1)
    expect(requests).toHaveBeenCalledTimes(1)
    expect(s.bobGroup().epoch).toBe(1n)
    replacement = await fixture.timedBinding({ identity: s.bob, iat: 150, exp: 350 })
    expect(await bobPeer.recover()).toMatchObject({ advanced: true })
    expect(host).toHaveBeenCalledTimes(2)
  } finally {
    await bobPeer.dispose()
    await alicePeer.dispose()
    await hub.dispose()
  }
}, 10_000)

test('a reply from before a manager was added does not end the recovery that rests on it', async () => {
  let fresh: ControllerBinding | null = null
  const host = vi.fn(async () => fresh)
  const s = await setup(host, { aliceExp: 500 })
  const manager = await fixture.agent(75)
  const log: ControllerLog = { chain: [fixture.inception], events: [] }
  const folded = await foldLog({ did: fixture.controllerID, input: log })
  if (!folded.ok) throw new Error(folded.reason)
  const add = await createAdd({
    seed: fixture.controllerSeed,
    profile: 0,
    did: fixture.controllerID,
    head: folded.head,
    parents: await epochHeads({ did: fixture.controllerID, log }),
    member: {
      did: manager.longForm,
      key: encodePublicKey({ publicKey: manager.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 1000,
    },
  })
  const stale = s.aliceGroup().clone()
  const late = createGroupMLS({
    access: simpleHandleAccess({ handle: () => stale, adopt: () => {} }),
    identity: s.alice,
    entrySlot: createLedgerEntrySlot(),
  })
  const published = await publishControllerLog({
    identity: s.alice,
    group: s.aliceGroup(),
    log: { ...log, events: [add] },
  })
  if (published == null) throw new Error('Missing log commit')
  s.installAlice(published.newGroup)
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  fresh = {
    id: fixture.controllerID,
    head: fixtureHead([fixture.inception]),
    capabilityDigest: rememberToken(
      stringifyToken(
        await manager.signAuthorityToken({
          embedLongForm: true,
          payload: {
            sub: fixture.controllerID,
            aud: s.bob.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: s.bob.writeKey.publicKey }),
            iat: 240,
            exp: 400,
            mbr: { add: digestOf(add.event), g: 0 },
          },
        }),
      ),
    ),
  }
  const sealGroupInfo = vi
    .fn(s.responder.sealGroupInfo)
    .mockImplementationOnce((request) => late.sealGroupInfo(request))
  const hub = createWireHub({ authorize: () => true })
  const alicePeer = recoveryPeer({
    hub,
    identity: s.alice,
    access: simpleHandleAccess({ handle: s.aliceGroup, adopt: s.installAlice }),
    mls: { ...s.responder, sealGroupInfo },
  })
  const applied = vi.spyOn(s.mls, 'applyRecovery')
  const bobPeer = recoveryPeer({
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    deadlineMs: 5000,
  })
  try {
    await alicePeer.resync()
    await bobPeer.resync()
    expect(await bobPeer.recover()).toMatchObject({ advanced: true })
    expect(applied).toHaveBeenCalledTimes(2)
    await expect(applied.mock.results[0]?.value).resolves.toBeNull()
    expect(sealGroupInfo).toHaveBeenCalledTimes(2)
    expect(host).toHaveBeenCalledTimes(1)
    expect(s.bobGroup().epoch).toBe(s.aliceGroup().epoch)
    expect(s.bobGroup().bindingOfDID(s.bob.id)?.capabilityDigest).toBe(fresh.capabilityDigest)
  } finally {
    await bobPeer.dispose()
    await alicePeer.dispose()
    await hub.dispose()
  }
}, 20_000)

async function ineligibleReply(s: Setup, kind: 'leafless' | 'revoked' | 'issuer') {
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  s.installAlice(await installFloor(s, 250))
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const identity = kind === 'leafless' ? await fixture.agent(81) : s.alice
  if (kind !== 'leafless') {
    const group = s.bobGroup()
    const registry = structuredClone(group.registry)
    vi.spyOn(group, 'registry', 'get').mockReturnValue(registry)
    const devices = registry.devices as Map<string, { controller: string; status: 'revoked' }>
    devices.set(kind === 'issuer' ? (await fixture.agent(65)).id : s.alice.id, {
      controller: fixture.controllerID,
      status: 'revoked',
    })
  }
  const group = s.aliceGroup()
  return {
    ...s.responder,
    sealGroupInfo: (request: Uint8Array) => attestPublicGroupInfo({ group, identity, request }),
  }
}

test.each(['leafless', 'revoked', 'issuer'] as const)(
  'an ineligible %s attestation cannot request binding remediation from a failing reply',
  async (kind) => {
    const host = vi.fn(async () => null)
    const s = await setup(host)
    expect(await s.mls.prepareRecovery()).toBe('ready')
    const responder = await ineligibleReply(s, kind)
    const request = await s.mls.createRecoveryRequest({
      purpose: 'rejoin',
      requestID: 'ineligible-binding',
    })
    const result = await s.mls.applyRecovery({
      sealed: await responder.sealGroupInfo(request),
      requestID: 'ineligible-binding',
    })
    expect({ result, hostCalls: host.mock.calls.length }).toEqual({ result: null, hostCalls: 0 })
    expect(s.bobGroup().epoch).toBe(1n)
  },
)

test('an ineligible attestation cannot impose a renewal-required peer hold', async () => {
  const wallClock = Date.now.bind(Date)
  const host = vi.fn(async () => null)
  const s = await setup(host)
  const responder = await ineligibleReply(s, 'leafless')
  const ahead = await commitLedgerEntries({
    identity: s.alice,
    group: s.aliceGroup(),
    tokens: [
      await signLedgerEntry({
        identity: s.alice,
        entry: {
          groupID: s.aliceGroup().groupID,
          type: 'note',
          subject: s.alice.id,
          value: 'ahead',
        },
      }),
    ],
  })
  s.installAlice(ahead.newGroup)
  const started = wallClock()
  vi.spyOn(Date, 'now').mockImplementation(() => 150_000 + wallClock() - started)
  const hub = createWireHub({ authorize: () => true })
  const events: Array<RecoveryEvent> = []
  const alicePeer = recoveryPeer({
    hub,
    identity: s.alice,
    mls: responder,
    deadlineMs: 100,
    access: simpleHandleAccess({ handle: s.aliceGroup, adopt: s.installAlice }),
  })
  const bobPeer = recoveryPeer({
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    deadlineMs: 100,
    onRecovery: (event) => events.push(event),
  })
  const requests = vi.spyOn(s.mls, 'createRecoveryRequest')
  try {
    await alicePeer.resync()
    await bobPeer.resync()
    expect(await bobPeer.recover()).toMatchObject({ advanced: false })
    expect(
      events.filter((event) => event.phase === 'failed').map((event) => event.reason),
    ).not.toContain('renewal-required')
    expect(host).not.toHaveBeenCalled()
    const previous = requests.mock.calls.length
    const connection = hub.connect(await fixture.agent(75))
    await connection.publish({
      senderDID: (await fixture.agent(75)).id,
      topicID: commitTopic(await s.mls.exportRecoverySecret()),
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({
          commit: ahead.commitMessage,
          sealedEntries: new Uint8Array(),
        }),
      }),
      retain: 'log',
    })
    await bobPeer.resync()
    await vi.waitFor(() => expect(requests.mock.calls.length).toBeGreaterThan(previous))
    await vi.waitFor(() =>
      expect(
        events.some((event) => event.phase === 'failed' && event.trigger === 'automatic'),
      ).toBe(true),
    )
    expect(
      events.filter((event) => event.phase === 'failed').map((event) => event.reason),
    ).not.toContain('renewal-required')
    expect(host).not.toHaveBeenCalled()
    expect(s.bobGroup().epoch).toBe(1n)
  } finally {
    await bobPeer.dispose()
    await alicePeer.dispose()
    await hub.dispose()
  }
})

test('a recovery binding with a large resolved chain fits without leaf history', async () => {
  const host = vi.fn(async () => replacement)
  const s = await setup(host)
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  const replacement = await fixture.oversizedBinding({ identity: s.bob, iat: 250, exp: 350 })
  expect(await s.mls.prepareRecovery()).toBe('ready')
  expect(host).toHaveBeenCalledTimes(1)
})

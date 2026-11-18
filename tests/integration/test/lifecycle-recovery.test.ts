import type { OwnIdentity } from '@kokuin/token'
import {
  type ClientState,
  type ControllerBinding,
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type DeviceRegistry,
  exportGroupInfo,
  GroupHandle,
  joinGroupExternal,
  parseMLSCredentialIdentity,
  processWelcome,
  renewLeaf,
  revokeWithProof,
  signLedgerEntry,
  verifyLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  type UnmanagedHandleAccess,
} from '@kumiai/mls-rpc'
import {
  commitTopic,
  encodeCommitFrame,
  encodeHandshakeFrame,
  type GroupMLS,
  HANDSHAKE_KIND,
  type RecoveryEvent,
} from '@kumiai/rpc'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { afterEach, expect, test, vi } from 'vitest'

import { testAdmission } from '../../../packages/mls-rpc/test/fixtures/admission.js'
import { sealDeliveredEntries } from '../../../packages/mls-rpc/test/fixtures/delivered-entries.js'
import { bareTestHandle } from '../../../packages/mls-rpc/test/fixtures/real-group.js'
import {
  chat,
  createDurableGroupCrypto,
  createDurableHandleAccess,
  createOperationHost,
  groupMLSDependencies,
  type Protocols,
} from './app-lane-e2e.js'
import { openedDeliveryContext } from './fixtures/opened-delivery.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'
import { createWireHub, type WireHub } from './log-hub-over-wire.js'

const fixture = (await import(
  new URL('../../../packages/mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
)) as {
  inception: ControllerBinding['prefix'][number]
  agent: (byte: number) => OwnIdentity
  controllerID: string
  resetPrefix: () => Promise<ControllerBinding['prefix']>
  oversizedBinding: (identity: OwnIdentity, iat: number, exp: number) => Promise<ControllerBinding>
  timedBinding: (params: {
    identity: OwnIdentity
    iat: number
    exp: number

    parent?: string
    issuer?: OwnIdentity
    prefix?: ControllerBinding['prefix']
  }) => Promise<ControllerBinding>
}

afterEach(() => vi.restoreAllMocks())

type Setup = {
  alice: OwnIdentity
  bob: OwnIdentity
  cached: ControllerBinding
  mls: GroupMLS
  responder: GroupMLS
  access: UnmanagedHandleAccess
  aliceAccess: UnmanagedHandleAccess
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
  const alice = fixture.agent(41)
  const bob = fixture.agent(61)
  let aliceGroup = (
    await createGroup({
      identity: alice,
      groupID: 'lifecycle-recovery',
      controllerLog: { chain: [fixture.inception], events: [] },
      controller: await fixture.timedBinding({
        identity: alice,
        iat: 100,
        exp: options.aliceExp ?? 200,
      }),
    })
  ).group
  const cached = await fixture.timedBinding({ identity: bob, iat: options.bobIat ?? 100, exp: 200 })
  const bundle = await createKeyPackageBundle({ identity: bob, controller: cached })
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: alice,
    recipientDID: bob.id,
  })
  const added = await commitInvite({ group: aliceGroup, keyPackage: bundle.publicPackage, invite })
  aliceGroup = added.newGroup
  const slot = createLedgerEntrySlot()
  let bobGroup = (
    await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveLedgerEntries: slot.resolve },
    })
  ).group
  const access = await createDurableHandleAccess({
    handle: () => bobGroup,
    adopt: (next) => {
      bobGroup = next
    },
  })
  const mls = createGroupMLS({
    ...groupMLSDependencies(access),
    identity: bob,
    entrySlot: slot,
    recoveryBinding: host,
  })
  const aliceAccess = await createDurableHandleAccess({
    handle: () => aliceGroup,
    adopt: (next) => {
      aliceGroup = next
    },
  })
  const responder = createGroupMLS({
    ...groupMLSDependencies(aliceAccess),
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
    aliceAccess,
    aliceGroup: () => aliceGroup,
    bobGroup: () => bobGroup,
    installAlice: (next: GroupHandle) => {
      aliceGroup = next
    },
  }
}

async function installFloor(s: Setup, time: number): Promise<GroupHandle> {
  const elevated = await renewLeaf({
    group: s.aliceGroup(),
    binding: await fixture.timedBinding({ identity: s.alice, iat: time, exp: time + 100 }),
  })
  const trusted = fixture.agent(65)
  const parent = await fixture.timedBinding({ identity: trusted, iat: 90, exp: time + 200 })
  const delegated = await fixture.timedBinding({
    identity: s.alice,
    iat: time,
    exp: time + 100,
    parent: parent.capability,
    issuer: trusted,
  })
  const lowered = await renewLeaf({ group: elevated.newGroup, binding: delegated })
  expect(lowered.newGroup.registry.controllers.get(fixture.controllerID)?.timeFloor).toBe(time)
  return lowered.newGroup
}

function recoveryPeer(params: {
  hub: WireHub
  identity: OwnIdentity
  access: UnmanagedHandleAccess
  mls: GroupMLS
  onRecovery?: (event: RecoveryEvent) => void
  timeoutMs?: number
  deadlineMs?: number
}) {
  const { hub, identity, access, mls, onRecovery } = params
  return createGroupPeer<Protocols>({
    sourceWire: createMemorySourceWire(),
    openedDeliveryContext,
    appOutboxLimit: 128,
    hub: hub.connect(identity),
    crypto: createDurableGroupCrypto(access),
    mls,
    localDID: identity.id,
    ...createOperationHost(access, identity),
    protocols: { chat },
    handlers: {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
    },
    onRecovery,
    recovery: {
      timeoutMs: params.timeoutMs ?? 100,
      deadlineMs: params.deadlineMs ?? 1000,
      getDelayMs: () => 0,
    },
  })
}

async function buildRecovery(s: Setup) {
  const { request, requestKey } = await s.mls.createRecoveryRequest({ requestID: 'bound-recovery' })
  return s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID: 'bound-recovery',
    requestKey,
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
  await pending.onAccepted(() => ({
    mutationID: crypto.randomUUID(),
    changes: { deleteRejoin: true },
  }))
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
  offered.capability = (
    await fixture.timedBinding({ identity: s.bob, iat: 260, exp: 360 })
  ).capability
  pending.markBindingUnusable()
  expect(await s.mls.prepareRecovery()).toBe('ready')
  expect(host).toHaveBeenCalledTimes(2)
})

test('recovery replaces an expired cached binding with one host call', async () => {
  let fresh: ControllerBinding
  const host = vi.fn(async () => fresh)
  const s = await setup(host)
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  fresh = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
  expect(await s.mls.prepareRecovery()).toBe('ready')
  s.installAlice(await installFloor(s, 250))
  const pending = await buildRecovery(s)
  if (pending == null || 'renewalRequired' in pending) throw new Error('Expected pending recovery')
  const retained = pending as typeof pending & {
    sourceTree: ClientState['ratchetTree']
    group: GroupHandle
    groupInfo: Uint8Array
    knownRegistry: DeviceRegistry
    replyLedger: Array<string>
    signer: string
  }
  const source = retained.sourceTree[2]
  if (source == null || !('leaf' in source) || !('identity' in source.leaf.credential))
    throw new Error('Missing source leaf')
  expect(parseMLSCredentialIdentity(source.leaf.credential.identity).controller?.capability).toBe(
    s.cached.capability,
  )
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
  await pending.onAccepted(() => ({
    mutationID: crypto.randomUUID(),
    changes: { deleteRejoin: true },
  }))
  expect(host).toHaveBeenCalledTimes(1)
  expect(host).toHaveBeenCalledWith({
    groupID: 'lifecycle-recovery',
    controllerID: fixture.controllerID,
    current: s.cached,
  })
  expect(await s.mls.prepareRecovery()).toBe('ready')
  expect(host).toHaveBeenCalledTimes(1)
})

test.each(['absent', 'null', 'expired', 'foreign', 'lower-time', 'horizon'] as const)(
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
    if (kind === 'horizon') replacement = await fixture.oversizedBinding(s.bob, 250, 350)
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
  const renewed = await renewLeaf({
    group: s.aliceGroup(),
    binding: await fixture.timedBinding({ identity: s.alice, iat: 250, exp: 350 }),
  })
  s.installAlice(renewed.newGroup)
  await s.bobGroup().processMessage({ message: renewed.commitMessage })
  expect(s.bobGroup().sendAdmission()).toMatchObject({ admissible: false, reason: 'lapsed' })
  fresh = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
  await expect(
    commitLedgerEntries({
      group: await bareTestHandle(s.bobGroup()),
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
  await pending.onAccepted(() => ({
    mutationID: crypto.randomUUID(),
    changes: { deleteRejoin: true },
  }))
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

test('a responder floor refusal attempts renewal and invalidates the refused binding', async () => {
  let offered: ControllerBinding | null = null
  const host = vi.fn(async () => offered)
  const s = await setup(host)
  const hub = createWireHub()
  const events: Array<RecoveryEvent> = []
  const aliceAccess = s.aliceAccess
  const timing = { timeoutMs: 3000, deadlineMs: 15_000 }
  const alice = recoveryPeer({
    hub,
    identity: s.alice,
    access: aliceAccess,
    mls: s.responder,
    ...timing,
  })
  const bob = recoveryPeer({
    ...timing,
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    onRecovery: (event) => {
      events.push(event)
    },
  })
  const before = s.bobGroup()
  vi.spyOn(s.responder, 'processCommit').mockResolvedValue({
    applied: false,
    advanced: false,
    epochBefore: 1,
    epochAfter: 1,
    refusal: 'floor',
  })
  vi.spyOn(s.responder, 'validateRecoveryCommit').mockResolvedValue({
    epoch: 1,
    refusal: 'floor',
    refusalAuthority: 'authenticated-commit',
  })
  try {
    await Promise.all([alice.resync(), bob.resync()])
    expect((await bob.recover()).advanced).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'failed', reason: 'renewal-required' }),
    )
    expect(s.bobGroup()).toBe(before)
    expect(host).toHaveBeenCalledTimes(1)
    offered = s.cached
    expect(await s.mls.prepareRecovery()).toBe('renewal-required')
    expect(host).toHaveBeenCalledTimes(2)
    offered = await fixture.timedBinding({ identity: s.bob, iat: 150, exp: 250 })
    expect(await s.mls.prepareRecovery()).toBe('ready')
    expect(host).toHaveBeenCalledTimes(3)
  } finally {
    await Promise.all([alice.dispose(), bob.dispose()])
    await hub.dispose()
  }
})

test('expired binding then floor refusal can call the host twice in one recovery attempt', async () => {
  let offered: ControllerBinding | null = null
  const host = vi.fn(async () => offered)
  const s = await setup(host, { aliceExp: 500 })
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  offered = await fixture.timedBinding({ identity: s.bob, iat: 250, exp: 350 })
  const hub = createWireHub()
  const events: Array<RecoveryEvent> = []
  const timing = { timeoutMs: 3000, deadlineMs: 15_000 }
  const alice = recoveryPeer({
    hub,
    identity: s.alice,
    access: s.aliceAccess,
    mls: s.responder,
    ...timing,
  })
  const bob = recoveryPeer({
    ...timing,
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    onRecovery: (event) => {
      events.push(event)
    },
  })
  vi.spyOn(s.responder, 'processCommit').mockResolvedValue({
    applied: false,
    advanced: false,
    epochBefore: 1,
    epochAfter: 1,
    refusal: 'floor',
  })
  vi.spyOn(s.responder, 'validateRecoveryCommit').mockResolvedValue({
    epoch: 1,
    refusal: 'floor',
    refusalAuthority: 'authenticated-commit',
  })
  try {
    await Promise.all([alice.resync(), bob.resync()])
    expect((await bob.recover()).advanced).toBe(false)
    expect(host).toHaveBeenCalledTimes(2)
    const started = events.filter((event) => event.phase === 'started')
    const failed = events.filter((event) => event.phase === 'failed')
    expect(started).toHaveLength(1)
    expect(failed).toEqual([
      expect.objectContaining({
        attemptID: started[0]?.attemptID,
        reason: 'renewal-required',
      }),
    ])
  } finally {
    await Promise.all([alice.dispose(), bob.dispose()])
    await Promise.all([alice.drained(), bob.drained()])
    await hub.dispose()
  }
})

test('an authoritative invalid refusal holds automatic recovery until explicit recover', async () => {
  const s = await setup()
  const hub = createWireHub()
  const events: Array<RecoveryEvent> = []
  const timing = { timeoutMs: 3000, deadlineMs: 15_000 }
  const alice = recoveryPeer({
    ...timing,
    hub,
    identity: s.alice,
    access: s.aliceAccess,
    mls: s.responder,
  })
  const bob = recoveryPeer({
    ...timing,
    hub,
    identity: s.bob,
    access: s.access,
    mls: s.mls,
    onRecovery: (event) => {
      events.push(event)
    },
  })
  const process = vi.spyOn(s.responder, 'processCommit').mockResolvedValue({
    applied: false,
    advanced: false,
    epochBefore: 1,
    epochAfter: 1,
    refusal: 'invalid',
  })
  const validation = vi
    .spyOn(s.responder, 'validateRecoveryCommit')
    .mockResolvedValue({ epoch: 1, refusal: 'invalid', refusalAuthority: 'authenticated-commit' })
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
    validation.mockRestore()
    expect((await bob.recover()).advanced).toBe(true)
  } finally {
    await Promise.all([alice.dispose(), bob.dispose()])
    await hub.dispose()
  }
})

test('renewal-required suppresses subsequent automatic triggers and explicit recover reopens one attempt', {
  timeout: 180_000,
}, async () => {
  let fresh: ControllerBinding | null = null
  const host = vi.fn(async () => fresh)
  const s = await setup(host, { aliceExp: 350 })
  const hub = createWireHub()
  const events: Array<RecoveryEvent> = []
  const aliceAccess = s.aliceAccess
  const aliceMLS = createGroupMLS({
    ...groupMLSDependencies(aliceAccess),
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
    group: await bareTestHandle(s.aliceGroup()),
    tokens: [firstToken],
  })
  const second = await commitLedgerEntries({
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
  const alicePeer = recoveryPeer({
    hub,
    identity: s.alice,
    access: aliceAccess,
    mls: aliceMLS,
    timeoutMs: 30_000,
    deadlineMs: 90_000,
  })
  const connection = hub.connect(fixture.agent(75))
  const topicID = commitTopic(await s.mls.exportRecoverySecret())
  await connection.publish({
    senderDID: fixture.agent(75).id,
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
    timeoutMs: 30_000,
    deadlineMs: 90_000,
  })
  try {
    await alicePeer.resync()
    await bobPeer.resync()
    await vi.waitFor(
      () =>
        expect(
          events.some((event) => event.phase === 'failed' && event.reason === 'renewal-required'),
        ).toBe(true),
      { timeout: 30_000 },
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
            sealedEntries: await sealDeliveredEntries(s.access, [firstToken]),
          },
        })
      ).advanced,
    ).toBe(true)
    const third = await commitLedgerEntries({
      group: await bareTestHandle(s.aliceGroup()),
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
    await expect(
      guardedReplace({ access: aliceAccess, next: third.newGroup, admission: testAdmission }),
    ).resolves.toBeUndefined()
    await connection.publish({
      senderDID: fixture.agent(75).id,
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
    await vi.waitFor(() => expect(host).toHaveBeenCalledTimes(2), { timeout: 30_000 })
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
})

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
    (await commitLedgerEntries({ group: await bareTestHandle(s.aliceGroup()), tokens: [entry] }))
      .newGroup,
  )
  expect(await s.mls.prepareRecovery()).toBe('ready')
  vi.spyOn(s.aliceGroup(), 'getLedger').mockResolvedValue([])
  expect(await buildRecovery(s)).toBeNull()
  expect(s.bobGroup().epoch).toBe(1n)
})

test('standard group preparation never calls the lifecycle binding host', async () => {
  const identity = fixture.agent(44)
  const group = (await createGroup({ identity, groupID: 'standard-recovery' })).group
  const host = vi.fn(async () => null)
  const mls = createGroupMLS({
    ...groupMLSDependencies(
      await createDurableHandleAccess({ handle: () => group, adopt: () => {} }),
    ),
    identity,
    entrySlot: createLedgerEntrySlot(),
    recoveryBinding: host,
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
  const trusted = fixture.agent(65)
  const parent = await fixture.timedBinding({ identity: trusted, iat: 90, exp: 400 })
  const pipeline = (await import(
    new URL('../../../packages/mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
  )) as {
    timedBinding: (params: {
      identity: OwnIdentity
      iat: number
      exp: number
      parent: string
      issuer: OwnIdentity
    }) => Promise<ControllerBinding>
  }
  if (parent.capability == null) throw new Error('Missing parent capability')
  replacement = await pipeline.timedBinding({
    identity: s.bob,
    iat: 250,
    exp: 350,
    parent: parent.capability,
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
  const replacement = await joinGroupExternal({
    identity: s.bob,
    groupInfo: (await exportGroupInfo({ group: s.aliceGroup() })).groupInfo,
    credential: s.bobGroup().credential,
    resync: true,
    controller: await fixture.timedBinding({ identity: s.bob, iat: 100, exp: 200, prefix }),
  })
  await s.aliceGroup().processMessage({ message: replacement.commitMessage })
  s.installAlice(
    (
      await renewLeaf({
        group: await bareTestHandle(s.aliceGroup()),
        binding: await fixture.timedBinding({ identity: s.alice, iat: 100, exp: 200, prefix }),
      })
    ).newGroup,
  )
  const reset = await revokeWithProof({
    group: await bareTestHandle(s.aliceGroup()),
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
    if (kind === 'malformed') replacement = { ...s.cached, capability: 'malformed' }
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
  const outsider = fixture.agent(66)
  const group = (
    await createGroup({
      identity: outsider,
      groupID: 'lifecycle-recovery',
      controllerLog: { chain: [fixture.inception], events: [] },
      controller: await fixture.timedBinding({ identity: outsider, iat: 100, exp: 200 }),
    })
  ).group
  const mls = createGroupMLS({
    ...groupMLSDependencies(
      await createDurableHandleAccess({ handle: () => group, adopt: () => {} }),
    ),
    identity: outsider,
    entrySlot: createLedgerEntrySlot(),
  })
  const { request } = await mls.createRecoveryRequest({ requestID: 'outsider-request' })
  await expect(s.responder.sealGroupInfo(request)).rejects.toMatchObject({ reason: 'not-a-member' })
})

test('a reply-ledger floor ends peer recovery without publication and holds later automatic triggers', async () => {
  let replacement: ControllerBinding | null = null
  const host = vi.fn(async () => replacement)
  const s = await setup(host)
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  s.installAlice(await installFloor(s, 250))
  const ahead = await commitLedgerEntries({
    group: await bareTestHandle(s.aliceGroup()),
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
  const hub = createWireHub()
  const events: Array<RecoveryEvent> = []
  const aliceAccess = s.aliceAccess
  const alicePeer = recoveryPeer({
    hub,
    identity: s.alice,
    access: aliceAccess,
    mls: createGroupMLS({
      ...groupMLSDependencies(aliceAccess),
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
  const identity = fixture.agent(75)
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

async function ineligibleReply(s: Setup, kind: 'leafless' | 'revoked' | 'issuer') {
  vi.spyOn(Date, 'now').mockReturnValue(250_000)
  s.installAlice(await installFloor(s, 250))
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const identity = kind === 'leafless' ? fixture.agent(81) : s.alice
  if (kind !== 'leafless') {
    const devices = s.bobGroup().registry.devices as Map<
      string,
      { controller: string; status: 'revoked' }
    >
    devices.set(kind === 'issuer' ? fixture.agent(65).id : s.alice.id, {
      controller: fixture.controllerID,
      status: 'revoked',
    })
  }
  const handle = await GroupHandle.create({
    state: s.aliceGroup().state,
    context: s.aliceGroup().context,
    credential: { id: identity.id, groupID: s.aliceGroup().groupID },
  })
  await handle.bootstrapLedger({ tokens: s.aliceGroup().ledgerTokens })
  const access = await createDurableHandleAccess({
    handle: () => handle,
    adopt: () => {
      throw new Error('Unexpected adoption')
    },
  })
  return {
    access,
    mls: createGroupMLS({
      identity,
      entrySlot: createLedgerEntrySlot(),
      ...groupMLSDependencies(access),
    }),
  }
}

test.each(['leafless', 'revoked', 'issuer'] as const)(
  'an ineligible %s attestation cannot request binding remediation from a failing reply',
  async (kind) => {
    const host = vi.fn(async () => null)
    const s = await setup(host)
    expect(await s.mls.prepareRecovery()).toBe('ready')
    const responder = await ineligibleReply(s, kind)
    const { request, requestKey } = await s.mls.createRecoveryRequest({
      requestID: 'ineligible-binding',
    })
    const result = await s.mls.applyRecovery({
      sealed: await responder.mls.sealGroupInfo(request),
      requestID: 'ineligible-binding',
      requestKey,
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
    group: await bareTestHandle(s.aliceGroup()),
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
  const hub = createWireHub()
  const events: Array<RecoveryEvent> = []
  const alicePeer = recoveryPeer({
    hub,
    identity: s.alice,
    mls: responder.mls,
    deadlineMs: 100,
    access: responder.access,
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
    const connection = hub.connect(fixture.agent(75))
    await connection.publish({
      senderDID: fixture.agent(75).id,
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

import type { SignedEvent } from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import {
  type ControllerBinding,
  commitInvite,
  confirmationTag,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  processWelcome,
  renewLeaf,
  restoreGroupState,
  revokeWithProof,
  serializeGroupState,
  verifyLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  type HandleAccess,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { boundAuthor, independentPeer } from '@kumiai/mls-rpc-testing'
import {
  createGroupPeer,
  decodeCommitFrame,
  decodeHandshakeFrame,
  decodeRecoveryConfirmRequest,
  decodeRecoveryRequest,
  encodeHandshakeFrame,
  encodeRecoveryReply,
  encodeRecoveryVerdict,
  type GroupMLS,
  HANDSHAKE_KIND,
  type RecoveryEvent,
} from '@kumiai/rpc'
import { controlRecoveryClock, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { concatBytes } from '@sozai/bytes'
import { mlsExporter } from 'ts-mls'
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
  renewAuthor,
} from './fixtures/capability-tokens.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { drainUntil } from './fixtures/drain.js'
import { sealStockVerdict } from './fixtures/recovery-wire.js'
import { createWireHub, type WireHub } from './log-hub-over-wire.js'

const fixture = (await import('./fixtures/lifecycle.js')) as {
  inception: SignedEvent
  agent: (byte: number) => Promise<MultiKeyIdentity>
  controllerID: string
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

afterEach(() => vi.restoreAllMocks())

async function setup(
  host?: (request: {
    groupID: string
    controllerID: string
    current: ControllerBinding
  }) => Promise<ControllerBinding | null>,
  options: { bobIat?: number; clock?: number; aliceExp?: number } = {},
) {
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
    bundle,
    installBob: (next: GroupHandle) => {
      bobGroup = next
    },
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

function recoveryPeer(params: {
  hub: WireHub
  identity: MultiKeyIdentity
  access: HandleAccess
  mls: GroupMLS
  onRecovery?: (event: RecoveryEvent) => void
  deadlineMs?: number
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
    recovery: { timeoutMs: 100, deadlineMs: params.deadlineMs ?? 1000, getDelayMs: () => 0 },
  })
}

test('peer recovery and restore retain authenticated revocations, reset history and time floors without ledger replies', async () => {
  controlRecoveryClock()
  let fresh: ControllerBinding
  const s = await setup(async () => fresh)
  const source = await boundAuthor(
    fixtureOptions({
      lifetime: {
        notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
        notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
      },
      identity: s.alice,
      binding: await fixture.timedBinding({ identity: s.alice, iat: 100, exp: 200 }),
      log: { chain: [fixture.inception], events: [] },
      groupID: 'lifecycle-recovery',
    }),
  )
  const added = await source.add(s.bundle.publicPackage)
  if (added.welcome == null) throw new Error('Missing Welcome')
  s.installBob(
    (
      await processWelcome({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity: s.bob,
        invite: {
          groupID: 'lifecycle-recovery',
          inviterID: s.alice.id,
          recipientDID: s.bob.id,
          ledgerEntries: source.tokens,
        },
        welcome: added.welcome,
        keyPackageBundle: s.bundle,
      })
    ).group,
  )
  const ledger = await import('./fixtures/lifecycle.js')
  const revoked = await fixture.agent(81)
  const rev = await revokeChain({
    seed: ledger.controllerSeed,
    profile: 0,
    did: fixture.controllerID,
    chain: [ledger.inception],
    subject: revoked.id,
  })
  const revoke = await revokeWithProof({
    identity: s.alice,
    group: s.aliceGroup(),
    deny: [revoked.id],
    log: { chain: [ledger.inception, rev], events: [] },
  })
  if (revoke.status !== 'built') throw new Error('Expected revoke')
  s.installAlice(revoke.result.newGroup)
  await source.commit({
    proposals: [],
    entries: revoke.result.newGroup.ledgerTokens.slice(source.tokens.length),
  })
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
      ledgerEntries: s.aliceGroup().ledgerTokens,
    }),
  )
  await s.aliceGroup().processMessage({ message: replacement.commitMessage })
  const rejoiningBob = await independentPeer(
    fixtureOptions({
      identity: s.bob,
      controller: await fixture.timedBinding({ identity: s.bob, iat: 100, exp: 200, prefix }),
      lifetime: {
        notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
        notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
      },
    }),
  )
  await source.peer.process(await rejoiningBob.external(await source.groupInfo(), true))
  await renewAuthor(
    source,
    await fixture.timedBinding({ identity: s.alice, iat: 100, exp: 200, prefix }),
  )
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
  if (reset.status !== 'built') throw new Error('Expected reset')
  s.installAlice(reset.result.newGroup)
  await source.commit({
    proposals: [],
    entries: reset.result.newGroup.ledgerTokens.slice(source.tokens.length),
  })
  vi.spyOn(Date, 'now').mockReturnValue(180_000)
  s.installAlice(
    (
      await renewLeaf(
        fixtureOptions({
          identity: s.alice,
          now: Date.now,
          group: s.aliceGroup(),
          binding: await fixture.timedBinding({ identity: s.alice, iat: 180, exp: 280, prefix }),
        }),
      )
    ).newGroup,
  )
  await renewAuthor(
    source,
    await fixture.timedBinding({ identity: s.alice, iat: 180, exp: 280, prefix }),
  )
  const trusted = await fixture.agent(65)
  const parent = await fixture.timedBinding({ identity: trusted, iat: 100, exp: 300, prefix })
  s.installAlice(
    (
      await renewLeaf(
        fixtureOptions({
          identity: s.alice,
          now: Date.now,
          group: s.aliceGroup(),
          binding: await fixture.timedBinding({
            identity: s.alice,
            iat: 180,
            exp: 280,
            prefix,
            issuer: trusted,
            parent: fixtureToken(parent.capabilityDigest),
          }),
        }),
      )
    ).newGroup,
  )
  await renewAuthor(
    source,
    await fixture.timedBinding({
      identity: s.alice,
      iat: 180,
      exp: 280,
      prefix,
      issuer: trusted,
      parent: fixtureToken(parent.capabilityDigest),
    }),
    s.aliceGroup().ledgerTokens.slice(source.tokens.length),
  )
  fresh = await fixture.timedBinding({ identity: s.bob, iat: 180, exp: 280, prefix })
  const expected = [...source.tokens]
  expect(await Promise.all(expected.map((token) => verifyLedgerEntry({ token })))).toMatchObject([
    { entry: { value: { op: 'seed' } } },
    { entry: { value: { op: 'revoke' } } },
    { entry: { value: { op: 'reset' } } },
    { entry: { value: { op: 'clock', time: 180 } } },
  ])
  expect(expected).toHaveLength(4)
  const hub = createWireHub({ authorize: () => true })
  const alice = hub.connect(s.alice)
  const bobConnection = hub.connect(s.bob)
  const connect = hub.connect.bind(hub)
  vi.spyOn(hub, 'connect').mockImplementation((identity) =>
    identity.id === s.bob.id ? bobConnection : connect(identity),
  )
  const sealLedger = vi.fn(() => {
    throw new Error('Ledger replies withheld')
  })
  const publish = bobConnection.publish.bind(bobConnection)
  bobConnection.publish = async (value) => {
    const frame = decodeHandshakeFrame(value.payload)
    const published = await publish(value)
    if (frame.kind === HANDSHAKE_KIND.recoveryRequest) {
      const request = decodeRecoveryRequest(frame.payload)
      await alice.publish({
        senderDID: s.alice.id,
        topicID: value.topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryReply,
          payload: encodeRecoveryReply({
            requestID: request.requestID,
            groupInfo: await source.sealGroupInfo(request.request),
          }),
        }),
      })
    } else if (frame.kind === HANDSHAKE_KIND.commit) {
      await source.peer.process(decodeCommitFrame(frame.payload).commit)
    } else if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest) {
      const request = decodeRecoveryConfirmRequest(frame.payload)
      const text = new TextEncoder()
      const context = concatBytes(
        ['lifecycle-recovery', request.position, request.commitDigest].map((value) => {
          const bytes = text.encode(value)
          const header = new Uint8Array(4)
          new DataView(header.buffer).setUint32(0, bytes.length)
          return concatBytes([header, bytes])
        }),
      )
      const key = await mlsExporter(
        source.peer.state.keySchedule.exporterSecret,
        'kumiai.rejoin-confirm',
        context,
        32,
        source.peer.context.cipherSuite,
      )
      const sealed = await sealStockVerdict({
        identity: s.alice,
        request: request.request,
        verdict: {
          groupID: 'lifecycle-recovery',
          requestID: request.requestID,
          position: request.position,
          commitDigest: request.commitDigest,
          verdict: 'confirmed',
          epoch: Number(source.peer.state.groupContext.epoch),
          tag: confirmationTag({ key, requestID: request.requestID }),
        },
      })
      await alice.publish({
        senderDID: s.alice.id,
        topicID: value.topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryVerdict,
          payload: encodeRecoveryVerdict({ requestID: request.requestID, sealed }),
        }),
      })
    } else if (frame.kind === HANDSHAKE_KIND.ledgerRequest) sealLedger()
    return published
  }
  const bob = recoveryPeer({ hub, identity: s.bob, access: s.access, mls: s.mls })
  let recovery: Promise<unknown> | undefined
  try {
    await bob.resync()
    recovery = bob.recover()
    await drainUntil({
      done: () => s.bobGroup().epoch === source.peer.state.groupContext.epoch,
      description: 'recovered handle',
    })
    const adopted = s.bobGroup()
    expect(adopted.ledgerTokens).toEqual(expected)
    expect(await adopted.isLedgerComplete()).toBe(true)
    const restored = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: serializeGroupState(adopted),
    })
    for (const handle of [adopted, restored]) {
      expect(handle.registry.controllers.get(fixture.controllerID)).toMatchObject({
        genFloor: 1,
        timeFloor: 180,
        recordedLog: { chain: prefix, events: [] },
      })
      expect(handle.registry.devices.get(revoked.id)?.status).toBe('revoked')
      expect(await handle.isLedgerComplete()).toBe(true)
      for (const [identity, binding] of [
        [revoked, await fixture.timedBinding({ identity: revoked, iat: 180, exp: 280, prefix })],
        [
          await fixture.agent(82),
          await fixture.timedBinding({ identity: await fixture.agent(82), iat: 180, exp: 280 }),
        ],
      ] as const) {
        const target = await independentPeer(
          fixtureOptions({
            identity,
            controller: binding,
            lifetime: {
              notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
              notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
            },
          }),
        )
        const hostile = await source.add(target.bundle.publicPackage, false)
        await expect(handle.processMessage({ message: hostile.message })).rejects.toMatchObject({
          name: 'CommitRejectedError',
        })
      }
    }
    const staleAlice = await independentPeer(
      fixtureOptions({
        identity: s.alice,
        controller: await fixture.timedBinding({ identity: s.alice, iat: 180, exp: 280 }),
        lifetime: {
          notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
          notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
        },
      }),
    )
    const preResetUpdate = await staleAlice.external(await source.groupInfo(), true)
    for (const handle of [adopted, restored]) {
      await expect(handle.processMessage({ message: preResetUpdate })).rejects.toMatchObject({
        name: 'CommitRejectedError',
      })
    }
    const admitted = await fixture.agent(83)
    const target = await independentPeer(
      fixtureOptions({
        identity: admitted,
        controller: await fixture.timedBinding({ identity: admitted, iat: 180, exp: 280, prefix }),
        lifetime: {
          notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
          notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
        },
      }),
    )
    const valid = await source.add(target.bundle.publicPackage, false)
    for (const handle of [adopted, restored])
      await handle.processMessage({ message: valid.message })
    expect(await recovery).toMatchObject({ advanced: true })
    expect(sealLedger).not.toHaveBeenCalled()
  } finally {
    await Promise.all([alice.disconnect(), bob.dispose()])
    await recovery?.catch(() => {})
    await hub.dispose()
  }
})

import {
  createControllerIdentity,
  createInception,
  createSubjectRevoke,
  didFromInception,
} from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import {
  type ControllerBinding,
  commitInvite,
  commitLedgerEntries,
  controlCapabilities,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandleEvents,
  mintLeafCapability,
  processWelcome,
  RecoveryKnowledgeError,
  restoreGroupState,
  revokeWithProof,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupMLS,
  createLedgerEntrySlot,
  createRegistryHandleAccess,
  GroupHandleRegistry,
  type GroupStatePrecondition,
  type GroupStateScopes,
  guardedReplace,
  NoPublishedAdmissionError,
  type RegistryHandleAccessParams,
} from '@kumiai/mls-rpc'
import {
  createMemoryGroupStateWorld,
  independentPeer,
  type MemoryScope,
  randomDeviceIdentity,
} from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import {
  createCommit,
  decode,
  defaultProposalTypes,
  encode,
  keyPackageDecoder,
  makeCustomExtension,
  mlsMessageDecoder,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { bindingTokens, fixtureOptions, rememberToken } from './fixtures/capability-tokens.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createRegistryGroup, type RegistryGroup } from './fixtures/registry-world.js'
import { type CommitFault, createUnconfirmedScopes } from './fixtures/unconfirmed-scopes.js'

const groups: Array<RegistryGroup> = []
const registries: Array<GroupHandleRegistry<MemoryScope>> = []

async function setup() {
  const group = await createRegistryGroup({ id: `registry-access-${groups.length}`, size: 2 })
  groups.push(group)
  const alice = group.members[0]
  const bob = group.members[1]
  if (alice == null || bob == null) throw new Error('missing members')
  const groupID = `${group.groupID}-access`
  const registry = alice.registry
  const scopes = alice.world.scopes
  const identity = group.real.members[0]?.identity
  if (identity == null) throw new Error('missing creator')
  const initial = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID,
      capabilities: controlCapabilities(),
    }),
  )
  await registry.seed({ groupID, handle: initial.group, scope: scopes.base })
  const store = await scopes.store(scopes.base)
  const read = () => registry.readHandle({ groupID, fn: (handle) => handle })
  const persisted = async () => {
    const state = await store.get(groupID)
    if (state == null || state.deleted) throw new Error('missing live state')
    return state
  }
  const persistedEpoch = async () => (await persisted()).serialized.epoch
  const next = async () => {
    const bob = await randomDeviceIdentity()
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: bob,
        capabilities: controlCapabilities(),
      }),
    )
    return registry.readHandle({
      groupID,
      fn: async (group) => {
        const { invite } = await createInvite({
          group,
          identity,
          recipientDID: bob.id,
          permission: 'member',
        })
        return (
          await commitInvite({
            identity,
            now: Date.now,
            group,
            keyPackage: bundle.publicPackage,
            invite,
          })
        ).newGroup
      },
    })
  }
  const access = createRegistryHandleAccess({
    registry,
    groupID,
    scope: scopes.base,
    initialEpoch: 0,
  })
  return {
    group,
    alice,
    bob,
    groupID,
    registry,
    scopes,
    store,
    read,
    persisted,
    persistedEpoch,
    next,
    access,
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0))
    for (const member of group.members) await member.registry.dispose()
})

test('access replace runs the guard before the save', async () => {
  const s = await setup()
  const next = await s.next()
  const seen: Array<{ epoch: bigint; isNext: boolean; registryEpoch: number | null }> = []
  await s.access.replace({
    next,
    guard: async (live) => {
      seen.push({
        epoch: live.epoch,
        isNext: live === next,
        registryEpoch: s.registry.groupEpoch(s.groupID),
      })
    },
  })
  expect(seen).toEqual([
    { epoch: next.epoch - 1n, isNext: false, registryEpoch: Number(next.epoch) - 1 },
  ])
  expect(await s.persistedEpoch()).toBe(Number(next.epoch))
})

test('a throwing guard leaves the cached handle and the row untouched', async () => {
  const s = await setup()
  const next = await s.next()
  await expect(
    s.access.replace({
      next,
      guard: async () => {
        throw new Error('guard refused')
      },
    }),
  ).rejects.toThrow('guard refused')
  const held = Number(next.epoch) - 1
  expect(
    await s.registry.readHandle({ groupID: s.groupID, fn: (handle) => Number(handle.epoch) }),
  ).toBe(held)
  expect(s.registry.groupEpoch(s.groupID)).toBe(held)
  expect(await s.persistedEpoch()).toBe(held)
})

test('guardedReplace accepts the registry access', async () => {
  const s = await setup()
  const next = await s.next()
  await guardedReplace({ access: s.access, next })
  expect(await s.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch })).toBe(
    next.epoch,
  )
})

test('the guard runs when replace is refused as stale', async () => {
  const s = await setup()
  const stale = await s.read()
  const next = await s.next()
  await guardedReplace({ access: s.access, next })
  await expect(guardedReplace({ access: s.access, next: stale })).resolves.toBeUndefined()
  expect(await s.persistedEpoch()).toBe(Number(next.epoch))
})

test("access mutate's persist checkpoint saves before the mutation resolves", async () => {
  const s = await setup()
  const stored = async () => {
    const state = await s.persisted()
    return {
      state,
      handle: await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: state.serialized,
      }),
    }
  }
  const before = await stored()
  const saves = s.alice.store.count('save')
  await s.access.mutate(async (handle, persist) => {
    await handle.reserveHandshakeGeneration(persist)
    const checkpoint = await stored()
    expect(checkpoint.state.stateVersion).toBeGreaterThan(before.state.stateVersion)
    expect(checkpoint.state.serialized.mlsState).toEqual(serializeGroupState(handle).mlsState)
    expect(s.alice.store.count('save')).toBeGreaterThan(saves)
  })
  const reserved = await stored()
  await reserved.handle.consumeHandshakeReservation(async () => undefined)
  const reservedSaves = s.alice.store.count('save')
  await s.access.mutate(async (handle, persist) => {
    await handle.consumeHandshakeReservation(persist)
    const checkpoint = await stored()
    expect(checkpoint.state.stateVersion).toBeGreaterThan(reserved.state.stateVersion)
    expect(checkpoint.state.serialized.mlsState).toEqual(serializeGroupState(handle).mlsState)
    expect(s.alice.store.count('save')).toBeGreaterThan(reservedSaves)
  })
  const consumed = await stored()
  expect(consumed.state.serialized.mlsState).not.toEqual(reserved.state.serialized.mlsState)
  expect(serializeGroupState(consumed.handle).mlsState).toEqual(consumed.state.serialized.mlsState)
})

async function boundSetup(lifetime = 3600) {
  const s = await setup()
  const seed = new Uint8Array(32).fill(73)
  const inception = await createInception({ seed, profile: 0 })
  const controllerID = didFromInception(inception.event)
  const log = { chain: [inception], events: [] }
  const signer = await createControllerIdentity({ seed, profile: 0, log })
  const alice = s.group.real.members[0]
  const bob = s.group.real.members[1]
  if (alice == null || bob == null) throw new Error('missing identities')
  const now = Math.floor(Date.now() / 1000)
  const binding = async (
    identity: MultiKeyIdentity,
    iat = now - 20,
  ): Promise<ControllerBinding> => ({
    id: controllerID,
    head: fixtureHead([inception]),
    capabilityDigest: rememberToken(
      await mintLeafCapability({
        now: () => iat * 1000,
        signer,
        controllerID,
        audience: identity.id,
        leafKey: identity.writeKey.publicKey,
        exp: now + lifetime,
      }),
    ),
  })
  const groupID = `${s.groupID}-bound`
  const requesterSlot = createLedgerEntrySlot()
  const responderSlot = createLedgerEntrySlot()
  const source = (
    await createGroup(
      fixtureOptions({
        resolveLedgerEntries: requesterSlot.resolve,
        now: Date.now,
        identity: alice.identity,
        groupID,
        controller: await binding(alice.identity),
        controllerLog: log,
        capabilities: controlCapabilities(),
      }),
    )
  ).group
  const peer = await independentPeer(
    fixtureOptions({
      identity: bob.identity,
      controller: await binding(bob.identity),
    }),
  )
  const { invite } = await createInvite({
    group: source,
    identity: alice.identity,
    recipientDID: bob.identity.id,
  })
  const added = await commitInvite({
    identity: alice.identity,
    now: Date.now,
    group: source,
    keyPackage: peer.bundle.publicPackage,
    invite,
  })
  await peer.welcome(added.welcomeMessage)
  const joined = await processWelcome({
    identity: bob.identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: peer.bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: responderSlot.resolve,
    },
  })
  await s.registry.seed({ groupID, handle: added.newGroup, scope: s.scopes.base })
  await s.bob.registry.seed({ groupID, handle: joined.group, scope: s.bob.world.scopes.base })
  const access = createRegistryHandleAccess({
    registry: s.registry,
    groupID,
    scope: s.scopes.base,
    initialEpoch: Number(added.newGroup.epoch),
  })
  const requester = createGroupMLS({
    identity: alice.identity,
    access,
    entrySlot: requesterSlot,
    recoveryBinding: async () => {
      const fresh = await binding(alice.identity)
      return { binding: fresh, capabilityTokens: bindingTokens(fresh) }
    },
  })
  const responder = createGroupMLS({
    identity: bob.identity,
    access: createRegistryHandleAccess({
      registry: s.bob.registry,
      groupID,
      scope: s.bob.world.scopes.base,
      initialEpoch: Number(joined.group.epoch),
    }),
    entrySlot: responderSlot,
  })
  const settings = async (name: string, ord: string) =>
    signLedgerEntry({
      identity: alice.identity,
      entry: { type: 'test/settings', groupID, subject: groupID, value: { name }, ord },
    })
  const denialLog = async (did: string) => ({
    chain: [
      inception,
      await createSubjectRevoke({
        seed,
        profile: 0,
        did: controllerID,
        chain: [inception],
        events: [],
        subject: did,
      }),
    ],
    events: [],
  })
  const buildRootDenial = async (did: string) => {
    const handle = joined.group
    const built = await revokeWithProof({
      identity: bob.identity,
      group: handle,
      log: await denialLog(did),
      deny: [did],
    })
    if (built.status !== 'built') throw new Error(`root denial ${built.status}`)
    const next = built.result.newGroup
    const prior = new Set(handle.ledgerTokens)
    const tokens = next.ledgerTokens.filter((token) => !prior.has(token))
    const message = decode(mlsMessageDecoder, built.result.commitMessage)
    if (message?.wireformat !== wireformats.mls_private_message)
      throw new Error('missing commit frame')
    const authored = await createCommit({
      context: peer.context,
      state: structuredClone(peer.state),
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: {
            extensions: next
              .extensions()
              .map(({ type, data }) =>
                makeCustomExtension({ extensionType: type, extensionData: data }),
              ),
          },
        },
      ],
      authenticatedData: message.privateMessage.authenticatedData,
      ratchetTreeExtension: true,
    })
    peer.adopt(authored.newState)
    return {
      commit: encode(mlsMessageEncoder, authored.commit),
      context: { senderDID: bob.identity.id, resolveLedgerEntries: async () => tokens },
    }
  }
  const buildRootAdmission = async (identity: MultiKeyIdentity) => {
    const joining = await independentPeer(
      fixtureOptions({
        identity,
        controller: await binding(identity, now - 5),
      }),
    )
    const keyPackage = decode(keyPackageDecoder, joining.bundle.publicPackage)
    if (keyPackage == null) throw new Error('missing key package')
    const built = await createCommit({
      context: peer.context,
      state: structuredClone(peer.state),
      extraProposals: [{ proposalType: defaultProposalTypes.add, add: { keyPackage } }],
      ratchetTreeExtension: true,
    })
    peer.adopt(built.newState)
    return {
      commit: encode(mlsMessageEncoder, built.commit),
      context: { senderDID: bob.identity.id },
    }
  }
  return {
    ...s,
    groupID,
    access,
    requester,
    responder,
    settings,
    denialLog,
    controllerID,
    aliceIdentity: alice.identity,
    bobIdentity: bob.identity,
    buildRootDenial,
    buildRootAdmission,
  }
}

test('groupAdmission is synchronous and published with the epoch', async () => {
  const s = await boundSetup()
  const before = await s.requester.readEpoch()
  const token = await s.settings('After adoption', '2026-10-06T00:00:00.000Z:00000001:admission')
  const candidate = await s.registry.readHandle({
    groupID: s.groupID,
    fn: async (handle) =>
      (await commitLedgerEntries({ identity: s.aliceIdentity, group: handle, tokens: [token] }))
        .newGroup,
  })
  const replace = s.registry.replaceHandle.bind(s.registry)
  const observations: Array<{ epoch: number; admissible: boolean }> = []
  vi.spyOn(s.registry, 'replaceHandle').mockImplementation(async (params) => {
    await s.registry.withReceiveHandle(s.groupID, async () => {
      const admission = await s.requester.sendAdmission()
      observations.push({ epoch: admission.epoch, admissible: admission.admissible })
      expect(s.access.epoch()).toBe(before)
      return { result: undefined, accepted: 0 }
    })
    return replace(params)
  })
  expect(s.access.admission()).toMatchObject({ epoch: before, admissible: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      guardedReplace({ access: s.access, next: candidate }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('replacement callback admission timed out')),
          5000,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  expect(observations).toEqual([{ epoch: before, admissible: true }])
  expect(s.access.epoch()).toBe(before + 1)
  expect(s.access.admission()).toMatchObject({ epoch: before + 1, admissible: true })
})

test('an unpublished admission raises NoPublishedAdmissionError', async () => {
  const s = await setup()
  const registry = s.alice.restart()
  registries.push(registry)
  const access = createRegistryHandleAccess({
    registry,
    groupID: s.groupID,
    scope: s.scopes.base,
    initialEpoch: 0,
  })
  expect(() => access.admission()).toThrow(NoPublishedAdmissionError)
})

test('adoption emits each revocation event once', async () => {
  const s = await boundSetup()
  const original = await s.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const seen: GroupHandleEvents['deviceRevoked'] = []
  original.events.on('deviceRevoked', (batch) => {
    seen.push(...batch)
  })
  const emitted = vi.fn()
  const off = s.registry.onHandleEvent('deviceRevoked', emitted)
  const log = await s.denialLog(s.bobIdentity.id)
  const built = await revokeWithProof({
    identity: s.aliceIdentity,
    group: original,
    log,
    deny: [s.bobIdentity.id],
  })
  if (built.status !== 'built') throw new Error('revocation proof produced no candidate')
  const losing = await revokeWithProof({
    identity: s.aliceIdentity,
    group: original,
    log,
    deny: [s.bobIdentity.id],
  })
  if (losing.status !== 'built') throw new Error('missing speculative losing candidate')
  expect(seen).toEqual([])
  original.confirmAdopted()
  expect(seen).toEqual([])
  await guardedReplace({ access: s.access, next: built.result.newGroup })
  expect(seen).toEqual([
    { device: s.bobIdentity.id, controller: s.controllerID, proofRef: { chainIndex: 1 } },
  ])
  built.result.newGroup.confirmAdopted()
  expect(seen).toHaveLength(1)
  const token = await s.settings(
    'After winning revocation',
    '2026-10-06T00:00:00.000Z:00000002:admission',
  )
  const advanced = await commitLedgerEntries({
    identity: s.aliceIdentity,
    group: built.result.newGroup,
    tokens: [token],
  })
  await guardedReplace({ access: s.access, next: advanced.newGroup })
  await guardedReplace({ access: s.access, next: losing.result.newGroup })
  original.confirmAdopted()
  expect(seen).toHaveLength(1)
  expect(await s.requester.readEpoch()).toBe(Number(advanced.newGroup.epoch))
  expect(emitted).toHaveBeenCalledExactlyOnceWith({ groupID: s.groupID, data: seen })
  off()
})

test('access replace forwards its bound scope and the guard', async () => {
  const s = await boundSetup()
  const replace = vi.spyOn(s.registry, 'replaceHandle')
  const request = await s.requester.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'bound-store',
  })
  const sealed = await s.responder.sealGroupInfo(request)
  const pending = await s.requester.applyRecovery({ sealed, requestID: 'bound-store' })
  expect(pending).not.toBeNull()
  if (pending == null || 'renewalRequired' in pending) throw new Error('No bound candidate')
  await pending.onAccepted()
  expect(replace).toHaveBeenCalledOnce()
  expect(replace.mock.calls[0]?.[0].groupID).toBe(s.groupID)
  expect(replace.mock.calls[0]?.[0]).toMatchObject({
    scope: s.scopes.base,
    guard: expect.any(Function),
  })
})

test('composed recovery refuses a stale reply that drops a known root denial', async () => {
  const s = await boundSetup(1000)
  const { requester, responder, buildRootDenial, buildRootAdmission } = s
  expect(await requester.prepareRecovery()).toBe('ready')
  const request = await requester.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'retain-root-denial',
  })
  const staleReply = await responder.sealGroupInfo(request)
  const denied = await randomDeviceIdentity()
  const denial = await buildRootDenial(denied.id)
  expect(
    await requester.processCommit({ commit: denial.commit, context: denial.context }),
  ).toMatchObject({ advanced: true })
  const epoch = await requester.readEpoch()
  const roster = await requester.rosterEntries()
  const ledger = await requester.getLedger()
  const admission = await buildRootAdmission(denied)
  expect(
    await requester.processCommit({ commit: admission.commit, context: admission.context }),
  ).toMatchObject({ advanced: false, refusal: 'invalid' })
  expect(
    await requester.applyRecovery({ sealed: staleReply, requestID: 'retain-root-denial' }),
  ).toBeNull()
  expect(
    await requester.processCommit({ commit: admission.commit, context: admission.context }),
  ).toMatchObject({ advanced: false, refusal: 'invalid' })
  expect(await requester.readEpoch()).toBe(epoch)
  expect(await requester.rosterEntries()).toEqual(roster)
  expect(await requester.getLedger()).toEqual(ledger)
})

test('composed adoption refuses a candidate that lost a denial learnt meanwhile', async () => {
  const { requester, responder, buildRootDenial } = await boundSetup(1000)
  expect(await requester.prepareRecovery()).toBe('ready')
  const request = await requester.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'drop-known-effect',
  })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID: 'drop-known-effect',
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('No bound candidate')
  const denial = await buildRootDenial((await randomDeviceIdentity()).id)
  expect(
    await requester.processCommit({ commit: denial.commit, context: denial.context }),
  ).toMatchObject({ advanced: true })
  const epoch = await requester.readEpoch()
  const ledger = await requester.getLedger()
  await expect(pending.onAccepted()).rejects.toBeInstanceOf(RecoveryKnowledgeError)
  expect(await requester.readEpoch()).toBe(epoch)
  expect(await requester.getLedger()).toEqual(ledger)
})

type PreconditionSetupParams = Pick<
  RegistryHandleAccessParams<MemoryScope>,
  'precondition' | 'adoptHandle' | 'settlesAdoption'
>

async function preconditionSetup(params: PreconditionSetupParams = {}) {
  const { scopes, failCommit, faultReached } = createUnconfirmedScopes(
    createMemoryGroupStateWorld().scopes,
  )
  const registry = new GroupHandleRegistry({ scopes, runtime: createRuntime() })
  registries.push(registry)
  const identity = await randomDeviceIdentity()
  const groupID = 'handle-precondition'
  const { group } = await createGroup(fixtureOptions({ now: Date.now, identity, groupID }))
  await registry.seed({ groupID, handle: group, scope: scopes.base })
  const candidate = async (value: string) => {
    const token = await signLedgerEntry({
      identity,
      entry: { type: 'app.value', groupID, subject: identity.id, value },
    })
    return registry.readHandle({
      groupID,
      fn: async (live) =>
        (await commitLedgerEntries({ group: live, identity, tokens: [token] })).newGroup,
    })
  }
  return {
    scopes,
    failCommit,
    faultReached,
    registry,
    groupID,
    epoch: Number(group.epoch),
    candidate,
    access: createRegistryHandleAccess({
      registry,
      groupID,
      scope: scopes.base,
      initialEpoch: 0,
      ...params,
    }),
    epochs: async () => {
      const row = await (await scopes.store(scopes.base)).get(groupID)
      return {
        stored: row?.deleted === false ? row.serialized.epoch : null,
        held: await registry.readHandle({ groupID, fn: (live) => Number(live.epoch) }),
      }
    },
  }
}

const noGuard = async () => {}

test('a precondition runs in the installing transaction, for its handle only', async () => {
  const f = await preconditionSetup()
  const [next, other] = [await f.candidate('next'), await f.candidate('other')]
  const precondition = vi.fn<GroupStatePrecondition<MemoryScope>>(async (tx) => {
    expect(f.scopes.isTransactionBound(tx)).toBe(true)
    const row = await (await f.scopes.store(tx)).get(f.groupID)
    expect(row?.deleted === false && row.serialized.epoch).toBe(f.epoch)
    return false
  })
  f.access.withPrecondition(next, precondition)
  await expect(f.access.replace({ next, guard: noGuard })).rejects.toMatchObject({
    reason: 'GROUP_STATE_PRECONDITION_REFUSED',
  })
  expect(precondition).toHaveBeenCalledTimes(1)
  expect(precondition.mock.calls[0]?.[1]).toBe(next)
  expect(await f.epochs()).toEqual({ stored: f.epoch, held: f.epoch })
  await f.access.replace({ next: other, guard: noGuard })
  expect(precondition).toHaveBeenCalledTimes(1)
  expect(await f.epochs()).toEqual({ stored: f.epoch + 1, held: f.epoch + 1 })
})

test("the host's own precondition and the added one must both pass", async () => {
  const calls: Array<string> = []
  const passes = { host: false, added: true }
  const f = await preconditionSetup({
    precondition: () => async () => {
      calls.push('host')
      return passes.host
    },
  })
  const next = await f.candidate('next')
  f.access.withPrecondition(next, async () => {
    calls.push('added')
    return passes.added
  })
  const replace = () =>
    f.access.replace({
      next,
      guard: async () => {
        calls.push('guard')
      },
    })
  const refused = { reason: 'GROUP_STATE_PRECONDITION_REFUSED' }
  await expect(replace()).rejects.toMatchObject(refused)
  expect(calls.splice(0)).toEqual(['guard', 'host'])
  passes.host = true
  passes.added = false
  await expect(replace()).rejects.toMatchObject(refused)
  expect(calls.splice(0)).toEqual(['guard', 'host', 'added'])
  expect(await f.epochs()).toEqual({ stored: f.epoch, held: f.epoch })
  passes.added = true
  await replace()
  expect(calls).toEqual(['guard', 'host', 'added'])
  expect(await f.epochs()).toEqual({ stored: f.epoch + 1, held: f.epoch + 1 })
})

test('a throwing precondition changes nothing and surfaces its error', async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const failure = new Error('precondition failed')
  const release = f.access.withPrecondition(next, async () => {
    throw failure
  })
  await expect(f.access.replace({ next, guard: noGuard })).rejects.toBe(failure)
  expect(await f.epochs()).toEqual({ stored: f.epoch, held: f.epoch })
  release()
  await f.access.replace({ next, guard: noGuard })
  expect(await f.epochs()).toEqual({ stored: f.epoch + 1, held: f.epoch + 1 })
})

test('releasing an older registration keeps the newer one', async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const older = vi.fn(async () => true)
  const newer = vi.fn(async () => false)
  const releaseOlder = f.access.withPrecondition(next, older)
  const releaseNewer = f.access.withPrecondition(next, newer)
  releaseOlder()
  releaseOlder()
  await expect(f.access.replace({ next, guard: noGuard })).rejects.toThrow('refused')
  expect(older).not.toHaveBeenCalled()
  expect(newer).toHaveBeenCalledTimes(1)
  releaseNewer()
  await f.access.replace({ next, guard: noGuard })
  expect(newer).toHaveBeenCalledTimes(1)
})

test('a release during a replacement does not stop it, and the next one runs without it', async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const precondition = vi.fn(async () => false)
  const release = f.access.withPrecondition(next, precondition)
  const replacing = f.access.replace({
    next,
    guard: async () => {
      entered.resolve()
      await resume.promise
    },
  })
  await entered.promise
  release()
  resume.resolve()
  await expect(replacing).rejects.toThrow('refused')
  expect(precondition).toHaveBeenCalledTimes(1)
  await f.access.replace({ next, guard: noGuard })
  expect(precondition).toHaveBeenCalledTimes(1)
  expect(await f.epochs()).toEqual({ stored: f.epoch + 1, held: f.epoch + 1 })
})

test.each<CommitFault>(['applied', 'rolled back'])(
  'an unknown commit outcome is readable after the rejection: %s',
  async (fault) => {
    const f = await preconditionSetup()
    const next = await f.candidate('next')
    const failure = new Error('closed')
    const reload = f.registry.reload.bind(f.registry)
    let pending = 0
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const order: Array<string> = []
    vi.spyOn(f.registry, 'reload').mockImplementation((groupID) => {
      pending++
      entered.resolve()
      const dropped = resume.promise
        .then(() => reload(groupID).dropped)
        .then(() => {
          order.push('reloaded')
        })
        .finally(() => pending--)
      return { dropped }
    })
    f.access.withPrecondition(next, async () => true)
    f.failCommit(fault, failure)
    const replacing = f.access.replace({ next, guard: noGuard }).catch((error: unknown) => {
      order.push('rejected')
      throw error
    })
    const rejected = expect(replacing).rejects.toBe(failure)
    await entered.promise
    expect(pending).toBe(1)
    resume.resolve()
    await rejected
    expect(f.faultReached()).toBe(true)
    expect(order).toEqual(['reloaded', 'rejected'])
    expect(pending).toBe(0)
    const epoch = f.epoch + (fault === 'applied' ? 1 : 0)
    expect(await f.epochs()).toEqual({ stored: epoch, held: epoch })
  },
)

test('a failed reload keeps the original error and drops the cached state', async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const failure = new Error('closed')
  f.access.withPrecondition(next, async () => true)
  f.failCommit('applied', failure)
  vi.spyOn(f.registry, 'reload').mockImplementationOnce(() => ({
    dropped: Promise.reject(new Error('reload failed')),
  }))
  await expect(f.access.replace({ next, guard: noGuard })).rejects.toBe(failure)
  expect(f.faultReached()).toBe(true)
  expect(await f.epochs()).toEqual({ stored: f.epoch + 1, held: f.epoch + 1 })
})

const writtenID = 'written-by-precondition'

function writingPrecondition(scopes: GroupStateScopes<MemoryScope>, result: boolean) {
  return vi.fn<GroupStatePrecondition<MemoryScope>>(async (tx, next) => {
    const saved = await (await scopes.store(tx)).save({
      groupID: writtenID,
      serialized: serializeGroupState(next),
      stateVersion: 0,
      expected: null,
    })
    expect(saved).toBe(true)
    return result
  })
}

async function hasWritten(scopes: GroupStateScopes<MemoryScope>): Promise<boolean> {
  return (await (await scopes.store(scopes.base)).get(writtenID)) != null
}

test.each(['host', 'added'] as const)(
  'a refused precondition leaves no writes: %s',
  async (origin) => {
    const f = await preconditionSetup({
      precondition: () => (tx, next) => precondition(tx, next),
    })
    const passing = async () => true
    const refusing = writingPrecondition(f.scopes, false)
    const precondition = origin === 'host' ? refusing : passing
    const next = await f.candidate('next')
    if (origin === 'added') f.access.withPrecondition(next, refusing)
    await expect(f.access.replace({ next, guard: noGuard })).rejects.toMatchObject({
      reason: 'GROUP_STATE_PRECONDITION_REFUSED',
    })
    expect(refusing).toHaveBeenCalledTimes(1)
    expect(await hasWritten(f.scopes)).toBe(false)
    expect(await f.epochs()).toEqual({ stored: f.epoch, held: f.epoch })
  },
)

test("in the caller's own transaction the caller decides about a refused precondition", async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const replaceIn = async (tx: MemoryScope) => {
    const access = createRegistryHandleAccess({
      registry: f.registry,
      groupID: f.groupID,
      scope: tx,
      initialEpoch: 0,
    })
    access.withPrecondition(next, writingPrecondition(f.scopes, false))
    await access.replace({ next, guard: noGuard })
  }
  const refused = { reason: 'GROUP_STATE_PRECONDITION_REFUSED' }
  await expect(f.scopes.withTransaction(f.scopes.base, replaceIn)).rejects.toMatchObject(refused)
  expect(await hasWritten(f.scopes)).toBe(false)
  await f.scopes.withTransaction(f.scopes.base, async (tx) => {
    await expect(replaceIn(tx)).rejects.toMatchObject(refused)
  })
  expect(await hasWritten(f.scopes)).toBe(true)
  expect(await f.epochs()).toEqual({ stored: f.epoch, held: f.epoch })
})

test('a handle behind the held one fails with its own reason before the precondition runs', async () => {
  const f = await preconditionSetup()
  const behind = await f.registry.readHandle({ groupID: f.groupID, fn: (live) => live.clone() })
  await f.access.replace({ next: await f.candidate('next'), guard: noGuard })
  const precondition = writingPrecondition(f.scopes, true)
  const release = f.access.withPrecondition(behind, precondition)
  const guard = vi.fn(noGuard)
  await expect(f.access.replace({ next: behind, guard })).rejects.toMatchObject({
    reason: 'GROUP_HANDLE_BEHIND',
    message: expect.stringContaining('behind'),
  })
  expect(guard).toHaveBeenCalledTimes(1)
  expect(precondition).not.toHaveBeenCalled()
  expect(await hasWritten(f.scopes)).toBe(false)
  release()
  await expect(f.access.replace({ next: behind, guard })).resolves.toBeUndefined()
  expect(await f.epochs()).toEqual({ stored: f.epoch + 1, held: f.epoch + 1 })
})

test('the added precondition reaches adoptHandle', async () => {
  const calls: Array<string> = []
  const adoptHandle = vi.fn()
  const f = await preconditionSetup({
    precondition: () => async () => {
      calls.push('host')
      return true
    },
    adoptHandle,
  })
  const next = await f.candidate('next')
  f.access.withPrecondition(next, async (_tx, handle) => {
    expect(handle).toBe(next)
    calls.push('added')
    return true
  })
  adoptHandle.mockImplementationOnce(async ({ handle, guard, precondition }) => {
    const replaced = await f.registry.replaceHandle({
      groupID: f.groupID,
      handle,
      guard,
      precondition,
      scope: f.scopes.base,
    })
    expect(replaced).toBe(true)
  })
  await f.access.replace({ next, guard: noGuard })
  expect(calls).toEqual(['host', 'added'])
  expect(await f.epochs()).toEqual({ stored: f.epoch + 1, held: f.epoch + 1 })
})

test('a refusal does not reload', async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const reload = vi.spyOn(f.registry, 'reload')
  f.access.withPrecondition(next, async () => false)
  await expect(f.access.replace({ next, guard: noGuard })).rejects.toThrow('refused')
  expect(reload).not.toHaveBeenCalled()
})

test('a replacement without an added precondition fails as before', async () => {
  const f = await preconditionSetup({ precondition: () => async () => true })
  const next = await f.candidate('next')
  const failure = new Error('closed')
  const reload = vi.spyOn(f.registry, 'reload')
  f.failCommit('rolled back', failure)
  await expect(f.access.replace({ next, guard: noGuard })).rejects.toBe(failure)
  expect(reload).toHaveBeenCalledTimes(1)
  expect(f.faultReached()).toBe(true)
  expect(await f.epochs()).toEqual({ stored: f.epoch, held: f.epoch })
})

test('a failure inside an open outer transaction does not wait for a reload', async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const failure = new Error('save failed')
  const reload = vi.spyOn(f.registry, 'reload')
  await expect(
    f.scopes.withTransaction(f.scopes.base, async (tx) => {
      const store = await f.scopes.store(tx)
      vi.spyOn(f.scopes, 'store').mockResolvedValue({
        ...store,
        save: async () => {
          throw failure
        },
      })
      const access = createRegistryHandleAccess({
        registry: f.registry,
        groupID: f.groupID,
        scope: tx,
        initialEpoch: 0,
      })
      access.withPrecondition(next, async () => true)
      await access.replace({ next, guard: noGuard })
    }),
  ).rejects.toBe(failure)
  vi.restoreAllMocks()
  expect(reload).not.toHaveBeenCalled()
  expect(await f.epochs()).toEqual({ stored: f.epoch, held: f.epoch })
})

test('the marker follows the scope', async () => {
  const f = await preconditionSetup()
  expect(f.access.settlesReplace).toBe(true)
  for (const settlesAdoption of [undefined, true] as const) {
    const adoptHandle = async () => {}
    const make = (scope: MemoryScope) =>
      createRegistryHandleAccess({
        registry: f.registry,
        groupID: f.groupID,
        scope,
        initialEpoch: 0,
        adoptHandle,
        settlesAdoption,
      })
    expect(make(f.scopes.base).settlesReplace).toBe(settlesAdoption)
    await f.scopes.withTransaction(f.scopes.base, async (tx) => {
      expect(make(tx).settlesReplace).toBeUndefined()
      expect(
        createRegistryHandleAccess({
          registry: f.registry,
          groupID: f.groupID,
          scope: tx,
          initialEpoch: 0,
        }).settlesReplace,
      ).toBeUndefined()
    })
  }
})

test.each<CommitFault>(['applied', 'rolled back'])(
  'a host precondition settles an unknown outcome: %s',
  async (fault) => {
    const f = await preconditionSetup({ precondition: () => async () => true })
    const next = await f.candidate('next')
    const failure = new Error('host outcome')
    const reload = vi.spyOn(f.registry, 'reload')
    f.failCommit(fault, failure)
    await expect(f.access.replace({ next, guard: noGuard })).rejects.toBe(failure)
    expect(f.faultReached()).toBe(true)
    expect(reload).toHaveBeenCalledTimes(1)
    const epoch = f.epoch + (fault === 'applied' ? 1 : 0)
    expect(await f.epochs()).toEqual({ stored: epoch, held: epoch })
  },
)

test('a direct save that was applied and rejected is readable afterwards', async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const store = f.scopes.store.bind(f.scopes)
  const failure = new Error('direct acknowledgement')
  let reject = true
  vi.spyOn(f.scopes, 'store').mockImplementation(async (scope) => {
    const held = await store(scope)
    return {
      ...held,
      save: async (input) => {
        const result = await held.save(input)
        if (scope === f.scopes.base && reject) {
          reject = false
          throw failure
        }
        return result
      },
    }
  })
  const reload = vi.spyOn(f.registry, 'reload')
  await expect(f.access.replace({ next, guard: noGuard })).rejects.toBe(failure)
  expect(reload).toHaveBeenCalledTimes(1)
  expect(await f.epochs()).toEqual({ stored: f.epoch + 1, held: f.epoch + 1 })
})

test('a refused host precondition does not reload', async () => {
  const f = await preconditionSetup({ precondition: () => async () => false })
  const next = await f.candidate('next')
  const reload = vi.spyOn(f.registry, 'reload')
  await expect(f.access.replace({ next, guard: noGuard })).rejects.toThrow('refused')
  expect(reload).not.toHaveBeenCalled()
})

test('a replacement in an outer transaction can still be rolled back', async () => {
  const f = await preconditionSetup()
  const next = await f.candidate('next')
  const failure = new Error('outer rollback')
  await expect(
    f.scopes.withTransaction(f.scopes.base, async (tx) => {
      const access = createRegistryHandleAccess({
        registry: f.registry,
        groupID: f.groupID,
        scope: tx,
        initialEpoch: 0,
        settlesAdoption: true,
      })
      await access.replace({ next, guard: noGuard })
      expect(access.settlesReplace).toBeUndefined()
      throw failure
    }),
  ).rejects.toBe(failure)
  expect(await f.epochs()).toEqual({ stored: f.epoch, held: f.epoch })
  expect(await f.access.readCommitted?.((handle) => handle.recoveryReceipts)).toEqual([])
})

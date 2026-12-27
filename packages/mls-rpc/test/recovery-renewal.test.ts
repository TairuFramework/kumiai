import { audienceConfirmation } from '@kokuin/capability'
import {
  type ControllerLog,
  createRemove,
  createRenew,
  createReset,
  createRevoke,
  createRotate,
  digestOf,
  epochHeads,
  foldLog,
  keyTarget,
  type SignedEvent,
  snapshotOf,
} from '@kokuin/controller'
import { type MultiKeyIdentity, normalizeDID, stringifyToken } from '@kokuin/token'
import {
  attestedTreeTime,
  type ControllerBinding,
  type ControllerProjection,
  commitInvite,
  confirmationTag,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  createRecoveryRequest,
  type DeviceRecord,
  type DeviceWriteResult,
  type GroupHandle,
  processWelcome,
  publishControllerLog,
  type ResolveControllerChain,
  renewLeaf,
  revokeWithProof,
} from '@kumiai/mls'
import type { AppliedRecovery, GroupMLS, PendingRecovery } from '@kumiai/rpc'
import { afterEach, expect, type Mock, test, vi } from 'vitest'

import {
  createGroupMLS,
  createLedgerEntrySlot,
  type LedgerEntrySlot,
  type RecoveryBindingRequest,
  simpleHandleAccess,
} from '../src/index.js'
import { createVerdictJudge } from '../src/recovery.js'
import { createRecoveryCandidateLifecycle } from '../src/recovery-candidate.js'
import {
  bindingTokens,
  fixtureOptions,
  fixtureToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import {
  agent,
  buildEpoch,
  type Epoch,
  type EpochMember,
  timedBinding,
} from './fixtures/controller.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'

afterEach(() => {
  vi.restoreAllMocks()
})

type Side = { identity: MultiKeyIdentity; handle: GroupHandle; mls: GroupMLS }
type SideParams = {
  identity: MultiKeyIdentity
  handle: GroupHandle
  entrySlot?: LedgerEntrySlot
  host?: (request: RecoveryBindingRequest) => Promise<ControllerBinding | null>
}

function createSide({
  identity,
  handle,
  entrySlot = createLedgerEntrySlot(),
  host,
}: SideParams): Side {
  const state = { identity, handle }
  const side: Side = Object.assign(state, {
    mls: createGroupMLS({
      identity,
      access: simpleHandleAccess({
        handle: () => state.handle,
        adopt: (next) => {
          state.handle = next
        },
      }),
      entrySlot,
      ...(host == null
        ? {}
        : {
            recoveryBinding: async (request) => {
              const binding = await host(request)
              return binding == null ? null : { binding, capabilityTokens: bindingTokens(binding) }
            },
          }),
    }),
  })
  return side
}

type ExchangeParams = { from: Side; to: Array<Side>; result: DeviceWriteResult }

async function exchange({ from, to, result }: ExchangeParams): Promise<void> {
  const entries = result.newGroup.ledgerTokens.slice(from.handle.ledgerTokens.length)
  from.handle = result.newGroup
  for (const side of to)
    await expect(
      side.mls.processCommit({
        commit: result.commitMessage,
        context: {
          senderDID: from.identity.id,
          resolveLedgerEntries: async () => entries,
          resolveCarriedTokens: async () => result.carriedTokens,
        },
      }),
    ).resolves.toMatchObject({ advanced: true })
}

type RecoverParams = { helper: Side; requestID: string }
type GrantParams = { exp?: number; prefix?: Array<SignedEvent> }
type PublishParams = { from: Side; to?: Array<Side> }

type World = {
  now: number
  epoch: Epoch
  first: EpochMember
  second: EpochMember
  third: EpochMember
  logOf: (count: number) => ControllerLog
  held: ControllerBinding
  grant: (member: EpochMember, age: number, params?: GrantParams) => Promise<ControllerBinding>
  rootBinding: (identity: MultiKeyIdentity, age: number) => Promise<ControllerBinding>
  own: Side
  helper: Side
  host: Mock<(request: RecoveryBindingRequest) => Promise<ControllerBinding | null>>
  recover: (params: RecoverParams) => Promise<AppliedRecovery>
  offer: (binding: ControllerBinding) => void
  clone: (side: Side) => Side
  publish: (log: ControllerLog, params: PublishParams) => Promise<void>
  renew: (binding: ControllerBinding, params: PublishParams) => Promise<void>
  rejectHeld: () => Promise<void>
}

type WorldParams = { resolveControllerChain?: ResolveControllerChain }

async function world({ resolveControllerChain }: WorldParams = {}): Promise<World> {
  const now = Math.floor(Date.now() / 1000)
  const epoch = await buildEpoch({ members: 3, renewEvery: now + 10_000 })
  const [first, second, third] = epoch.members
  if (first == null || second == null || third == null) throw new Error('Missing members')
  const logOf = (count: number): ControllerLog => ({
    chain: epoch.log.chain,
    events: epoch.log.events.slice(0, count),
  })
  const alice = await agent(41)
  const bob = await agent(61)
  const rootBinding = (identity: MultiKeyIdentity, age: number) =>
    timedBinding({ identity, iat: now - age, exp: now + 1000 })
  const grant = async (
    member: EpochMember,
    age: number,
    { exp = now + 1000, prefix = epoch.log.chain }: GrantParams = {},
  ): Promise<ControllerBinding> => ({
    id: epoch.did,
    head: fixtureHead(prefix),
    capabilityDigest: rememberToken(
      stringifyToken(
        await member.identity.signAuthorityToken({
          embedLongForm: true,
          payload: {
            sub: epoch.did,
            aud: bob.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: bob.writeKey.publicKey }),
            iat: now - age,
            exp,
            mbr: { add: member.add, g: 0 },
          },
        }),
      ),
    ),
  })
  const created = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID: 'recovery-renewal',
      controller: await rootBinding(alice, 30),
      controllerLog: logOf(1),
    }),
  )
  const held = await rootBinding(bob, 30)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: bob, controller: held }),
  )
  const { invite } = await createInvite({
    group: created.group,
    identity: alice,
    recipientDID: bob.id,
  })
  const added = await commitInvite({
    identity: alice,
    now: Date.now,
    group: created.group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const entrySlot = createLedgerEntrySlot()
  const joined = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveLedgerEntries: entrySlot.resolve, resolveControllerChain },
  })
  let offered: ControllerBinding | null = null
  const host = vi.fn(async (_request: RecoveryBindingRequest) => offered)
  const own = createSide({ identity: bob, handle: joined.group, entrySlot, host })
  const helper = createSide({ identity: alice, handle: added.newGroup })
  const recover = async ({ helper, requestID }: RecoverParams) => {
    const request = await own.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
    return await own.mls.applyRecovery({
      sealed: await helper.mls.sealGroupInfo(request),
      requestID,
    })
  }
  return {
    now,
    epoch,
    first,
    second,
    third,
    logOf,
    held,
    grant,
    rootBinding,
    own,
    helper,
    host,
    recover,
    offer: (binding: ControllerBinding) => {
      offered = binding
    },
    clone: (side: Side) => createSide({ identity: side.identity, handle: side.handle.clone() }),
    publish: async (log: ControllerLog, params: PublishParams) => {
      const result = await publishControllerLog({
        identity: params.from.identity,
        group: params.from.handle,
        log,
      })
      if (result == null) throw new Error('Missing log commit')
      await exchange({ from: params.from, to: params.to ?? [], result })
    },
    renew: async (binding: ControllerBinding, params: PublishParams) => {
      const result = await renewLeaf(
        fixtureOptions({
          identity: params.from.identity,
          now: Date.now,
          group: params.from.handle,
          binding,
        }),
      )
      await exchange({ from: params.from, to: params.to ?? [], result })
    },
    rejectHeld: async () => {
      await expect(own.mls.prepareRecovery()).resolves.toBe('ready')
      const pending = candidate(await recover({ helper, requestID: 'held-binding' }))
      pending.markBindingUnusable()
      pending.onDiscarded?.()
    },
  }
}

function candidate(result: AppliedRecovery): PendingRecovery {
  if (result == null || 'renewalRequired' in result) throw new Error('Expected a candidate')
  return result
}

async function treeTimeOf(group: GroupHandle): Promise<number> {
  const controllerID = group.anchor.controller
  if (controllerID == null) throw new Error('Missing controller')
  return await attestedTreeTime({
    tokens: group.tokenLookup(),
    tree: group.members(),
    registry: group.registry,
    controllerID,
  })
}

function headOf(log: ControllerLog) {
  const event = log.chain.at(-1)?.event
  if (event == null) throw new Error('Missing chain event')
  return { sequence: event.s, digest: digestOf(event) }
}

async function headState({ epoch }: World, log: ControllerLog) {
  const folded = await foldLog({ did: epoch.did, input: log })
  if (!folded.ok) throw new Error(folded.reason)
  return folded.head
}

async function rotated(f: World, log = f.logOf(1)): Promise<ControllerLog> {
  const state = await headState(f, log)
  const prior = log.chain.at(-1)
  if (prior == null) throw new Error('Missing chain event')
  const rotation = await createRotate({
    seed: f.epoch.seed,
    profile: 0,
    did: f.epoch.did,
    prior: prior.event,
    state,
    snapshot: snapshotOf({ state }),
  })
  return { chain: [...log.chain, rotation], events: [] }
}

type ExcludeSecondParams = { kind: 'removed' | 'denied'; to: Array<Side> }

async function excludeSecond(f: World, { kind, to }: ExcludeSecondParams): Promise<void> {
  const log = f.logOf(2)
  const params = {
    did: f.epoch.did,
    head: await headState(f, log),
    parents: await epochHeads({ did: f.epoch.did, log }),
    signer: f.epoch.root,
  }
  const event =
    kind === 'removed'
      ? await createRemove({ ...params, add: f.second.add })
      : await createRevoke({ ...params, target: f.second.identity.id })
  const built = await revokeWithProof({
    identity: f.helper.identity,
    group: f.helper.handle,
    log: { ...log, events: [...log.events, event] },
    ...(kind === 'removed'
      ? { remove: [{ did: f.second.identity.id, add: f.second.add }] }
      : { deny: [f.second.identity.id] }),
  })
  if (built.status !== 'built') throw new Error(`No commit: ${built.status}`)
  await exchange({ from: f.helper, to, result: built.result })
}

function denyInOwnGroup(f: World, did: string): void {
  const devices = f.own.handle.registry.devices as Map<string, DeviceRecord>
  devices.set(normalizeDID(did), { controller: normalizeDID(f.epoch.did), status: 'revoked' })
}

type AdmitParams = { identity: MultiKeyIdentity; binding: ControllerBinding; to: Array<Side> }

async function admit(f: World, { identity, binding, to }: AdmitParams): Promise<void> {
  const { identity: author, handle: group } = f.helper
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity, controller: binding }),
  )
  const { invite } = await createInvite({ group, identity: author, recipientDID: identity.id })
  const result = await commitInvite({
    identity: author,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  await exchange({ from: f.helper, to, result })
}

type DelegateParams = { issuer: MultiKeyIdentity; prefix?: Array<SignedEvent> }

async function delegated(f: World, { issuer, prefix }: DelegateParams): Promise<ControllerBinding> {
  const parent = await timedBinding({
    identity: issuer,
    iat: f.now - 8,
    exp: f.now + 1000,
    prefix,
  })
  return await timedBinding({
    identity: f.own.identity,
    issuer,
    parent: fixtureToken(parent.capabilityDigest),
    iat: f.now - 5,
    exp: f.now + 500,
    prefix,
  })
}

test('a binding from a manager that only the recovered group knows is accepted', async () => {
  const f = await world()
  await f.publish(f.logOf(2), { from: f.helper })
  await f.rejectHeld()
  f.host.mockClear()
  f.offer(await f.grant(f.second, 5))
  await expect(f.own.mls.prepareRecovery()).resolves.toBe('ready')
  const pending = candidate(await f.recover({ helper: f.helper, requestID: 'later-manager' }))
  await expect(
    f.helper.mls.processCommit({
      commit: pending.commit,
      context: { senderDID: f.own.identity.id },
    }),
  ).resolves.toMatchObject({ advanced: true })
  await pending.onAccepted()
  expect(f.own.handle.epoch).toBe(f.helper.handle.epoch)
  expect(f.own.handle.bindingOfDID(f.own.identity.id)).toEqual(
    f.helper.handle.bindingOfDID(f.own.identity.id),
  )
  expect(f.own.handle.registry).toEqual(f.helper.handle.registry)
  expect(f.host).toHaveBeenCalledTimes(1)
})

test.each(['prepared', 'requested in join'] as const)(
  'a helper without the manager is passed over and the next one is accepted: %s',
  async (origin) => {
    const f = await world()
    const late = f.clone(f.helper)
    await f.publish(f.logOf(2), { from: f.helper })
    await f.rejectHeld()
    f.host.mockClear()
    f.offer(await f.grant(f.second, 5))
    if (origin === 'prepared') await expect(f.own.mls.prepareRecovery()).resolves.toBe('ready')
    for (const requestID of ['late-1', 'late-2'])
      await expect(f.recover({ helper: late, requestID })).resolves.toBeNull()
    candidate(await f.recover({ helper: f.helper, requestID: 'current' }))
    expect(f.host).toHaveBeenCalledTimes(1)
  },
)

test('a manager that no helper knows gives no candidate', async () => {
  const f = await world()
  await f.publish(f.logOf(2), { from: f.helper })
  await f.rejectHeld()
  f.host.mockClear()
  f.offer(await f.grant(f.third, 5))
  await expect(f.own.mls.prepareRecovery()).resolves.toBe('ready')
  for (const requestID of ['unknown-1', 'unknown-2'])
    await expect(f.recover({ helper: f.helper, requestID })).resolves.toBeNull()
  expect(f.host).toHaveBeenCalledTimes(1)
})

test.each(['removed', 'denied'] as const)(
  'a manager that the recovered group has %s ends as renewal-required',
  async (kind) => {
    const f = await world()
    await f.publish(f.logOf(2), { from: f.helper })
    await excludeSecond(f, { kind, to: [] })
    await f.rejectHeld()
    f.offer(await f.grant(f.second, 5))
    await expect(f.own.mls.prepareRecovery()).resolves.toBe('ready')
    await expect(f.recover({ helper: f.helper, requestID: 'excluded' })).resolves.toEqual({
      renewalRequired: true,
    })
  },
)

test.each(['removed', 'denied'] as const)(
  'a manager that the own group has %s is refused by every helper',
  async (kind) => {
    const f = await world()
    await f.publish(f.logOf(2), { from: f.helper, to: [f.own] })
    const late = f.clone(f.helper)
    await excludeSecond(f, { kind, to: [f.own] })
    await f.rejectHeld()
    f.offer(await f.grant(f.second, 5))
    await expect(f.recover({ helper: late, requestID: 'late' })).resolves.toBeNull()
    await expect(f.recover({ helper: f.helper, requestID: 'current' })).resolves.toEqual({
      renewalRequired: true,
    })
    await expect(f.own.mls.prepareRecovery()).resolves.toBe('renewal-required')
  },
)

test('an own device that only the own group denies is refused', async () => {
  const f = await world()
  await f.rejectHeld()
  f.offer(await f.rootBinding(f.own.identity, 5))
  denyInOwnGroup(f, f.own.identity.id)
  await expect(f.recover({ helper: f.helper, requestID: 'denied-device' })).resolves.toBeNull()
})

test('an issuer that the recovered group admitted again after a reset is accepted', async () => {
  const f = await world({ resolveControllerChain: fixtureResolveControllerChain })
  const issuer = await agent(71)
  await admit(f, {
    identity: issuer,
    binding: await f.rootBinding(issuer, 30),
    to: [f.own],
  })
  const reset = await createReset({ seed: f.epoch.seed, profile: 0, gen: 1 })
  const prefix = [f.epoch.inception, reset]
  const renewed = (identity: MultiKeyIdentity) =>
    timedBinding({ identity, iat: f.now - 20, exp: f.now + 1000, prefix })
  await f.renew(await renewed(f.helper.identity), { from: f.helper, to: [f.own] })
  await f.renew(await renewed(f.own.identity), { from: f.own, to: [f.helper] })
  const built = await revokeWithProof({
    identity: f.helper.identity,
    group: f.helper.handle,
    reset: true,
    log: { chain: prefix, events: [] },
  })
  if (built.status !== 'built') throw new Error(`No commit: ${built.status}`)
  await exchange({ from: f.helper, to: [f.own], result: built.result })
  await admit(f, { identity: issuer, binding: await renewed(issuer), to: [] })
  const recordIn = (side: Side) => side.handle.registry.devices.get(normalizeDID(issuer.id))
  expect(recordIn(f.own)).toMatchObject({ status: 'revoked', reason: 'reset' })
  expect(recordIn(f.helper)).toMatchObject({ status: 'active' })
  await f.rejectHeld()
  const binding = await delegated(f, { issuer, prefix })
  f.offer(binding)
  await candidate(await f.recover({ helper: f.helper, requestID: 'admitted-again' })).onAccepted()
  expect(f.own.handle.bindingOfDID(f.own.identity.id)?.capabilityDigest).toBe(
    binding.capabilityDigest,
  )
})

test('an issuer that the own group has denied for good is refused by every helper', async () => {
  const f = await world()
  const issuer = await agent(71)
  await admit(f, {
    identity: issuer,
    binding: await f.rootBinding(issuer, 30),
    to: [f.own],
  })
  await f.rejectHeld()
  f.offer(await delegated(f, { issuer }))
  const late = f.clone(f.helper)
  const log = f.logOf(1)
  const denial = await createRevoke({
    did: f.epoch.did,
    head: await headState(f, log),
    parents: await epochHeads({ did: f.epoch.did, log }),
    signer: f.epoch.root,
    target: issuer.id,
  })
  candidate(await f.recover({ helper: late, requestID: 'before-denial' }))
  const built = await revokeWithProof({
    identity: f.helper.identity,
    group: f.helper.handle,
    log: { ...log, events: [...log.events, denial] },
    deny: [issuer.id],
  })
  if (built.status !== 'built') throw new Error(`No commit: ${built.status}`)
  await exchange({ from: f.helper, to: [f.own], result: built.result })
  await expect(f.recover({ helper: late, requestID: 'late' })).resolves.toBeNull()
  await expect(f.recover({ helper: f.helper, requestID: 'current' })).resolves.toEqual({
    renewalRequired: true,
  })
})

test('a retired key whose denial ended with a later controller state is accepted', async () => {
  const f = await world()
  const key = f.epoch.inception.event.k[0]
  if (key == null) throw new Error('Missing controller key')
  const log = await rotated(f)
  const denial = await createRevoke({
    did: f.epoch.did,
    head: await headState(f, log),
    parents: await epochHeads({ did: f.epoch.did, log }),
    signer: f.epoch.root,
    target: keyTarget(key),
  })
  await f.rejectHeld()
  await f.publish({ ...log, events: [denial] }, { from: f.helper, to: [f.own] })
  f.offer(await f.rootBinding(f.own.identity, 5))
  await expect(f.recover({ helper: f.helper, requestID: 'denied' })).resolves.toEqual({
    renewalRequired: true,
  })
  await f.publish(await rotated(f, log), { from: f.helper })
  candidate(await f.recover({ helper: f.helper, requestID: 'ended' }))
})

test('a manager grant that names a newer head of the recovered group is accepted', async () => {
  const f = await world()
  const log = await rotated(f, f.logOf(2))
  await f.publish(f.logOf(2), { from: f.helper, to: [f.own] })
  await f.publish(log, { from: f.helper })
  await f.rejectHeld()
  f.host.mockClear()
  f.offer(await f.grant(f.second, 5, { prefix: log.chain }))
  candidate(await f.recover({ helper: f.helper, requestID: 'newer-head' }))
  expect(f.host).toHaveBeenCalledTimes(1)
  expect(f.host.mock.calls[0]?.[0].recorded.head).toEqual(headOf(log))
})

test.each([true, false])(
  'a manager grant beyond the lease in the own group needs a renewed lease in the recovered group: %s',
  async (renewed) => {
    const f = await world()
    const log = f.logOf(1)
    const renewal = await createRenew({
      did: f.epoch.did,
      head: await headState(f, log),
      parents: await epochHeads({ did: f.epoch.did, log }),
      signer: f.epoch.root,
      add: f.first.add,
      lease: f.now + 30_000,
    })
    if (renewed) await f.publish({ ...log, events: [...log.events, renewal] }, { from: f.helper })
    await f.rejectHeld()
    f.offer(await f.grant(f.first, 5, { exp: f.now + 20_000 }))
    const result = await f.recover({ helper: f.helper, requestID: 'renewed-lease' })
    if (renewed) candidate(result)
    else expect(result).toEqual({ renewalRequired: true })
  },
)

test('a recovered group behind the own tree time is refused', async () => {
  const f = await world()
  const stale = f.clone(f.helper)
  await f.publish(f.logOf(2), { from: stale })
  await f.renew(await f.rootBinding(f.helper.identity, 10), { from: f.helper, to: [f.own] })
  await f.publish(f.logOf(2), { from: f.helper })
  expect(await treeTimeOf(stale.handle)).toBeLessThan(await treeTimeOf(f.own.handle))
  await f.rejectHeld()
  f.host.mockClear()
  f.offer(await f.grant(f.second, 5))
  await expect(f.own.mls.prepareRecovery()).resolves.toBe('ready')
  await expect(f.recover({ helper: stale, requestID: 'stale-reply' })).resolves.toBeNull()
  candidate(await f.recover({ helper: f.helper, requestID: 'current-reply' }))
  expect(f.host).toHaveBeenCalledTimes(1)
})

test('a known manager does not make up for a recovered group behind the own tree time', async () => {
  const f = await world()
  await f.publish(f.logOf(2), { from: f.helper, to: [f.own] })
  const stale = f.clone(f.helper)
  await f.renew(await f.rootBinding(f.helper.identity, 10), { from: f.helper, to: [f.own] })
  await f.rejectHeld()
  f.host.mockClear()
  f.offer(await f.grant(f.second, 5))
  await expect(f.recover({ helper: stale, requestID: 'stale-reply' })).resolves.toBeNull()
  candidate(await f.recover({ helper: f.helper, requestID: 'current-reply' }))
  expect(f.host).toHaveBeenCalledTimes(1)
})

test.each([true, false])(
  'a binding older than the own leaf is refused when the helper holds an even older leaf: own renewal %s',
  async (renewed) => {
    const f = await world()
    if (renewed) await f.renew(await f.rootBinding(f.own.identity, 10), { from: f.own })
    else await f.publish(f.logOf(2), { from: f.helper })
    await f.rejectHeld()
    f.offer(await f.rootBinding(f.own.identity, 20))
    const result = await f.recover({ helper: f.helper, requestID: 'older-binding' })
    if (renewed) expect(result).toEqual({ renewalRequired: true })
    else candidate(result)
    expect(f.host).toHaveBeenCalledTimes(1)
  },
)

test('the host receives its own leaf and the head of the group that asks', async () => {
  const f = await world()
  const renewed = await f.rootBinding(f.own.identity, 10)
  await f.renew(renewed, { from: f.own })
  const log = await rotated(f)
  await f.publish(log, { from: f.helper })
  expect(f.helper.handle.bindingOfDID(f.own.identity.id)?.capabilityDigest).toBe(
    f.held.capabilityDigest,
  )
  await f.rejectHeld()
  await f.recover({ helper: f.helper, requestID: 'asked-in-join' })
  const request = {
    groupID: 'recovery-renewal',
    controllerID: f.epoch.did,
    current: renewed,
  }
  expect(f.host).toHaveBeenLastCalledWith({
    ...request,
    recorded: { head: headOf(log), generation: 0 },
  })
  await expect(f.own.mls.prepareRecovery()).resolves.toBe('renewal-required')
  expect(f.host).toHaveBeenLastCalledWith({
    ...request,
    recorded: { head: headOf(f.logOf(1)), generation: 0 },
  })
  const controllers = f.own.handle.registry.controllers as Map<string, ControllerProjection>
  const projection = controllers.get(f.epoch.did)
  if (projection == null) throw new Error('Missing projection')
  controllers.set(f.epoch.did, { ...projection, recordedLog: undefined })
  await expect(f.own.mls.prepareRecovery()).resolves.toBe('renewal-required')
  expect(f.host).toHaveBeenLastCalledWith({
    ...request,
    recorded: { head: null, generation: 0 },
  })
})

test('a binding that names the recovered head needs no chain resolver', async () => {
  const f = await world()
  const log = await rotated(f)
  await f.publish(log, { from: f.helper })
  await f.rejectHeld()
  const now = Math.floor(Date.now() / 1000)
  f.offer(
    await timedBinding({
      identity: f.own.identity,
      iat: now - 5,
      exp: now + 1000,
      prefix: log.chain,
    }),
  )
  candidate(await f.recover({ helper: f.helper, requestID: 'recovered-head' }))
  expect(f.host).toHaveBeenCalledTimes(1)
})

test('a cached reset candidate cannot discard a removal recorded before installation', async () => {
  const f = await world({ resolveControllerChain: fixtureResolveControllerChain })
  await f.publish(f.logOf(2), { from: f.helper, to: [f.own] })
  const reset = await createReset({ seed: f.epoch.seed, profile: 0, gen: 1 })
  const log = { chain: [f.epoch.inception, reset], events: [] }
  await f.renew(
    await timedBinding({
      identity: f.own.identity,
      iat: f.now - 5,
      exp: f.now + 1000,
      prefix: log.chain,
    }),
    { from: f.own, to: [f.helper] },
  )
  await f.renew(
    await timedBinding({
      identity: f.helper.identity,
      iat: f.now - 5,
      exp: f.now + 1000,
      prefix: log.chain,
    }),
    { from: f.helper, to: [f.own] },
  )
  const old = f.clone(f.helper)
  const build = await revokeWithProof({
    identity: f.helper.identity,
    group: f.helper.handle,
    log,
    reset: true,
  })
  if (build.status !== 'built') throw new Error('Missing reset')
  await exchange({ from: f.helper, to: [], result: build.result })
  const pending = candidate(await f.recover({ helper: f.helper, requestID: 'reset-cached' }))
  const held = f.helper
  f.helper = old
  await excludeSecond(f, { kind: 'removed', to: [f.own] })
  f.helper = held
  await expect(pending.onAccepted()).rejects.toMatchObject({ reason: 'removal' })
})

test.each([false, true])(
  'a blocked requester gets no disclosure with approving policy %s',
  async (policy) => {
    const f = await world({ resolveControllerChain: fixtureResolveControllerChain })
    await f.publish(f.logOf(2), { from: f.helper, to: [f.own] })
    await admit(f, {
      identity: f.second.identity,
      binding: await f.rootBinding(f.second.identity, 30),
      to: [],
    })
    const retained = f.helper.handle.clone()
    await excludeSecond(f, { kind: 'removed', to: [] })
    await retained.applyLedgerEntries(f.helper.handle.ledgerTokens)
    const requester = (
      await createGroup(
        fixtureOptions({
          now: Date.now,
          identity: f.second.identity,
          groupID: retained.groupID,
          controller: await f.rootBinding(f.second.identity, 30),
          controllerLog: f.logOf(2),
        }),
      )
    ).group
    const held = await createRecoveryRequest({
      group: requester,
      identity: f.second.identity,
      requestID: 'removed-policy',
    })
    const authorise = vi.fn(async () => true)
    const helper = createGroupMLS({
      identity: f.helper.identity,
      entrySlot: createLedgerEntrySlot(),
      access: simpleHandleAccess({ handle: () => retained, adopt: async () => {} }),
      ...(policy ? { recoveryPolicy: { authorizeRequester: authorise } } : {}),
    })
    for (const method of ['sealGroupInfo', 'sealLedger'] as const)
      await expect(helper[method](new TextEncoder().encode(held.request))).rejects.toMatchObject({
        reason: 'not-a-member',
      })
  },
)

test.each([false, true])(
  'an approving signer policy cannot authorise a removed root-bound manager: %s',
  async (policy) => {
    const f = await world({ resolveControllerChain: fixtureResolveControllerChain })
    await f.publish(f.logOf(2), { from: f.helper })
    await admit(f, {
      identity: f.second.identity,
      binding: await f.rootBinding(f.second.identity, 30),
      to: [],
    })
    const group = f.helper.handle.clone()
    await excludeSecond(f, { kind: 'removed', to: [] })
    await group.applyLedgerEntries(f.helper.handle.ledgerTokens)
    const judge = createVerdictJudge({
      group,
      sourceTree: group.members(),
      known: group.registry,
      now: Date.now,
      requestID: 'blocked-signer',
      trustedResponders: null,
    })
    const key = await judge.confirmationKey({ position: '0', commitDigest: 'digest' })
    const allow = vi.fn(async () => true)
    const lifecycle = createRecoveryCandidateLifecycle({
      access: simpleHandleAccess({ handle: () => group, adopt: async () => {} }),
      group,
      commit: new Uint8Array([0]),
      close: () => {},
      judgeVerdict: judge.judgeVerdict,
      ...(policy
        ? { openCandidate: async () => ({ isSignerAllowed: allow, assertCurrent: async () => {} }) }
        : {}),
    })
    expect(
      await lifecycle.judgeVerdict({
        signer: f.second.identity.id,
        verdict: {
          groupID: group.groupID,
          requestID: 'blocked-signer',
          position: '0',
          commitDigest: 'digest',
          verdict: 'confirmed',
          epoch: Number(group.epoch),
          tag: confirmationTag({ key, requestID: 'blocked-signer' }),
        },
      }),
    ).toBe('advisory')
    expect(allow).not.toHaveBeenCalled()
  },
)

test('a recorded removed manager is reported as removed without asking for renewal', async () => {
  const f = await world({ resolveControllerChain: fixtureResolveControllerChain })
  await f.publish(f.logOf(2), { from: f.helper, to: [f.own] })
  await excludeSecond(f, { kind: 'removed', to: [] })
  const host = vi.fn(async () => null)
  const removed = createSide({ identity: f.second.identity, handle: f.helper.handle.clone(), host })
  await expect(removed.mls.prepareRecovery()).rejects.toMatchObject({ detail: 'member-removed' })
  expect(host).not.toHaveBeenCalled()
})

import { audienceConfirmation } from '@kokuin/capability'
import {
  type ControllerLog,
  createRemove,
  createRotate,
  digestOf,
  epochHeads,
  foldLog,
  snapshotOf,
} from '@kokuin/controller'
import { type MultiKeyIdentity, stringifyToken } from '@kokuin/token'
import * as mls from '@kumiai/mls'
import {
  attestedTreeTime,
  type ControllerBinding,
  type ControllerProjection,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type DeviceWriteResult,
  type GroupHandle,
  processWelcome,
  publishControllerLog,
  renewLeaf,
  revokeWithProof,
} from '@kumiai/mls'
import type { GroupMLS } from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createGroupMLS,
  createLedgerEntrySlot,
  type RecoveryBindingRequest,
  simpleHandleAccess,
} from '../src/index.js'
import { bindingTokens, fixtureOptions, rememberToken } from './fixtures/capability-tokens.js'
import { agent, buildEpoch, type EpochMember, timedBinding } from './fixtures/controller.js'
import { fixtureHead } from './fixtures/controller-head.js'

afterEach(() => {
  vi.restoreAllMocks()
})

type Side = { identity: MultiKeyIdentity; handle: GroupHandle; mls: GroupMLS }
type SideParams = {
  identity: MultiKeyIdentity
  handle: GroupHandle
  host?: (request: RecoveryBindingRequest) => Promise<ControllerBinding | null>
}

function createSide({ identity, handle, host }: SideParams): Side {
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
      entrySlot: createLedgerEntrySlot(),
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

async function world() {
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
  const grant = async (member: EpochMember, age: number): Promise<ControllerBinding> => ({
    id: epoch.did,
    head: fixtureHead(epoch.log.chain),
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
            exp: now + 1000,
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
  const joined = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
  })
  let offered: ControllerBinding | null = null
  const host = vi.fn(async (_request: RecoveryBindingRequest) => offered)
  const own = createSide({ identity: bob, handle: joined.group, host })
  const helper = createSide({ identity: alice, handle: added.newGroup })
  const recover = async ({ helper, requestID }: RecoverParams) => {
    const request = await own.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
    return await own.mls.applyRecovery({
      sealed: await helper.mls.sealGroupInfo(request),
      requestID,
    })
  }
  return {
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
    publish: async (log: ControllerLog, params: { from: Side; to?: Array<Side> }) => {
      const result = await publishControllerLog({
        identity: params.from.identity,
        group: params.from.handle,
        log,
      })
      if (result == null) throw new Error('Missing log commit')
      await exchange({ from: params.from, to: params.to ?? [], result })
    },
    renew: async (binding: ControllerBinding, params: { from: Side; to?: Array<Side> }) => {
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

function candidate(result: Awaited<ReturnType<GroupMLS['applyRecovery']>>) {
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

async function rotated(f: Awaited<ReturnType<typeof world>>): Promise<ControllerLog> {
  const folded = await foldLog({ did: f.epoch.did, input: f.logOf(1) })
  if (!folded.ok) throw new Error(folded.reason)
  const rotation = await createRotate({
    seed: f.epoch.seed,
    profile: 0,
    did: f.epoch.did,
    prior: f.epoch.inception.event,
    state: folded.head,
    snapshot: snapshotOf({ state: folded.head }),
  })
  return { chain: [f.epoch.inception, rotation], events: [] }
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

test('a manager that the recovered group does not know ends as renewal-required', async () => {
  const f = await world()
  await f.publish(f.logOf(2), { from: f.helper })
  await f.rejectHeld()
  f.offer(await f.grant(f.third, 5))
  const checks = vi.spyOn(mls, 'assertRecoveryBinding')
  await expect(f.own.mls.prepareRecovery()).resolves.toBe('ready')
  await expect(f.recover({ helper: f.helper, requestID: 'unknown-manager' })).resolves.toEqual({
    renewalRequired: true,
  })
  const recovered = checks.mock.calls.filter(([{ group }]) => group !== f.own.handle)
  expect(recovered.length).toBeGreaterThan(0)
  expect(recovered.some(([params]) => params.deferMissingMember === true)).toBe(false)
})

test('a manager that the recovered group has removed ends as renewal-required', async () => {
  const f = await world()
  const log = f.logOf(2)
  await f.publish(log, { from: f.helper })
  const folded = await foldLog({ did: f.epoch.did, input: log })
  if (!folded.ok) throw new Error(folded.reason)
  const removal = await createRemove({
    did: f.epoch.did,
    head: folded.head,
    parents: await epochHeads({ did: f.epoch.did, log }),
    signer: f.epoch.root,
    add: f.second.add,
  })
  const built = await revokeWithProof({
    identity: f.helper.identity,
    group: f.helper.handle,
    log: { ...log, events: [...log.events, removal] },
    remove: [{ did: f.second.identity.id, add: f.second.add }],
  })
  if (built.status !== 'built') throw new Error(`No removal commit: ${built.status}`)
  await exchange({ from: f.helper, to: [], result: built.result })
  await f.rejectHeld()
  f.offer(await f.grant(f.second, 5))
  await expect(f.own.mls.prepareRecovery()).resolves.toBe('ready')
  await expect(f.recover({ helper: f.helper, requestID: 'removed-manager' })).resolves.toEqual({
    renewalRequired: true,
  })
})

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

import {
  createAdd,
  createRemove,
  createReset,
  createRotate,
  digestOf,
  epochHeads,
  snapshotOf,
} from '@kokuin/controller'
import { encodePublicKey, type MultiKeyIdentity } from '@kokuin/token'
import { defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { foldControllerLog } from '../src/controller-log.js'
import { pendingSelfRemovals } from '../src/engine/commit.js'
import { treeView } from '../src/engine/tree.js'
import { foldEnvelope } from '../src/envelope-fold.js'
import { createInvite } from '../src/group.js'
import { commitLedgerEntries, commitWithEntries } from '../src/group-commit.js'
import type { GroupHandle } from '../src/group-handle.js'
import { CommitRejectedError, engineStateFor } from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import { publishControllerLog } from '../src/group-lifecycle.js'
import { removeMember } from '../src/group-membership.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { joinGroupExternal } from '../src/group-welcome.js'
import { HUB_ENTRY_TYPE, type HubValue } from '../src/hub-entry.js'
import { assertHubEntrySignersRetained } from '../src/hub-entry-signers.js'
import { removeLeavingLeaves, requestLeave } from '../src/leaving.js'
import { ledgerEntryDigest, signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import { isManagementDevice } from '../src/manager-authority.js'
import { managerEntries } from '../src/manager-entries.js'
import { DEVICE_ENTRY_TYPE, registryForLog } from '../src/registry.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import { constructFromEngine, engineContext, engineState } from './fixtures/engine.js'
import {
  addMember,
  agent,
  bindingFor,
  lifecycleGroup,
  publish,
  rawEnact,
} from './fixtures/lifecycle-ledger.js'
import { rawCommit } from './fixtures/lifecycle-pipeline.js'

const HUB: HubValue = {
  hubURL: 'https://next.example/',
  hubStoreID: 'next',
  serverDID: 'did:key:zHub',
}
afterEach(() => vi.restoreAllMocks())

async function world({ recorded = true }: { recorded?: boolean } = {}) {
  const epoch = await buildEpoch({ members: 2, renewEvery: Math.floor(Date.now() / 1000) + 10_000 })
  const [first, second] = epoch.members
  if (first == null || second == null) throw new Error('Missing managers')
  const f = await lifecycleGroup(
    epoch.log.chain,
    recorded ? epoch.log : { chain: epoch.log.chain, events: [] },
  )
  const added = await addMember({
    group: f.group,
    identity: first.identity,
    binding: await bindingFor({ identity: first.identity }),
  })
  const next = await addMember({
    group: added.group,
    identity: second.identity,
    binding: await bindingFor({ identity: second.identity }),
  })
  await added.joined.processMessage({ message: next.message })
  return {
    ...f,
    ...epoch,
    first,
    second,
    group: next.group,
    receivers: [added.joined, next.joined],
  }
}

type World = Awaited<ReturnType<typeof world>>
async function hubToken({
  group,
  identity,
  value = HUB,
}: {
  group: GroupHandle
  identity: MultiKeyIdentity
  value?: HubValue
}) {
  return signLedgerEntry({
    identity,
    entry: { groupID: group.groupID, subject: group.groupID, type: HUB_ENTRY_TYPE, value },
  })
}

async function assertRefused({
  f,
  tokens,
  proposals = [],
  pending = false,
  reason = /management device|member-removed|rejected/i,
}: {
  f: World
  tokens: Array<string>
  pending?: boolean
  reason?: RegExp
  proposals?: Array<{ kind: 'remove'; removed: number }>
}) {
  publish(f.tokens, tokens)
  const snapshots = f.receivers.map(serializeGroupState)
  await expect(
    commitWithEntries({
      group: f.group,
      identity: f.identity,
      enacted: tokens,
      proposals,
      pendingState: pending ? pendingSelfRemovals(engineStateFor(f.group)) : undefined,
      requireAdmin: false,
    }),
  ).rejects.toThrow(reason)
  const message =
    proposals.length === 0
      ? await rawEnact(f.group, tokens)
      : encode(
          mlsMessageEncoder,
          (
            await rawCommit({
              group: f.group,
              tokens,
              proposals: proposals.map(({ removed }) => ({
                proposalType: defaultProposalTypes.remove,
                remove: { removed },
              })),
            })
          ).commit,
        )
  for (const [index, receiver] of f.receivers.entries()) {
    const persist = vi.fn()
    await expect(receiver.processMessage({ message, persist })).rejects.toBeInstanceOf(
      CommitRejectedError,
    )
    expect(persist).not.toHaveBeenCalled()
    expect(serializeGroupState(receiver)).toEqual(snapshots[index])
    expect(receiver.hub).toEqual(f.group.hub)
  }
}

async function applied({ f, tokens }: { f: World; tokens: Array<string> }) {
  publish(f.tokens, tokens)
  const token = tokens[0]
  const removal =
    tokens.length === 1 &&
    token != null &&
    (await verifyLedgerEntry({ token }))?.entry.type === DEVICE_ENTRY_TYPE
  const result = removal
    ? await revokeWithEntries({ f, tokens })
    : await commitLedgerEntries({ group: f.group, identity: f.identity, tokens })
  for (const receiver of f.receivers)
    await receiver.processMessage({ message: result.commitMessage })
  f.group = result.newGroup
  return result.newGroup
}

async function revokeWithEntries({ f, tokens }: { f: World; tokens: Array<string> }) {
  const leafIndex = f.group.findMemberLeafIndex(f.first.identity.id)
  if (leafIndex == null) throw new Error('Missing removed leaf')
  return removeMember({ group: f.group, identity: f.identity, leafIndex, ledgerEntries: tokens })
}

async function removedLog(f: World) {
  const removal = await createRemove({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: f.root,
    add: f.first.add,
  })
  return { ...f.log, events: [...f.log.events, removal] }
}

async function removalToken({ f, log }: { f: World; log: World['log'] }) {
  const removal = log.events.at(-1)
  if (removal == null) throw new Error('Missing removal')
  return signLedgerEntry({
    identity: f.identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: f.group.groupID,
      subject: f.did,
      value: {
        op: 'revoke',
        proof: { chain: [], events: log.events },
        effects: [
          {
            kind: 'remove',
            member: { did: f.first.did, add: f.first.add },
            ref: { event: digestOf(removal.event) },
          },
        ],
        revoked: [],
        removed: [{ did: f.first.did, cascadedFrom: f.first.identity.id }],
      },
    },
  })
}

test('every member refuses an ordinary device hub entry', async () => {
  const f = await world()
  await assertRefused({ f, tokens: [await hubToken({ group: f.group, identity: f.identity })] })
})

test('a root-signed leaf alone gives no management authority', async () => {
  const f = await world({ recorded: false })
  await assertRefused({
    f,
    tokens: [await hubToken({ group: f.group, identity: f.first.identity })],
  })
})

test('recorded effective membership authorises the signer, not the committer', async () => {
  const f = await world()
  const token = await hubToken({ group: f.group, identity: f.first.identity })
  await applied({ f, tokens: [token] })
  for (const group of [f.group, ...f.receivers]) {
    expect(group.hub).toEqual(HUB)
    expect(await managerEntries(group)).toContain(ledgerEntryDigest(token))
  }
})

test('unpublished logs give no authority', async () => {
  const f = await world({ recorded: false })
  expect((await foldControllerLog({ did: f.did, log: f.log })).ok).toBe(true)
  await assertRefused({
    f,
    tokens: [await hubToken({ group: f.group, identity: f.first.identity })],
  })
})

test('short and long DIDs decide alike', async () => {
  const f = await world()
  const token = await hubToken({ group: f.group, identity: f.first.identity })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('Missing verified entry')
  for (const issuer of [f.first.identity.id, f.first.identity.longForm]) {
    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: f.group.anchor,
      baseRoster: f.group.roster,
      baseRegistry: f.group.registry,
      baseHub: null,
      baseRemoved: f.group.removedDIDs,
      entries: [{ verified: { ...verified, issuer }, entryID: ledgerEntryDigest(token) }],
      groupID: f.group.groupID,
      context: { controllerID: f.did, memberController: () => f.did },
    })
    expect(result).toMatchObject({ ok: true, hub: HUB, surfaced: [] })
  }
})

test.each([false, true])(
  'hub before removal and removal before hub in one commit are both refused: %s',
  async (reverse) => {
    const f = await world()
    const hub = await hubToken({ group: f.group, identity: f.first.identity })
    const remove = await removalToken({ f, log: await removedLog(f) })
    const removed = f.group.findMemberLeafIndex(f.first.identity.id)
    if (removed == null) throw new Error('Missing removed leaf')
    await assertRefused({
      f,
      tokens: reverse ? [remove, hub] : [hub, remove],
      proposals: [{ kind: 'remove', removed }],
    })
  },
)

test('leaf removal of the hub signer in that commit is refused', async () => {
  const f = await world()
  const signer = f.receivers[0]
  const other = f.receivers[1]
  if (signer == null || other == null) throw new Error('Missing receivers')
  const proposal = await signer.proposeSelfRemoval({ persist: () => {} })
  await f.group.processMessage({ message: proposal.frame })
  await other.processMessage({ message: proposal.frame })
  await assertRefused({
    f,
    tokens: [await hubToken({ group: f.group, identity: f.first.identity })],
    pending: true,
  })
})

test('later removal keeps an earlier valid hub', async () => {
  const f = await world()
  const hub = await hubToken({ group: f.group, identity: f.first.identity })
  await applied({ f, tokens: [hub] })
  await applied({ f, tokens: [await removalToken({ f, log: await removedLog(f) })] })
  expect(f.group.hub).toEqual(HUB)
  expect(await managerEntries(f.group)).toContain(ledgerEntryDigest(hub))
  const restored = await restoreGroupState({
    serialized: serializeGroupState(f.group),
    resolveControllerChain: fixtureResolveControllerChain,
  })
  expect(restored.hub).toEqual(HUB)
  expect(await managerEntries(restored)).toContain(ledgerEntryDigest(hub))
  const duplicate = await commitLedgerEntries({
    group: f.group,
    identity: f.identity,
    tokens: [hub],
  })
  const receiver = f.receivers[1]
  if (receiver == null) throw new Error('Missing receiver')
  await receiver.processMessage({ message: duplicate.commitMessage })
  expect(duplicate.newGroup.hub).toEqual(HUB)
  expect(receiver.hub).toEqual(HUB)
})

test('removed managers cannot move until a new effective add', async () => {
  const f = await world()
  const log = await removedLog(f)
  await applied({ f, tokens: [await removalToken({ f, log })] })
  const hub = await hubToken({ group: f.group, identity: f.first.identity })
  await expect(
    commitLedgerEntries({ group: f.group, identity: f.identity, tokens: [hub] }),
  ).rejects.toThrow()
  const folded = await foldControllerLog({ did: f.did, log })
  if (!folded.ok) throw new Error(folded.reason)
  const add = await createAdd({
    ...f.root.root,
    did: f.did,
    head: folded.head,
    parents: await epochHeads({ did: f.did, log }),
    member: {
      did: f.first.did,
      key: encodePublicKey({ publicKey: f.first.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: Math.floor(Date.now() / 1000) + 10_000,
    },
  })
  const next = await publishControllerLog({
    group: f.group,
    identity: f.identity,
    log: { ...log, events: [...log.events, add] },
  })
  if (next == null) throw new Error('Missing new add')
  f.group = next.newGroup
  const readded = await addMember({
    group: f.group,
    identity: f.first.identity,
    binding: await bindingFor({ identity: f.first.identity }),
  })
  f.group = readded.group
  const result = await commitLedgerEntries({ group: f.group, identity: f.identity, tokens: [hub] })
  expect(result.newGroup.hub).toEqual(HUB)
})

test('rotation and reset do not revive the removed add', async () => {
  const f = await world()
  const known = await registryForLog({ controller: f.did, log: await removedLog(f) })
  const projection = known.controllers.get(f.did)
  if (projection == null) throw new Error('Missing projection')
  const rotation = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: snapshotOf({ state: f.head }),
  })
  const reset = await createReset({ seed: f.seed, profile: 0, gen: 1 })
  const token = await hubToken({ group: f.group, identity: f.first.identity })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('Missing verified entry')
  for (const log of [
    { chain: [f.inception, rotation], events: [] },
    { chain: [f.inception, reset], events: [] },
  ]) {
    const registry = await registryForLog({ controller: f.did, log })
    const held = registry.controllers.get(f.did)
    if (held == null) throw new Error('Missing rotated projection')
    const retained = {
      ...registry,
      controllers: new Map([[f.did, { ...held, removedMembers: projection.removedMembers }]]),
    }
    expect(
      await isManagementDevice({ controller: f.did, registry: retained, did: f.first.did }),
    ).toBe(false)
    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: f.group.anchor,
      baseRoster: f.group.roster,
      baseRegistry: retained,
      baseHub: null,
      baseRemoved: f.group.removedDIDs,
      entries: [{ verified, entryID: ledgerEntryDigest(token) }],
      groupID: f.group.groupID,
      context: { controllerID: f.did, memberController: () => f.did },
    })
    expect(result.ok).toBe(false)
  }
})

test('all installation paths keep controller hub history and manager entries together', async () => {
  const f = await world()
  const token = await hubToken({ group: f.group, identity: f.first.identity })
  const receiver = f.receivers[1]
  if (receiver == null) throw new Error('Missing receiver')
  const stale = receiver.clone()
  await applied({ f, tokens: [token] })
  const newcomer = await agent(62)
  const welcome = await addMember({
    group: f.group,
    identity: newcomer,
    binding: await bindingFor({ identity: newcomer }),
  })
  const restored = await restoreGroupState({
    serialized: serializeGroupState(f.group),
    resolveControllerChain: fixtureResolveControllerChain,
  })
  const { groupInfo } = await exportGroupInfo({ group: f.group })
  const external = await joinGroupExternal({
    identity: identityForGroup(stale),
    now: Date.now,
    groupInfo,
    credential: stale.credential,
    resync: true,
    controller: await bindingFor({ identity: identityForGroup(stale) }),
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      capabilityTokens: [...fixtureLookup().held.values()],
    },
  })
  expect(external.group.hub).toBeNull()
  await external.group.bootstrapLedger({ tokens: f.group.ledgerTokens })
  const replay = stale.clone()
  await replay.applyLedgerEntries([token])
  for (const group of [welcome.joined, restored, external.group, replay]) {
    expect(group.hub).toEqual(HUB)
    expect(await managerEntries(group)).toContain(ledgerEntryDigest(token))
  }
  await expect(
    createInvite({
      group: f.group,
      identity: f.identity,
      recipientDID: newcomer.id,
      entries: [token],
    }),
  ).rejects.toThrow(/consumer entries/)
})

test('dropped-first hub replay has no effect after authority arrives on every installation path', async () => {
  const f = await world({ recorded: false })
  const dropped = await hubToken({ group: f.group, identity: f.first.identity })
  const log = await signLedgerEntry({
    identity: f.identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: f.group.groupID,
      subject: f.did,
      value: { op: 'log', proof: { chain: [], events: f.log.events } },
    },
  })
  const destination = { ...HUB, hubStoreID: 'accepted' }
  const valid = await hubToken({ group: f.group, identity: f.first.identity, value: destination })
  const entries = [dropped, log, valid, dropped]
  const raw = await rawCommit({ group: f.group, tokens: entries })
  const replayed = await constructFromEngine({
    state: raw.newState,
    context: engineContext(f.group),
    credential: f.group.credential,
    commitPolicy: () => 'accept',
  })
  await replayed.bootstrapLedger({ tokens: [...f.group.ledgerTokens, ...entries] })
  const restored = await restoreGroupState({
    serialized: serializeGroupState(replayed),
    resolveControllerChain: fixtureResolveControllerChain,
  })
  const newcomer = await agent(62)
  const welcome = await addMember({
    group: replayed,
    identity: newcomer,
    binding: await bindingFor({ identity: newcomer }),
  })
  for (const group of [replayed, restored, welcome.joined]) {
    expect(group.hub).toEqual(destination)
    expect(await managerEntries(group)).not.toContain(ledgerEntryDigest(dropped))
    expect(await managerEntries(group)).toContain(ledgerEntryDigest(valid))
  }
  publish(f.tokens, [dropped])
  const receiver = welcome.joined
  const duplicate = await commitLedgerEntries({
    group: welcome.group,
    identity: f.identity,
    tokens: [dropped],
  })
  await receiver.processMessage({ message: duplicate.commitMessage })
  expect(duplicate.newGroup.hub).toEqual(destination)
  expect(receiver.hub).toEqual(destination)
  expect(await managerEntries(receiver)).not.toContain(ledgerEntryDigest(dropped))
})

test('removing another member with a valid hub entry is allowed', async () => {
  const f = await world()
  const hub = await hubToken({ group: f.group, identity: f.second.identity })
  const remove = await removalToken({ f, log: await removedLog(f) })
  publish(f.tokens, [hub, remove])
  const result = await revokeWithEntries({ f, tokens: [hub, remove] })
  for (const receiver of f.receivers)
    await receiver.processMessage({ message: result.commitMessage })
  expect(result.newGroup.hub).toEqual(HUB)
})

test('old removal replay does not block a newer add', async () => {
  const f = await world()
  const log = await removedLog(f)
  const folded = await foldControllerLog({ did: f.did, log })
  if (!folded.ok) throw new Error(folded.reason)
  const add = await createAdd({
    ...f.root.root,
    did: f.did,
    head: folded.head,
    parents: await epochHeads({ did: f.did, log }),
    member: {
      did: f.first.did,
      key: encodePublicKey({ publicKey: f.first.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: Math.floor(Date.now() / 1000) + 10_000,
    },
  })
  const removal = log.events.at(-1)
  if (removal == null) throw new Error('Missing removal')
  const registry = await registryForLog({
    controller: f.did,
    log: { ...log, events: [...log.events, add, removal] },
  })
  expect(await isManagementDevice({ controller: f.did, registry, did: f.first.identity.id })).toBe(
    true,
  )
  const hub = await hubToken({ group: f.group, identity: f.first.identity })
  const verified = await verifyLedgerEntry({ token: hub })
  if (verified == null) throw new Error('Missing verified entry')
  await expect(
    assertHubEntrySignersRetained({
      group: f.group,
      registry,
      tree: treeView(engineStateFor(f.group)),
      entries: [verified],
      entryIDs: [ledgerEntryDigest(hub)],
    }),
  ).resolves.toBeUndefined()
  const remove = await removalToken({ f, log })
  const removed = await verifyLedgerEntry({ token: remove })
  if (removed == null) throw new Error('Missing removal entry')
  await expect(
    assertHubEntrySignersRetained({
      group: f.group,
      registry,
      tree: treeView(engineStateFor(f.group)),
      entries: [verified, removed],
      entryIDs: [ledgerEntryDigest(hub), ledgerEntryDigest(remove)],
    }),
  ).rejects.toMatchObject({ detail: 'member-removed' })
})

test('candidate management authority is required even with a retained signer leaf', async () => {
  const f = await world()
  const token = await hubToken({ group: f.group, identity: f.first.identity })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('Missing hub entry')
  const registry = await registryForLog({
    controller: f.did,
    log: { chain: f.log.chain, events: [] },
  })
  await expect(
    assertHubEntrySignersRetained({
      group: f.group,
      registry,
      tree: treeView(engineStateFor(f.group)),
      entries: [verified],
      entryIDs: [ledgerEntryDigest(token)],
    }),
  ).rejects.toMatchObject({ detail: 'member-removed' })
})

test('anchored controller hubs and manager signers without a bound leaf are refused', async () => {
  const f = await world()
  const token = await hubToken({ group: f.group, identity: f.first.identity })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('Missing hub entry')
  const base = {
    tokens: fixtureLookup(),
    anchor: f.group.anchor,
    baseRoster: f.group.roster,
    baseRegistry: f.group.registry,
    baseHub: null,
    baseRemoved: f.group.removedDIDs,
    entries: [{ verified, entryID: ledgerEntryDigest(token) }],
    groupID: f.group.groupID,
  }
  expect(
    await foldEnvelope({
      ...base,
      anchor: { ...base.anchor, hubGenesis: 'anchored' },
      context: { controllerID: f.did, memberController: () => f.did },
    }),
  ).toMatchObject({ ok: false, reason: 'anchored controller hub cannot change' })
  expect(
    await foldEnvelope({
      ...base,
      context: { controllerID: f.did, memberController: () => undefined },
    }),
  ).toMatchObject({ ok: false, reason: 'issuer has no pre-commit controller-bound leaf' })
})

test('only a log preceding the hub entry can supply its authority', async () => {
  const f = await world({ recorded: false })
  const hub = await hubToken({ group: f.group, identity: f.first.identity })
  const log = await signLedgerEntry({
    identity: f.identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: f.group.groupID,
      subject: f.did,
      value: { op: 'log', proof: { chain: [], events: f.log.events } },
    },
  })
  await assertRefused({ f, tokens: [hub, log] })
  expect((await applied({ f, tokens: [log, hub] })).hub).toEqual(HUB)
})

test.each(['value', 'subject', 'groupID', 'role'] as const)(
  'strict rejection and historical drops preserve the preceding hub: %s',
  async (kind) => {
    const f = await world()
    await applied({ f, tokens: [await hubToken({ group: f.group, identity: f.first.identity })] })
    const token = await signLedgerEntry({
      identity: f.first.identity,
      entry: {
        type: kind === 'role' ? 'kumiai.role' : HUB_ENTRY_TYPE,
        groupID: kind === 'groupID' ? 'other' : f.group.groupID,
        subject: kind === 'subject' ? f.first.identity.id : f.group.groupID,
        value: kind === 'value' ? { ...HUB, hubStoreID: '' } : kind === 'role' ? 'admin' : HUB,
      },
    })
    await assertRefused({ f, tokens: [token], reason: /invalid hub|subject|cross-group|reserved/ })
    const historical = f.group.clone()
    await historical.applyLedgerEntries([token])
    expect(historical.hub).toEqual(HUB)
    if (kind !== 'role')
      expect(await managerEntries(historical)).not.toContain(ledgerEntryDigest(token))
  },
)

test('failed receive and bootstrap persistence keep the preceding controller hub', async () => {
  const f = await world()
  const token = await hubToken({ group: f.group, identity: f.first.identity })
  publish(f.tokens, [token])
  const result = await commitLedgerEntries({
    group: f.group,
    identity: f.identity,
    tokens: [token],
  })
  const receiver = f.receivers[0]
  if (receiver == null) throw new Error('Missing receiver')
  const snapshot = serializeGroupState(receiver)
  const error = new Error('persist failed')
  await expect(
    receiver.processMessage({
      message: result.commitMessage,
      persist: () => {
        throw error
      },
    }),
  ).rejects.toBe(error)
  expect(serializeGroupState(receiver)).toEqual(snapshot)
  expect(receiver.hub).toBeNull()
  await receiver.processMessage({ message: result.commitMessage })
  expect(receiver.hub).toEqual(HUB)
  const pending = await constructFromEngine({
    state: engineState(result.newGroup),
    context: engineContext(result.newGroup),
    credential: f.group.credential,
  })
  await expect(
    pending.bootstrapLedger({
      tokens: result.newGroup.ledgerTokens,
      persist: () => {
        throw error
      },
    }),
  ).rejects.toBe(error)
  expect(pending.hub).toBeNull()
  await pending.bootstrapLedger({ tokens: result.newGroup.ledgerTokens })
  expect(pending.hub).toEqual(HUB)
})

test('leave and a hub entry retain the manager signer and later left keeps the hub', async () => {
  const f = await world()
  const signer = f.receivers[0]
  if (signer == null) throw new Error('Missing signer')
  const leave = await requestLeave({ group: signer, identity: f.first.identity })
  if (leave == null) throw new Error('Missing leave')
  const wish = leave.newGroup.ledgerTokens.at(-1)
  if (wish == null) throw new Error('Missing wish')
  const hub = await hubToken({ group: signer, identity: f.first.identity })
  publish(f.tokens, [wish, hub])
  const built = await commitLedgerEntries({
    group: signer,
    identity: f.first.identity,
    tokens: [wish, hub],
  })
  await f.group.processMessage({ message: built.commitMessage })
  const other = f.receivers[1]
  if (other == null) throw new Error('Missing receiver')
  await other.processMessage({ message: built.commitMessage })
  expect(other.hub).toEqual(HUB)
  const removed = await removeLeavingLeaves({ group: f.group, identity: f.identity })
  if (removed.result == null) throw new Error('Missing removal')
  publish(f.tokens, removed.result.newGroup.ledgerTokens)
  await other.processMessage({ message: removed.result.commitMessage })
  expect(other.hub).toEqual(HUB)
  expect(other.findMemberLeafIndex(f.first.identity.id)).toBeUndefined()
})

test('every receiver refuses removal of a leaving fresh hub signer', async () => {
  const f = await world()
  const signer = f.receivers[0]
  const other = f.receivers[1]
  if (signer == null || other == null) throw new Error('Missing receivers')
  const leave = await requestLeave({ group: signer, identity: f.first.identity })
  if (leave == null) throw new Error('Missing leave')
  publish(f.tokens, leave.newGroup.ledgerTokens)
  await f.group.processMessage({ message: leave.commitMessage })
  await other.processMessage({ message: leave.commitMessage })
  const removed = f.group.findMemberLeafIndex(f.first.identity.id)
  const wish = [...f.group.registry.leaves.keys()][0]
  if (removed == null || wish == null) throw new Error('Missing wish')
  const left = await signLedgerEntry({
    identity: f.identity,
    entry: {
      groupID: f.group.groupID,
      type: DEVICE_ENTRY_TYPE,
      subject: f.first.identity.id,
      value: { op: 'left', leave: wish },
    },
  })
  f.receivers[0] = leave.newGroup
  await assertRefused({
    f,
    tokens: [await hubToken({ group: f.group, identity: f.first.identity }), left],
    proposals: [{ kind: 'remove', removed }],
  })
})

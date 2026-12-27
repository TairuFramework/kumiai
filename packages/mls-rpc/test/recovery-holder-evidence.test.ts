import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MultiKeyIdentity } from '@kokuin/token'
import * as mls from '@kumiai/mls'
import {
  type ControllerBinding,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
  restoreGroupState,
  type SerializedGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import type { GroupMLS } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import {
  createRecoveryBindingState,
  type RecoveryBinding,
  type RecoveryBindingRequest,
  type RecoveryCandidate,
} from '../src/recovery.js'
import { createRealBoundRecovery } from './fixtures/bound-group.js'
import { bindingTokens, fixtureOptions, rememberToken } from './fixtures/capability-tokens.js'
import * as fixture from './fixtures/controller.js'
import {
  fixtureChain,
  fixtureHead,
  fixtureResolveControllerChain,
} from './fixtures/controller-head.js'

type HeldBinding = ControllerBinding & { holderGrantDigest: string }

type ChainedRecovery = {
  bob: MultiKeyIdentity
  binding: HeldBinding
  refreshed: HeldBinding
  member: () => GroupHandle
  reload: (next: GroupHandle) => void
  requester: (recoveryBinding?: RecoveryBinding) => GroupMLS
  responder: GroupMLS
  source: () => GroupHandle
}

async function chainedRecovery(): Promise<ChainedRecovery> {
  const alice = await fixture.agent(41)
  const bob = await fixture.agent(61)
  const now = Date.now()
  let holderGrant: string
  let refreshedGrant: string
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(now - 20_000)
    holderGrant = await fixture.trustedGrant(bob)
    vi.setSystemTime(now - 10_000)
    refreshedGrant = await fixture.trustedGrant(bob)
  } finally {
    vi.useRealTimers()
  }
  const parent = await fixture.trustedGrant(alice)
  const binding = {
    ...(await fixture.bindingFor({ identity: bob, issuer: { identity: alice, parent } })),
    holderGrantDigest: rememberToken(holderGrant),
  }
  let source = (
    await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'recovery-holder-evidence',
        controller: await fixture.bindingFor({ identity: alice }),
        controllerLog: { chain: fixtureChain(binding.head), events: [] },
        leafLifetime: 604_800,
        trustedGrantLifetime: 31_536_000,
      }),
    )
  ).group
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: bob, controller: binding }),
  )
  const { invite } = await createInvite({ group: source, identity: alice, recipientDID: bob.id })
  const added = await commitInvite({
    identity: alice,
    now: Date.now,
    group: source,
    keyPackage: bundle.publicPackage,
    invite,
  })
  source = added.newGroup
  let member = (
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
    })
  ).group
  const newcomer = await fixture.agent(81)
  const nextBundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: newcomer,
      controller: await fixture.bindingFor({ identity: newcomer }),
    }),
  )
  const nextInvite = await createInvite({
    group: source,
    identity: alice,
    recipientDID: newcomer.id,
  })
  source = (
    await commitInvite({
      identity: alice,
      now: Date.now,
      group: source,
      keyPackage: nextBundle.publicPackage,
      invite: nextInvite.invite,
    })
  ).newGroup
  const requester = (recoveryBinding?: RecoveryBinding) =>
    createGroupMLS({
      identity: bob,
      access: simpleHandleAccess({
        handle: () => member,
        adopt: (next) => {
          member = next
        },
      }),
      entrySlot: createLedgerEntrySlot(),
      recoveryBinding,
    })
  const responder = createGroupMLS({
    identity: alice,
    access: simpleHandleAccess({
      handle: () => source,
      adopt: (next) => {
        source = next
      },
    }),
    entrySlot: createLedgerEntrySlot(),
  })
  return {
    bob,
    binding,
    refreshed: { ...binding, holderGrantDigest: rememberToken(refreshedGrant) },
    member: () => member,
    reload: (next: GroupHandle) => {
      member = next
    },
    requester,
    responder,
    source: () => source,
  }
}

test('the real recovery fixture delivers an input invite with its preservation clock', async () => {
  const date = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const f = await createRealBoundRecovery({
      makeAccess: async (member) => {
        expect(member.handle.ledger.map(({ verified }) => verified.entry.value)).toEqual([
          expect.objectContaining({ op: 'seed' }),
          { op: 'clock', time: 140 },
        ])
        return simpleHandleAccess({
          handle: () => member.handle,
          adopt: (next) => {
            member.handle = next
          },
        })
      },
      options: { replaceStaleLeaf: true },
    })
    expect(await f.requester.exportRecoverySecret()).toEqual(
      await f.responder.exportRecoverySecret(),
    )
  } finally {
    date.mockRestore()
  }
})

type RecoverParams = {
  fixture: ChainedRecovery
  requester: GroupMLS
  requestID: string
}

async function recover({ fixture, requester, requestID }: RecoverParams) {
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const reply = await fixture.responder.sealGroupInfo(request)
  const pending = await requester.applyRecovery({ sealed: reply, requestID })
  expect(pending).not.toBeNull()
  expect(pending).not.toHaveProperty('renewalRequired')
  if (pending == null || 'renewalRequired' in pending)
    throw new Error('Expected recovery candidate')
  const candidate = pending as RecoveryCandidate
  expect(candidate.knownRegistry).toBe(candidate.group.registry)
  return pending
}

async function acceptRecovery(fixture: ChainedRecovery, requester: GroupMLS) {
  const pending = await recover({ fixture, requester, requestID: 'chained-recovery' })
  await expect(
    fixture.responder.processCommit({
      commit: pending.commit,
      context: { senderDID: fixture.bob.id },
    }),
  ).resolves.toMatchObject({ advanced: true })
  await pending.onAccepted()
  expect(fixture.member().bindingOfDID(fixture.bob.id)?.holderGrantDigest).toBe(
    fixture.binding.holderGrantDigest,
  )
  expect(fixture.source().bindingOfDID(fixture.bob.id)?.holderGrantDigest).toBe(
    fixture.binding.holderGrantDigest,
  )
  const plaintext = new TextEncoder().encode('recovered chained member')
  const sealed = await fixture.member().encrypt({ plaintext })
  await expect(fixture.source().decrypt({ message: sealed })).resolves.toMatchObject({
    payload: plaintext,
    senderDID: fixture.bob.id,
  })
}

test('recoveryWithValidChainedBindingKeepsEvidence', async () => {
  const fixture = await chainedRecovery()
  const requester = fixture.requester()
  await expect(requester.prepareRecovery()).resolves.toBe('ready')
  await acceptRecovery(fixture, requester)
})

test('evidenceRefreshMakesNewBindingID', async () => {
  const fixture = await chainedRecovery()
  let offered = fixture.binding
  const host = vi.fn(async (_request: RecoveryBindingRequest) => ({
    binding: offered,
    capabilityTokens: bindingTokens(offered),
  }))
  const requester = fixture.requester(host)
  const first = await recover({ fixture, requester, requestID: 'unusable-binding' })
  first.markBindingUnusable()
  await expect(requester.prepareRecovery()).resolves.toBe('renewal-required')
  expect(host.mock.calls.at(-1)?.[0]).toMatchObject({
    current: { holderGrantDigest: fixture.binding.holderGrantDigest },
  })
  offered = fixture.refreshed
  expect(offered.capabilityDigest).toBe(fixture.binding.capabilityDigest)
  expect(offered.holderGrantDigest).not.toBe(fixture.binding.holderGrantDigest)
  await expect(requester.prepareRecovery()).resolves.toBe('ready')
  const refreshed = await recover({ fixture, requester, requestID: 'refreshed-evidence' })
  await expect(
    fixture.responder.processCommit({
      commit: refreshed.commit,
      context: { senderDID: fixture.bob.id },
    }),
  ).resolves.toMatchObject({ advanced: true })
  await refreshed.onAccepted()
  expect(fixture.member().bindingOfDID(fixture.bob.id)?.holderGrantDigest).toBe(
    offered.holderGrantDigest,
  )
})

test('recoveryAfterRestartKeepsEvidence', async () => {
  const fixture = await chainedRecovery()
  const directory = await mkdtemp(join(tmpdir(), 'recovery-holder-evidence-'))
  try {
    const original = fixture.member()
    await writeFile(join(directory, 'state'), serializeGroupState(original).mlsState)
    await writeFile(
      join(directory, 'metadata.json'),
      JSON.stringify({ ...serializeGroupState(original), mlsState: undefined }),
    )
    const metadata = JSON.parse(
      await readFile(join(directory, 'metadata.json'), 'utf8'),
    ) as SerializedGroupState
    const restored = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: { ...metadata, mlsState: await readFile(join(directory, 'state')) },
    })
    expect(restored.bindingOfDID(fixture.bob.id)?.holderGrantDigest).toBe(
      fixture.binding.holderGrantDigest,
    )
    fixture.reload(restored)
    const requester = fixture.requester()
    await expect(requester.prepareRecovery()).resolves.toBe('ready')
    await acceptRecovery(fixture, requester)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('recovery binding state carries a membership binding', async () => {
  const identity = await fixture.agent(41)
  const capability = await fixture.bindingFor({ identity })
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'membership-binding-state',
      controller: capability,
      controllerLog: { chain: fixtureChain(capability.head), events: [] },
    }),
  )
  const binding: ControllerBinding = {
    id: capability.id,
    head: fixtureHead(fixtureChain(capability.head)),
    member: { add: 'member-add', g: 0 },
    iat: 100,
  }
  const originalBinding = group.bindingOfDID.bind(group)
  group.bindingOfDID = (did) =>
    did === identity.id
      ? { ...binding, controller: binding.id, leafKey: identity.writeKey.publicKey }
      : originalBinding(did)
  let offered = binding
  const host = vi.fn(async (_request: RecoveryBindingRequest) => ({
    binding: offered,
    capabilityTokens: bindingTokens(offered),
  }))
  const validation = vi.spyOn(mls, 'assertRecoveryBinding').mockResolvedValue({ deferred: false })
  const join = vi.spyOn(mls, 'joinGroupExternal').mockResolvedValue({
    group,
    carriedTokens: [],
    commitMessage: new Uint8Array(),
    sourceTree: group.members(),
    sourceRegistry: group.registry,
  })
  try {
    const state = createRecoveryBindingState({ identity, host, now: Date.now })
    await expect(state.prepare(group)).resolves.toBe('ready')
    expect(validation).toHaveBeenLastCalledWith({
      now: Date.now,
      group,
      identity,
      controller: binding,
      capabilityTokens: [],
    })
    const pending = await state.join({
      group: group,
      reply: {
        groupInfo: new Uint8Array(),
        ledger: [],
        signer: identity.id,
      },
    })
    if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    pending.markBindingUnusable()
    await expect(state.prepare(group)).resolves.toBe('renewal-required')
    expect(host).toHaveBeenLastCalledWith({
      groupID: group.groupID,
      controllerID: binding.id,
      current: binding,
      recorded: await mls.recordedController(group),
    })
    expect(host).toHaveBeenCalledTimes(1)
    offered = { ...binding, iat: 101 }
    await expect(state.prepare(group)).resolves.toBe('ready')
    expect(validation).toHaveBeenLastCalledWith({
      now: Date.now,
      group,
      identity,
      controller: offered,
      capabilityTokens: [],
      deferMissingMember: true,
    })
    offered = { ...binding, member: { add: 'another-add', g: 0 } }
    await expect(state.prepare(group)).resolves.toBe('ready')
  } finally {
    validation.mockRestore()
    join.mockRestore()
  }
})

import {
  audienceConfirmation,
  CAPABILITY_DIGEST_PATTERN,
  CapabilityErrors,
  capabilityDigest,
} from '@kokuin/capability'
import {
  type ControllerLog,
  createAdd,
  createRemove,
  createRenew,
  createReset,
  createRevoke,
  createRotate,
  digestOf,
  epochHeads,
  MAX_EPOCH_EVENTS,
  MAX_LOG_EVENTS,
  pruneLog,
  type RemoveEvent,
  type SignedEvent,
  snapshotOf,
} from '@kokuin/controller'
import { compositeSign } from '@kokuin/crypto'
import {
  type DIDString,
  encodePublicKey,
  type MultiKeyIdentity,
  normalizeDID,
  stringifyToken,
} from '@kokuin/token'
import { toB64U } from '@sozai/codec'
import { CodedError } from '@sozai/error'
import { defaultProposalTypes, encode, type LeafIndex, mlsMessageEncoder } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { readCapability } from '../src/capability.js'
import { foldControllerLog, memberTombstoneIndices } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import { verifyLeafCredential, verifyManagementCapability } from '../src/engine/authentication.js'
import { incomingFacts } from '../src/engine/incoming.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { ownedLeaf, stateLeafTree } from '../src/engine/state-access.js'
import { foldEnvelope } from '../src/envelope-fold.js'
import { LeafBindingError, RevokeProofError } from '../src/errors.js'
import { commitLedgerEntries, type GroupHandle } from '../src/group.js'
import { commitInvite, createInvite } from '../src/group-commit.js'
import { createGroup } from '../src/group-create.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import { buildCommitPolicyContext } from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import * as api from '../src/group-lifecycle.js'
import {
  restoreGroupState,
  restoreGroupStateForDeletion,
  serializeGroupState,
} from '../src/group-state.js'
import { joinGroupExternal, processWelcome } from '../src/group-welcome.js'
import { computeHead, readLedgerHead } from '../src/head.js'
import { ledgerEntryDigest, signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import * as lifecycle from '../src/lifecycle.js'
import { isLapsed, leafAt, leafExpiry, prepareLifecycleGate } from '../src/lifecycle.js'
import { authenticateLifecycleProof, verifyLifecycleProof } from '../src/lifecycle-proof.js'
import { managerEntries } from '../src/manager-entries.js'
import {
  claimsFor,
  effectiveAuthorityOf,
  effectOf,
  isUnrecordedMember,
  memberRootStatus,
} from '../src/member-root.js'
import { createRecoveryRequest, sealGroupInfo, sealLedger } from '../src/recovery.js'
import { recoverySignerEligible, sealRecoveryVerdict } from '../src/recovery-verdict.js'
import {
  DEVICE_ENTRY_TYPE,
  denySetOf,
  foldControl,
  registryApply,
  registryForLog,
} from '../src/registry.js'
import { isRemovedManager } from '../src/removed-manager.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { buildEpoch, type Epoch, type EpochMember } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { countingProvider } from './fixtures/counting-provider.js'
import { identityForGroup } from './fixtures/device.js'
import { bundleBytes, engineState, restoreFromState, welcomeBytes } from './fixtures/engine.js'
import {
  agent,
  belowGateWelcome,
  pipelineGroup,
  rawApplication,
  rawBundle,
  rawCommit,
  timedBinding,
  welcomeBoundary,
} from './fixtures/lifecycle-pipeline.js'
import { buildManagementCapability } from './fixtures/management-capability.js'

afterEach(() => vi.restoreAllMocks())

async function head(did: string, log: ControllerLog) {
  const folded = await foldControllerLog({ did, log })
  if (!folded.ok) throw new Error(folded.reason)
  return folded.head
}

type GrantParams = {
  pin: EpochMember
  audience: MultiKeyIdentity
  extra?: Record<string, unknown>
}

type Fixture = Epoch & {
  identity: MultiKeyIdentity
  tokens: Map<string, string>
  group: GroupHandle
  receiver: GroupHandle
  device: MultiKeyIdentity
  binding: ControllerBinding
  a: EpochMember
  b: EpochMember
  c: EpochMember
  grant: (params: GrantParams) => Promise<string>
  rmv: SignedEvent<RemoveEvent>
  removedLog: ControllerLog
  remove: Array<{ did: DIDString; add: string }>
  publish: (group: GroupHandle) => void
  build: (survivors?: Array<string>, log?: ControllerLog) => Promise<api.RevokeBuildResult>
}

async function fixture(
  kind: 'direct' | 'parent' | 'membership' | 'holder' | 'root-holder' = 'direct',
): Promise<Fixture> {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const epoch = await buildEpoch({ members: 3, renewEvery: 2000 })
  const [a, b, c] = epoch.members
  if (a == null || b == null || c == null) throw new Error('Missing members')
  const setup = await pipelineGroup({ controllerLog: epoch.log })
  const grant = async ({ pin, audience, extra = {} }: GrantParams) =>
    stringifyToken(
      await pin.identity.signAuthorityToken({
        payload: {
          sub: epoch.did,
          aud: audience.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: audience.writeKey.publicKey }),
          iat: 100,
          exp: 900,
          mbr: { add: pin.add, g: 0 },
          ...extra,
        },
        embedLongForm: true,
      }),
    )
  const device = kind === 'membership' ? a.identity : await agent(61)
  const parent =
    kind === 'root-holder'
      ? fixtureToken(
          (await timedBinding({ identity: await agent(71), iat: 100, exp: 900 })).capabilityDigest,
        )
      : await grant({ pin: a, audience: await agent(71) })
  const capability =
    kind === 'parent' || kind === 'holder' || kind === 'root-holder'
      ? stringifyToken(
          await (await agent(71)).signAuthorityToken({
            embedLongForm: true,
            payload: {
              ...readCapability(await grant({ pin: a, audience: device })).payload,
              iss: (await agent(71)).id,
              mbr: undefined,
              capDigest: rememberToken(parent),
            },
          }),
        )
      : await grant({ pin: a, audience: device })
  const binding: ControllerBinding = {
    id: epoch.did,
    head: fixtureHead(epoch.log.chain),
    ...(kind === 'membership'
      ? { member: { add: a.add, g: 0 }, iat: 100 }
      : { capabilityDigest: rememberToken(capability) }),
    ...(kind === 'holder' || kind === 'root-holder'
      ? {
          holderGrantDigest: rememberToken(
            await grant({ pin: kind === 'holder' ? b : a, audience: device }),
          ),
        }
      : {}),
  }
  const joined = await belowGateWelcome({ group: setup.group, identity: device, binding })
  const rmv = await createRemove({
    did: epoch.did,
    head: epoch.head,
    parents: await epochHeads({ did: epoch.did, log: epoch.log }),
    signer: { member: b },
    add: a.add,
  })
  const removedLog = { chain: epoch.log.chain, events: [...epoch.log.events, rmv] }
  const remove = [{ did: a.identity.id, add: a.add }]
  const publish = (group: typeof setup.group) => {
    for (const token of group.ledgerTokens) setup.tokens.set(ledgerEntryDigest(token), token)
  }
  const build = (survivors?: Array<string>, log = removedLog) =>
    api.revokeWithProof({
      identity: identityForGroup(joined.author),
      group: joined.author,
      log,
      remove,
      survivors,
    })
  return {
    ...epoch,
    ...setup,
    group: joined.author,
    receiver: joined.joined,
    device,
    binding,
    a,
    b,
    c,
    grant,
    rmv,
    removedLog,
    remove,
    publish,
    build,
  }
}

function built(result: api.RevokeBuildResult) {
  expect(result.status).toBe('built')
  if (result.status !== 'built') throw new Error(JSON.stringify(result))
  return result.result
}

type SettleParams = {
  f: Fixture
  log?: ControllerLog
  drop?: Array<string>
}

async function settle({ f, log = f.removedLog, drop = [] }: SettleParams) {
  const prior = log.chain.at(-1)
  if (prior == null) throw new Error('Missing chain')
  const state = await head(f.did, log)
  return {
    chain: [
      ...log.chain,
      await createRotate({
        seed: f.seed,
        profile: 0,
        did: f.did,
        prior: prior.event,
        state,
        snapshot: snapshotOf({ state, members: drop }),
      }),
    ],
    events: [],
  }
}

test.each([
  ['rmv cascades a direct mbr leaf', 'direct'],
  ['rmv cascades a leaf whose parent came from the removed member', 'parent'],
  ["rmv cascades the member's own membership leaf", 'membership'],
] as const)('%s', async (_name, kind) => {
  const f = await fixture(kind)
  const events = vi.fn()
  f.group.events.on('memberRemoved', events)
  const result = built(await f.build())
  result.newGroup.confirmAdopted()
  expect(result.newGroup.findMemberLeafIndex(f.device.id)).toBeUndefined()
  expect(result.newGroup.registry.devices.has(f.device.id)).toBe(false)
  expect(result.newGroup.registry.controllers.get(f.did)?.removedMembers.get(f.a.add)).toEqual({
    did: f.a.identity.id,
    gen: 0,
    proofRef: { event: digestOf(f.rmv.event) },
  })
  expect(events).toHaveBeenCalledWith([
    { controller: f.did, member: f.remove[0], removedLeaves: [f.device.id] },
  ])
  expect(
    await api.revokeWithProof({
      identity: identityForGroup(result.newGroup),
      group: result.newGroup,
      log: f.removedLog,
      remove: f.remove,
    }),
  ).toEqual({ status: 'already-revoked' })
})

test('rmv keeps a leaf whose holder grant came from another effective member', async () => {
  const f = await fixture('holder')
  const result = built(await f.build())
  expect(result.newGroup.findMemberLeafIndex(f.device.id)).toBeDefined()
  expect(
    await effectiveAuthorityOf({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      leaf: { did: f.device.id, binding: f.binding, leafKey: f.device.writeKey.publicKey },
      registry: result.newGroup.registry,
      controller: f.did,
    }),
  ).toMatchObject({ slot: 'holder', expiry: 900 })
})

test('settled rmv proved by chain index removes the same leaves', async () => {
  const f = await fixture()
  const snapshotted = await settle({ f, log: f.log })
  const published = await api.publishControllerLog({
    identity: identityForGroup(f.group),
    group: f.group,
    log: snapshotted,
  })
  if (published == null) throw new Error('Missing settlement')
  const rmv = await createRemove({
    did: f.did,
    head: await head(f.did, snapshotted),
    parents: await epochHeads({ did: f.did, log: snapshotted }),
    signer: { member: f.b },
    add: f.a.add,
  })
  const log = await settle({ f, log: { ...snapshotted, events: [rmv] } })
  const result = built(
    await api.revokeWithProof({
      identity: identityForGroup(published.newGroup),
      group: published.newGroup,
      log,
      remove: f.remove,
    }),
  )
  expect(result.newGroup.findMemberLeafIndex(f.device.id)).toBeUndefined()
  expect(
    result.newGroup.registry.controllers.get(f.did)?.removedMembers.get(f.a.add)?.proofRef,
  ).toEqual({ chainIndex: 2 })
})

test('settled rmv of a never-snapshotted incarnation is proved by its tombstone', async () => {
  const f = await fixture()
  const log = await pruneLog({ did: f.did, input: await settle({ f }) })
  expect(log.events).toEqual([])
  expect((await head(f.did, log)).tombstones?.has(f.a.add)).toBe(true)
  const result = built(
    await api.revokeWithProof({
      identity: identityForGroup(f.group),
      group: f.group,
      log,
      remove: f.remove,
    }),
  )
  expect(result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
    effects: [{ kind: 'remove', ref: { chainIndex: 1 } }],
  })
  f.publish(result.newGroup)
  await f.receiver.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })
  for (const group of [result.newGroup, f.receiver]) {
    expect(group.findMemberLeafIndex(f.device.id)).toBeUndefined()
    expect(group.registry.controllers.get(f.did)?.removedMembers.get(f.a.add)).toEqual({
      did: f.a.identity.id,
      gen: 0,
      proofRef: { chainIndex: 1 },
    })
  }
})

test('an rmv proved by its epoch event upgrades to the tombstone after the settle', async () => {
  const f = await fixture()
  const result = built(await f.build())
  const next = await api.publishControllerLog({
    identity: identityForGroup(result.newGroup),
    group: result.newGroup,
    log: await settle({ f }),
  })
  expect(
    next?.newGroup.registry.controllers.get(f.did)?.removedMembers.get(f.a.add)?.proofRef,
  ).toEqual({ chainIndex: 1 })
})

test('a settle that drops the tombstone needs the epoch proof', async () => {
  const f = await fixture()
  const log = await settle({ f, log: f.removedLog, drop: [f.a.add] })
  expect((await head(f.did, log)).tombstones?.has(f.a.add) ?? false).toBe(false)
  await expect(
    api.publishControllerLog({ identity: identityForGroup(f.group), group: f.group, log }),
  ).rejects.toMatchObject({
    detail: 'effects-mismatch',
  })
  const evidence = await api.removalEvidence({
    controller: f.did,
    log: f.removedLog,
    rmv: digestOf(f.rmv.event),
  })
  expect(evidence).toBeDefined()
  const result = built(
    await api.revokeWithProof({
      identity: identityForGroup(f.group),
      group: f.group,
      log,
      remove: f.remove,
      evidence: evidence == null ? [] : [evidence],
    }),
  )
  const next = await api.publishControllerLog({
    identity: identityForGroup(result.newGroup),
    group: result.newGroup,
    log: await settle({ f, log }),
  })
  expect(
    next?.newGroup.registry.controllers.get(f.did)?.removedMembers.get(f.a.add)?.proofRef,
  ).toEqual({ event: digestOf(f.rmv.event), epoch: digestOf(f.inception.event) })
})

test('evidence takes precedence over the tombstone', async () => {
  const f = await fixture()
  const evidence = await api.removalEvidence({
    controller: f.did,
    log: f.removedLog,
    rmv: digestOf(f.rmv.event),
  })
  if (evidence == null) throw new Error('Missing evidence')
  const result = built(
    await api.revokeWithProof({
      identity: identityForGroup(f.group),
      group: f.group,
      log: await pruneLog({ did: f.did, input: await settle({ f }) }),
      remove: f.remove,
      evidence: [evidence],
    }),
  )
  expect(result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
    effects: [{ kind: 'remove', ref: { event: digestOf(f.rmv.event) } }],
  })
})

test('seeding from a settled log learns no removal from tombstones alone, as 0.12.0', async () => {
  const f = await fixture()
  const log = await settle({ f })
  expect(
    (
      await registryForLog({
        resolveControllerChain: fixtureResolveControllerChain,
        controller: f.did,
        log,
      })
    ).controllers
      .get(f.did)
      ?.removedMembers.has(f.a.add),
  ).toBe(false)
  const reset = {
    chain: [...log.chain, await createReset({ seed: f.seed, profile: 0, gen: 1 })],
    events: [],
  }
  await expect(
    claimsFor({ controller: f.did, recorded: undefined, merged: reset, genFloor: 1 }),
  ).resolves.not.toThrow()
})

test('the tombstone upgrade index is bound to the removed DID', async () => {
  const f = await fixture()
  const { chain } = await settle({ f })
  expect(
    await memberTombstoneIndices({ did: f.did, chain, add: f.a.add, member: f.a.identity.id }),
  ).toEqual([1])
  expect(
    await memberTombstoneIndices({ did: f.did, chain, add: f.a.add, member: f.b.identity.id }),
  ).toEqual([])
})

test('a tombstone proof is checked against the tombstoned DID and the generation floor', async () => {
  const f = await fixture()
  const log = await settle({ f })
  const claim = (did: string) => ({
    kind: 'remove' as const,
    member: { did, add: f.a.add },
    ref: { chainIndex: 1 },
  })
  await expect(
    effectOf({ controller: f.did, log, claim: claim(f.a.identity.id), genFloor: 0 }),
  ).resolves.not.toThrow()
  await expect(
    async () =>
      await effectOf({ controller: f.did, log, claim: claim(f.b.identity.id), genFloor: 0 }),
  ).rejects.toThrow(expect.objectContaining({ detail: 'effects-mismatch' }))
  await expect(
    async () =>
      await effectOf({ controller: f.did, log, claim: claim(f.a.identity.id), genFloor: 1 }),
  ).rejects.toThrow(expect.objectContaining({ detail: 'generation-floor' }))
})

test.each([
  ['a tombstone of another DID', 'did', 'effects-mismatch'],
  ['a chain state that does not newly carry it', 'index', 'no-rev'],
] as const)('a tombstone proof naming %s is refused', async (_name, wrong, reason) => {
  const f = await fixture()
  const log = await settle({ f, log: await settle({ f }) })
  await expect(
    async () =>
      await authenticateLifecycleProof({
        controllerID: f.did,
        verified: {
          issuer: f.identity.id,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: f.group.groupID,
            subject: f.did,
            value: {
              op: 'revoke',
              proof: { chain: log.chain.slice(1), events: [] },
              effects: [
                {
                  kind: 'remove',
                  member: {
                    did: wrong === 'did' ? f.b.identity.id : f.a.identity.id,
                    add: f.a.add,
                  },
                  ref: { chainIndex: wrong === 'index' ? 2 : 1 },
                },
              ],
              revoked: [],
              removed: [],
            },
          },
        },
        registry: await registryForLog({
          resolveControllerChain: fixtureResolveControllerChain,
          controller: f.did,
          log: f.log,
        }),
      }),
  ).rejects.toThrow(expect.objectContaining({ constructor: RevokeProofError, detail: reason }))
})

test('revokeWithProof with retained removal evidence lands after a tombstone-dropping settle, and Welcome and restore agree', async () => {
  const f = await fixture()
  const evidence = await api.removalEvidence({
    controller: f.did,
    log: f.removedLog,
    rmv: digestOf(f.rmv.event),
  })
  if (evidence == null) throw new Error('Missing evidence')
  const log = await pruneLog({
    did: f.did,
    input: await settle({ f, log: f.removedLog, drop: [f.a.add] }),
  })
  expect(log.events).toEqual([])
  expect(
    await api.revokeWithProof({
      identity: identityForGroup(f.group),
      group: f.group,
      log,
      remove: f.remove,
    }),
  ).toEqual({
    status: 'not-provable',
    reason: 'no-rev',
  })
  const inputs = structuredClone({ log, remove: f.remove, evidence: [evidence] })
  const original = structuredClone(inputs)
  const result = built(
    await api.revokeWithProof({ identity: identityForGroup(f.group), group: f.group, ...inputs }),
  )
  expect(inputs).toEqual(original)
  const observer = await belowGateWelcome({
    group: f.group,
    identity: await agent(81),
    binding: await timedBinding({ identity: await agent(81), iat: 100, exp: 900 }),
  })
  const received = built(
    await api.revokeWithProof({
      identity: identityForGroup(observer.author),
      group: observer.author,
      ...inputs,
    }),
  )
  f.publish(received.newGroup)
  await observer.joined.processMessage({
    resolveCarriedTokens: async () => received.carriedTokens,
    message: received.commitMessage,
  })
  const welcome = await welcomeBoundary({
    group: received.newGroup,
    identity: await agent(82),
    binding: await timedBinding({ identity: await agent(82), iat: 100, exp: 900 }),
  })
  const joined = await welcome.process()
  const restored = await restoreFromState({
    state: engineState(received.newGroup),
    credential: received.newGroup.credential,
    ledgerEntries: received.newGroup.ledgerTokens,
  })
  const projection = result.newGroup.registry.controllers.get(f.did)
  for (const group of [observer.joined, joined.group, restored]) {
    expect(group.registry.controllers.get(f.did)?.removedMembers).toEqual(
      projection?.removedMembers,
    )
    expect(group.registry.controllers.get(f.did)?.recordedLog?.events).toEqual([])
  }
})

test('a removed manager stays unbanned but cannot return under another manager grant', async () => {
  const f = await fixture('membership')
  const earlierGrant = await f.grant({ pin: f.b, audience: f.a.identity })
  const result = built(await f.build())
  expect(result.newGroup.findMemberLeafIndex(f.a.identity.id)).toBeUndefined()
  expect(denySetOf(result.newGroup.registry).has(f.a.identity.id)).toBe(false)
  const leaf = (
    await rawBundle({
      group: result.newGroup,
      identity: f.a.identity,
      binding: {
        id: f.did,
        head: fixtureHead(f.log.chain),
        capabilityDigest: rememberToken(earlierGrant),
      },
    })
  ).publicPackage.leafNode
  await expect(
    verifyLeafCredential({
      credential: leaf.credential,
      signaturePublicKey: leaf.signaturePublicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => ({ registry: result.newGroup.registry, stage: 'full', mode: 'admit' }),
      },
    }),
  ).rejects.toMatchObject({ detail: 'member-removed' })
})

test("removed member's earlier-signed leaf arriving after the removal is refused", async () => {
  const f = await fixture()
  const result = built(await f.build())
  const published = await api.publishControllerLog({
    identity: identityForGroup(result.newGroup),
    group: result.newGroup,
    log: await settle({ f, log: f.log }),
  })
  if (published == null) throw new Error('Missing settlement')
  const stale = await rawBundle({
    group: published.newGroup,
    identity: await agent(83),
    binding: {
      id: f.did,
      head: fixtureHead(f.log.chain),
      capabilityDigest: rememberToken(await f.grant({ pin: f.a, audience: await agent(83) })),
    },
  })
  for (const mode of ['admit', 'retain', 'rejudge'] as const) {
    await expect(
      verifyLeafCredential({
        credential: stale.publicPackage.leafNode.credential,
        signaturePublicKey: (await agent(83)).writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ registry: published.newGroup.registry, stage: 'full', mode }),
        },
      }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
  }
})

test("removed member's concurrent log entry is refused", async () => {
  const f = await fixture()
  const concurrent = await createRenew({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: { member: f.a },
    add: f.b.add,
    lease: 2000,
  })
  const result = built(await f.build())
  await expect(
    api.publishControllerLog({
      identity: identityForGroup(result.newGroup),
      group: result.newGroup,
      log: {
        ...f.removedLog,
        events: [...f.removedLog.events, concurrent],
      },
    }),
  ).rejects.toMatchObject({ detail: 'not-endorsed' })
})

test.each([
  "cascaded device returns under another member's grant",
  'removed device returns under a new incarnation',
])('%s', async (name) => {
  const f = await fixture(name.startsWith('cascaded') ? 'direct' : 'membership')
  const result = built(await f.build())
  let group = result.newGroup
  let binding: ControllerBinding
  if (name.startsWith('cascaded'))
    binding = {
      id: f.did,
      head: fixtureHead(f.log.chain),
      capabilityDigest: rememberToken(await f.grant({ pin: f.b, audience: f.device })),
    }
  else {
    const add = await createAdd({
      seed: f.seed,
      profile: 0,
      did: f.did,
      head: await head(f.did, f.removedLog),
      parents: await epochHeads({ did: f.did, log: f.removedLog }),
      member: {
        did: f.a.did,
        key: encodePublicKey({ publicKey: f.device.writeKey.publicKey, alg: 'EdDSA' }),
        lease: 2000,
      },
    })
    const published = await api.publishControllerLog({
      identity: identityForGroup(group),
      group,
      log: {
        ...f.removedLog,
        events: [...f.removedLog.events, add],
      },
    })
    if (published == null) throw new Error('Missing add')
    group = published.newGroup
    binding = {
      id: f.did,
      head: fixtureHead(f.log.chain),
      member: { add: digestOf(add.event), g: 0 },
      iat: 150,
    }
  }
  const welcome = await welcomeBoundary({ group, identity: f.device, binding })
  const joined = await welcome.process()
  expect(joined.group.findMemberLeafIndex(f.device.id)).toBeDefined()
})

test('survivor grant keeps a direct mbr leaf; one from the removed member is refused', async () => {
  const f = await fixture()
  expect(await api.survivorTargets({ group: f.group, add: f.a.add })).toEqual([
    { did: f.device.id, leafKey: f.device.writeKey.publicKey },
  ])
  const survivor = await f.grant({ pin: f.b, audience: f.device })
  const result = built(await f.build([survivor]))
  const survivorDigests = result.newGroup.ledger.flatMap(
    ({ verified }) => (verified.entry.value as { survivors?: Array<string> }).survivors ?? [],
  )
  expect(survivorDigests).toContain(capabilityDigest(survivor))
  expect(survivorDigests.every((digest) => CAPABILITY_DIGEST_PATTERN.test(digest))).toBe(true)
  expect(result.newGroup.registry.controllers.get(f.did)?.survivorGrants.get(f.device.id)).toBe(
    survivor,
  )
  expect(result.newGroup.findMemberLeafIndex(f.device.id)).toBeDefined()
  await expect(f.build([await f.grant({ pin: f.a, audience: f.device })])).rejects.toMatchObject({
    detail: 'member-removed',
  })
})

test('survivor grant minted by a member removed in the same window is refused', async () => {
  const f = await fixture()
  const second = await createRemove({
    did: f.did,
    head: await head(f.did, f.removedLog),
    parents: await epochHeads({ did: f.did, log: f.removedLog }),
    signer: { member: f.c },
    add: f.b.add,
  })
  await expect(
    f.build([await f.grant({ pin: f.b, audience: f.device })], {
      ...f.removedLog,
      events: [...f.removedLog.events, second],
    }),
  ).rejects.toMatchObject({ detail: 'member-removed' })
})

test.each([
  { extra: { aud: (await agent(99)).id }, error: new LeafBindingError('confirmation-invalid') },
  {
    extra: {
      cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: (await agent(99)).writeKey.publicKey }),
    },
    error: new LeafBindingError('confirmation-invalid'),
  },
  {
    extra: { act: 'manage' },
    error: CapabilityErrors.create('INVALID_CAPABILITY', {
      message: 'Invalid capability: permission not granted',
    }),
  },
  {
    extra: { res: 'kumiai/devices' },
    error: CapabilityErrors.create('INVALID_CAPABILITY', {
      message: 'Invalid capability: permission not granted',
    }),
  },
  { extra: { exp: 100 + 2_592_001 }, error: new LeafBindingError('lifetime-cap') },
  { extra: { mbr: undefined }, error: new LeafBindingError('issuer-mismatch') },
  {
    extra: { capDigest: rememberToken('delegated') },
    error: new LeafBindingError('issuer-mismatch'),
  },
  {
    extra: { exp: 2001 },
    error: CapabilityErrors.create('INVALID_CAPABILITY', {
      message: "Invalid capability: member grant expires after the issuer's lease: 2000",
    }),
  },
])('survivor grant refuses invalid claims $extra', async ({ extra, error }) => {
  const f = await fixture()
  const rejection = await f
    .build([await f.grant({ pin: f.b, audience: f.device, extra })])
    .catch((cause: unknown) => cause)
  expect(Object.getPrototypeOf(rejection)).toBe(Object.getPrototypeOf(error))
  expect(rejection).toMatchObject({
    message: error.message,
    reason: error.reason,
    ...(error instanceof LeafBindingError ? { detail: error.detail } : {}),
  })
})

test('survivor grant signature is authenticated', async () => {
  const f = await fixture()
  const valid = await f.grant({ pin: f.b, audience: f.device })
  const { data, header, payload } = readCapability(valid)
  const invalid = stringifyToken({
    header,
    payload,
    data,
    signature: toB64U(
      compositeSign({
        message: new TextEncoder().encode(data),
        privateKey: f.c.authorityPrivateKey,
      }),
    ),
  })
  expect(readCapability(invalid).payload).toEqual(payload)
  const rejection = await f.build([invalid]).catch((cause: unknown) => cause)
  expect(Object.getPrototypeOf(rejection)).toBe(CodedError.prototype)
  expect(rejection).toMatchObject({ message: 'Invalid signature', reason: 'INVALID_SIGNATURE' })
})

test('a removed manager refuses survivor evidence and every credential judgement', async () => {
  const f = await fixture('membership')
  const survivor = await f.grant({ pin: f.b, audience: f.device })
  await expect(f.build([survivor])).rejects.toMatchObject({ detail: 'member-removed' })
  const { newGroup } = built(await f.build())
  const leaf = leafAt(
    engineState(f.group).ratchetTree,
    f.group.findMemberLeafIndex(f.device.id) ?? -1,
  )
  if (leaf == null) throw new Error('Missing membership')
  for (const mode of ['admit', 'retain', 'rejudge'] as const)
    await expect(
      verifyLeafCredential({
        credential: leaf.credential,
        signaturePublicKey: leaf.signaturePublicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ registry: newGroup.registry, stage: 'full', mode }),
        },
      }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
})

test.each(['direct', 'membership'] as const)(
  'commit survivor check refuses a removed %s authority',
  async (kind) => {
    const f = await fixture(kind)
    const { newGroup } = built(await f.build())
    const candidateRegistry = newGroup.registry
    expect(
      await effectiveAuthorityOf({
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup(),
        leaf: { did: f.device.id, binding: f.binding, leafKey: f.device.writeKey.publicKey },
        registry: candidateRegistry,
        controller: f.did,
      }),
    ).toEqual({ status: 'removed' })
    const gate = await prepareLifecycleGate({
      group: f.group,
      entries: [],
      candidateRegistry,
      context: buildCommitPolicyContext(f.group, {
        baseRoster: f.group.roster,
        candidateRoster: f.group.roster,
        entryIDs: [],
        enactedDeviceEntries: [],
        enactedRemovals: [],
      }),
    })
    const check = async () =>
      await gate.check(
        incomingFacts(engineState(f.group) as EngineState, {
          kind: 'commit',
          senderLeafIndex: f.group.ownLeafIndex as LeafIndex,
          proposals: [],
        }),
      )
    await expect(check()).rejects.toThrow(LeafBindingError)
    await expect(check()).rejects.toThrow(expect.objectContaining({ detail: 'member-removed' }))
  },
)

test('oversized retained removal evidence refuses with too-large', async () => {
  const f = await fixture()
  const result = api.revokeWithProof({
    identity: identityForGroup(f.group),
    group: f.group,
    log: await settle({ f }),
    remove: f.remove,
    evidence: [
      {
        controller: f.did,
        epoch: f.rmv.event.e,
        closure: {
          chain: f.log.chain,
          events: Array.from({ length: MAX_EPOCH_EVENTS + MAX_LOG_EVENTS + 2 }, () => f.rmv),
        },
      },
    ],
  })
  await expect(result).resolves.toEqual({ status: 'not-provable', reason: 'too-large' })
})

test('a substituted capability expires at the earlier of its own and substitute expiry', async () => {
  const f = await fixture()
  for (const expiry of [250, 1200]) {
    const result = built(
      await f.build([await f.grant({ pin: f.b, audience: f.device, extra: { exp: expiry } })]),
    )
    expect(
      await leafExpiry({
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup(),
        binding: f.binding,
        registry: result.newGroup.registry,
        controller: f.did,
      }),
    ).toBe(Math.min(900, expiry))
  }
})

test('a later removal cascades through the survivor grant root', async () => {
  const f = await fixture()
  const first = built(await f.build([await f.grant({ pin: f.b, audience: f.device })]))
  expect(await api.survivorTargets({ group: first.newGroup, add: f.b.add })).toEqual([
    { did: f.device.id, leafKey: f.device.writeKey.publicKey },
  ])
  const rmv = await createRemove({
    did: f.did,
    head: await head(f.did, f.removedLog),
    parents: await epochHeads({ did: f.did, log: f.removedLog }),
    signer: { member: f.c },
    add: f.b.add,
  })
  const second = built(
    await api.revokeWithProof({
      identity: identityForGroup(first.newGroup),
      group: first.newGroup,
      log: { ...f.removedLog, events: [...f.removedLog.events, rmv] },
      remove: [{ did: f.b.identity.id, add: f.b.add }],
    }),
  )
  expect(second.newGroup.findMemberLeafIndex(f.device.id)).toBeUndefined()
  expect(second.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
    removed: [{ did: f.device.id, cascadedFrom: f.b.identity.id }],
  })
})

test.each(['survivor authors its next commit', 'survivor appears in a later Welcome'])(
  '%s',
  async (name) => {
    const f = await fixture()
    const result = built(await f.build([await f.grant({ pin: f.b, audience: f.device })]))
    f.publish(result.newGroup)
    await f.receiver.processMessage({
      resolveCarriedTokens: async () => result.carriedTokens,
      message: result.commitMessage,
    })
    if (name.includes('authors')) {
      const note = await signLedgerEntry({
        identity: f.device,
        entry: {
          type: 'test.note',
          groupID: f.group.groupID,
          subject: f.device.id,
          value: 'survived',
        },
      })
      const commit = await commitLedgerEntries({
        identity: identityForGroup(f.receiver),
        group: f.receiver,
        tokens: [note],
      })
      f.publish(commit.newGroup)
      await result.newGroup.processMessage({
        resolveCarriedTokens: async () => commit.carriedTokens,
        message: commit.commitMessage,
      })
      expect(result.newGroup.epoch).toBe(commit.epoch)
    } else {
      const welcome = await welcomeBoundary({
        group: result.newGroup,
        identity: await agent(82),
        binding: await timedBinding({ identity: await agent(82), iat: 100, exp: 900 }),
      })
      expect((await welcome.process()).group.findMemberLeafIndex(f.device.id)).toBeDefined()
    }
  },
)

test("dependent survivor lapses at its survivor grant's expiry", async () => {
  const f = await fixture()
  const result = built(
    await f.build([await f.grant({ pin: f.b, audience: f.device, extra: { exp: 250 } })]),
  )
  f.publish(result.newGroup)
  await f.receiver.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })
  const early = await rawApplication(f.receiver)
  expect(
    await recoverySignerEligible({
      group: result.newGroup,
      registry: result.newGroup.registry,
      signer: f.device.id,
      now: () => 150000,
    }),
  ).toBe(true)
  const leaf = leafAt(
    engineState(result.newGroup).ratchetTree,
    result.newGroup.findMemberLeafIndex(f.device.id) ?? -1,
  )
  if (leaf == null) throw new Error('Missing survivor')
  expect(
    await leafExpiry({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      binding: f.binding,
      registry: result.newGroup.registry,
      controller: f.did,
    }),
  ).toBe(250)
  const clocker = await agent(84)
  const later = await belowGateWelcome({
    group: result.newGroup,
    identity: clocker,
    binding: await timedBinding({ identity: clocker, iat: 251, exp: 900 }),
  })
  const group = later.author
  await f.receiver.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(later.message),
    message: later.message,
  })
  const late = await rawApplication(f.receiver)
  expect(await isLapsed({ group, leaf: ownedLeaf(leaf) })).toBe(true)
  expect(
    await recoverySignerEligible({
      group,
      registry: group.registry,
      signer: f.device.id,
      now: () => 252000,
    }),
  ).toBe(false)
  await expect(
    group.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(early),
      message: early,
    }),
  ).resolves.toBeDefined()
  await expect(
    group.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(late),
      message: late,
    }),
  ).rejects.toMatchObject({ detail: 'lapsed' })
  const welcome = await welcomeBoundary({
    group,
    identity: await agent(85),
    binding: await timedBinding({ identity: await agent(85), iat: 251, exp: 900 }),
  })
  const joined = await welcome.process()
  expect(await isLapsed({ group: joined.group, leaf: ownedLeaf(leaf) })).toBe(true)
  expect(
    (
      await api.removeLapsedLeaves({
        group: later.joined,
        identity: identityForGroup(later.joined),
      })
    ).removed,
  ).toContain(f.device.id)
})

test('Welcome joiner refuses a leaf the ledger removed', async () => {
  const f = await fixture()
  const token = await signLedgerEntry({
    identity: f.identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: f.group.groupID,
      subject: f.did,
      value: {
        op: 'revoke',
        proof: { chain: [], events: [f.rmv] },
        effects: [{ kind: 'remove', member: f.remove[0], ref: { event: digestOf(f.rmv.event) } }],
        revoked: [],
        removed: [{ did: f.device.id, cascadedFrom: f.a.identity.id }],
      },
    },
  })
  const joiner = await agent(82)
  const bundle = await rawBundle({
    group: f.group,
    identity: joiner,
    binding: await timedBinding({ identity: joiner, iat: 100, exp: 900 }),
  })
  const result = await rawCommit({
    group: f.group,
    tokens: [token],
    proposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  if (result.welcome == null) throw new Error('Missing Welcome')
  const original = lifecycle.validateWelcomeTree
  const observed: Array<boolean> = []
  vi.spyOn(lifecycle, 'validateWelcomeTree').mockImplementation(async (group, judging) => {
    if (judging?.stage !== 'structural') {
      observed.push(group.registry.controllers.get(f.did)?.removedMembers.has(f.a.add) === true)
      expect(readLedgerHead(group)?.head).toEqual(
        computeHead({
          groupID: group.groupID,
          entryIDs: [...f.group.ledgerTokens, token].map(ledgerEntryDigest),
        }),
      )
    }
    await original(group, judging)
  })
  await expect(
    processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: joiner,
      invite: {
        groupID: f.group.groupID,
        inviterID: f.identity.id,
        recipientDID: joiner.id,
        ledgerEntries: [...f.group.ledgerTokens, token],
      },
      welcome: welcomeBytes(result.welcome.welcome),
      keyPackageBundle: bundleBytes({ ...bundle, ownerDID: joiner.id }),
    }),
  ).rejects.toMatchObject({ detail: 'member-removed' })
  expect(observed).toEqual([true])
})

test('concurrent mutual rmv: the first to land wins and the second is not-endorsed', async () => {
  const f = await fixture()
  const reverse = await createRemove({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: { member: f.a },
    add: f.b.add,
  })
  const result = built(await f.build())
  expect(
    await api.revokeWithProof({
      identity: identityForGroup(result.newGroup),
      group: result.newGroup,
      log: { ...f.removedLog, events: [...f.removedLog.events, reverse] },
      remove: [{ did: f.b.identity.id, add: f.b.add }],
    }),
  ).toEqual({ status: 'not-provable', reason: 'not-endorsed' })
})

test('a partial current-epoch removal closure is refused with effects-mismatch', async () => {
  const f = await fixture()
  await expect(
    async () =>
      await authenticateLifecycleProof({
        controllerID: f.did,
        verified: {
          issuer: f.identity.id,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: f.group.groupID,
            subject: f.did,
            value: {
              op: 'revoke',
              proof: { chain: [], events: [f.rmv] },
              effects: [
                {
                  kind: 'remove',
                  member: { did: f.a.identity.id, add: f.a.add },
                  ref: { event: digestOf(f.rmv.event) },
                },
              ],
              revoked: [],
              removed: [],
            },
          },
        },
        registry: await registryForLog({
          resolveControllerChain: fixtureResolveControllerChain,
          controller: f.did,
          log: { chain: f.log.chain, events: [] },
        }),
      }),
  ).rejects.toThrow(
    expect.objectContaining({ constructor: RevokeProofError, detail: 'effects-mismatch' }),
  )
})

test('a new denial after reset is not mistaken for an earlier-generation record', async () => {
  const f = await fixture()
  const target = (await agent(99)).id
  const rev = await createRevoke({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: f.root,
    target,
  })
  const first = built(
    await api.revokeWithProof({
      identity: identityForGroup(f.group),
      group: f.group,
      log: { ...f.log, events: [...f.log.events, rev] },
      deny: [target],
    }),
  )
  const log = {
    chain: [f.inception, await createReset({ seed: f.seed, profile: 0, gen: 1 })],
    events: [],
  }
  const renewed = await api.renewLeaf(
    fixtureOptions({
      identity: identityForGroup(first.newGroup),
      now: Date.now,
      group: first.newGroup,
      binding: await timedBinding({ identity: f.identity, iat: 150, exp: 900, prefix: log.chain }),
    }),
  )
  const reset = built(
    await api.revokeWithProof({
      identity: identityForGroup(renewed.newGroup),
      group: renewed.newGroup,
      reset: true,
      log,
    }),
  )
  const next = await createRevoke({
    did: f.did,
    head: await head(f.did, log),
    parents: await epochHeads({ did: f.did, log: log }),
    signer: f.root,
    target,
  })
  const result = built(
    await api.revokeWithProof({
      identity: identityForGroup(reset.newGroup),
      group: reset.newGroup,
      log: { ...log, events: [next] },
      deny: [target],
    }),
  )
  expect(result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
    effects: [{ kind: 'deny', did: target, ref: { event: digestOf(next.event) } }],
  })
})

test.each(['tombstoned', 're-added'] as const)(
  '%s incarnation after settlement has consistent log authority',
  async (incarnation) => {
    const f = await fixture()
    const withB = await belowGateWelcome({
      group: f.group,
      identity: f.b.identity,
      binding: {
        id: f.did,
        head: fixtureHead(f.log.chain),
        member: { add: f.b.add, g: 0 },
        iat: 100,
      },
    })
    const removed = built(
      await api.revokeWithProof({
        identity: identityForGroup(withB.author),
        group: withB.author,
        log: f.removedLog,
        remove: f.remove,
      }),
    )
    let add = f.a.add
    let log = f.log
    if (incarnation === 're-added') {
      const fresh = await createAdd({
        seed: f.seed,
        profile: 0,
        did: f.did,
        head: await head(f.did, f.removedLog),
        parents: await epochHeads({ did: f.did, log: f.removedLog }),
        member: {
          did: f.a.did,
          key: encodePublicKey({ publicKey: f.a.identity.writeKey.publicKey, alg: 'EdDSA' }),
          lease: 2000,
        },
      })
      add = digestOf(fresh.event)
      log = { ...f.removedLog, events: [...f.removedLog.events, fresh] }
    }
    const settled = await settle({ f, log })
    const published = await api.publishControllerLog({
      identity: identityForGroup(removed.newGroup),
      group: removed.newGroup,
      log: settled,
    })
    if (published == null) throw new Error('Missing settlement')
    const group = published.newGroup
    expect(group.registry.controllers.get(f.did)?.removedMembers.has(f.a.add)).toBe(true)
    const hostile = await createRemove({
      did: f.did,
      head: await head(f.did, settled),
      parents: await epochHeads({ did: f.did, log: settled }),
      signer: { member: { ...f.a, add } },
      add: f.b.add,
    })
    const proof = { ...settled, events: [hostile] }
    const result = await api.revokeWithProof({
      identity: identityForGroup(group),
      group,
      log: proof,
      remove: [{ did: f.b.identity.id, add: f.b.add }],
    })
    if (incarnation === 're-added') {
      expect(built(result).newGroup.findMemberLeafIndex(f.b.identity.id)).toBeUndefined()
      return
    }
    expect(result).toEqual({ status: 'not-provable', reason: 'not-endorsed' })
    expect(group.findMemberLeafIndex(f.b.identity.id)).toBeDefined()
    await expect(
      async () =>
        await authenticateLifecycleProof({
          controllerID: f.did,
          verified: {
            issuer: f.identity.id,
            entry: {
              type: DEVICE_ENTRY_TYPE,
              groupID: group.groupID,
              subject: f.did,
              value: {
                op: 'revoke',
                proof: { chain: [], events: [hostile] },
                effects: [
                  {
                    kind: 'remove',
                    member: { did: f.b.identity.id, add: f.b.add },
                    ref: { event: digestOf(hostile.event) },
                  },
                ],
                removed: [],
                revoked: [],
              },
            },
          },
          registry: group.registry,
        }),
    ).rejects.toThrow(new RevokeProofError('not-endorsed'))
    const renewal = await createRenew({
      did: f.did,
      head: await head(f.did, settled),
      parents: await epochHeads({ did: f.did, log: settled }),
      signer: { member: f.a },
      add: f.b.add,
      lease: 3000,
    })
    await expect(
      api.publishControllerLog({
        identity: identityForGroup(group),
        group,
        log: { ...settled, events: [renewal] },
      }),
    ).rejects.toMatchObject({ detail: 'not-endorsed' })
  },
)

test.each(['retain', 'Welcome rejudge'] as const)(
  'a real member removal cascades a root-primary leaf with that holder grant at %s',
  async (boundary) => {
    const f = await fixture('root-holder')
    const leaf = leafAt(
      engineState(f.group).ratchetTree,
      f.group.findMemberLeafIndex(f.device.id) ?? -1,
    )
    if (leaf == null) throw new Error('Missing child')
    await expect(
      verifyLeafCredential({
        credential: leaf.credential,
        signaturePublicKey: leaf.signaturePublicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ registry: f.group.registry, stage: 'full', mode: 'admit' }),
        },
      }),
    ).resolves.toBeUndefined()
    const result = built(await f.build())
    expect(result.newGroup.registry.controllers.get(f.did)?.removedMembers.has(f.a.add)).toBe(true)
    expect(result.newGroup.registry.devices.has(f.device.id)).toBe(false)
    if (boundary === 'Welcome rejudge') {
      const peer = await agent(82)
      const welcome = await welcomeBoundary({
        group: result.newGroup,
        identity: peer,
        binding: await timedBinding({ identity: peer, iat: 100, exp: 900 }),
      })
      const joined = (await welcome.process()).group
      expect(joined.findMemberLeafIndex(f.device.id)).toBeUndefined()
    } else {
      expect(result.newGroup.findMemberLeafIndex(f.device.id)).toBeUndefined()
      const note = await signLedgerEntry({
        identity: f.identity,
        entry: {
          type: 'test.note',
          groupID: f.group.groupID,
          subject: f.identity.id,
          value: 'after removal',
        },
      })
      await expect(
        commitLedgerEntries({
          identity: identityForGroup(result.newGroup),
          group: result.newGroup,
          tokens: [note],
        }),
      ).resolves.toBeDefined()
    }
  },
)

test('Welcome retains ledger-cited survivor tokens after their leaves leave', async () => {
  const f = await fixture()
  const survivor = await f.grant({ pin: f.b, audience: f.device })
  const first = built(await f.build([survivor]))
  vi.mocked(Date.now).mockReturnValue(950_000)
  const binding = await timedBinding({
    identity: f.identity,
    iat: 950,
    exp: 1050,
    prefix: f.log.chain,
  })
  const renewed = await api.renewLeaf(
    fixtureOptions({
      identity: identityForGroup(first.newGroup),
      now: Date.now,
      group: first.newGroup,
      binding,
    }),
  )
  const removal = await api.removeLapsedLeaves({
    group: renewed.newGroup,
    identity: identityForGroup(renewed.newGroup),
  })
  if (removal.result == null) throw new Error('Missing removal')
  const group = removal.result.newGroup
  expect(group.findMemberLeafIndex(f.device.id)).toBeUndefined()
  expect(group.capabilityTokenDigests()).toContain(capabilityDigest(survivor))
  const newcomer = await agent(91)
  const controller = await timedBinding({
    identity: newcomer,
    iat: 950,
    exp: 1050,
    prefix: f.log.chain,
  })
  const { createInvite, commitInvite } = await import('../src/group-commit.js')
  const { createKeyPackageBundle } = await import('../src/group-credential.js')
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: newcomer, controller }),
  )
  const { invite } = await createInvite({ group, identity: f.identity, recipientDID: newcomer.id })
  const { createCommit, makeCustomExtension, encode, mlsMessageEncoder } = await import('ts-mls')
  const { engineContext, engineKeyPackage } = await import('./fixtures/engine.js')
  const { bindingTokens } = await import('./fixtures/capability-tokens.js')
  const incomplete = await createCommit({
    state: structuredClone(engineState(group)),
    context: engineContext(group),
    ratchetTreeExtension: true,
    extraProposals: [
      { proposalType: 1, add: { keyPackage: engineKeyPackage(bundle.publicPackage) } },
    ],
    groupInfoExtensions: [
      makeCustomExtension({
        extensionType: 0xf103,
        extensionData: new TextEncoder().encode(
          JSON.stringify(
            [...group.capabilityTokens.values(), ...bindingTokens(controller)].filter(
              (token) => capabilityDigest(token) !== capabilityDigest(survivor),
            ),
          ),
        ),
      }),
    ],
  })
  if (incomplete.welcome == null) throw new Error('Missing Welcome')
  await expect(
    processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: newcomer,
      invite,
      welcome: encode(mlsMessageEncoder, incomplete.welcome),
      keyPackageBundle: bundle,
    }),
  ).rejects.toMatchObject({ detail: 'capability-missing' })
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const joined = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: newcomer,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
  })
  expect(joined.group.capabilityTokenDigests().sort()).toEqual(
    added.newGroup.capabilityTokenDigests().sort(),
  )
})

test('survivor-bearing removal shares chain verification across distinct epoch views', async () => {
  const f = await fixture()
  const provider = vi.spyOn(f.group, 'crypto', 'get')
  const survivor = await f.grant({ pin: f.b, audience: f.device })
  for (let operation = 0; operation < 2; operation++) {
    const counter = countingProvider()
    provider.mockReturnValue(counter.crypto)
    const result = built(await f.build([survivor]))
    expect(result.newGroup.findMemberLeafIndex(f.device.id)).toBeDefined()
    expect([...counter.counts.values()]).toEqual([1, 1, 1, 1, 1])
  }
})

test.each([false, true])(
  'survivor proof requires composite authority signing: authority=%s',
  async (authority) => {
    const f = await fixture()
    const composite = await f.grant({ pin: f.b, audience: f.device })
    const { payload } = readCapability(composite)
    const survivor = authority
      ? composite
      : stringifyToken(await f.b.identity.signToken({ payload, embedLongForm: true }))
    if (authority) expect((await f.build([survivor])).status).toBe('built')
    else await expect(f.build([survivor])).rejects.toThrow()
  },
)

test.each(['manager', 'root'] as const)(
  'a removed manager is evicted under a %s grant on both members',
  async (kind) => {
    const f = await fixture()
    const capabilityDigest =
      kind === 'manager'
        ? rememberToken(await f.grant({ pin: f.b, audience: f.a.identity }))
        : (await timedBinding({ identity: f.a.identity, iat: 100, exp: 900 })).capabilityDigest
    const joined = await belowGateWelcome({
      group: f.group,
      identity: f.a.identity,
      binding: { id: f.did, head: fixtureHead(f.log.chain), capabilityDigest },
    })
    const result = built(
      await api.revokeWithProof({
        identity: identityForGroup(joined.author),
        group: joined.author,
        log: f.removedLog,
        remove: f.remove,
      }),
    )
    f.publish(result.newGroup)
    await joined.joined.processMessage({
      message: result.commitMessage,
      resolveCarriedTokens: async () => result.carriedTokens,
    })
    for (const group of [result.newGroup, joined.joined]) {
      expect(group.findMemberLeafIndex(f.a.identity.id)).toBeUndefined()
      expect(denySetOf(group.registry).has(f.a.identity.id)).toBe(false)
      expect(
        await effectiveAuthorityOf({
          tokens: fixtureLookup(),
          registry: group.registry,
          controller: f.did,
          leaf: {
            did: f.a.did,
            binding: { id: f.did, head: fixtureHead(f.log.chain), capabilityDigest },
            leafKey: f.a.identity.writeKey.publicKey,
          },
        }),
      ).toEqual({ status: 'removed' })
    }
  },
)

test('a controller survivor grant is refused at both proof boundaries', async () => {
  const f = await fixture()
  const survivor = fixtureToken(
    (await timedBinding({ identity: f.device, iat: 100, exp: 900 })).capabilityDigest,
  )
  await expect(f.build([survivor])).rejects.toMatchObject({ detail: 'issuer-mismatch' })
  const result = built(await f.build())
  const base = result.newGroup.ledger.findLast(
    ({ verified }) => (verified.entry.value as { op?: string }).op === 'revoke',
  )
  if (base == null) throw new Error('Missing proof')
  for (const group of [f.group, f.receiver])
    await expect(
      verifyLifecycleProof({
        group,
        tokens: fixtureLookup(),
        verified: {
          ...base.verified,
          entry: {
            ...base.verified.entry,
            value: {
              ...(base.verified.entry.value as Record<string, unknown>),
              survivors: [rememberToken(survivor)],
            },
          },
        } as Parameters<typeof verifyLifecycleProof>[0]['verified'],
      }),
    ).rejects.toMatchObject({ detail: 'issuer-mismatch' })
})

test.each([false, true])(
  'a dependent renews with a controller grant before manager removal and later joins: rotation=%s',
  async (rotate) => {
    const f = await fixture()
    let log = f.log
    if (rotate) {
      log = await settle({ f, log })
      const published = await api.publishControllerLog({
        identity: f.identity,
        group: f.group,
        log,
      })
      if (published == null) throw new Error('Missing settlement')
      f.publish(published.newGroup)
      await f.receiver.processMessage({
        message: published.commitMessage,
        resolveCarriedTokens: async () => published.carriedTokens,
      })
      f.group = published.newGroup
    }
    const binding = await timedBinding({
      identity: f.device,
      iat: 100,
      exp: 900,
      prefix: log.chain,
    })
    const renewed = await api.renewLeaf(
      fixtureOptions({ now: Date.now, identity: f.device, group: f.receiver, binding }),
    )
    f.publish(renewed.newGroup)
    await f.group.processMessage({
      message: renewed.commitMessage,
      resolveCarriedTokens: async () => renewed.carriedTokens,
    })
    const rmv = await createRemove({
      did: f.did,
      head: await head(f.did, log),
      parents: await epochHeads({ did: f.did, log }),
      signer: { member: f.b },
      add: f.a.add,
    })
    const result = built(
      await api.revokeWithProof({
        identity: f.identity,
        group: f.group,
        log: { ...log, events: [...log.events, rmv] },
        remove: f.remove,
      }),
    )
    f.publish(result.newGroup)
    await renewed.newGroup.processMessage({
      message: result.commitMessage,
      resolveCarriedTokens: async () => result.carriedTokens,
    })
    for (const group of [result.newGroup, renewed.newGroup]) {
      expect(group.findMemberLeafIndex(f.device.id)).toBeDefined()
      expect(group.bindingOfDID(f.device.id)?.leafKey).toEqual(f.device.writeKey.publicKey)
    }
    const newcomer = await agent(88)
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: newcomer,
        controller: await timedBinding({
          identity: newcomer,
          iat: 100,
          exp: 900,
          prefix: log.chain,
        }),
      }),
    )
    const { invite } = await createInvite({
      group: result.newGroup,
      identity: f.identity,
      recipientDID: newcomer.id,
    })
    const added = await commitInvite({
      now: Date.now,
      group: result.newGroup,
      identity: f.identity,
      invite,
      keyPackage: bundle.publicPackage,
    })
    const welcomed = await processWelcome({
      identity: newcomer,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: f.group.resolveLedgerEntries,
      },
    })
    expect(welcomed.group.findMemberLeafIndex(f.device.id)).toBeDefined()
    const external = f.identity
    const externalBinding = await timedBinding({
      identity: external,
      iat: 100,
      exp: 900,
      prefix: log.chain,
    })
    const rejoined = await joinGroupExternal({
      now: Date.now,
      identity: external,
      credential: { id: external.id, groupID: added.newGroup.groupID },
      resync: true,
      controller: externalBinding,
      groupInfo: (await exportGroupInfo({ group: added.newGroup })).groupInfo,
      ledgerEntries: added.newGroup.ledgerTokens,
      options: fixtureOptions({ controller: externalBinding }),
    })
    expect(rejoined.group.findMemberLeafIndex(f.device.id)).toBeDefined()
    f.publish(rejoined.group)
    await welcomed.group.processMessage({
      message: rejoined.commitMessage,
      resolveCarriedTokens: async () => rejoined.carriedTokens,
    })
    expect(welcomed.group.findMemberLeafIndex(f.device.id)).toBeDefined()
  },
)

test('lapse removal filters DIDs, excludes the caller and publishes nothing for an empty selection', async () => {
  const f = await fixture()
  vi.mocked(Date.now).mockReturnValue(950_000)
  const renewed = await api.renewLeaf(
    fixtureOptions({
      identity: identityForGroup(f.group),
      now: Date.now,
      group: f.group,
      binding: await timedBinding({ identity: f.identity, iat: 950, exp: 1050 }),
    }),
  )
  for (const dids of [[], [f.identity.id], [(await agent(99)).id]])
    expect(
      await api.removeLapsedLeaves({
        group: renewed.newGroup,
        identity: identityForGroup(renewed.newGroup),
        dids,
      }),
    ).toEqual({ removed: [] })
  const removed = await api.removeLapsedLeaves({
    group: renewed.newGroup,
    identity: identityForGroup(renewed.newGroup),
    dids: [f.device.longForm],
  })
  expect(removed.removed).toEqual([f.device.id])
  expect(removed.result?.newGroup.findMemberLeafIndex(f.identity.id)).toBeDefined()
  if (removed.result == null) throw new Error('Missing removal')
  f.publish(renewed.newGroup)
  await f.receiver.processMessage({
    message: renewed.commitMessage,
    resolveCarriedTokens: async () => renewed.carriedTokens,
  })
  f.publish(removed.result.newGroup)
  await f.receiver.processMessage({
    message: removed.result.commitMessage,
    resolveCarriedTokens: async () => removed.result?.carriedTokens ?? [],
  })
  expect(f.receiver.findMemberLeafIndex(f.device.id)).toBeUndefined()
})

test('incremental, batched, Welcome, recovery and restart histories agree on recorded authority', async () => {
  const f = await fixture('membership')
  const token = await signLedgerEntry({
    identity: f.a.identity,
    entry: {
      type: 'test.note',
      groupID: f.group.groupID,
      subject: f.a.identity.id,
      value: 'before removal',
    },
  })
  const note = await commitLedgerEntries({
    identity: identityForGroup(f.receiver),
    group: f.receiver,
    tokens: [token],
  })
  f.publish(note.newGroup)
  await f.group.processMessage({
    message: note.commitMessage,
    resolveCarriedTokens: async () => note.carriedTokens,
  })
  expect([...(await managerEntries(f.group))]).toEqual([ledgerEntryDigest(token)])
  const result = built(await f.build())
  const group = result.newGroup
  f.publish(group)
  const histories = async (group: GroupHandle) => {
    const batched = await restoreFromState({
      state: structuredClone(engineState(group)),
      credential: group.credential,
      ledgerEntries: group.ledgerTokens,
    })
    const restarted = await restoreGroupState({
      serialized: serializeGroupState(group),
      resolveControllerChain: fixtureResolveControllerChain,
    })
    const peer = await agent(86)
    const welcomed = (
      await (
        await welcomeBoundary({
          group,
          identity: peer,
          binding: await timedBinding({ identity: peer, iat: 100, exp: 900 }),
        })
      ).process()
    ).group
    const own = identityForGroup(group)
    const binding = await timedBinding({ identity: own, iat: 100, exp: 900 })
    const recovered = (
      await joinGroupExternal({
        now: Date.now,
        identity: own,
        credential: group.credential,
        resync: true,
        groupInfo: (await exportGroupInfo({ group })).groupInfo,
        ledgerEntries: group.ledgerTokens,
        controller: binding,
        options: {
          resolveControllerChain: fixtureResolveControllerChain,
          capabilityTokens: [
            ...group.capabilityTokens.values(),
            fixtureToken(binding.capabilityDigest),
          ],
        },
      })
    ).group
    return [group, batched, welcomed, recovered, restarted]
  }
  const removedHistories = await histories(group)
  for (const handle of removedHistories) {
    expect(handle.ledgerTokens).toEqual(group.ledgerTokens)
    expect(
      await isRemovedManager({ registry: handle.registry, controller: f.did, did: f.a.did }),
    ).toBe(true)
    expect([...(await managerEntries(handle))]).toEqual([ledgerEntryDigest(token)])
  }
  const entries = await managerEntries(group)
  ;(entries as Set<string>).clear()
  expect([...(await managerEntries(group))]).toEqual([ledgerEntryDigest(token)])
  const added = await createAdd({
    seed: f.seed,
    profile: 0,
    did: f.did,
    head: await head(f.did, f.removedLog),
    parents: await epochHeads({ did: f.did, log: f.removedLog }),
    member: {
      did: f.a.did,
      key: encodePublicKey({ publicKey: f.a.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2100,
    },
  })
  const published = await api.publishControllerLog({
    identity: f.identity,
    group,
    log: { ...f.removedLog, events: [...f.removedLog.events, added] },
  })
  if (published == null) throw new Error('Missing log')
  f.publish(published.newGroup)
  const rejoined = await belowGateWelcome({
    group: published.newGroup,
    identity: f.a.identity,
    binding: {
      id: f.did,
      head: fixtureHead(f.log.chain),
      capabilityDigest: rememberToken(await f.grant({ pin: f.b, audience: f.a.identity })),
    },
  })
  const laterToken = await signLedgerEntry({
    identity: f.a.identity,
    entry: {
      type: 'test.note',
      groupID: group.groupID,
      subject: f.a.identity.id,
      value: 'after re-add',
    },
  })
  const later = await commitLedgerEntries({
    identity: f.a.identity,
    group: rejoined.joined,
    tokens: [laterToken],
  })
  f.publish(later.newGroup)
  for (const handle of await histories(later.newGroup)) {
    expect(
      await isRemovedManager({ registry: handle.registry, controller: f.did, did: f.a.did }),
    ).toBe(false)
    expect([...(await managerEntries(handle))]).toEqual([
      ledgerEntryDigest(token),
      ledgerEntryDigest(laterToken),
    ])
  }
  const resolve = vi.fn(async () => {
    throw new Error('Unpublished controller log')
  })
  vi.spyOn(later.newGroup, 'resolveControllerChain', 'get').mockReturnValue(resolve)
  vi.mocked(Date.now).mockReturnValue(9_000_000_000_000)
  expect([...(await managerEntries(later.newGroup))]).toEqual([
    ledgerEntryDigest(token),
    ledgerEntryDigest(laterToken),
  ])
  expect(resolve).not.toHaveBeenCalled()
})

test.each(['manager', 'root', 'holder'] as const)(
  'a blocked %s binding is refused at admission, renewal, recovery and Welcome',
  async (kind) => {
    const f = await fixture('membership')
    const group = built(await f.build()).newGroup
    const issuer = await agent(71)
    const primary =
      kind === 'holder'
        ? await timedBinding({
            identity: f.a.identity,
            iat: 100,
            exp: 900,
            issuer,
            parent: fixtureToken(
              (await timedBinding({ identity: issuer, iat: 100, exp: 900 })).capabilityDigest,
            ),
          })
        : kind === 'root'
          ? await timedBinding({ identity: f.a.identity, iat: 100, exp: 900 })
          : {
              id: f.did,
              head: fixtureHead(f.log.chain),
              capabilityDigest: rememberToken(await f.grant({ pin: f.b, audience: f.a.identity })),
            }
    const binding =
      kind === 'holder'
        ? {
            ...primary,
            holderGrantDigest: rememberToken(await f.grant({ pin: f.b, audience: f.a.identity })),
          }
        : primary
    const bundle = await rawBundle({ group, identity: f.a.identity, binding })
    for (const mode of ['admit', 'retain', 'rejudge'] as const)
      await expect(
        verifyLeafCredential({
          credential: bundle.publicPackage.leafNode.credential,
          signaturePublicKey: bundle.publicPackage.leafNode.signaturePublicKey,
          deps: {
            directGrantsOnly: () => false,
            tokens: fixtureLookup,
            resolveControllerChain: fixtureResolveControllerChain,
            judging: () => ({
              registry: group.registry,
              stage: 'full',
              mode,
              deferredMembers: new Set(),
            }),
          },
        }),
      ).rejects.toMatchObject({ detail: 'member-removed' })
    const packageParams = fixtureOptions({
      now: Date.now,
      identity: f.a.identity,
      controller: binding,
      controllerLog: f.log,
    })
    const keyPackage = await createKeyPackageBundle(packageParams)
    await expect(
      createKeyPackageBundle({ ...packageParams, controllerLog: f.removedLog }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    await expect(
      createGroup({ ...packageParams, groupID: 'blocked-creation', controllerLog: f.removedLog }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    const peer = await agent(88)
    const peers = await belowGateWelcome({
      group,
      identity: peer,
      binding: await timedBinding({ identity: peer, iat: 100, exp: 900 }),
    })
    const { invite } = await createInvite({
      group: peers.author,
      identity: f.identity,
      recipientDID: f.a.identity.id,
    })
    await expect(
      commitInvite({
        now: Date.now,
        identity: f.identity,
        group: peers.author,
        invite,
        keyPackage: keyPackage.publicPackage,
      }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    const incoming = await rawCommit({
      group: peers.author,
      proposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
      ],
    })
    const message = encode(mlsMessageEncoder, incoming.commit)
    f.publish(peers.author)
    await expect(
      peers.joined.processMessage({
        message,
        resolveCarriedTokens: async () => fixtureCarriedTokens(message),
      }),
    ).rejects.toMatchObject({ cause: { detail: 'member-removed' } })
    incoming.newState.historicalReceiverData.clear()
    const retained = await restoreFromState({
      state: incoming.newState,
      credential: peers.author.credential,
      ledgerEntries: peers.author.ledgerTokens,
    })
    await expect(
      restoreGroupState({
        serialized: serializeGroupState(retained),
        resolveControllerChain: fixtureResolveControllerChain,
      }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    await expect(
      joinGroupExternal({
        now: Date.now,
        identity: f.a.identity,
        credential: f.receiver.credential,
        resync: true,
        controller: binding,
        groupInfo: (await exportGroupInfo({ group: retained })).groupInfo,
        ledgerEntries: retained.ledgerTokens,
        options: {
          resolveControllerChain: fixtureResolveControllerChain,
          capabilityTokens: [...fixtureLookup().held.values()],
        },
      }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    const leaf = ownedLeaf(bundle.publicPackage.leafNode)
    await expect(
      lifecycle.validateEntry({ group, leaf: { ...leaf, verify: async () => {} } }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    const old = f.receiver
    const candidate = old.clone()
    vi.spyOn(candidate, 'registry', 'get').mockReturnValue(group.registry)
    await expect(
      lifecycle.assertRecoveryBinding(
        fixtureOptions({
          now: Date.now,
          group: candidate,
          identity: f.a.identity,
          controller: binding,
          deferMissingMember: true,
        }),
      ),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    await expect(
      api.renewLeaf(
        fixtureOptions({
          now: Date.now,
          group: candidate,
          identity: f.a.identity,
          binding,
        }),
      ),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    f.publish(group)
    const welcome = await welcomeBoundary({ group, identity: f.a.identity, binding })
    await expect(welcome.process()).rejects.toMatchObject({ detail: 'member-removed' })
  },
)

test('removed requesters receive neither group information, ledger nor advisory verdicts', async () => {
  const f = await fixture('membership')
  const held = await createRecoveryRequest({
    group: f.receiver,
    identity: f.a.identity,
    requestID: 'removed',
  })
  const group = built(await f.build()).newGroup
  await expect(
    sealGroupInfo({ group, identity: f.identity, request: held.request }),
  ).rejects.toMatchObject({ reason: 'not-a-member' })
  await expect(sealLedger({ group, request: held.request })).rejects.toMatchObject({
    reason: 'not-a-member',
  })
  await expect(
    sealRecoveryVerdict({
      group,
      identity: f.identity,
      request: held.request,
      verdict: {
        groupID: group.groupID,
        requestID: 'removed',
        position: '0',
        commitDigest: 'digest',
        verdict: 'superseded',
      },
    }),
  ).rejects.toMatchObject({ reason: 'not-a-member' })
})

test('a removed manager cannot defer an unknown membership or claim management capability', async () => {
  const f = await fixture('membership')
  const group = built(await f.build()).newGroup
  const root = { kind: 'member' as const, did: f.a.did, add: 'unrecorded-add', gen: 0 }
  expect(
    await isUnrecordedMember({
      registry: group.registry,
      controller: f.did,
      root,
      prefix: f.log.chain,
    }),
  ).toBe(false)
  expect(await memberRootStatus({ registry: group.registry, controller: f.did, root })).toEqual({
    status: 'removed',
  })
  const { capability } = await buildManagementCapability({
    managerDID: f.a.did,
    managerKey: f.a.identity.writeKey.publicKey,
  })
  expect(
    await verifyManagementCapability({
      registry: group.registry,
      controllerID: f.did,
      audience: f.a.did,
      leafKey: f.a.identity.writeKey.publicKey,
      head: fixtureHead(f.log.chain),
      capability,
      resolveControllerChain: fixtureResolveControllerChain,
    }),
  ).toBe(false)
})

test('restore refuses retained blocked leaves while deletion remains available', async () => {
  const f = await fixture('membership')
  const result = built(await f.build())
  const retained = f.group.clone()
  await retained.applyLedgerEntries(result.newGroup.ledgerTokens)
  const serialized = serializeGroupState(retained)
  await expect(
    restoreGroupState({
      serialized,
      resolveControllerChain: fixtureResolveControllerChain,
    }),
  ).rejects.toMatchObject({ detail: 'member-removed' })
  const deleted = await restoreGroupStateForDeletion({
    serialized,
    resolveControllerChain: fixtureResolveControllerChain,
  })
  expect(deleted.registry.controllers.get(f.did)?.removedMembers.has(f.a.add)).toBe(true)
  expect(deleted.ledgerTokens).toEqual(retained.ledgerTokens)
  expect(deleted.listMembers()).toEqual(retained.listMembers())
})

test('a removed device can read a message from its earlier authorised epoch', async () => {
  const f = await fixture('membership')
  const plaintext = new TextEncoder().encode('before removal')
  const message = await f.group.encrypt({ plaintext })
  const result = built(await f.build())
  f.publish(result.newGroup)
  const removed = f.receiver
  await removed.processMessage({
    message: result.commitMessage,
    resolveCarriedTokens: async () => result.carriedTokens,
  })
  await expect(removed.encrypt({ plaintext })).rejects.toMatchObject({ detail: 'member-removed' })
  const serialized = serializeGroupState(removed)
  const restarted = await restoreGroupState({
    serialized,
    resolveControllerChain: fixtureResolveControllerChain,
  })
  await expect(restarted.processMessage({ message })).resolves.toEqual(plaintext)
  const deletion = await restoreGroupStateForDeletion({
    serialized,
    resolveControllerChain: fixtureResolveControllerChain,
  })
  expect(deletion.registry.controllers.get(f.did)?.removedMembers.has(f.a.add)).toBe(true)
})

test.each(['manager', 'root'] as const)(
  'a %s survivor cannot preserve the removed manager at either proof boundary',
  async (kind) => {
    const f = await fixture('membership')
    const survivor =
      kind === 'manager'
        ? await f.grant({ pin: f.b, audience: f.a.identity })
        : fixtureToken(
            (await timedBinding({ identity: f.a.identity, iat: 100, exp: 900 })).capabilityDigest,
          )
    await expect(f.build([survivor])).rejects.toMatchObject({
      detail: kind === 'root' ? 'issuer-mismatch' : 'member-removed',
    })
    const result = built(await f.build())
    const value = result.newGroup.ledger.findLast(
      ({ verified }) => (verified.entry.value as { op?: string }).op === 'revoke',
    )?.verified.entry.value
    const token = await signLedgerEntry({
      identity: f.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: f.group.groupID,
        subject: f.did,
        value: {
          ...(value as Record<string, unknown>),
          removed: [],
          survivors: [rememberToken(survivor)],
        },
      },
    })
    const verified = await verifyLedgerEntry({ token })
    if (verified == null) throw new Error('Missing proof')
    for (const group of [f.group, f.receiver])
      await expect(
        verifyLifecycleProof({
          group,
          verified: verified as Parameters<typeof verifyLifecycleProof>[0]['verified'],
          tokens: fixtureLookup(),
        }),
      ).rejects.toMatchObject({ detail: kind === 'root' ? 'issuer-mismatch' : 'member-removed' })
  },
)

test('ledger and envelope folds refuse a blocked issuer before applying its entries', async () => {
  const f = await fixture('membership')
  const group = built(await f.build()).newGroup
  const raw = await signLedgerEntry({
    identity: f.a.identity,
    entry: {
      type: 'test.note',
      groupID: group.groupID,
      subject: f.a.identity.id,
      value: 'blocked',
    },
  })
  const verified = await verifyLedgerEntry({ token: raw })
  if (verified == null) throw new Error('Missing note')
  const entryID = ledgerEntryDigest(raw)
  const drops: Array<string> = []
  await foldControl({
    tokens: group.tokenLookup(),
    entries: [...group.ledger, { verified, entryID }],
    anchor: group.anchor,
    groupID: group.groupID,
    onDrop: (drop) => {
      if (drop.entryID === entryID) drops.push(drop.reason)
    },
  })
  expect(drops).toEqual(['member-removed'])
  expect(
    await foldEnvelope({
      tokens: group.tokenLookup(),
      anchor: group.anchor,
      baseRoster: group.roster,
      baseRegistry: group.registry,
      baseHub: null,
      baseRemoved: group.removedDIDs,
      entries: [{ verified, entryID }],
      groupID: group.groupID,
      context: { controllerID: f.did, memberController: () => f.did },
    }),
  ).toMatchObject({ ok: false, reason: 'member-removed' })
  const clock = {
    issuer: f.a.identity.id,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: group.groupID,
      subject: f.did,
      value: { op: 'clock' as const, time: 160 },
    },
  }
  await expect(
    registryApply({
      tokens: group.tokenLookup(),
      state: group.registry,
      verified: clock,
      controllerID: f.did,
    }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
})

test('bootstrap refuses a retained tree with recorded blocked authority', async () => {
  const f = await fixture('membership')
  const group = built(await f.build()).newGroup
  const tokens = group.ledgerTokens.slice(f.group.ledgerTokens.length)
  const raw = await rawCommit({ group: f.group, tokens })
  const retained = await restoreFromState({ state: raw.newState, credential: f.group.credential })
  await expect(retained.bootstrapLedger({ tokens: group.ledgerTokens })).rejects.toMatchObject({
    detail: 'member-removed',
  })
  expect(retained.ledgerTokens).toEqual([])
})

test('a blocked committer cannot publish an unblocking log at either commit boundary', async () => {
  const f = await fixture('membership')
  const setup = await pipelineGroup({ controllerLog: f.log })
  const joined = await belowGateWelcome({
    group: setup.group,
    identity: f.a.identity,
    binding: await timedBinding({ identity: f.a.identity, iat: 100, exp: 900 }),
  })
  const removed = built(
    await api.revokeWithProof({
      identity: f.identity,
      group: joined.author,
      log: f.removedLog,
      remove: f.remove,
    }),
  )
  const add = await createAdd({
    seed: f.seed,
    profile: 0,
    did: f.did,
    head: await head(f.did, f.removedLog),
    parents: await epochHeads({ did: f.did, log: f.removedLog }),
    member: {
      did: f.a.did,
      key: encodePublicKey({ publicKey: f.a.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2100,
    },
  })
  const candidateRegistry = await registryForLog({
    controller: f.did,
    log: { ...f.removedLog, events: [...f.removedLog.events, add] },
  })
  for (const group of [joined.author, joined.joined]) {
    vi.spyOn(group, 'registry', 'get').mockReturnValue(removed.newGroup.registry)
    const gate = await prepareLifecycleGate({
      group,
      entries: [],
      candidateRegistry,
      context: buildCommitPolicyContext(group, {
        baseRoster: group.roster,
        candidateRoster: group.roster,
        entryIDs: [],
        enactedDeviceEntries: [],
        enactedRemovals: [],
      }),
    })
    await expect(
      gate.check(
        incomingFacts(engineState(group) as EngineState, {
          kind: 'commit',
          senderLeafIndex: group.findMemberLeafIndex(f.a.identity.id) as LeafIndex,
          proposals: [],
        }),
      ),
    ).rejects.toMatchObject({ detail: 'member-removed' })
  }
})

test('a blocked issuer cannot write even an otherwise valid preservation clock', async () => {
  const f = await fixture('membership')
  const group = f.group
  const registry = await registryForLog({ controller: f.did, log: f.removedLog })
  await expect(
    verifyLifecycleProof({
      group,
      registry,
      verified: {
        issuer: f.a.identity.id,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: group.groupID,
          subject: f.did,
          value: { op: 'clock', time: 100 },
        },
      },
    }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
})

test('sender admission refuses a retained blocked local leaf without changing its state', async () => {
  const f = await fixture('membership')
  const group = built(await f.build()).newGroup
  const retained = f.receiver.clone()
  const before = retained.ledgerTokens
  await expect(retained.applyLedgerEntries(group.ledgerTokens)).rejects.toMatchObject({
    detail: 'member-removed',
  })
  expect(retained.ledgerTokens).toEqual(before)
})

test('application reception judges blocked senders at the authenticated epoch head', async () => {
  const f = await fixture('membership')
  const group = built(await f.build()).newGroup
  await expect(
    lifecycle.assertSenderNotLapsed({
      group,
      tree: stateLeafTree(engineState(f.group) as EngineState),
      leafIndex: f.group.findMemberLeafIndex(f.a.identity.id),
      extensions: group.extensions(),
    }),
  ).rejects.toMatchObject({ detail: 'member-removed' })
})

test('lapse removal keeps a lapsed caller even when explicitly selected', async () => {
  const f = await fixture()
  const clocker = await agent(85)
  const later = await belowGateWelcome({
    group: f.group,
    identity: clocker,
    binding: await timedBinding({ identity: clocker, iat: 251, exp: 900 }),
  })
  for (const dids of [undefined, [f.identity.longForm]])
    expect(
      await api.removeLapsedLeaves({ group: later.author, identity: f.identity, dids }),
    ).toEqual({ removed: [] })
})

test('a removed root-bound manager contributes no tree time on either member', async () => {
  const f = await fixture('membership')
  const setup = await pipelineGroup({ controllerLog: f.log })
  const joined = await belowGateWelcome({
    group: setup.group,
    identity: f.a.identity,
    binding: await timedBinding({ identity: f.a.identity, iat: 150, exp: 900 }),
  })
  const registry = await registryForLog({ controller: f.did, log: f.removedLog })
  for (const group of [joined.author, joined.joined])
    expect(
      await lifecycle.attestedTreeTime({
        tokens: fixtureLookup(),
        tree: group.members(),
        registry,
        controllerID: f.did,
      }),
    ).toBe(100)
})

test('dependent leaf keys are detached from group authority', async () => {
  const f = await fixture()
  const targets = await api.survivorTargets({ group: f.group, add: f.a.add })
  const target = targets[0]
  if (target == null) throw new Error('Missing dependent')
  target.leafKey.fill(0)
  expect(await api.survivorTargets({ group: f.group, add: f.a.add })).toEqual([
    { did: f.device.id, leafKey: f.device.writeKey.publicKey },
  ])
})

test('a blocked committer cannot apply a controller-signed reset at either proof boundary', async () => {
  const f = await fixture('membership')
  const reset = await createReset({ seed: f.seed, profile: 0, gen: 1 })
  const log = { chain: [f.inception, reset], events: [] }
  const binding = await timedBinding({
    identity: f.a.identity,
    iat: 100,
    exp: 900,
    prefix: log.chain,
  })
  const prepared = await api.renewLeaf(
    fixtureOptions({
      now: Date.now,
      identity: f.a.identity,
      group: f.receiver,
      binding,
    }),
  )
  f.publish(prepared.newGroup)
  await f.group.processMessage({
    message: prepared.commitMessage,
    resolveCarriedTokens: async () => prepared.carriedTokens,
  })
  const removed = built(await f.build()).newGroup
  vi.spyOn(prepared.newGroup, 'registry', 'get').mockReturnValue(removed.registry)
  await expect(
    api.revokeWithProof({ identity: f.a.identity, group: prepared.newGroup, log, reset: true }),
  ).resolves.toEqual({ status: 'not-provable', reason: 'effects-mismatch' })
  await expect(
    verifyLifecycleProof({
      group: f.group,
      registry: removed.registry,
      tokens: fixtureLookup(),
      verified: {
        issuer: f.a.identity.id,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: f.group.groupID,
          subject: f.did,
          value: { op: 'reset', proof: log, effects: [], removed: [], revoked: [] },
        },
      },
    }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
})

test('delegated survivor evidence is refused at both proof boundaries', async () => {
  const f = await fixture()
  const survivor = await f.grant({
    pin: f.b,
    audience: f.device,
    extra: { capDigest: rememberToken('delegated') },
  })
  await expect(f.build([survivor])).rejects.toMatchObject({ detail: 'issuer-mismatch' })
  const base = built(await f.build()).newGroup.ledger.findLast(
    ({ verified }) => (verified.entry.value as { op?: string }).op === 'revoke',
  )
  if (base == null) throw new Error('Missing proof')
  for (const group of [f.group, f.receiver])
    await expect(
      verifyLifecycleProof({
        group,
        tokens: fixtureLookup(),
        verified: {
          ...base.verified,
          entry: {
            ...base.verified.entry,
            value: {
              ...(base.verified.entry.value as Record<string, unknown>),
              survivors: [rememberToken(survivor)],
            },
          },
        } as Parameters<typeof verifyLifecycleProof>[0]['verified'],
      }),
    ).rejects.toMatchObject({ detail: 'issuer-mismatch' })
})

test.each(['event', 'tombstone'] as const)(
  'a newly seen add and removal have the same effect in two updates and one batch: %s',
  async (form) => {
    const f = await fixture()
    const add = await createAdd({
      seed: f.seed,
      profile: 0,
      did: f.did,
      head: f.head,
      parents: await epochHeads({ did: f.did, log: f.log }),
      member: {
        did: f.device.longForm,
        key: encodePublicKey({ publicKey: f.device.writeKey.publicKey, alg: 'EdDSA' }),
        lease: 2000,
      },
    })
    const addID = digestOf(add.event)
    const addedLog = { ...f.log, events: [...f.log.events, add] }
    const rmv = await createRemove({
      did: f.did,
      head: await head(f.did, addedLog),
      parents: await epochHeads({ did: f.did, log: addedLog }),
      signer: { member: f.b },
      add: addID,
    })
    const raw = { ...addedLog, events: [...addedLog.events, rmv] }
    const log =
      form === 'event' ? raw : await pruneLog({ did: f.did, input: await settle({ f, log: raw }) })
    const priorLedger = f.group.ledgerTokens
    const priorEpoch = f.group.epoch
    const seeded = await registryForLog({ controller: f.did, log: raw })
    expect(await isRemovedManager({ registry: seeded, controller: f.did, did: f.device.id })).toBe(
      true,
    )
    await expect(
      api.publishControllerLog({ identity: f.identity, group: f.group, log }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    const newcomer = await agent(88)
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: newcomer,
        controller: await timedBinding({ identity: newcomer, iat: 100, exp: 900 }),
      }),
    )
    const { invite } = await createInvite({
      identity: f.identity,
      group: f.group,
      recipientDID: newcomer.id,
      controllerLog: log,
    })
    await expect(
      commitInvite({
        now: Date.now,
        identity: f.identity,
        group: f.group,
        invite,
        keyPackage: bundle.publicPackage,
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    await expect(
      api.renewLeaf(
        fixtureOptions({
          now: Date.now,
          identity: f.identity,
          group: f.group,
          binding: await timedBinding({ identity: f.identity, iat: 100, exp: 900 }),
          controllerLog: log,
        }),
      ),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    await expect(
      authenticateLifecycleProof({
        controllerID: f.did,
        registry: f.group.registry,
        verified: {
          issuer: f.identity.id,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: f.group.groupID,
            subject: f.did,
            value: { op: 'log', proof: { ...log, chain: log.chain.slice(f.log.chain.length) } },
          },
        },
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    expect(f.group.ledgerTokens).toEqual(priorLedger)
    expect(f.group.epoch).toBe(priorEpoch)
    expect(
      await isRemovedManager({ registry: f.group.registry, controller: f.did, did: f.device.id }),
    ).toBe(false)
    const added = await api.publishControllerLog({
      identity: f.identity,
      group: f.group,
      log: addedLog,
    })
    if (added == null) throw new Error('Missing add')
    const remove = [{ did: f.device.id, add: addID }]
    const sequential = built(
      await api.revokeWithProof({ identity: f.identity, group: added.newGroup, log, remove }),
    )
    const batched = built(
      await api.revokeWithProof({ identity: f.identity, group: f.group, log, remove }),
    )
    f.publish(batched.newGroup)
    await f.receiver.processMessage({
      message: batched.commitMessage,
      resolveCarriedTokens: async () => batched.carriedTokens,
    })
    for (const group of [sequential.newGroup, batched.newGroup, f.receiver]) {
      expect(
        await isRemovedManager({ registry: group.registry, controller: f.did, did: f.device.id }),
      ).toBe(true)
      expect(group.registry.controllers.get(f.did)?.removedMembers.has(addID)).toBe(true)
      expect(group.findMemberLeafIndex(f.device.id)).toBeUndefined()
    }
  },
)

async function unseenManager() {
  const f = await fixture()
  const add = await createAdd({
    ...f.root.root,
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    member: {
      did: f.device.longForm,
      key: encodePublicKey({ publicKey: f.device.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2000,
    },
  })
  const addID = digestOf(add.event)
  const addedLog = { ...f.log, events: [...f.log.events, add] }
  const rmv = await createRemove({
    did: f.did,
    head: await head(f.did, addedLog),
    parents: await epochHeads({ did: f.did, log: addedLog }),
    signer: { member: f.b },
    add: addID,
  })
  return {
    f,
    addID,
    addedLog,
    rmv,
    removedLog: { ...addedLog, events: [...addedLog.events, rmv] },
    remove: [{ did: f.device.id, add: addID }],
  }
}

test.each(['member', 'tombstone'] as const)(
  'an intermediate %s proves an unseen removal after the next settlement drops it',
  async (form) => {
    const { f, addID, addedLog, removedLog, remove } = await unseenManager()
    const first = await settle({ f, log: form === 'member' ? addedLog : removedLog })
    const log = await settle({ f, log: first, drop: [addID] })
    expect(await claimsFor({ controller: f.did, recorded: log, merged: log, genFloor: 0 })).toEqual(
      [],
    )
    const seeded = await registryForLog({ controller: f.did, log })
    expect(await isRemovedManager({ registry: seeded, controller: f.did, did: f.device.id })).toBe(
      form === 'member',
    )
    await expect(
      api.publishControllerLog({ identity: f.identity, group: f.group, log }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    await expect(
      api.renewLeaf(
        fixtureOptions({
          now: Date.now,
          identity: f.identity,
          group: f.group,
          binding: await timedBinding({ identity: f.identity, iat: 100, exp: 900 }),
          controllerLog: log,
        }),
      ),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    const verified = {
      issuer: f.identity.id,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: f.group.groupID,
        subject: f.did,
        value: {
          op: 'log' as const,
          proof: { ...log, chain: log.chain.slice(f.log.chain.length) },
        },
      },
    }
    await expect(
      authenticateLifecycleProof({ controllerID: f.did, registry: f.receiver.registry, verified }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    const batched = built(
      await api.revokeWithProof({ identity: f.identity, group: f.group, log, remove }),
    )
    const firstResult =
      form === 'member'
        ? await api.publishControllerLog({ identity: f.identity, group: f.group, log: first })
        : built(
            await api.revokeWithProof({ identity: f.identity, group: f.group, log: first, remove }),
          )
    if (firstResult == null) throw new Error('Missing first settlement')
    const sequential =
      form === 'member'
        ? built(
            await api.revokeWithProof({
              identity: f.identity,
              group: firstResult.newGroup,
              log,
              remove,
            }),
          )
        : await api.publishControllerLog({ identity: f.identity, group: firstResult.newGroup, log })
    if (sequential == null) throw new Error('Missing second settlement')
    f.publish(batched.newGroup)
    await f.receiver.processMessage({
      message: batched.commitMessage,
      resolveCarriedTokens: async () => batched.carriedTokens,
    })
    for (const group of [batched.newGroup, sequential.newGroup, f.receiver]) {
      expect(group.registry.controllers.get(f.did)?.removedMembers.has(addID)).toBe(true)
      expect(
        await isRemovedManager({ registry: group.registry, controller: f.did, did: f.device.id }),
      ).toBe(true)
      expect(group.findMemberLeafIndex(f.device.id)).toBeUndefined()
    }
  },
)

test('an unseen removal omitted by settlement needs retained evidence before or after publishing', async () => {
  const { f, addID, removedLog, rmv, remove } = await unseenManager()
  const log = await settle({ f, log: removedLog, drop: [addID] })
  const evidence = await api.removalEvidence({
    controller: f.did,
    log: removedLog,
    rmv: digestOf(rmv.event),
  })
  if (evidence == null) throw new Error('Missing evidence')
  const published = await api.publishControllerLog({ identity: f.identity, group: f.group, log })
  if (published == null) throw new Error('Missing log')
  for (const group of [f.group, published.newGroup]) {
    expect(await api.revokeWithProof({ identity: f.identity, group, log, remove })).toEqual({
      status: 'not-provable',
      reason: 'no-rev',
    })
    const result = built(
      await api.revokeWithProof({ identity: f.identity, group, log, remove, evidence: [evidence] }),
    )
    expect(
      result.newGroup.registry.controllers.get(f.did)?.removedMembers.get(addID)?.proofRef,
    ).toEqual({ event: digestOf(rmv.event), epoch: rmv.event.e })
    expect(
      await isRemovedManager({
        registry: result.newGroup.registry,
        controller: f.did,
        did: f.device.id,
      }),
    ).toBe(true)
    expect(result.newGroup.findMemberLeafIndex(f.device.id)).toBeUndefined()
    if (group === f.group) {
      f.publish(result.newGroup)
      await f.receiver.processMessage({
        message: result.commitMessage,
        resolveCarriedTokens: async () => result.carriedTokens,
      })
      expect(f.receiver.registry.controllers.get(f.did)?.removedMembers).toEqual(
        result.newGroup.registry.controllers.get(f.did)?.removedMembers,
      )
    }
  }
})

test.each([false, true])(
  'intermediate drops do not remove a membership restored in the final state: denied %s',
  async (denied) => {
    const f = await fixture()
    const first = await settle({ f, log: f.log })
    const dropped = await settle({ f, log: first, drop: [f.a.add] })
    const prior = dropped.chain.at(-1)
    if (prior == null) throw new Error('Missing settlement')
    const log = {
      chain: [
        ...dropped.chain,
        await createRotate({
          ...f.root.root,
          did: f.did,
          prior: prior.event,
          state: await head(f.did, dropped),
          snapshot: { ...snapshotOf({ state: f.head }), deny: denied ? [f.a.identity.id] : [] },
        }),
      ],
      events: [],
    }
    const claims = await claimsFor({ controller: f.did, recorded: f.log, merged: log, genFloor: 0 })
    expect(claims.filter(({ kind }) => kind === 'remove')).toEqual([])
    expect(claims.filter(({ kind }) => kind === 'deny')).toHaveLength(denied ? 1 : 0)
  },
)

test.each([false, true])(
  'a repeated recorded removal permits sequential and bundled later logs: batch %s',
  async (batch) => {
    const f = await fixture('membership')
    const joined = await belowGateWelcome({
      group: f.group,
      identity: await agent(88),
      binding: await timedBinding({ identity: await agent(88), iat: 100, exp: 900 }),
    })
    const removedResult = built(
      await api.revokeWithProof({
        identity: f.identity,
        group: joined.author,
        log: f.removedLog,
        remove: f.remove,
      }),
    )
    const removed = removedResult.newGroup
    const observer = joined.joined
    f.publish(removed)
    await observer.processMessage({
      message: removedResult.commitMessage,
      resolveCarriedTokens: async () => removedResult.carriedTokens,
    })
    const settlement = await settle({ f, log: f.log })
    const rmv = await createRemove({
      did: f.did,
      head: await head(f.did, settlement),
      parents: await epochHeads({ did: f.did, log: settlement }),
      signer: { member: f.b },
      add: f.a.add,
    })
    const repeated = { ...settlement, events: [rmv] }
    let group = removed
    for (const log of [
      ...(batch ? [] : [settlement]),
      repeated,
      await settle({ f, log: repeated }),
    ]) {
      const result =
        batch && log === repeated
          ? await api.renewLeaf(
              fixtureOptions({
                now: Date.now,
                identity: f.identity,
                group,
                binding: await timedBinding({ identity: f.identity, iat: 100, exp: 900 }),
                controllerLog: log,
              }),
            )
          : await api.publishControllerLog({ identity: f.identity, group, log })
      if (result == null) throw new Error('Missing log update')
      f.publish(result.newGroup)
      await observer.processMessage({
        message: result.commitMessage,
        resolveCarriedTokens: async () => result.carriedTokens,
      })
      group = result.newGroup
      expect(
        await isRemovedManager({ registry: group.registry, controller: f.did, did: f.a.did }),
      ).toBe(true)
      expect(observer.registry.controllers.get(f.did)?.removedMembers).toEqual(
        group.registry.controllers.get(f.did)?.removedMembers,
      )
    }
    const prior = group.registry.controllers.get(f.did)?.recordedLog
    if (prior == null) throw new Error('Missing recorded log')
    const add = await createAdd({
      ...f.root.root,
      did: f.did,
      head: await head(f.did, prior),
      parents: await epochHeads({ did: f.did, log: prior }),
      member: {
        did: f.a.did,
        key: encodePublicKey({ publicKey: f.a.identity.writeKey.publicKey, alg: 'EdDSA' }),
        lease: 2000,
      },
    })
    const result = await api.publishControllerLog({
      identity: f.identity,
      group,
      log: { ...prior, events: [add] },
    })
    if (result == null) throw new Error('Missing new manager')
    f.publish(result.newGroup)
    await observer.processMessage({
      message: result.commitMessage,
      resolveCarriedTokens: async () => result.carriedTokens,
    })
    for (const updated of [result.newGroup, observer])
      expect(
        await isRemovedManager({ registry: updated.registry, controller: f.did, did: f.a.did }),
      ).toBe(false)
    const extra = await createRemove({
      did: f.did,
      head: await head(f.did, repeated),
      parents: await epochHeads({ did: f.did, log: repeated }),
      signer: { member: f.b },
      add: f.c.add,
    })
    await expect(
      api.publishControllerLog({
        identity: f.identity,
        group: removed,
        log: { ...repeated, events: [rmv, extra] },
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    await expect(
      authenticateLifecycleProof({
        controllerID: f.did,
        registry: removed.registry,
        verified: {
          issuer: f.identity.id,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: removed.groupID,
            subject: f.did,
            value: {
              op: 'log',
              proof: { chain: repeated.chain.slice(f.log.chain.length), events: [rmv, extra] },
            },
          },
        },
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
  },
)

test('an intermediate tombstone does not remove a membership restored as effective', async () => {
  const { f, addedLog, removedLog, addID } = await unseenManager()
  const settled = await settle({ f, log: removedLog })
  const prior = settled.chain.at(-1)
  if (prior == null) throw new Error('Missing settlement')
  const log = {
    chain: [
      ...settled.chain,
      await createRotate({
        ...f.root.root,
        did: f.did,
        prior: prior.event,
        state: await head(f.did, settled),
        snapshot: snapshotOf({ state: await head(f.did, addedLog) }),
      }),
    ],
    events: [],
  }
  expect((await head(f.did, log)).members.get(addID)?.effective).toBe(true)
  expect(await claimsFor({ controller: f.did, recorded: f.log, merged: log, genFloor: 0 })).toEqual(
    [],
  )
  const result = await api.publishControllerLog({ identity: f.identity, group: f.group, log })
  expect(result?.newGroup.registry.controllers.get(f.did)?.removedMembers.has(addID)).toBe(false)
})

test('a denial lifted by a later settlement is still an effect of an update', async () => {
  const f = await fixture()
  const deny = await createRotate({
    ...f.root.root,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: { ...snapshotOf({ state: f.head }), deny: [f.device.id] },
  })
  const deniedLog = { chain: [f.inception, deny], events: [] }
  const lift = await createRotate({
    ...f.root.root,
    did: f.did,
    prior: deny.event,
    state: await head(f.did, deniedLog),
    snapshot: snapshotOf({ state: f.head }),
  })
  const log = { chain: [...deniedLog.chain, lift], events: [] }
  const claims = await claimsFor({ controller: f.did, recorded: f.log, merged: log, genFloor: 0 })
  expect(claims).toEqual([{ kind: 'deny', did: f.device.id, ref: { chainIndex: 1 } }])
  await expect(
    api.publishControllerLog({ identity: f.identity, group: f.group, log }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
  const result = built(
    await api.revokeWithProof({ identity: f.identity, group: f.group, log, deny: [f.device.id] }),
  )
  f.publish(result.newGroup)
  await f.receiver.processMessage({
    message: result.commitMessage,
    resolveCarriedTokens: async () => result.carriedTokens,
  })
  for (const group of [result.newGroup, f.receiver])
    expect(group.registry.devices.get(f.device.id)?.status).toBe('revoked')
})

test('a proof with unnamed effects can be built from its log', async () => {
  const f = await fixture('membership')
  const result = built(
    await api.revokeWithProof({ identity: f.identity, group: f.group, log: f.removedLog }),
  )
  expect(result.newGroup.registry.controllers.get(f.did)?.removedMembers.has(f.a.add)).toBe(true)
})

test('an applied requested removal does not hide another effect in the log', async () => {
  const f = await fixture('membership')
  const removed = built(await f.build()).newGroup
  const extra = await createRemove({
    did: f.did,
    head: await head(f.did, f.removedLog),
    parents: await epochHeads({ did: f.did, log: f.removedLog }),
    signer: { member: f.b },
    add: f.c.add,
  })
  const result = await api.revokeWithProof({
    identity: f.identity,
    group: removed,
    log: { ...f.removedLog, events: [...f.removedLog.events, extra] },
    remove: f.remove,
  })
  expect(result.status).toBe('built')
  if (result.status !== 'built') throw new Error('Missing second removal')
  expect(result.effects).toContainEqual(
    expect.objectContaining({
      kind: 'remove',
      member: { did: normalizeDID(f.c.did), add: f.c.add },
    }),
  )
})

test('an effect-free controller update cannot build an empty revoke', async () => {
  const f = await fixture('membership')
  const identity = await agent(89)
  const add = await createAdd({
    seed: f.seed,
    profile: 0,
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    member: {
      did: identity.longForm,
      key: encodePublicKey({ publicKey: identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2000,
    },
  })
  expect(
    await api.revokeWithProof({
      identity: f.identity,
      group: f.group,
      log: { ...f.log, events: [...f.log.events, add] },
    }),
  ).toEqual({ status: 'not-provable', reason: 'no-rev' })
})

test('an applied add cannot stand as proof for a different requested DID', async () => {
  const f = await fixture('membership')
  const removed = built(await f.build()).newGroup
  expect(
    await api.revokeWithProof({
      identity: f.identity,
      group: removed,
      log: f.removedLog,
      remove: [...f.remove, { did: f.c.did, add: f.a.add }],
    }),
  ).toEqual({ status: 'not-provable', reason: 'no-rev' })
})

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
  stringifyToken,
} from '@kokuin/token'
import { toB64U } from '@sozai/codec'
import { CodedError } from '@sozai/error'
import { defaultProposalTypes, type LeafIndex } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { readCapability } from '../src/capability.js'
import { foldControllerLog, memberTombstoneIndices } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import { verifyLeafCredential } from '../src/engine/authentication.js'
import { incomingFacts } from '../src/engine/incoming.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { ownedLeaf } from '../src/engine/state-access.js'
import { LeafBindingError, RevokeProofError } from '../src/errors.js'
import { commitLedgerEntries, type GroupHandle } from '../src/group.js'
import { buildCommitPolicyContext } from '../src/group-handle.js'
import * as api from '../src/group-lifecycle.js'
import { processWelcome } from '../src/group-welcome.js'
import { computeHead, readLedgerHead } from '../src/head.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import * as lifecycle from '../src/lifecycle.js'
import { isLapsed, leafAt, leafExpiry, prepareLifecycleGate } from '../src/lifecycle.js'
import { authenticateLifecycleProof } from '../src/lifecycle-proof.js'
import { claimsFor, effectiveAuthorityOf, effectOf } from '../src/member-root.js'
import { recoverySignerEligible } from '../src/recovery-verdict.js'
import { DEVICE_ENTRY_TYPE, denySetOf, registryForLog } from '../src/registry.js'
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

test('losing a managing device is rmv only', async () => {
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
  ).resolves.toBeUndefined()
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
  const f = await fixture('membership')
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

test('removed membership with a registered survivor refuses admission but keeps retention and rejudging', async () => {
  const f = await fixture('membership')
  const survivor = await f.grant({ pin: f.b, audience: f.device })
  const { newGroup } = built(await f.build([survivor]))
  const projection = newGroup.registry.controllers.get(f.did)
  expect(projection?.removedMembers.has(f.a.add)).toBe(true)
  expect(projection?.survivorGrants.get(f.device.id)).toBe(survivor)
  const leaf = leafAt(
    engineState(newGroup).ratchetTree,
    newGroup.findMemberLeafIndex(f.device.id) ?? -1,
  )
  if (leaf == null) throw new Error('Missing membership survivor')
  for (const mode of ['admit', 'retain', 'rejudge'] as const) {
    const result = verifyLeafCredential({
      credential: leaf.credential,
      signaturePublicKey: leaf.signaturePublicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => ({ registry: newGroup.registry, stage: 'full', mode }),
      },
    })
    if (mode === 'admit') {
      await expect(result).rejects.toBeInstanceOf(LeafBindingError)
      await expect(result).rejects.toMatchObject({ detail: 'member-removed' })
    } else await expect(result).resolves.toBeUndefined()
  }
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
    const f = await fixture('membership')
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

test("membership survivor lapses at its survivor grant's expiry", async () => {
  const f = await fixture('membership')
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

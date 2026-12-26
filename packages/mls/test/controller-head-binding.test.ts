import type { InceptionEvent } from '@kokuin/controller'
import { createInception, didFromInception, digestOf, type SignedEvent } from '@kokuin/controller'
import { expect, test, vi } from 'vitest'

import * as controllerHeads from '../src/embedded-resolver.js'
import { createControllerHeadCache, resolveControllerHead } from '../src/embedded-resolver.js'
import { signLedgerEntry } from '../src/ledger.js'
import { isDeviceValue, registryForLog, revocationOf } from '../src/registry.js'
import { rememberRawToken } from './fixtures/capability-tokens.js'
import { rotateChain } from './fixtures/controller-chain.js'
import { fixtureHead } from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup } from './fixtures/device.js'
import { belowGateWelcome } from './fixtures/lifecycle-pipeline.js'

async function fixture(seedByte = 122) {
  const seed = new Uint8Array(32).fill(seedByte)
  const inception = await createInception({ seed, profile: 0 })
  const controllerID = didFromInception(inception.event)
  const chain: Array<SignedEvent> = [inception]
  for (let i = 0; i < 3; i++) {
    chain.push(await rotateChain({ seed, profile: 0, did: controllerID, chain }))
  }
  const event = required(chain[2]).event
  const head = { sequence: event.s, digest: digestOf(event) }
  let calls = 0
  const answers = new Map<string, Array<SignedEvent>>([[controllerID, chain]])
  const resolveControllerChain = async ({ controllerID }: { controllerID: string }) => {
    calls++
    return answers.get(controllerID) ?? null
  }
  return { controllerID, chain, head, resolveControllerChain, answers, calls: () => calls }
}
test('resolves a head from the recorded log without calling the resolver', async () => {
  const f = await fixture()
  const registry = await registryForLog({
    controller: f.controllerID,
    log: { chain: f.chain, events: [] },
  })
  expect(await resolveControllerHead({ ...f, registry })).toEqual(f.chain.slice(0, 3))
  expect(f.calls()).toBe(0)
})
test('resolves a head missing from the recorded log through the resolver', async () => {
  const f = await fixture()
  expect(await resolveControllerHead(f)).toEqual(f.chain.slice(0, 3))
  expect(f.calls()).toBe(1)
})
test('cuts a longer resolver answer at the committed head', async () => {
  const f = await fixture()
  expect((await resolveControllerHead(f)).at(-1)?.event).toEqual(required(f.chain[2]).event)
})
test('refuses an answer whose event at that sequence has another digest', async () => {
  const f = await fixture()
  await expect(
    resolveControllerHead({
      ...f,
      head: { ...f.head, digest: digestOf(required(f.chain[1]).event) },
    }),
  ).rejects.toThrow()
})
test('refuses an answer with a tampered signature under an unchanged event digest', async () => {
  const f = await fixture()
  const changed = structuredClone(f.chain)
  required(changed[2]).sigs[0] = required(required(changed[1]).sigs[0])
  f.answers.set(f.controllerID, changed)
  await expect(resolveControllerHead(f)).rejects.toThrow()
})
test('fails with controller-head-unavailable when the resolver returns null', async () => {
  const f = await fixture()
  f.answers.clear()
  await expect(resolveControllerHead(f)).rejects.toMatchObject({
    reason: 'CONTROLLER_HEAD_UNAVAILABLE',
  })
})
test('accepts an older head on the recorded chain', async () => {
  const f = await fixture()
  const registry = await registryForLog({
    controller: f.controllerID,
    log: { chain: f.chain, events: [] },
  })
  expect(await resolveControllerHead({ ...f, registry })).toEqual(f.chain.slice(0, 3))
})
test('a receiver whose recorded log is newer resolves an exact cut of an older head', async () => {
  const f = await fixture()
  const registry = await registryForLog({
    controller: f.controllerID,
    log: { chain: f.chain, events: [] },
  })
  const before = structuredClone(registry)
  expect((await resolveControllerHead({ ...f, registry })).length).toBe(3)
  expect(registry).toEqual(before)
})

import { audienceConfirmation, createCapability } from '@kokuin/capability'
import { createControllerIdentity, keyTarget } from '@kokuin/controller'
import { stringifyToken } from '@kokuin/token'

import {
  type ControllerBinding,
  parseMLSCredentialIdentity,
  validateMemberCredential,
} from '../src/credential.js'
import { createRegistryControllerResolver } from '../src/embedded-resolver.js'
import { verifyLeafCredential, verifyManagementCapability } from '../src/engine/authentication.js'
import { makeEngineCredential } from '../src/engine/credential.js'
import { commitInvite, commitWithEntries, createInvite } from '../src/group-commit.js'
import { createGroup } from '../src/group-create.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import { renewLeaf, revokeWithProof } from '../src/group-lifecycle.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { processWelcome } from '../src/group-welcome.js'
import { controllerLogSize, historySize } from '../src/history.js'

async function groups(seedByte = 122) {
  const f = await fixture(seedByte)
  const alice = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(41) })
  const bob = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(51) })
  const controller = await createControllerIdentity({
    seed: new Uint8Array(32).fill(seedByte),
    profile: 0,
    log: { chain: f.chain, events: [] },
  })
  const tokens: Array<string> = []
  let issuance = 0
  async function binding(identity = alice, chain = f.chain): Promise<ControllerBinding> {
    const iat = Math.floor(Date.now() / 1000) - 10 + issuance++
    const signer = await createControllerIdentity({
      seed: new Uint8Array(32).fill(seedByte),
      profile: 0,
      log: { chain, events: [] },
    })
    const token = stringifyToken(
      await createCapability({
        signer,
        payload: {
          sub: f.controllerID,
          aud: identity.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          iat,
          exp: iat + 1000,
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
        },
      }),
    )
    tokens.push(token)
    const last = required(chain.at(-1))
    return {
      id: f.controllerID,
      head: { sequence: last.event.s, digest: digestOf(last.event) },
      capabilityDigest: capabilityDigest(token),
    }
  }
  const bound = await binding()
  const own = (
    await createGroup({
      identity: alice,
      groupID: 'head-own',
      now: Date.now,
      controller: bound,
      controllerLog: { chain: f.chain, events: [] },
      capabilityTokens: tokens,
      resolveControllerChain: f.resolveControllerChain,
    })
  ).group
  const standard = (
    await createGroup({
      identity: alice,
      groupID: 'head-standard',
      now: Date.now,
      resolveControllerChain: f.resolveControllerChain,
    })
  ).group
  return { ...f, alice, bob, controller, binding, bound, tokens, own, standard }
}

import { capabilityDigest } from '@kokuin/capability'

test('a leaf credential carries a head reference and no log', async () => {
  const f = await groups()
  const leaf = required([...f.own.members().leaves()][0])
  const parsed = parseMLSCredentialIdentity(leaf.identity)
  expect(parsed.controller?.head).toEqual(f.bound.head)
  expect(parsed.controller).not.toHaveProperty('prefix')
})
test.each([false, true])(
  'refuses a head older than the recorded generation floor with evidence %s',
  async (evidence) => {
    const f = await groups()
    const registry = structuredClone(f.own.registry)
    required(registry.controllers.get(f.controllerID)).genFloor = 1
    const controllerHeadCache = createControllerHeadCache()
    if (evidence) controllerHeadCache.addChainSource(f.chain)
    await expect(
      verifyLeafCredential({
        credential: makeEngineCredential({ identity: f.alice, controller: f.bound }),
        signaturePublicKey: f.alice.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          controllerHeadCache,
          tokens: () => ({ held: tokenSetOf(f.tokens), carried: new Map() }),
          judging: () => ({ registry, stage: 'full', mode: 'admit' }),
        },
      }),
    ).rejects.toMatchObject({ detail: 'generation-floor' })
  },
)

import { tokenSetOf } from '../src/capability-tokens.js'

test.each([false, true])(
  'refuses a grant signed by a denied key with evidence %s',
  async (evidence) => {
    const f = await groups()
    const old = await f.binding(f.bob, f.chain.slice(0, 1))
    const rotation = await rotateChain({
      seed: new Uint8Array(32).fill(122),
      profile: 0,
      did: f.controllerID,
      chain: f.chain,
      deny: [keyTarget(required((required(f.chain[0]).event as InceptionEvent).k[0]))],
    })
    const registry = await registryForLog({
      controller: f.controllerID,
      log: { chain: [...f.chain, rotation], events: [] },
    })
    const controllerHeadCache = createControllerHeadCache()
    if (evidence) controllerHeadCache.addChainSource(f.chain.slice(0, 1))
    await expect(
      verifyLeafCredential({
        credential: makeEngineCredential({ identity: f.bob, controller: old }),
        signaturePublicKey: f.bob.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          controllerHeadCache,
          tokens: () => ({ held: tokenSetOf(f.tokens), carried: new Map() }),
          judging: () => ({ registry, stage: 'full', mode: 'admit' }),
        },
      }),
    ).rejects.toMatchObject({ detail: 'denied-issuer' })
  },
)
test('member resolution refuses a head the recorded log does not contain', async () => {
  const f = await fixture()
  const registry = await registryForLog({
    controller: f.controllerID,
    log: { chain: f.chain.slice(0, 1), events: [] },
  })
  const resolver = createRegistryControllerResolver({
    controllerID: f.controllerID,
    prefix: await resolveControllerHead({ ...f, registry }),
    registry,
  })
  await expect(
    resolver.resolveMember?.({
      subject: f.controllerID,
      member: { did: 'did:key:member', add: 'unknown', gen: 0 },
    }),
  ).rejects.toThrow('does not contain')
})
test('verifyManagementCapability reports an unavailable head apart from a refusal', async () => {
  const f = await groups()
  const capability = stringifyToken(
    await createCapability({
      signer: f.controller,
      payload: {
        sub: f.controllerID,
        aud: f.alice.id,
        act: 'manage',
        res: 'kumiai/devices',
        iat: 100,
        exp: 200,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.alice.writeKey.publicKey }),
      },
    }),
  )
  const params = {
    capability,
    head: f.bound.head,
    controllerID: f.controllerID,
    audience: f.alice.id,
    leafKey: f.alice.writeKey.publicKey,
  }
  await expect(
    verifyManagementCapability({ ...params, resolveControllerChain: async () => null }),
  ).rejects.toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
  expect(
    await verifyManagementCapability({
      ...params,
      audience: f.bob.id,
      resolveControllerChain: f.resolveControllerChain,
    }),
  ).toBe(false)
})
test('public credential verification without a registry resolves through the resolver', async () => {
  const f = await groups()
  const credential = makeEngineCredential({ identity: f.bob, controller: await f.binding(f.bob) })
  if (!('identity' in credential)) throw new Error('Missing identity')
  expect(
    await validateMemberCredential({
      directGrantsOnly: () => false,
      identity: credential.identity,
      signaturePublicKey: f.bob.writeKey.publicKey,
      tokens: f.tokens,
      resolveControllerChain: f.resolveControllerChain,
    }),
  ).toBe(true)
})
test('createKeyPackageBundle builds a package whose size does not depend on the log', async () => {
  const f = await groups()
  const random = vi.spyOn(Math, 'random').mockReturnValue(1)
  const lengths = []
  try {
    for (const chain of [f.chain.slice(0, 1), f.chain]) {
      const bundle = await createKeyPackageBundle({
        identity: f.bob,
        now: Date.now,
        controller: await f.binding(f.bob, chain),
        capabilityTokens: f.tokens.slice(-1),
        resolveControllerChain: f.resolveControllerChain,
      })
      lengths.push(bundle.publicPackage.length)
    }
    expect(lengths[0]).toBe(lengths[1])
  } finally {
    random.mockRestore()
  }
})
test('renewLeaf with a head ahead of the recorded log resolves it and records nothing fetched', async () => {
  const f = await groups()
  const rotation = await rotateChain({
    seed: new Uint8Array(32).fill(122),
    profile: 0,
    did: f.controllerID,
    chain: f.chain,
  })
  const chain = [...f.chain, rotation]
  f.answers.set(f.controllerID, chain)
  const before = structuredClone(f.own.registry)
  const renewed = await renewLeaf({
    identity: identityForGroup(f.own),
    now: Date.now,
    group: f.own,
    binding: await f.binding(f.alice, chain),
    capabilityTokens: f.tokens.slice(-1),
  })
  expect(renewed.newGroup.registry).toEqual(before)
  expect(renewed.newGroup.bindingOfDID(f.alice.id)?.head?.digest).toBe(digestOf(rotation.event))
})
test('a restored handle keeps its resolver', async () => {
  const f = await groups()
  const restored = await restoreGroupState({
    serialized: serializeGroupState(f.own),
    resolveControllerChain: f.resolveControllerChain,
  })
  expect(restored.resolveControllerChain).toBe(f.resolveControllerChain)
  expect(restored.clone().resolveControllerChain).toBe(f.resolveControllerChain)
})
test('historySize no longer counts leaf credentials and still counts ledger proofs', async () => {
  const f = await groups()
  expect(historySize({ tree: f.own.members(), entries: [] })).toBe(0)
  expect(
    historySize({ tree: f.own.members(), entries: f.own.ledger.map(({ verified }) => verified) }),
  ).toBe(controllerLogSize(f.chain))
})
async function inviteFixture(standard = false) {
  const f = await groups()
  let group = standard ? f.standard : f.own
  let foreignControllerID: string | undefined
  if (standard) {
    const other = await groups(123)
    foreignControllerID = other.controllerID
    f.answers.set(other.controllerID, other.chain)
    const carol = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(61) })
    const controller = await other.binding(carol)
    const bundle = await createKeyPackageBundle({
      now: Date.now,
      identity: carol,
      controller,
      capabilityTokens: other.tokens.slice(-1),
      resolveControllerChain: f.resolveControllerChain,
    })
    const { invite } = await createInvite({
      group,
      identity: f.alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const admitted = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      invite,
      keyPackage: bundle.publicPackage,
    })
    group = admitted.newGroup
  }
  const admissionChain = [...f.chain]
  if (!standard) {
    admissionChain.push(
      await rotateChain({
        seed: new Uint8Array(32).fill(122),
        profile: 0,
        did: f.controllerID,
        chain: admissionChain,
      }),
    )
    f.answers.set(f.controllerID, admissionChain)
  }
  const bound = await f.binding(f.bob, admissionChain)
  const bundle = await createKeyPackageBundle({
    identity: f.bob,
    now: Date.now,
    controller: bound,
    capabilityTokens: f.tokens.slice(-1),
    resolveControllerChain: f.resolveControllerChain,
  })
  const { invite } = await createInvite(
    standard
      ? { group, identity: f.alice, recipientDID: f.bob.id, permission: 'member' }
      : {
          group,
          identity: f.alice,
          recipientDID: f.bob.id,
          controllerLog: { chain: admissionChain, events: [] },
        },
  )
  const committed = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  return { ...f, foreignControllerID, admissionChain, group, bound, bundle, invite, committed }
}
test('an own-agents invite records the joiner head and the candidate registry contains it', async () => {
  const f = await inviteFixture()
  expect(
    await resolveControllerHead({
      controllerID: f.controllerID,
      head: f.bound.head,
      registry: f.committed.newGroup.registry,
    }),
  ).toEqual(f.admissionChain)
  expect(f.committed.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({ op: 'log' })
})
test('a standard-group Welcome with another controller leaf resolves before acceptance', async () => {
  const f = await inviteFixture(true)
  await expect(
    processWelcome({
      identity: f.bob,
      invite: f.invite,
      welcome: f.committed.welcomeMessage,
      keyPackageBundle: f.bundle,
      options: {
        resolveControllerChain: async (params) =>
          params.controllerID === f.foreignControllerID ? null : f.resolveControllerChain(params),
      },
    }),
  ).rejects.toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
  const joined = await processWelcome({
    identity: f.bob,
    invite: f.invite,
    welcome: f.committed.welcomeMessage,
    keyPackageBundle: f.bundle,
    options: { resolveControllerChain: f.resolveControllerChain },
  })
  expect(joined.group.listMembers()).toHaveLength(3)
})
test('keeps a commit unprocessed and the cursor unmoved when the head is unavailable', async () => {
  const f = await inviteFixture(true)
  const receiver = f.group.clone({
    resolveControllerChain: async () => null,
    resolveLedgerEntries: async () => f.committed.newGroup.ledgerTokens,
  })
  const before = serializeGroupState(receiver)
  await expect(
    receiver.processMessage({
      message: f.committed.commitMessage,
      resolveCarriedTokens: async () => f.committed.carriedTokens,
    }),
  ).rejects.toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
  expect(serializeGroupState(receiver)).toEqual(before)
  expect(receiver.epoch).toBe(f.group.epoch)
})

import { createReset } from '@kokuin/controller'

import { exportGroupInfo } from '../src/group-info.js'
import { joinGroupExternal } from '../src/group-welcome.js'

test('a reset survivor and a cascade use the resolved chain', async () => {
  const f = await inviteFixture()
  const reset = await createReset({ seed: new Uint8Array(32).fill(122), profile: 0, gen: 1 })
  const chain = [required(f.chain[0]), reset]
  f.answers.set(f.controllerID, chain)
  const renewed = await renewLeaf({
    identity: identityForGroup(f.committed.newGroup),
    now: Date.now,
    group: f.committed.newGroup,
    binding: await f.binding(f.alice, chain),
    capabilityTokens: f.tokens.slice(-1),
  })
  const child = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(61) })
  const parent = required(
    f.tokens.find((token) => capabilityDigest(token) === f.bound.capabilityDigest),
  )
  const childToken = stringifyToken(
    await f.bob.signAuthorityToken({
      payload: {
        sub: f.controllerID,
        aud: child.id,
        act: 'authenticate',
        res: 'kumiai/mls-leaf',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 500,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: child.writeKey.publicKey }),
        capDigest: capabilityDigest(parent),
      },
      embedLongForm: true,
    }),
  )
  for (const token of [...f.tokens, childToken]) rememberRawToken(token)
  const added = await belowGateWelcome({
    group: renewed.newGroup,
    identity: child,
    binding: {
      id: f.controllerID,
      head: fixtureHead(chain),
      capabilityDigest: capabilityDigest(childToken),
    },
  })
  expect(added.author.findMemberLeafIndex(child.id)).toBeDefined()
  const before = f.calls()
  const result = await revokeWithProof({
    identity: identityForGroup(added.author),
    group: added.author,
    reset: true,
    log: { chain, events: [] },
  })
  expect(result.status).toBe('built')
  if (result.status !== 'built') throw new Error('Missing reset')
  expect(result.result.newGroup.findMemberLeafIndex(f.alice.id)).toBeDefined()
  expect(result.result.newGroup.findMemberLeafIndex(f.bob.id)).toBeUndefined()
  expect(result.result.newGroup.findMemberLeafIndex(child.id)).toBeUndefined()
  expect(revocationOf({ group: result.result.newGroup, did: child.id })?.cascadedFrom).toBe(
    f.bob.id,
  )
  expect(result.result.newGroup.registry.controllers.get(f.controllerID)?.genFloor).toBe(1)
  expect(f.calls()).toBeGreaterThan(before)
})
test('stale-leaf replacement resolves the replacement and the old leaves', async () => {
  const f = await inviteFixture()
  const rotation = await rotateChain({
    seed: new Uint8Array(32).fill(122),
    profile: 0,
    did: f.controllerID,
    chain: f.admissionChain,
  })
  const replacementChain = [...f.admissionChain, rotation]
  f.answers.set(f.controllerID, replacementChain)
  const bound = await f.binding(f.bob, replacementChain)
  const bundle = await createKeyPackageBundle({
    identity: f.bob,
    now: Date.now,
    controller: bound,
    capabilityTokens: f.tokens.slice(-1),
    resolveControllerChain: f.resolveControllerChain,
  })
  const { invite } = await createInvite({
    group: f.committed.newGroup,
    identity: f.alice,
    recipientDID: f.bob.id,
    controllerLog: { chain: replacementChain, events: [] },
  })
  const resolve = vi.spyOn(controllerHeads, 'resolveControllerHead')
  try {
    const replacement = await commitInvite({
      identity: identityForGroup(f.committed.newGroup),
      now: Date.now,
      group: f.committed.newGroup,
      invite,
      keyPackage: bundle.publicPackage,
    })
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ controllerID: f.controllerID, head: f.bound.head }),
    )
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ controllerID: f.controllerID, head: bound.head }),
    )
    expect(replacement.newGroup.listMembers().filter(({ id }) => id === f.bob.id)).toHaveLength(1)
    expect(replacement.newGroup.bindingOfDID(f.bob.id)?.head).toEqual(bound.head)
  } finally {
    resolve.mockRestore()
  }
})
test('external recovery resolves through the source handle and the pending handle', async () => {
  const f = await groups()
  const rotation = await rotateChain({
    seed: new Uint8Array(32).fill(122),
    profile: 0,
    did: f.controllerID,
    chain: f.chain,
  })
  const chain = [...f.chain, rotation]
  f.answers.set(f.controllerID, chain)
  const renewed = await renewLeaf({
    identity: identityForGroup(f.own),
    now: Date.now,
    group: f.own,
    binding: await f.binding(f.alice, chain),
    capabilityTokens: f.tokens.slice(-1),
  })
  const bound = await f.binding(f.alice, chain)
  const { groupInfo } = await exportGroupInfo({ group: renewed.newGroup })
  let checked = 0
  const joined = await joinGroupExternal({
    now: Date.now,
    identity: f.alice,
    groupInfo,
    credential: f.own.credential,
    resync: true,
    controller: bound,
    ledgerEntries: renewed.newGroup.ledgerTokens,
    options: { capabilityTokens: f.tokens, resolveControllerChain: f.resolveControllerChain },
    beforeBinding: async ({ source, pending }) => {
      for (const handle of [source, pending]) {
        expect(handle.resolveControllerChain).toBe(f.resolveControllerChain)
        expect(
          await resolveControllerHead({
            controllerID: f.controllerID,
            head: { sequence: rotation.event.s, digest: digestOf(rotation.event) },
            registry: handle.registry,
            resolveControllerChain: handle.resolveControllerChain,
          }),
        ).toEqual(chain)
        checked++
      }
    },
  })
  expect(checked).toBe(2)
  expect(joined.group.resolveControllerChain).toBe(f.resolveControllerChain)
})

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Missing fixture value')
  return value
}

test('only verified heads are cached within the operation', async () => {
  const f = await fixture()
  const controllerHeadCache = createControllerHeadCache()
  const first = await resolveControllerHead({ ...f, controllerHeadCache })
  first.pop()
  expect(await resolveControllerHead({ ...f, controllerHeadCache })).toHaveLength(3)
  expect(f.calls()).toBe(1)
  const tampered = structuredClone(f.chain)
  required(tampered[2]).sigs = []
  f.answers.set(f.controllerID, tampered)
  await expect(
    resolveControllerHead({ ...f, controllerHeadCache: createControllerHeadCache() }),
  ).rejects.toThrow()
  await expect(
    resolveControllerHead({ ...f, controllerID: 'did:kokuin:foreign', controllerHeadCache }),
  ).rejects.toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
})

test('a later event cannot supply the key for a committed older head', async () => {
  const f = await groups()
  const controller = { ...f.bound, head: f.head }
  await expect(
    verifyLeafCredential({
      credential: makeEngineCredential({ identity: f.alice, controller }),
      signaturePublicKey: f.alice.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        tokens: () => ({ held: tokenSetOf(f.tokens), carried: new Map() }),
        resolveControllerChain: f.resolveControllerChain,
      },
    }),
  ).rejects.toThrow()
})

import * as lifecycle from '../src/lifecycle.js'

async function aheadReceiver() {
  const f = await inviteFixture()
  const { group: joined } = await processWelcome({
    identity: f.bob,
    invite: f.invite,
    welcome: f.committed.welcomeMessage,
    keyPackageBundle: f.bundle,
    options: { resolveControllerChain: f.resolveControllerChain },
  })
  const rotation = await rotateChain({
    seed: new Uint8Array(32).fill(122),
    profile: 0,
    did: f.controllerID,
    chain: f.admissionChain,
  })
  const chain = [...f.admissionChain, rotation]
  f.answers.set(f.controllerID, chain)
  const renewed = await renewLeaf({
    identity: identityForGroup(joined),
    now: Date.now,
    group: joined,
    binding: await f.binding(f.bob, chain),
    capabilityTokens: f.tokens.slice(-1),
  })
  const author = f.committed.newGroup
  const authorBefore = author.clone()
  await author.processMessage({
    message: renewed.commitMessage,
    resolveCarriedTokens: async () => renewed.carriedTokens,
  })
  const committed = await commitWithEntries({
    identity: identityForGroup(author),
    group: author,
    proposals: [],
    enacted: [],
    requireAdmin: false,
  })
  return { ...f, chain, receiver: renewed.newGroup, committed, authorBefore, renewed }
}

test('late head unavailability with a cold cache rolls back receiver acceptance and preserves the original error', async () => {
  const f = await aheadReceiver()
  const epoch = f.receiver.epoch
  const receiver = f.receiver.clone({
    resolveControllerChain: async () => (receiver.epoch === epoch ? f.chain : null),
  })
  const before = serializeGroupState(receiver)
  const registry = structuredClone(receiver.registry)
  const admission = receiver.sendAdmission()
  const isLapsed = lifecycle.isLapsed
  let original: unknown
  const coldAcceptanceLookup = vi
    .spyOn(lifecycle, 'isLapsed')
    .mockImplementation(async (params) => {
      try {
        return await isLapsed({
          ...params,
          options: { ...params.options, controllerHeadCache: undefined },
        })
      } catch (error) {
        original = error
        throw error
      }
    })
  try {
    const error = await receiver
      .processMessage({
        message: f.committed.commit,
        resolveCarriedTokens: async () => f.committed.carriedTokens,
      })
      .catch((error: unknown) => error)
    expect(error).toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
    expect(error).toBe(original)
    expect(serializeGroupState(receiver)).toEqual(before)
    expect(receiver.registry).toEqual(registry)
    expect(receiver.sendAdmission()).toEqual(admission)
  } finally {
    coldAcceptanceLookup.mockRestore()
  }
})

test('receiving a renewal resolves an ahead head once across admission checks', async () => {
  const f = await aheadReceiver()
  const resolveControllerChain = vi.fn(f.resolveControllerChain)
  const receiver = f.authorBefore.clone({ resolveControllerChain })
  await receiver.processMessage({
    message: f.renewed.commitMessage,
    resolveCarriedTokens: async () => f.renewed.carriedTokens,
  })
  expect(receiver.epoch).toBe(f.renewed.newGroup.epoch)
  expect(resolveControllerChain).toHaveBeenCalledTimes(1)
})

test('receiving commits shares one head cache with acceptance and starts fresh next operation', async () => {
  const f = await aheadReceiver()
  const resolveControllerChain = vi.fn(f.resolveControllerChain)
  const receiver = f.receiver.clone({ resolveControllerChain })
  await receiver.processMessage({
    message: f.committed.commit,
    resolveCarriedTokens: async () => f.committed.carriedTokens,
  })
  expect(receiver.epoch).toBe(f.receiver.epoch + 1n)
  expect(resolveControllerChain).toHaveBeenCalledTimes(1)
  await receiver.applyLedgerEntries([])
  expect(resolveControllerChain).toHaveBeenCalledTimes(2)
})

import { asControllerLog } from '../src/controller-log.js'
import { deriveGroup, engineStateFor } from '../src/group-handle.js'
import { fixtureLookup, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { bundleBytes, publicPackageBytes } from './fixtures/engine.js'
import { controllerSeed } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  controllerID,
  inception,
  lowLevelWelcome,
  pipelineGroup,
  rawBundle,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

test('restores and derives a reset-readmitted leaf renewed beyond the recorded head', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const setup = await pipelineGroup()
    const target = await agent(51)
    const old = await timedBinding({ identity: target, iat: 100, exp: 200 })
    const admitted = await lowLevelWelcome({ group: setup.group, identity: target, binding: old })
    const log = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
    const survivor = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(admitted.author),
        now: Date.now,
        group: admitted.author,
        binding: await timedBinding({ identity: setup.identity, iat: 150, exp: 250, prefix: log }),
      }),
    )
    const reset = await revokeWithProof({
      identity: identityForGroup(survivor.newGroup),
      group: survivor.newGroup,
      reset: true,
      log: asControllerLog(log),
    })
    if (reset.status !== 'built') throw new Error('Missing reset')
    const group = reset.result.newGroup
    const binding = await timedBinding({ identity: target, iat: 150, exp: 250, prefix: log })
    const bundle = await rawBundle({ group, identity: target, binding })
    const { invite } = await createInvite({
      group,
      identity: setup.identity,
      recipientDID: target.id,
    })
    const added = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    })
    const { group: joined } = await processWelcome({
      identity: target,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundleBytes({ ...bundle, ownerDID: target.id }),
      options: { resolveControllerChain: fixtureResolveControllerChain },
    })
    const ahead = [
      ...log,
      await rotateChain({ seed: controllerSeed, profile: 0, did: controllerID, chain: log }),
    ]
    clock.mockReturnValue(151_000)
    const renewed = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(joined),
        now: Date.now,
        group: joined,
        binding: await timedBinding({ identity: target, iat: 151, exp: 251, prefix: ahead }),
      }),
    )
    const restored = await restoreGroupState({
      serialized: serializeGroupState(renewed.newGroup),
      resolveControllerChain: fixtureResolveControllerChain,
    })
    const derived = await deriveGroup({
      group: joined,
      state: engineStateFor(renewed.newGroup),
      capabilityTokens: [...fixtureLookup().held.values()],
    })
    for (const handle of [renewed.newGroup, restored, derived]) {
      expect(handle.registry).toEqual(renewed.newGroup.registry)
      expect(handle.registry.devices.get(target.id)?.status).toBe('active')
      expect(handle.bindingOfDID(target.id)?.head).toEqual({
        sequence: required(ahead.at(-1)).event.s,
        digest: digestOf(required(ahead.at(-1)).event),
      })
      expect(handle.registry.controllers.get(controllerID)?.recordedLog?.chain).toEqual(log)
    }
  } finally {
    clock.mockRestore()
  }
})

test('renewing a leaf shares one ahead-head resolution through validation and handle derivation', async () => {
  const f = await groups()
  const chain = [
    ...f.chain,
    await rotateChain({
      seed: new Uint8Array(32).fill(122),
      profile: 0,
      did: f.controllerID,
      chain: f.chain,
    }),
  ]
  f.answers.set(f.controllerID, chain)
  const binding = await f.binding(f.alice, chain)
  const before = f.calls()
  const renewed = await renewLeaf({
    identity: identityForGroup(f.own),
    now: Date.now,
    group: f.own,
    binding,
    capabilityTokens: f.tokens.slice(-1),
  })
  expect(renewed.newGroup.bindingOfDID(f.alice.id)?.head).toEqual(binding.head)
  expect(f.calls() - before).toBe(1)
})

import { deviceDenyHolderFor } from '../src/engine/group-context.js'
import { engineContextFor } from '../src/group-handle.js'

test('rebinding a controller resolver preserves the checkpoint, context, listeners and pending revocations', async () => {
  const f = await inviteFixture()
  const chain = [
    required(f.chain[0]),
    await createReset({ seed: new Uint8Array(32).fill(122), profile: 0, gen: 1 }),
  ]
  f.answers.set(f.controllerID, chain)
  const renewed = await renewLeaf({
    identity: identityForGroup(f.committed.newGroup),
    now: Date.now,
    group: f.committed.newGroup,
    binding: await f.binding(f.alice, chain),
    capabilityTokens: f.tokens.slice(-1),
  })
  const revoked: Array<unknown> = []
  renewed.newGroup.events.on('deviceRevoked', (event) => {
    revoked.push(event)
  })
  const reset = await revokeWithProof({
    identity: identityForGroup(renewed.newGroup),
    group: renewed.newGroup,
    reset: true,
    log: { chain, events: [] },
  })
  if (reset.status !== 'built') throw new Error('Missing reset')
  const handle = reset.result.newGroup
  await handle.advanceSenderGeneration({ target: 7 })
  const before = serializeGroupState(handle)
  const context = engineContextFor(handle)
  const events = handle.events
  const admission = handle.sendAdmission()
  const registry = handle.registry
  const receive = handle.receiveGenerations()
  const unused = handle.receiveUnusedGenerations()
  const resolver = async () => chain
  handle.setControllerChainResolver(resolver)
  expect(handle.resolveControllerChain).toBe(resolver)
  expect(engineContextFor(handle)).toBe(context)
  expect(deviceDenyHolderFor(context)?.resolveControllerChain).toBe(resolver)
  expect(serializeGroupState(handle)).toEqual(before)
  expect(handle.senderGeneration()).toBe(7)
  expect(handle.receiveGenerations()).toEqual(receive)
  expect(handle.receiveUnusedGenerations()).toEqual(unused)
  expect(handle.sendAdmission()).toBe(admission)
  expect(handle.registry).toBe(registry)
  expect(handle.events).toBe(events)
  expect(revoked).toEqual([])
  handle.confirmAdopted()
  expect(revoked).toEqual([
    expect.arrayContaining([expect.objectContaining({ device: f.bob.id, reason: 'reset' })]),
  ])
  handle.confirmAdopted()
  expect(revoked).toHaveLength(1)
})

import { nativeContext } from '../src/engine/native-state.js'

test.each(['rebind', 'scoped clone'] as const)(
  'context credential validation uses the current resolver after a %s',
  async (operation) => {
    const f = await groups()
    const chain = [
      ...f.chain,
      await rotateChain({
        seed: new Uint8Array(32).fill(122),
        profile: 0,
        did: f.controllerID,
        chain: f.chain,
      }),
    ]
    f.answers.set(f.controllerID, chain)
    const binding = await f.binding(f.alice, chain)
    const { newGroup: group } = await renewLeaf({
      identity: identityForGroup(f.own),
      now: Date.now,
      group: f.own,
      binding,
      capabilityTokens: f.tokens.slice(-1),
    })
    const credential = makeEngineCredential({ identity: f.alice, controller: binding })
    const batches = [[{ credential, signaturePublicKey: f.alice.writeKey.publicKey }]]
    const originalContext = engineContextFor(group)
    expect(
      await nativeContext(originalContext).authService.validateCredentialBatch(batches),
    ).toEqual({
      kind: 'ok',
    })
    const resolveControllerChain = vi.fn(async () => chain)
    const handle = operation === 'scoped clone' ? group.clone({ resolveControllerChain }) : group
    if (operation === 'rebind') handle.setControllerChainResolver(resolveControllerChain)
    f.answers.clear()
    const context = engineContextFor(handle)
    if (operation === 'rebind') expect(context).toBe(originalContext)
    else expect(context).not.toBe(originalContext)
    expect(await nativeContext(context).authService.validateCredentialBatch(batches)).toEqual({
      kind: 'ok',
    })
    expect(resolveControllerChain).toHaveBeenCalledTimes(1)
    expect(resolveControllerChain).toHaveBeenCalledWith({
      controllerID: f.controllerID,
      head: binding.head,
    })
  },
)

test.each([true, false])(
  'external recovery uses supplied ledger controller logs with an unavailable host (held=%s)',
  async (held) => {
    const f = await groups()
    const { groupInfo } = await exportGroupInfo({ group: f.own })
    const resolveControllerChain = vi.fn(async () => null)
    const result = joinGroupExternal({
      now: Date.now,
      identity: f.alice,
      groupInfo,
      credential: f.own.credential,
      resync: true,
      controller: f.bound,
      ledgerEntries: held ? f.own.ledgerTokens : [],
      options: { capabilityTokens: f.tokens, resolveControllerChain },
    })
    if (held) {
      const joined = await result
      expect(joined.group.bindingOfDID(f.alice.id)?.head).toEqual(f.bound.head)
      expect(joined.group.registry.controllers.get(f.controllerID)?.recordedLog?.chain).toEqual(
        f.chain,
      )
      expect(resolveControllerChain).not.toHaveBeenCalled()
    } else await expect(result).rejects.toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
  },
)

test.each(['valid', 'damaged', 'unrelated'] as const)(
  'ledger chain source %s falls back safely and leaves policy unchanged',
  async (kind) => {
    const f = await fixture()
    const cache = createControllerHeadCache()
    const chain = structuredClone(kind === 'unrelated' ? (await fixture(123)).chain : f.chain)
    if (kind === 'damaged') required(chain[2]).sigs[0] = required(required(chain[1]).sigs[0])
    cache.addChainSource(chain)
    const registry = await registryForLog({
      controller: f.controllerID,
      log: { chain: f.chain.slice(0, 1), events: [] },
    })
    const before = structuredClone(registry)
    expect(await resolveControllerHead({ ...f, registry, controllerHeadCache: cache })).toEqual(
      f.chain.slice(0, 3),
    )
    expect(cache.verifiedChains()).toEqual(kind === 'valid' ? [f.chain.slice(0, 3)] : [])
    expect(f.calls()).toBe(kind === 'valid' ? 0 : 1)
    expect(registry).toEqual(before)
    if (kind === 'damaged') {
      const onlyDamaged = createControllerHeadCache()
      onlyDamaged.addChainSource(chain)
      await expect(
        resolveControllerHead({
          ...f,
          controllerHeadCache: onlyDamaged,
          resolveControllerChain: async () => null,
        }),
      ).rejects.toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
    }
  },
)
test('a recorded head takes precedence over supplied ledger chains', async () => {
  const f = await fixture()
  const cache = createControllerHeadCache()
  const changed = structuredClone(f.chain)
  required(changed[2]).sigs[0] = required(required(changed[1]).sigs[0])
  cache.addChainSource(changed)
  const registry = await registryForLog({
    controller: f.controllerID,
    log: { chain: f.chain, events: [] },
  })
  expect(await resolveControllerHead({ ...f, registry, controllerHeadCache: cache })).toEqual(
    f.chain.slice(0, 3),
  )
  expect(f.calls()).toBe(0)
})

test('external recovery refuses a supplied ledger controller log with a changed signature', async () => {
  const f = await groups()
  const seed = required(
    f.own.ledger.find(({ verified }) => verified.entry.type === 'kumiai.device'),
  )
  const entry = structuredClone(seed.verified.entry)
  if (!isDeviceValue(entry.value) || entry.value.proof == null)
    throw new Error('Missing seed proof')
  required(entry.value.proof.chain[2]).sigs[0] = required(
    required(entry.value.proof.chain[1]).sigs[0],
  )
  const damaged = await signLedgerEntry({ identity: f.alice, entry })
  const { groupInfo } = await exportGroupInfo({ group: f.own })
  const resolveControllerChain = vi.fn(async () => null)
  await expect(
    joinGroupExternal({
      now: Date.now,
      identity: f.alice,
      groupInfo,
      credential: f.own.credential,
      resync: true,
      controller: f.bound,
      ledgerEntries: f.own.ledgerTokens.map((token) => (token === seed.token ? damaged : token)),
      options: { capabilityTokens: f.tokens, resolveControllerChain },
    }),
  ).rejects.toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
  expect(resolveControllerChain).toHaveBeenCalled()
})

import { validateWelcomeTree } from '../src/lifecycle.js'

test('Welcome serializes distinct heads through one transaction-bound resolver', async () => {
  const f = await inviteFixture(true)
  const firstStarted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const started: Array<string> = []
  let outstanding = false
  f.committed.newGroup.setControllerChainResolver(async (params) => {
    if (outstanding) throw new Error('transaction already has an outstanding operation')
    outstanding = true
    started.push(params.controllerID)
    firstStarted.resolve()
    try {
      await release.promise
      return await f.resolveControllerChain(params)
    } finally {
      outstanding = false
    }
  })
  const validating = validateWelcomeTree(f.committed.newGroup)
  const accepted = expect(validating).resolves.toBeUndefined()
  try {
    await firstStarted.promise
    await Promise.resolve()
    expect(started).toEqual([f.foreignControllerID])
  } finally {
    release.resolve()
    await accepted
  }
  expect(started).toEqual([f.foreignControllerID, f.controllerID])
})

test('Welcome stops before resolving later leaves when the first resolution fails', async () => {
  const f = await inviteFixture(true)
  const firstStarted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const firstError = new Error('first controller')
  const laterError = new Error('later controller')
  const started: Array<string> = []
  f.committed.newGroup.setControllerChainResolver(async (params) => {
    started.push(params.controllerID)
    if (params.controllerID === f.foreignControllerID) {
      firstStarted.resolve()
      await release.promise
      throw firstError
    }
    throw laterError
  })
  const validating = validateWelcomeTree(f.committed.newGroup)
  const rejected = expect(validating).rejects.toBe(firstError)
  try {
    await firstStarted.promise
    await Promise.resolve()
    expect(started).toEqual([f.foreignControllerID])
  } finally {
    release.resolve()
    await rejected
  }
  expect(started).toEqual([f.foreignControllerID])
})

test('concurrent identical head lookups share the resolver and return independent copies', async () => {
  const f = await fixture()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const resolveControllerChain = async () => {
    calls++
    started.resolve()
    await release.promise
    return f.chain
  }
  const params = { ...f, resolveControllerChain, controllerHeadCache: createControllerHeadCache() }
  const first = resolveControllerHead(params)
  await started.promise
  const second = resolveControllerHead(params)
  try {
    expect(calls).toBe(1)
  } finally {
    release.resolve()
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(a).not.toBe(b)
    expect(a[0]).not.toBe(b[0])
  }
})

import * as controllerIngest from '../src/controller-ingest.js'
import * as controllerLogs from '../src/controller-log.js'
import { controllerLogDelta, preservationClock } from '../src/group-lifecycle.js'
import { assertRetainsKnownEffects } from '../src/registry.js'

test('controller log delta ingests the incoming and recorded logs concurrently', async () => {
  const f = await groups()
  const log = {
    chain: [
      ...f.chain,
      await rotateChain({
        seed: new Uint8Array(32).fill(122),
        profile: 0,
        did: f.controllerID,
        chain: f.chain,
      }),
    ],
    events: [],
  }
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const ingest = controllerIngest.ingestControllerLog
  const proofs: Array<number> = []
  const spy = vi
    .spyOn(controllerIngest, 'ingestControllerLog')
    .mockImplementation(async (params) => {
      proofs.push(params.proof.chain.length)
      started.resolve()
      await release.promise
      return ingest(params)
    })
  const delta = controllerLogDelta({ group: f.own, log })
  try {
    await started.promise
    await Promise.resolve()
    expect(proofs).toEqual([log.chain.length, f.chain.length])
  } finally {
    release.resolve()
    try {
      expect((await delta)?.chain).toEqual(log.chain.slice(f.chain.length))
    } finally {
      spy.mockRestore()
    }
  }
})

test('retained-effect checking starts both folds and preserves the first provider failure', async () => {
  const f = await groups()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const firstError = new Error('known fold')
  const secondError = new Error('candidate fold')
  let calls = 0
  const spy = vi.spyOn(controllerLogs, 'foldControllerLog').mockImplementation(async () => {
    calls++
    if (calls === 1) {
      started.resolve()
      await release.promise
      throw firstError
    }
    throw secondError
  })
  const checking = assertRetainsKnownEffects({
    controller: f.controllerID,
    known: f.own.registry,
    candidate: f.own.registry,
  })
  const rejected = expect(checking).rejects.toBe(firstError)
  try {
    await started.promise
    await Promise.resolve()
    expect(calls).toBe(2)
  } finally {
    release.resolve()
    try {
      await rejected
    } finally {
      spy.mockRestore()
    }
  }
})

test('Welcome keeps supplied evidence verification and remembering in leaf order', async () => {
  const f = await inviteFixture(true)
  const cache = createControllerHeadCache()
  for (const chain of f.answers.values()) cache.addChainSource(chain)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const resolve = controllerHeads.resolveControllerHead
  const spy = vi
    .spyOn(controllerHeads, 'resolveControllerHead')
    .mockImplementation(async (params) => {
      calls++
      started.resolve()
      await release.promise
      return resolve(params)
    })
  const validating = validateWelcomeTree(f.committed.newGroup, {
    controllerHeadCache: cache,
    registry: f.committed.newGroup.registry,
    stage: 'full',
    mode: 'rejudge',
  })
  try {
    await started.promise
    await Promise.resolve()
    expect(calls).toBe(1)
  } finally {
    release.resolve()
    try {
      await validating
      expect(
        cache
          .verifiedChains()
          .map((chain) => didFromInception(required(chain[0]).event as InceptionEvent)),
      ).toEqual([f.foreignControllerID, f.controllerID])
    } finally {
      spy.mockRestore()
    }
  }
})

test('failed in-flight lookups are retried and resolver identities stay isolated', async () => {
  const f = await fixture()
  const cache = createControllerHeadCache()
  let calls = 0
  const failure = new Error('fetch failed')
  const resolveControllerChain = async () => {
    if (++calls === 1) throw failure
    return f.chain
  }
  const params = { ...f, controllerHeadCache: cache, resolveControllerChain }
  await expect(resolveControllerHead(params)).rejects.toBe(failure)
  await expect(resolveControllerHead(params)).resolves.toEqual(f.chain.slice(0, 3))
  expect(calls).toBe(2)
  await expect(
    resolveControllerHead({ ...params, resolveControllerChain: async () => null }),
  ).rejects.toMatchObject({ reason: 'CONTROLLER_HEAD_UNAVAILABLE' })
})

test('identical lookups stay shared while the returned chain is being verified', async () => {
  const f = await fixture()
  const cache = createControllerHeadCache()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const fold = controllerLogs.foldChain
  const spy = vi.spyOn(controllerLogs, 'foldChain').mockImplementation(async (params) => {
    started.resolve()
    await release.promise
    return fold(params)
  })
  const params = { ...f, controllerHeadCache: cache }
  const first = resolveControllerHead(params)
  await started.promise
  const second = resolveControllerHead(params)
  try {
    await Promise.resolve()
    await Promise.resolve()
    expect(f.calls()).toBe(1)
  } finally {
    release.resolve()
    try {
      const [a, b] = await Promise.all([first, second])
      expect(a).toEqual(b)
    } finally {
      spy.mockRestore()
    }
  }
})

test.each([false, true])(
  'preservation clocks start together with current-clock error precedence (failure: %s)',
  async (failure) => {
    const f = await groups()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const currentError = new Error('current clock')
    const candidateError = new Error('candidate clock')
    const calls: Array<string> = []
    const currentClock = lifecycle.treeTime
    const candidateClock = lifecycle.attestedTreeTime
    const current = vi.spyOn(lifecycle, 'treeTime').mockImplementation(async (params) => {
      calls.push('current')
      started.resolve()
      await release.promise
      if (failure) throw currentError
      return currentClock(params)
    })
    const candidate = vi.spyOn(lifecycle, 'attestedTreeTime').mockImplementation(async (params) => {
      calls.push('candidate')
      if (failure) throw candidateError
      return candidateClock(params)
    })
    const preserving = preservationClock({
      identity: identityForGroup(f.own),
      group: f.own,
      candidateTree: f.own.members(),
      candidateRegistry: f.own.registry,
    })
    const outcome = failure
      ? expect(preserving).rejects.toBe(currentError)
      : expect(preserving).resolves.toEqual([])
    try {
      await started.promise
      expect(calls).toEqual(['current', 'candidate'])
    } finally {
      release.resolve()
      try {
        await outcome
      } finally {
        current.mockRestore()
        candidate.mockRestore()
      }
    }
  },
)

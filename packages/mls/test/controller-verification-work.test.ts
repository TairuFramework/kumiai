import { audienceConfirmation, capabilityDigest, createCapability, now } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  createRotate,
  didFromInception,
  digestOf,
  pruneLog,
  type SignedEvent,
} from '@kokuin/controller'
import type { CryptoProvider } from '@kokuin/crypto'
import { stringifyToken } from '@kokuin/token'
import { expect, test, vi } from 'vitest'

import { ingestControllerLog } from '../src/controller-ingest.js'
import { closureOf, foldControllerLog } from '../src/controller-log.js'
import { parseMLSCredentialIdentity } from '../src/credential.js'
import { createControllerHeadCache, resolveControllerHead } from '../src/embedded-resolver.js'
import { verifyLeafCredential, verifyManagementCapability } from '../src/engine/authentication.js'
import { createKeyPackageBundle } from '../src/engine/key-package.js'
import { commitInvite, createGroup, createInvite, processWelcome } from '../src/group.js'
import { commitLedgerEntries } from '../src/group-commit.js'
import { registerDevice } from '../src/group-device.js'
import { CommitRejectedError } from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import { publishControllerLog, renewLeaf } from '../src/group-lifecycle.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { joinGroupExternal } from '../src/group-welcome.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { projectionFold } from '../src/member-root.js'
import { recoverySignerEligible } from '../src/recovery-verdict.js'
import { DEVICE_ENTRY_TYPE, registryForLog } from '../src/registry.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { countingProvider } from './fixtures/counting-provider.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { rawEnact } from './fixtures/lifecycle-ledger.js'

async function fixture() {
  const seed = new Uint8Array(32).fill(94)
  const inception = await createInception({ seed, profile: 0 })
  const did = didFromInception(inception.event)
  const chain: Array<SignedEvent> = [inception]
  for (let i = 0; i < 2; i++) {
    const prior = chain.at(-1)
    if (prior == null) throw new Error('Missing prior')
    chain.push(
      await createRotate({
        seed,
        profile: 0,
        did,
        prior: prior.event,
        snapshot: { members: [], deny: [] },
      }),
    )
  }
  const event = chain.at(-1)?.event
  if (event == null) throw new Error('Missing head')
  return { seed, did, chain, head: { sequence: event.s, digest: digestOf(event) } }
}

test('public join operations verify each real hybrid event once with fresh providers', async () => {
  const f = await fixture()
  let counter = countingProvider()
  const signer = await createControllerIdentity({
    seed: f.seed,
    profile: 0,
    log: { chain: f.chain, events: [] },
  })
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  async function optionsFor(identity: typeof alice, issuedAt = now()) {
    const token = stringifyToken(
      await createCapability({
        signer,
        payload: {
          sub: f.did,
          aud: identity.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          iat: issuedAt,
          exp: issuedAt + 3600,
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
        },
      }),
    )
    return {
      controller: { id: f.did, head: f.head, capabilityDigest: capabilityDigest(token) },
      capabilityTokens: [token],
      resolveControllerChain: async () => structuredClone(f.chain),
    }
  }
  const aliceOptions = await optionsFor(alice)
  const bobOptions = await optionsFor(bob)
  const bundle = await createKeyPackageBundle({
    now: Date.now,
    identity: bob,
    ...bobOptions,
    crypto: counter.crypto,
    controllerLog: { chain: f.chain, events: [] },
  })
  function assertOnce() {
    expect([...counter.counts.values()]).toEqual(f.chain.map(() => 1))
    counter = countingProvider()
  }
  assertOnce()
  const { group } = await createGroup({
    identity: alice,
    now: Date.now,
    groupID: 'verification-work',
    ...aliceOptions,
    crypto: counter.crypto,
    controllerLog: { chain: f.chain, events: [] },
  })
  assertOnce()
  await createGroup({
    identity: alice,
    now: Date.now,
    groupID: 'verification-work-again',
    ...aliceOptions,
    crypto: counter.crypto,
    controllerLog: { chain: f.chain, events: [] },
  })
  assertOnce()
  const serialized = serializeGroupState(group)
  const restoreCounter = counter
  const restored = await restoreGroupState({
    serialized,
    crypto: counter.crypto,
    resolveControllerChain: aliceOptions.resolveControllerChain,
  })
  assertOnce()
  vi.spyOn(group, 'crypto', 'get').mockImplementation(() => counter.crypto)
  const { invite } = await createInvite({ identity: alice, group, recipientDID: bob.id })
  const committed = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  assertOnce()
  vi.spyOn(restored, 'crypto', 'get').mockReturnValue(counter.crypto)
  await restored.processMessage({
    message: committed.commitMessage,
    resolveCarriedTokens: async () => committed.carriedTokens,
  })
  expect(restored.memberCount).toBe(2)
  expect([...restoreCounter.counts.values()]).toEqual(f.chain.map(() => 1))
  assertOnce()
  const joined = await processWelcome({
    identity: bob,
    invite: committed.invite,
    welcome: committed.welcomeMessage,
    keyPackageBundle: bundle,
    options: { ...bobOptions, crypto: counter.crypto },
  })
  expect(joined.group.memberCount).toBe(2)
  assertOnce()
  const { groupInfo } = await exportGroupInfo({ group: committed.newGroup })
  counter = countingProvider()
  await joinGroupExternal({
    now: Date.now,
    identity: alice,
    credential: committed.newGroup.credential,
    groupInfo,
    resync: true,
    controller: aliceOptions.controller,
    options: { ...aliceOptions, crypto: counter.crypto },
    ledgerEntries: committed.newGroup.ledgerTokens,
  })
  assertOnce()
  const originalLength = f.chain.length
  const prior = f.chain.at(-1)
  if (prior == null) throw new Error('Missing head')
  f.chain.push(
    await createRotate({
      seed: f.seed,
      profile: 0,
      did: f.did,
      prior: prior.event,
      snapshot: { members: [], deny: [] },
    }),
  )
  expect(
    await publishControllerLog({
      identity: identityForGroup(group),
      group,
      log: { chain: f.chain, events: [] },
    }),
  ).not.toBeNull()
  assertOnce()
  const renewedOptions = await optionsFor(alice, now() + 1)
  await renewLeaf({
    identity: identityForGroup(group),
    group,
    now: () => Date.now() + 1000,
    binding: renewedOptions.controller,
    capabilityTokens: renewedOptions.capabilityTokens,
  })
  expect([...counter.counts.values()]).toEqual(f.chain.slice(0, originalLength).map(() => 1))
})

test('an already resolved head does not authenticate a changed recorded signature', async () => {
  const f = await fixture()
  const controllerHeadCache = createControllerHeadCache()
  const answer = structuredClone(f.chain)
  const registry = await registryForLog({ controller: f.did, log: { chain: answer, events: [] } })
  const params = { controllerID: f.did, head: f.head, controllerHeadCache, registry }
  const recorded = registry.controllers.get(f.did)?.recordedLog
  if (recorded == null) throw new Error('Missing recorded log')
  const resolved = await resolveControllerHead(params)
  resolved.length = 0
  expect(await resolveControllerHead(params)).toEqual(f.chain)
  const last = recorded.chain.at(-1)
  if (last == null) throw new Error('Missing head')
  last.sigs = [answer[0]?.sigs[0] ?? '']
  await expect(resolveControllerHead(params)).rejects.toThrow('controller-mismatch')
})

test('candidate denials are applied after the same operation has verified the log', async () => {
  const leaf = await buildBoundLeaf()
  const binding = parseMLSCredentialIdentity(leaf.identity).controller
  if (binding == null) throw new Error('Missing controller binding')
  const counter = countingProvider()
  const controllerHeadCache = createControllerHeadCache()
  const options = {
    crypto: counter.crypto,
    controllerHeadCache,
    resolveControllerChain: fixtureResolveControllerChain,
  }
  let registry = await registryForLog({
    controller: leaf.controllerID,
    log: { chain: fixtureChain(binding.head), events: [] },
    ...options,
  })
  const credential = { credentialType: 1 as const, identity: leaf.identity }
  const params = {
    credential,
    signaturePublicKey: leaf.deviceKey,
    deps: {
      ...options,
      directGrantsOnly: () => false,
      tokens: fixtureLookup,
      judging: () => ({ registry, stage: 'full' as const, mode: 'admit' as const }),
    },
  }
  await verifyLeafCredential(params)
  registry = {
    ...registry,
    devices: new Map([
      [leaf.deviceID, { controller: leaf.controllerID, status: 'revoked' as const }],
    ]),
  }
  await expect(verifyLeafCredential(params)).rejects.toThrow('denied-id')
  expect([...counter.counts.values()]).toEqual([1])
})

test('mutating a projection fold result or the source log cannot poison later checks', async () => {
  const f = await fixture()
  const options = { controllerHeadCache: createControllerHeadCache() }
  const registry = await registryForLog({
    controller: f.did,
    log: { chain: f.chain, events: [] },
    ...options,
  })
  const projection = registry.controllers.get(f.did)
  const params = { controller: f.did, projection, options }
  const first = await projectionFold(params)
  if (!first?.ok) throw new Error('Missing folded state')
  const expected = structuredClone(first)
  if (first.head.deny instanceof Set) first.head.deny.add('did:key:poison')
  if (first.head.members instanceof Map) first.head.members.clear()
  if (first.head.tombstones instanceof Map) first.head.tombstones.clear()
  const nested = first.states[0]?.deny
  if (nested instanceof Set) nested.add('did:key:nested-poison')
  first.head.keys.length = 0
  first.states.length = 0
  expect(await projectionFold(params)).toEqual(expected)
  const signed = projection?.recordedLog?.chain.at(-1)
  if (signed == null) throw new Error('Missing log')
  signed.sigs = []
  expect((await projectionFold(params))?.ok).toBe(false)
})

test('fold reuse separates signed logs, prefixes, controllers and providers', async () => {
  const f = await fixture()
  const counter = countingProvider()
  const options = { controllerHeadCache: createControllerHeadCache(), crypto: counter.crypto }
  const params = { did: f.did, log: { chain: f.chain, events: [] }, options }
  const expected = await foldControllerLog(params)
  const copy = await foldControllerLog(params)
  if (!copy.ok) throw new Error('Missing folded state')
  copy.head.keys.length = 0
  expect(await foldControllerLog(params)).toEqual(expected)
  expect([...counter.counts.values()]).toEqual([1, 1, 1])
  expect(await foldControllerLog({ ...params, options: { crypto: counter.crypto } })).toEqual(
    expected,
  )
  expect([...counter.counts.values()]).toEqual([1, 1, 1])
  const prefix = { chain: f.chain.slice(0, 2), events: [] }
  expect((await foldControllerLog({ ...params, log: prefix })).ok).toBe(true)
  expect([...counter.counts.values()]).toEqual([1, 1, 1])
  const alteredPrefix = structuredClone(prefix)
  const alteredHead = alteredPrefix.chain.at(-1)
  if (alteredHead == null) throw new Error('Missing prefix head')
  alteredHead.sigs = []
  expect((await foldControllerLog({ ...params, log: alteredPrefix })).ok).toBe(false)
  const different = structuredClone(params.log)
  const last = different.chain.at(-1)
  if (last == null) throw new Error('Missing head')
  last.sigs = []
  expect((await foldControllerLog({ ...params, log: different })).ok).toBe(false)
  expect((await foldControllerLog({ ...params, did: 'did:kokuin:wrong' })).ok).toBe(false)
  const second = countingProvider()
  expect(
    await foldControllerLog({ ...params, options: { ...options, crypto: second.crypto } }),
  ).toEqual(expected)
  expect([...second.counts.values()]).toEqual([1, 1, 1])
})

test('epoch folding and ingestion share verification for the exact signed log', async () => {
  const f = await buildEpoch({ members: 1 })
  const counter = countingProvider()
  const options = { crypto: counter.crypto, controllerHeadCache: createControllerHeadCache() }
  const input = { controller: f.did, recorded: undefined, proof: f.log, ...options }
  await ingestControllerLog(input)
  await pruneLog({ did: f.did, input: f.log, ...options, foldScope: options.controllerHeadCache })
  await ingestControllerLog(input)
  expect((await foldControllerLog({ did: f.did, log: f.log, options })).ok).toBe(true)
  expect(counter.counts.size).toBe(2)
  expect([...counter.counts.values()]).toEqual([1, 1])
})

test('mutating an external answer or returned chain leaves the operation snapshot intact', async () => {
  const f = await fixture()
  const answer = structuredClone(f.chain)
  const params = {
    controllerID: f.did,
    head: f.head,
    controllerHeadCache: createControllerHeadCache(),
    resolveControllerChain: async () => answer,
  }
  const first = await resolveControllerHead(params)
  first.length = 0
  const last = answer.at(-1)
  if (last == null) throw new Error('Missing answer head')
  last.sigs = []
  expect(await resolveControllerHead(params)).toEqual(f.chain)
})

test('encrypt reuses only unchanged recorded projections between operations', async () => {
  const f = await fixture()
  let counter = countingProvider()
  const signer = await createControllerIdentity({
    seed: f.seed,
    profile: 0,
    log: { chain: f.chain, events: [] },
  })
  const identity = await randomIdentity()
  const token = stringifyToken(
    await createCapability({
      signer,
      payload: {
        sub: f.did,
        aud: identity.id,
        act: 'authenticate',
        res: 'kumiai/mls-leaf',
        iat: now(),
        exp: now() + 3600,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
      },
    }),
  )
  const { group } = await createGroup({
    identity,
    now: Date.now,
    groupID: 'encrypt-work',
    controllerLog: { chain: f.chain, events: [] },
    controller: { id: f.did, head: f.head, capabilityDigest: capabilityDigest(token) },
    capabilityTokens: [token],
    resolveControllerChain: async () => structuredClone(f.chain),
  })
  const registry = structuredClone(group.registry)
  vi.spyOn(group, 'registry', 'get').mockReturnValue(registry)
  const projection = group.registry.controllers.get(f.did)
  if (projection == null) throw new Error('Missing projection')
  if (!(group.registry.controllers instanceof Map)) throw new Error('Missing mutable registry')
  group.registry.controllers.set(f.did, structuredClone(projection))
  vi.spyOn(group, 'crypto', 'get').mockImplementation(() => counter.crypto)
  await group.encrypt({ plaintext: new Uint8Array([1]) })
  expect([...counter.counts.values()]).toEqual(f.chain.map(() => 1))
  counter.counts.clear()
  await group.encrypt({ plaintext: new Uint8Array([2]) })
  expect(counter.counts.size).toBe(0)
  counter = countingProvider()
  await group.advanceSenderGeneration({ target: 3 })
  expect([...counter.counts.values()]).toEqual(f.chain.map(() => 1))
  counter = countingProvider()
  expect(
    await recoverySignerEligible({
      group,
      registry: group.registry,
      signer: identity.id,
      now: Date.now,
    }),
  ).toBe(true)
  expect([...counter.counts.values()]).toEqual(f.chain.map(() => 1))
  const recorded = group.registry.controllers.get(f.did)?.recordedLog
  if (recorded == null) throw new Error('Missing log')
  const prior = recorded.chain.at(-1)
  if (prior == null) throw new Error('Missing head')
  recorded.chain.push(
    await createRotate({
      seed: f.seed,
      profile: 0,
      did: f.did,
      prior: prior.event,
      snapshot: { members: [], deny: [] },
    }),
  )
  counter = countingProvider()
  await group.encrypt({ plaintext: new Uint8Array([3]) })
  expect(counter.counts.size).toBe(recorded.chain.length)
  expect([...counter.counts.values()].every((count) => count === 1)).toBe(true)
  counter = countingProvider()
  const signed = recorded.chain[1]
  if (signed == null) throw new Error('Missing rotation')
  signed.sigs = [...(f.chain[0]?.sigs ?? [])]
  await expect(group.encrypt({ plaintext: new Uint8Array([4]) })).rejects.toThrow()
  expect([...counter.counts.values()]).toEqual([1, 1])
})

test('concurrent scoped folds verify once and retry after a provider throws', async () => {
  const f = await fixture()
  const counter = countingProvider()
  const options = { crypto: counter.crypto, controllerHeadCache: createControllerHeadCache() }
  const params = { did: f.did, log: { chain: f.chain, events: [] }, options }
  const results = await Promise.all([foldControllerLog(params), foldControllerLog(params)])
  expect(results[0]).toEqual(results[1])
  expect([...counter.counts.values()]).toEqual([1, 1, 1])
  let throws = true
  const crypto: CryptoProvider = {
    ...counter.crypto,
    async verifyBatch(items) {
      if (throws) {
        throws = false
        throw new Error('provider unavailable')
      }
      return counter.crypto.verifyBatch(items)
    },
  }
  const retry = { ...params, options: { ...options, crypto } }
  await expect(foldControllerLog(retry)).rejects.toThrow('provider unavailable')
  expect((await foldControllerLog(retry)).ok).toBe(true)
})

test('recorded folds copy nested state and bind the complete log, controller and provider', async () => {
  const f = await buildEpoch({ members: 1 })
  const counter = countingProvider()
  const registry = await registryForLog({ controller: f.did, log: f.log })
  const projection = registry.controllers.get(f.did)
  if (projection?.recordedLog == null) throw new Error('Missing projection')
  const params = { controller: f.did, projection, options: { crypto: counter.crypto } }
  const first = await projectionFold(params)
  if (!first?.ok) throw new Error('Missing folded state')
  const expected = structuredClone(first)
  const member = [...first.head.members.values()][0]
  if (member == null) throw new Error('Missing member')
  member.effective = false
  if (first.head.members instanceof Map) first.head.members.clear()
  if (first.head.deny instanceof Set) first.head.deny.add('did:key:poison')
  if (first.head.tombstones instanceof Map) first.head.tombstones.set(member.add, member)
  expect(await projectionFold(params)).toEqual(expected)
  expect([...counter.counts.values()]).toEqual([1, 1])
  const other = countingProvider()
  expect(await projectionFold({ ...params, options: { crypto: other.crypto } })).toEqual(expected)
  expect([...other.counts.values()]).toEqual([1, 1])
  expect((await projectionFold({ ...params, controller: 'did:kokuin:wrong' }))?.ok).toBe(false)
  const restored = countingProvider()
  params.options.crypto = restored.crypto
  expect(await projectionFold(params)).toEqual(expected)
  expect([...restored.counts.values()]).toEqual([1, 1])
  const changed = countingProvider()
  params.options.crypto = changed.crypto
  const signed = projection.recordedLog.chain[0]
  if (signed == null) throw new Error('Missing inception')
  signed.recoveryKey = f.inception.event.k[0]
  expect(await projectionFold(params)).toEqual(expected)
  expect([...changed.counts.values()]).toEqual([1, 1])
})

test('standalone proof closure shares its fold with pruning', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const counter = countingProvider()
  expect(
    await closureOf({
      did: f.did,
      log: f.log,
      targets: [member.add],
      options: { crypto: counter.crypto },
    }),
  ).toEqual(f.log)
  expect([...counter.counts.values()]).toEqual([1, 1])
})

async function managementFixture() {
  const f = await fixture()
  const manager = await randomIdentity()
  const creator = await randomIdentity()
  const signer = await createControllerIdentity({
    seed: f.seed,
    profile: 0,
    log: { chain: f.chain, events: [] },
  })
  async function grant({
    act,
    res,
    audience = manager.id,
  }: {
    act: string
    res: string
    audience?: string
  }) {
    return stringifyToken(
      await createCapability({
        signer,
        payload: {
          sub: f.did,
          aud: audience,
          act,
          res,
          iat: now(),
          exp: now() + 3600,
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: manager.writeKey.publicKey }),
        },
      }),
    )
  }
  const leaf = await grant({ act: 'authenticate', res: 'kumiai/mls-leaf' })
  const capability = await grant({ act: 'manage', res: 'kumiai/devices' })
  const ledger = new Map<string, string>()
  const options = {
    resolveControllerChain: async () => structuredClone(f.chain),
    resolveLedgerEntries: async (ids: Array<string>) => ids.flatMap((id) => ledger.get(id) ?? []),
  }
  const managerOptions = {
    ...options,
    controller: { id: f.did, head: f.head, capabilityDigest: capabilityDigest(leaf) },
    capabilityTokens: [leaf],
  }
  const { group: receiver } = await createGroup({
    identity: creator,
    now: Date.now,
    groupID: 'management-work',
    ...options,
  })
  const bundle = await createKeyPackageBundle({
    identity: manager,
    now: Date.now,
    ...managerOptions,
  })
  const { invite } = await createInvite({
    group: receiver,
    identity: creator,
    recipientDID: manager.id,
    permission: 'admin',
  })
  const committed = await commitInvite({
    identity: identityForGroup(receiver),
    group: receiver,
    now: Date.now,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const { group } = await processWelcome({
    identity: manager,
    invite: committed.invite,
    welcome: committed.welcomeMessage,
    keyPackageBundle: bundle,
    options: managerOptions,
  })
  const counter = countingProvider()
  vi.spyOn(group, 'crypto', 'get').mockReturnValue(counter.crypto)
  return {
    ...f,
    counter,
    manager,
    creator,
    receiver: committed.newGroup,
    group,
    capability,
    grant,
    options,
    ledger,
  }
}

test.each(['commit', 'receive'] as const)(
  '%s management checks verify every event signature once',
  async (operation) => {
    const f = await managementFixture()
    const devices = [(await randomIdentity()).id, (await randomIdentity()).id]
    const tokens = await Promise.all(
      devices.map((device) =>
        signLedgerEntry({
          identity: f.manager,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: f.group.groupID,
            subject: device,
            value: { op: 'register', controller: f.did, capability: f.capability },
          },
        }),
      ),
    )
    const committed = await commitLedgerEntries({
      identity: identityForGroup(f.group),
      group: f.group,
      tokens,
    })
    expect([...f.counter.counts.values()]).toEqual(f.chain.map(() => 1))
    if (operation === 'receive') {
      const counter = countingProvider()
      const receiver = await restoreGroupState({
        serialized: serializeGroupState(f.receiver),
        crypto: counter.crypto,
        ...f.options,
      })
      for (const token of committed.newGroup.ledgerTokens)
        f.ledger.set(ledgerEntryDigest(token), token)
      expect(counter.counts.size).toBe(0)
      await receiver.processMessage({
        message: committed.commitMessage,
        resolveCarriedTokens: async () => committed.carriedTokens,
      })
      expect([...counter.counts.values()]).toEqual(f.chain.map(() => 1))
      for (const device of devices)
        expect(receiver.registry.devices.get(device)?.controller).toBe(f.did)
    } else {
      for (const device of devices)
        expect(committed.newGroup.registry.devices.get(device)?.controller).toBe(f.did)
    }
  },
)

test('standalone management checks share a fallback scope and preserve refusals', async () => {
  const f = await managementFixture()
  const params = {
    ...f.options,
    crypto: f.counter.crypto,
    capability: f.capability,
    controllerID: f.did,
    head: f.head,
    audience: f.manager.id,
    leafKey: f.manager.writeKey.publicKey,
  }
  expect(await verifyManagementCapability(params)).toBe(true)
  expect([...f.counter.counts.values()]).toEqual(f.chain.map(() => 1))
  const wrongAudience = await f.grant({
    act: 'manage',
    res: 'kumiai/devices',
    audience: f.creator.id,
  })
  expect(await verifyManagementCapability({ ...params, capability: wrongAudience })).toBe(false)
  await expect(
    registerDevice({
      group: f.group,
      identity: f.manager,
      device: (await randomIdentity()).id,
      controller: f.did,
      capability: wrongAudience,
    }),
  ).rejects.toThrow('proof verification failed')
  const device = (await randomIdentity()).id
  const refused = await signLedgerEntry({
    identity: f.manager,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: f.group.groupID,
      subject: device,
      value: { op: 'register', controller: f.did, capability: wrongAudience },
    },
  })
  f.ledger.set(ledgerEntryDigest(refused), refused)
  const message = await rawEnact(f.group, [refused])
  const epoch = f.receiver.epoch
  await expect(f.receiver.processMessage({ message })).rejects.toBeInstanceOf(CommitRejectedError)
  expect(f.receiver.epoch).toBe(epoch)
  expect(f.receiver.registry.devices.has(device)).toBe(false)
  await expect(
    verifyManagementCapability({ ...params, resolveControllerChain: async () => null }),
  ).rejects.toMatchObject({
    reason: 'CONTROLLER_HEAD_UNAVAILABLE',
  })
})

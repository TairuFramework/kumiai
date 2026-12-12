import { audienceConfirmation, capabilityDigest, createCapability, now } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  createRotate,
  didFromInception,
  digestOf,
  type SignedEvent,
} from '@kokuin/controller'
import { type CryptoProvider, nobleCrypto, type VerifyItem } from '@kokuin/crypto'
import { randomIdentity, stringifyToken } from '@kokuin/token'
import { expect, test } from 'vitest'

import { ingestControllerLog } from '../src/controller-ingest.js'
import { foldControllerLog } from '../src/controller-log.js'
import { parseMLSCredentialIdentity } from '../src/credential.js'
import { createControllerHeadCache, resolveControllerHead } from '../src/embedded-resolver.js'
import { verifyLeafCredential } from '../src/engine/authentication.js'
import { createKeyPackageBundle } from '../src/engine/key-package.js'
import { commitInvite, createGroup, createInvite, processWelcome } from '../src/group.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { projectionFold } from '../src/member-root.js'
import { registryForLog } from '../src/registry.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'

function countingProvider() {
  const counts = new Map<string, number>()
  function record(items: Array<VerifyItem>) {
    for (const item of items) {
      if (item.alg !== 'ML-DSA-65-Ed25519') continue
      const message = new TextDecoder().decode(item.message)
      if (!message.startsWith('{')) continue
      const event = JSON.parse(message) as { t?: string }
      if (!['icp', 'rot', 'add', 'rmv', 'rev', 'ren'].includes(event.t ?? '')) continue
      const key = digestOf({ message, signature: [...item.signature], key: [...item.publicKey] })
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  const crypto: CryptoProvider = {
    ...nobleCrypto,
    async verify(item) {
      record([item])
      return nobleCrypto.verify(item)
    },
    async verifyBatch(items) {
      record(items)
      return nobleCrypto.verifyBatch(items)
    },
  }
  return { crypto, counts }
}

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

test('public join operations verify each real hybrid event once and a second operation verifies again', async () => {
  const f = await fixture()
  const counter = countingProvider()
  const signer = await createControllerIdentity({
    seed: f.seed,
    profile: 0,
    log: { chain: f.chain, events: [] },
  })
  const alice = randomIdentity()
  const bob = randomIdentity()
  async function optionsFor(identity: typeof alice) {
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
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.publicKey }),
        },
      }),
    )
    return {
      crypto: counter.crypto,
      controller: { id: f.did, head: f.head, capabilityDigest: capabilityDigest(token) },
      capabilityTokens: [token],
      resolveControllerChain: async () => structuredClone(f.chain),
    }
  }
  const aliceOptions = await optionsFor(alice)
  const bobOptions = await optionsFor(bob)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: bob, ...bobOptions })
  counter.counts.clear()
  function assertOnce() {
    expect(counter.counts.size).toBe(f.chain.length)
    expect([...counter.counts.values()]).toEqual(f.chain.map(() => 1))
    counter.counts.clear()
  }
  const { group } = await createGroup({
    identity: alice,
    now: Date.now,
    groupID: 'verification-work',
    ...aliceOptions,
    controllerLog: { chain: f.chain, events: [] },
  })
  assertOnce()
  await createGroup({
    identity: alice,
    now: Date.now,
    groupID: 'verification-work-again',
    ...aliceOptions,
    controllerLog: { chain: f.chain, events: [] },
  })
  assertOnce()
  const serialized = serializeGroupState(group)
  const restored = await restoreGroupState({
    serialized,
    crypto: counter.crypto,
    resolveControllerChain: aliceOptions.resolveControllerChain,
  })
  assertOnce()
  const { invite } = await createInvite({ identity: alice, group, recipientDID: bob.id })
  const committed = await commitInvite({
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  assertOnce()
  await restored.processMessage({
    message: committed.commitMessage,
    resolveCarriedTokens: async () => committed.carriedTokens,
  })
  expect(restored.memberCount).toBe(2)
  assertOnce()
  const joined = await processWelcome({
    identity: bob,
    invite: committed.invite,
    welcome: committed.welcomeMessage,
    keyPackageBundle: bundle,
    options: bobOptions,
  })
  expect(joined.group.memberCount).toBe(2)
  assertOnce()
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
  const prefix = { chain: f.chain.slice(0, 2), events: [] }
  expect((await foldControllerLog({ ...params, log: prefix })).ok).toBe(true)
  expect([...counter.counts.values()]).toEqual([2, 2, 1])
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

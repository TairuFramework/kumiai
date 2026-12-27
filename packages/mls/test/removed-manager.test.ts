import {
  createAdd,
  createRemove,
  createReset,
  createRotate,
  digestOf,
  epochHeads,
  snapshotOf,
} from '@kokuin/controller'
import { encodePublicKey } from '@kokuin/token'
import { expect, test } from 'vitest'

import { foldControllerLog } from '../src/controller-log.js'
import {
  assertRetainsKnownEffects,
  DEVICE_ENTRY_TYPE,
  mayReadmitResetDevice,
  registryApply,
  registryForLog,
} from '../src/registry.js'
import { isRemovedManager } from '../src/removed-manager.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'

test('a new effective add lifts a recorded removal and its removal blocks again', async () => {
  const f = await buildEpoch({ members: 2 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const log = structuredClone(f.log)
  const removed = await createRemove({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log }),
    signer: f.root,
    add: member.add,
  })
  log.events.push(removed)
  const registry = await registryForLog({ controller: f.did, log })
  for (const did of [member.identity.id, member.identity.longForm])
    expect(await isRemovedManager({ registry, controller: f.did, did })).toBe(true)
  const independent = f.members[1]
  if (independent == null) throw new Error('Missing independent member')
  expect(await isRemovedManager({ registry, controller: f.did, did: independent.did })).toBe(false)
  const folded = await foldControllerLog({ did: f.did, log })
  if (!folded.ok) throw new Error(folded.reason)
  const add = await createAdd({
    ...f.root.root,
    did: f.did,
    head: folded.head,
    parents: await epochHeads({ did: f.did, log }),
    member: {
      did: member.did,
      key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2000,
    },
  })
  log.events.push(add)
  expect(await isRemovedManager({ registry, controller: f.did, did: member.did })).toBe(true)
  const renewed = await registryForLog({ controller: f.did, log })
  expect(await isRemovedManager({ registry: renewed, controller: f.did, did: member.did })).toBe(
    false,
  )
  log.events.push(removed)
  expect(
    await isRemovedManager({
      registry: await registryForLog({ controller: f.did, log }),
      controller: f.did,
      did: member.did,
    }),
  ).toBe(false)
  const next = await foldControllerLog({ did: f.did, log })
  if (!next.ok) throw new Error(next.reason)
  log.events.push(
    await createRemove({
      did: f.did,
      head: next.head,
      parents: await epochHeads({ did: f.did, log }),
      signer: f.root,
      add: digestOf(add.event),
    }),
  )
  expect(
    await isRemovedManager({
      registry: await registryForLog({ controller: f.did, log }),
      controller: f.did,
      did: member.did,
    }),
  ).toBe(true)
})

test('a reset cannot discard a known removal', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const removed = await createRemove({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: f.root,
    add: member.add,
  })
  const log = { chain: f.log.chain, events: [...f.log.events, removed] }
  const known = await registryForLog({ controller: f.did, log })
  const reset = await createReset({
    seed: f.seed,
    profile: 0,
    gen: 1,
  })
  const candidate = await registryForLog({
    controller: f.did,
    log: { chain: [f.inception, reset], events: [] },
  })
  await expect(assertRetainsKnownEffects({ controller: f.did, known, candidate })).rejects.toThrow(
    'Recovery drops known lifecycle knowledge: removal',
  )
})

test('a restored tombstoned add does not restore authority', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const removal = await createRemove({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: f.root,
    add: member.add,
  })
  const known = await registryForLog({
    controller: f.did,
    log: { ...f.log, events: [...f.log.events, removal] },
  })
  const held = known.controllers.get(f.did)
  if (held == null) throw new Error('Missing projection')
  const rotation = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: snapshotOf({ state: f.head }),
  })
  const log = { chain: [f.inception, rotation], events: [] }
  const folded = await foldControllerLog({ did: f.did, log })
  if (!folded.ok) throw new Error(folded.reason)
  expect(folded.head.members.get(member.add)?.effective).toBe(true)
  const restored = { ...known, controllers: new Map([[f.did, { ...held, recordedLog: log }]]) }
  expect(await isRemovedManager({ registry: restored, controller: f.did, did: member.did })).toBe(
    true,
  )
  const reset = await createReset({ seed: f.seed, profile: 0, gen: 1 })
  const resetRegistry = await registryForLog({
    controller: f.did,
    log: { chain: [f.inception, reset], events: [] },
  })
  expect(
    await isRemovedManager({ registry: resetRegistry, controller: f.did, did: member.did }),
  ).toBe(false)
  const resetProjection = resetRegistry.controllers.get(f.did)
  if (resetProjection == null) throw new Error('Missing reset')
  const retained = {
    ...known,
    controllers: new Map([[f.did, { ...resetProjection, removedMembers: held.removedMembers }]]),
  }
  expect(await isRemovedManager({ registry: retained, controller: f.did, did: member.did })).toBe(
    true,
  )
})

test('a distinct concurrent effective add qualifies without a causal-after condition', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const params = { did: f.did, head: f.head, parents: [f.head.epoch] }
  const add = await createAdd({
    ...params,
    seed: f.seed,
    profile: 0,
    member: {
      did: member.did,
      key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2000,
    },
  })
  const removal = await createRemove({
    ...params,
    parents: [member.add],
    signer: f.root,
    add: member.add,
  })
  const known = await registryForLog({
    controller: f.did,
    log: { ...f.log, events: [...f.log.events, removal] },
  })
  const log = { ...f.log, events: [...f.log.events, add, removal] }
  const registry = await registryForLog({ controller: f.did, log })
  expect(await isRemovedManager({ registry, controller: f.did, did: member.did })).toBe(false)
  const projection = registry.controllers.get(f.did)
  if (projection == null) throw new Error('Missing projection')
  const withoutRemoval = {
    ...registry,
    controllers: new Map([[f.did, { ...projection, removedMembers: new Map() }]]),
  }
  await expect(
    assertRetainsKnownEffects({ controller: f.did, known, candidate: withoutRemoval }),
  ).resolves.toBeUndefined()
})

test('an ineffective add cannot lift a recorded removal', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const params = { did: f.did, head: f.head, parents: [member.add] }
  const removal = await createRemove({ ...params, signer: f.root, add: member.add })
  const ineffective = await createAdd({
    ...params,
    seed: f.seed,
    profile: 0,
    member: {
      did: member.did,
      key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2000,
    },
  })
  const log = { ...f.log, events: [...f.log.events, removal, ineffective] }
  const folded = await foldControllerLog({ did: f.did, log })
  if (!folded.ok) throw new Error(folded.reason)
  expect(folded.applied).not.toContain(digestOf(ineffective.event))
  const registry = await registryForLog({ controller: f.did, log })
  expect(await isRemovedManager({ registry, controller: f.did, did: member.did })).toBe(true)
})

test('reset readmission never clears an existing management block', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const removed = await createRemove({
    did: f.did,
    head: f.head,
    parents: [member.add],
    signer: f.root,
    add: member.add,
  })
  const known = await registryForLog({
    controller: f.did,
    log: { ...f.log, events: [...f.log.events, removed] },
  })
  const reset = await createReset({ seed: f.seed, profile: 0, gen: 1 })
  const chain = [f.inception, reset]
  const after = await registryForLog({ controller: f.did, log: { chain, events: [] } })
  const projection = after.controllers.get(f.did)
  const held = known.controllers.get(f.did)
  if (projection == null || held == null) throw new Error('Missing projection')
  const registry = {
    leaves: new Map(),
    controllers: new Map([[f.did, { ...projection, removedMembers: held.removedMembers }]]),
    devices: new Map([
      [
        member.identity.id,
        {
          controller: f.did,
          status: 'revoked' as const,
          reason: 'reset' as const,
          proofRef: { snapshot: 1 },
        },
      ],
    ]),
  }
  expect(
    await mayReadmitResetDevice({
      registry,
      parsed: { v: 1, id: member.identity.id, controller: { id: f.did, head: fixtureHead(chain) } },
      options: { resolveControllerChain: fixtureResolveControllerChain },
    }),
  ).toBe(false)
})

test.each([false, true])(
  'a reset candidate needs a distinct effective add to omit a known removal: %s',
  async (distinct) => {
    const f = await buildEpoch({ members: 1 })
    const member = f.members[0]
    if (member == null) throw new Error('Missing member')
    const removal = await createRemove({
      did: f.did,
      head: f.head,
      parents: [member.add],
      signer: f.root,
      add: member.add,
    })
    const removedLog = { ...f.log, events: [...f.log.events, removal] }
    const known = await registryForLog({ controller: f.did, log: removedLog })
    const after = await foldControllerLog({ did: f.did, log: removedLog })
    if (!after.ok) throw new Error(after.reason)
    const add = await createAdd({
      seed: f.seed,
      profile: 0,
      did: f.did,
      head: after.head,
      parents: [digestOf(removal.event)],
      member: {
        did: member.did,
        key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
        lease: 2000,
      },
    })
    const next = await foldControllerLog({
      did: f.did,
      log: { ...removedLog, events: [...removedLog.events, add] },
    })
    if (!next.ok) throw new Error(next.reason)
    const reset = await createReset({
      seed: f.seed,
      profile: 0,
      gen: 1,
      snapshot: snapshotOf({ state: distinct ? next.head : f.head }),
    })
    const candidate = await registryForLog({
      controller: f.did,
      log: { chain: [f.inception, reset], events: [] },
    })
    expect(candidate.controllers.get(f.did)?.removedMembers.has(member.add)).toBe(false)
    const result = assertRetainsKnownEffects({ controller: f.did, known, candidate })
    if (distinct) await expect(result).resolves.toBeUndefined()
    else await expect(result).rejects.toMatchObject({ reason: 'removal' })
  },
)

test('a reset without the newer add blocks again until its log carries a new generation add', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const removal = await createRemove({
    did: f.did,
    head: f.head,
    parents: [member.add],
    signer: f.root,
    add: member.add,
  })
  const removedLog = { ...f.log, events: [...f.log.events, removal] }
  const folded = await foldControllerLog({ did: f.did, log: removedLog })
  if (!folded.ok) throw new Error(folded.reason)
  const add = await createAdd({
    ...f.root.root,
    did: f.did,
    head: folded.head,
    parents: [digestOf(removal.event)],
    member: {
      did: member.did,
      key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2000,
    },
  })
  const known = await registryForLog({
    controller: f.did,
    log: { ...removedLog, events: [...removedLog.events, add] },
  })
  expect(await isRemovedManager({ registry: known, controller: f.did, did: member.did })).toBe(
    false,
  )
  const reset = await createReset({ seed: f.seed, profile: 0, gen: 1 })
  const log = { chain: [f.inception, reset], events: [] }
  const next = await foldControllerLog({ did: f.did, log })
  if (!next.ok) throw new Error(next.reason)
  const newAdd = await createAdd({
    ...f.root.root,
    did: f.did,
    head: next.head,
    parents: [next.head.epoch],
    member: {
      did: member.did,
      key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2000,
    },
  })
  for (const events of [[], [newAdd]]) {
    const registry = await registryApply({
      tokens: fixtureLookup(),
      state: known,
      controllerID: f.did,
      verified: {
        issuer: f.did,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: 'reset-readd',
          subject: f.did,
          value: { op: 'reset', proof: { ...log, events }, effects: [], revoked: [], removed: [] },
        },
      },
    })
    expect(await isRemovedManager({ registry, controller: f.did, did: member.did })).toBe(
      events.length === 0,
    )
    expect(registry.controllers.get(f.did)?.removedMembers.has(member.add)).toBe(true)
  }
})

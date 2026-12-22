import {
  type ControllerLog,
  createRemove,
  createReset,
  createRotate,
  epochHeads,
  foldLog,
  snapshotOf,
} from '@kokuin/controller'
import { expect, test } from 'vitest'

import {
  claimsFor,
  DEVICE_ENTRY_TYPE,
  type DeviceValue,
  foldControl,
  registryForLog,
} from '../src/index.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'

async function retiredRemoval() {
  const fixture = await buildEpoch({ members: 1 })
  const member = fixture.members[0]
  if (member == null) throw new Error('Missing member')
  const removal = await createRemove({
    did: fixture.did,
    head: fixture.head,
    parents: await epochHeads({ did: fixture.did, log: fixture.log }),
    signer: fixture.root,
    add: member.add,
  })
  const folded = await foldLog({
    did: fixture.did,
    input: { chain: fixture.log.chain, events: [...fixture.log.events, removal] },
  })
  if (!folded.ok) throw new Error(folded.reason)
  const membership = await createRotate({
    seed: fixture.seed,
    profile: 0,
    did: fixture.did,
    prior: fixture.inception.event,
    state: fixture.head,
    snapshot: snapshotOf({ state: fixture.head }),
  })
  const carried = await foldLog({
    did: fixture.did,
    input: { chain: [fixture.inception, membership], events: [] },
  })
  if (!carried.ok) throw new Error(carried.reason)
  const settlement = await createRotate({
    seed: fixture.seed,
    profile: 0,
    did: fixture.did,
    prior: membership.event,
    state: carried.head,
    snapshot: snapshotOf({ state: folded.head }),
  })
  const reset = await createReset({ seed: fixture.seed, profile: 0, gen: 1 })
  const log: ControllerLog = {
    chain: [fixture.inception, membership, settlement, reset],
    events: [],
  }
  return { ...fixture, log }
}

test.each([0, 1])(
  'initial claims ignore retired member removals at generation floor %s',
  async (genFloor) => {
    const fixture = await retiredRemoval()
    await expect(
      claimsFor({
        controller: fixture.did,
        recorded: undefined,
        merged: fixture.log,
        genFloor,
      }),
    ).resolves.toEqual([])
    const registry = await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: fixture.did,
      log: fixture.log,
    })
    expect(registry.controllers.get(fixture.did)?.removedMembers.size).toBe(0)
  },
)

test('a second retained reset attributes its revocations to the latest reset', async () => {
  const fixture = await buildEpoch({ members: 0 })
  const first = await createReset({ seed: fixture.seed, profile: 0, gen: 1 })
  const second = await createReset({ seed: fixture.seed, profile: 0, gen: 2 })
  const subject = 'did:key:reset-target'
  const values: Array<DeviceValue> = [
    { op: 'seed', proof: { chain: [fixture.inception], events: [] } },
    {
      op: 'reset',
      proof: { chain: [fixture.inception, first], events: [] },
      effects: [],
      revoked: [],
      removed: [],
    },
    {
      op: 'reset',
      proof: { chain: [fixture.inception, first, second], events: [] },
      effects: [],
      revoked: [{ did: subject }],
      removed: [],
    },
  ]
  const drops: Array<string> = []
  const result = await foldControl({
    tokens: { held: new Map(), carried: new Map() },
    anchor: { creatorDID: fixture.did, controller: fixture.did, version: 1 },
    groupID: 'retained-resets',
    entries: values.map((value, index) => ({
      entryID: `entry-${index}`,
      verified: {
        issuer: fixture.did,
        entry: { type: DEVICE_ENTRY_TYPE, groupID: 'retained-resets', subject: fixture.did, value },
      },
    })),
    onDrop: ({ reason }) => drops.push(reason),
  })
  expect(drops).toEqual([])
  expect(result.registry.controllers.get(fixture.did)?.genFloor).toBe(2)
  expect(result.registry.devices.get(subject)).toMatchObject({ proofRef: { snapshot: 1 } })
})

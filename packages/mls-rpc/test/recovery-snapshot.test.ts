import {
  commitLedgerEntries,
  createGroup,
  type GroupHandle,
  HUB_ENTRY_TYPE,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { expect, test } from 'vitest'

import { recoverySnapshotOf } from '../src/index.js'
import { agent } from './fixtures/controller.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'

function clear(map: ReadonlyMap<string, unknown>): void {
  if (!(map instanceof Map)) throw new Error('Expected a map')
  map.clear()
}

function partsOf(group: GroupHandle, did: string) {
  const controller = group.registry.controllers.values().next().value
  const leafKey = group.bindingOfDID(did)?.leafKey
  if (controller?.recordedLog == null || leafKey == null) throw new Error('Missing controller data')
  return { controller, recordedLog: controller.recordedLog, leafKey }
}

test('a snapshot does not change with the group and cannot change it', async () => {
  const { member, source, creator, identity } = await createDelegatedGroup()
  const snapshot = recoverySnapshotOf(source)
  const kept = structuredClone(snapshot)
  const live = partsOf(source, identity.id)
  expect(snapshot).toMatchObject({
    groupID: source.groupID,
    epoch: Number(source.epoch),
    members: source.listMembers(),
    registry: source.registry,
  })
  expect(snapshot.registry).toEqual(source.registry)
  expect([...snapshot.bindings.keys()].sort()).toEqual([creator.id, identity.id].sort())
  expect(snapshot.registry).toEqual(recoverySnapshotOf(member).registry)

  const token = await signLedgerEntry({
    identity: creator,
    entry: { type: 'app.value', groupID: source.groupID, subject: creator.id, value: 'changed' },
  })
  const { newGroup } = await commitLedgerEntries({
    group: source,
    identity: creator,
    tokens: [token],
  })
  expect(newGroup.epoch).toBeGreaterThan(source.epoch)
  expect(snapshot).toEqual(kept)

  const before = structuredClone(serializeGroupState(source))
  const registry = structuredClone(source.registry)
  const controller = snapshot.registry.controllers.values().next().value
  const signed = controller?.recordedLog?.chain[0]
  const leafKey = snapshot.bindings.get(identity.id)?.leafKey
  const entry = snapshot.ledger[0]?.verified.entry
  if (controller == null || signed == null || leafKey == null || entry == null)
    throw new Error('Missing copies')
  const tokens = structuredClone(source.capabilityTokens)
  expect(tokens.size).toBeGreaterThan(0)
  expect(controller).not.toBe(live.controller)
  expect(leafKey).not.toBe(live.leafKey)
  signed.event.s = 9
  controller.recordedLog?.chain.splice(0)
  clear(controller.attestations)
  leafKey.fill(0)
  entry.subject = 'changed'
  clear(snapshot.capabilityTokens)
  snapshot.members.splice(0)
  clear(snapshot.registry.controllers)
  clear(snapshot.registry.devices)
  expect(source.registry).toEqual(registry)
  expect(serializeGroupState(source)).toEqual(before)
  expect(source.ledger.map(({ verified }) => verified.entry.subject)).toEqual(
    kept.ledger.map(({ verified }) => verified.entry.subject),
  )
  expect(source.capabilityTokens).toEqual(tokens)
  expect(source.listMembers()).toHaveLength(2)
  expect(partsOf(source, identity.id).leafKey).toEqual(identity.writeKey.publicKey)
})

test('the hub value of a snapshot is a copy', async () => {
  const identity = await agent(41)
  const { group } = await createGroup({ now: Date.now, identity, groupID: 'snapshot-hub' })
  const value = {
    hubURL: 'https://hub.example',
    hubStoreID: 'snapshot-store',
    serverDID: identity.id,
  }
  const token = await signLedgerEntry({
    identity,
    entry: { type: HUB_ENTRY_TYPE, groupID: group.groupID, subject: group.groupID, value },
  })
  const { newGroup } = await commitLedgerEntries({ group, identity, tokens: [token] })
  const { hub } = recoverySnapshotOf(newGroup)
  expect(hub).toEqual(value)
  if (hub == null) throw new Error('Missing hub value')
  hub.hubURL = 'https://changed.example'
  expect(newGroup.hub).toEqual(value)
})

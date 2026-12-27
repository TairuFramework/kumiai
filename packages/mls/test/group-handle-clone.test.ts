import { afterEach, expect, test, vi } from 'vitest'

import { cloneEngineContext } from '../src/engine/group-context.js'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
} from '../src/group.js'
import { createGroupHandle, engineContextFor, engineStateFor } from '../src/group-handle.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { randomIdentity } from './fixtures/device.js'
import { pipelineGroup } from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.restoreAllMocks())

function snapshot(group: GroupHandle) {
  return structuredClone({
    state: engineStateFor(group),
    anchor: group.anchor,
    ledger: group.ledger,
    registry: group.registry,
    roster: group.roster,
    removed: group.removedDIDs,
    tokens: group.capabilityTokens,
    history: group.capabilityTokenHistory,
    hub: group.hub,
    transition: group.lastTransition,
    admission: group.sendAdmission(),
  })
}

async function fixture() {
  const identity = await randomIdentity()
  const bob = await randomIdentity()
  const bodies = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = bodies.get(id)
      if (token == null) throw new Error('Missing fixture entry')
      return token
    })
  const { group } = await createGroup({
    identity,
    now: Date.now,
    groupID: 'clone-isolation',
    anchorApp: { nested: ['original'] },
    resolveControllerChain: fixtureResolveControllerChain,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: bob.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle({
    identity: bob,
    now: Date.now,
    resolveControllerChain: fixtureResolveControllerChain,
  })
  const added = await commitInvite({
    identity,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: receiver } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })
  const token = await signLedgerEntry({
    identity,
    entry: {
      type: 'app.note',
      groupID: group.groupID,
      subject: identity.id,
      value: { nested: ['signed'] },
    },
  })
  const role = await signLedgerEntry({
    identity,
    entry: { type: 'kumiai.role', groupID: group.groupID, subject: bob.id, value: 'admin' },
  })
  for (const body of [role, token]) bodies.set(ledgerEntryDigest(body), body)
  const commit = await commitLedgerEntries({
    identity,
    group: added.newGroup,
    tokens: [role, token],
  })
  return { receiver, commit, token }
}

test('clones share finished entries and anchor without copying history', async () => {
  const { receiver, commit } = await fixture()
  await receiver.processMessage({ message: commit.commitMessage })
  const copy = vi.spyOn(globalThis, 'structuredClone')
  const clone = receiver.clone()
  expect(clone.ledger[0]).toBe(receiver.ledger[0])
  expect(clone.anchor).toBe(receiver.anchor)
  expect(clone.capabilityTokenHistory).toEqual(receiver.capabilityTokenHistory)
  expect(copy.mock.calls.some(([value]) => value === receiver.ledger)).toBe(false)
  expect(Object.isFrozen(clone.ledger)).toBe(true)
  expect(Object.isFrozen(clone.ledger[0]?.verified.entry)).toBe(true)
})

test.each(['source', 'clone'] as const)(
  'an applied commit on the %s leaves its peer unchanged',
  async (side) => {
    const { receiver, commit } = await fixture()
    const clone = receiver.clone()
    const changed = side === 'source' ? receiver : clone
    const held = side === 'source' ? clone : receiver
    const before = snapshot(held)
    const earlier = changed.ledger
    const earlierValue = structuredClone(earlier)
    await changed.processMessage({ message: commit.commitMessage })
    expect(changed.epoch).toBe(held.epoch + 1n)
    expect(snapshot(held)).toEqual(before)
    expect(earlier).toEqual(earlierValue)
    expect(changed.capabilityTokenHistory.has(held.epoch)).toBe(true)
  },
)

test.each(['source', 'clone'] as const)(
  'failed commits and bootstrap on the %s preserve both handles',
  async (side) => {
    const { receiver, commit } = await fixture()
    const clone = receiver.clone()
    const changed = side === 'source' ? receiver : clone
    const held = side === 'source' ? clone : receiver
    const before = snapshot(held)
    const previous = snapshot(changed)
    const persist = () => {
      throw new Error('disk failed')
    }
    await expect(
      changed.processMessage({ message: commit.commitMessage, persist }),
    ).rejects.toThrow('disk failed')
    expect(snapshot(changed)).toEqual(previous)
    expect(snapshot(held)).toEqual(before)
    await expect(
      changed.processMessage({ message: commit.commitMessage, commitPolicy: () => 'reject' }),
    ).rejects.toThrow()
    expect(snapshot(changed)).toEqual(previous)
    await changed.processMessage({ message: commit.commitMessage })
    const advanced = snapshot(changed)
    await expect(
      changed.bootstrapLedger({ tokens: changed.ledgerTokens, persist }),
    ).rejects.toThrow('disk failed')
    expect(snapshot(changed)).toEqual(advanced)
    await changed.bootstrapLedger({ tokens: changed.ledgerTokens })
    expect(snapshot(held)).toEqual(before)
    expect(snapshot(changed)).toEqual(advanced)
  },
)

test('clone resolver and notification overrides stay with the clone', async () => {
  const { receiver, commit } = await fixture()
  const onLedgerEntries = vi.fn()
  const resolveLedgerEntries = vi.fn(receiver.resolveLedgerEntries)
  const resolveControllerChain = vi.fn(fixtureResolveControllerChain)
  const resolveCarriedTokens = vi.fn(async () => [])
  const clone = receiver.clone({
    onLedgerEntries,
    resolveLedgerEntries,
    resolveControllerChain,
    resolveCarriedTokens,
  })
  expect(clone.resolveCarriedTokens).toBe(resolveCarriedTokens)
  expect(receiver.resolveCarriedTokens).not.toBe(resolveCarriedTokens)
  expect(receiver.onLedgerEntries).toBeUndefined()
  expect(receiver.resolveLedgerEntries).not.toBe(resolveLedgerEntries)
  expect(receiver.resolveControllerChain).toBe(fixtureResolveControllerChain)
  expect(clone.resolveControllerChain).toBe(resolveControllerChain)
  await clone.processMessage({ message: commit.commitMessage })
  expect(resolveLedgerEntries).toHaveBeenCalled()
  expect(onLedgerEntries).toHaveBeenCalledOnce()
  await receiver.processMessage({ message: commit.commitMessage })
  expect(onLedgerEntries).toHaveBeenCalledOnce()
})

test('returned records are frozen and maps changed on a clone leave the source unchanged', async () => {
  const { receiver, commit } = await fixture()
  await receiver.processMessage({ message: commit.commitMessage })
  const before = snapshot(receiver)
  const entry = receiver.ledger.at(-1)
  if (entry == null) throw new Error('Missing entry')
  expect(() => {
    ;(entry.verified.entry.value as { nested: Array<string> }).nested.push('forged')
  }).toThrow()
  expect(() => {
    ;(receiver.ledger as Array<unknown>).pop()
  }).toThrow()
  expect(() => {
    receiver.anchor.creatorDID = 'forged'
  }).toThrow()
  expect(() => {
    ;(receiver.anchor.app as { nested: Array<string> }).nested.push('forged')
  }).toThrow()
  const clone = receiver.clone()
  ;(clone.registry.devices as Map<string, unknown>).set('forged', {
    controller: 'forged',
    status: 'active',
  })
  ;(clone.registry.leaves as Map<string, unknown>).set('forged', {
    did: 'forged',
    closed: false,
  })
  ;(clone.roster.roles as Map<string, unknown>).clear()
  ;(clone.removedDIDs as Set<string>).add('forged')
  ;(clone.tokenLookup().held as Map<string, string>).set('forged', 'token')
  for (const tokens of clone.capabilityTokenHistory.values())
    (tokens as Map<string, string>).set('forged', 'token')
  expect(snapshot(receiver)).toEqual(before)
})

test('controller events are frozen and shared, while each clone has its own projection maps', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const epoch = await buildEpoch({ members: 1 })
  const { group } = await pipelineGroup({ controllerLog: epoch.log })
  const clone = group.clone()
  const projection = group.registry.controllers.get(epoch.did)
  const other = clone.registry.controllers.get(epoch.did)
  if (projection == null || other == null || projection.recordedLog == null)
    throw new Error('Missing projection')
  expect(other.recordedLog).toBe(projection.recordedLog)
  expect(Object.isFrozen(projection.recordedLog.events[0]?.event)).toBe(true)
  const before = snapshot(group)
  ;(other.attestations as Map<string, number>).set('forged', 99)
  ;(other.removedMembers as Map<string, unknown>).set('forged', { did: 'forged' })
  ;(other.survivorGrants as Map<string, string>).set('forged', 'token')
  ;(clone.registry.controllers as Map<string, unknown>).clear()
  expect(() => {
    other.genFloor = 99
  }).toThrow()
  expect(() => {
    projection.recordedLog?.events.pop()
  }).toThrow()
  epoch.log.events.length = 0
  expect(snapshot(group)).toEqual(before)
  await clone.bootstrapLedger({ tokens: group.ledgerTokens })
  expect(clone.registry.controllers.get(epoch.did)?.recordedLog?.events[0]).toEqual(
    projection.recordedLog.events[0],
  )
})

test('construction copies caller ledger and token maps without freezing the input', async () => {
  const { receiver, commit } = await fixture()
  await receiver.processMessage({ message: commit.commitMessage })
  const ledger = [...structuredClone(receiver.ledger)]
  const capabilityTokens = new Map(receiver.capabilityTokens)
  const historyTokens = new Map(capabilityTokens)
  const capabilityTokenHistory = new Map([[0n, historyTokens]])
  const group = await createGroupHandle({
    state: structuredClone(engineStateFor(receiver)),
    credential: receiver.credential,
    context: cloneEngineContext({ source: engineContextFor(receiver), anchor: receiver.anchor }),
    recoveryReceipts: [],
    ledger,
    capabilityTokens,
    capabilityTokenHistory,
    resolveControllerChain: fixtureResolveControllerChain,
  })
  const before = snapshot(group)
  const first = ledger[0]
  if (first == null) throw new Error('Missing input entry')
  first.verified.entry.subject = 'changed'
  ledger.length = 0
  capabilityTokens.set('caller', 'changed')
  historyTokens.set('caller', 'changed')
  capabilityTokenHistory.clear()
  expect(snapshot(group)).toEqual(before)
})

test('learning an entry on a clone does not populate the source entry cache', async () => {
  const { receiver, commit, token } = await fixture()
  const resolveLedgerEntries = vi.fn(receiver.resolveLedgerEntries)
  const source = receiver.clone({ resolveLedgerEntries })
  const clone = source.clone()
  await clone.applyLedgerEntries([token])
  resolveLedgerEntries.mockClear()
  await source.processMessage({ message: commit.commitMessage })
  expect(resolveLedgerEntries).toHaveBeenCalledOnce()
  expect(resolveLedgerEntries).toHaveBeenCalledWith(
    expect.arrayContaining([ledgerEntryDigest(token)]),
  )
})

test.each(['source', 'clone'] as const)(
  'bootstrap on the %s rebuilds only its ledger and projections',
  async (side) => {
    const { commit } = await fixture()
    const advanced = commit.newGroup
    const source = await createGroupHandle({
      state: structuredClone(engineStateFor(advanced)),
      context: cloneEngineContext({ source: engineContextFor(advanced), anchor: advanced.anchor }),
      credential: advanced.credential,
      recoveryReceipts: [],
      capabilityTokens: advanced.capabilityTokens,
      resolveControllerChain: fixtureResolveControllerChain,
    })
    const clone = source.clone()
    const changed = side === 'source' ? source : clone
    const held = side === 'source' ? clone : source
    const before = snapshot(held)
    const earlier = changed.ledger
    const previous = snapshot(changed)
    await expect(
      changed.bootstrapLedger({
        tokens: advanced.ledgerTokens,
        persist: () => {
          throw new Error('disk failed')
        },
      }),
    ).rejects.toThrow('disk failed')
    expect(snapshot(changed)).toEqual(previous)
    await changed.bootstrapLedger({ tokens: advanced.ledgerTokens })
    expect(changed.ledgerTokens).toEqual(advanced.ledgerTokens)
    expect(snapshot(held)).toEqual(before)
    expect(earlier).toEqual([])
  },
)

test('non-JSON caller records keep defensive copies at each boundary', async () => {
  const { receiver } = await fixture()
  const value = new Uint8Array([1, 2])
  const ledger = [
    {
      entryID: 'local-entry',
      token: 'local-token',
      verified: {
        issuer: receiver.credential.id,
        entry: {
          type: 'app.local',
          groupID: receiver.groupID,
          subject: receiver.credential.id,
          value,
        },
      },
    },
  ]
  const group = await createGroupHandle({
    state: structuredClone(engineStateFor(receiver)),
    context: cloneEngineContext({ source: engineContextFor(receiver), anchor: receiver.anchor }),
    credential: receiver.credential,
    recoveryReceipts: [],
    ledger,
    capabilityTokens: receiver.capabilityTokens,
    resolveControllerChain: fixtureResolveControllerChain,
  })
  const before = snapshot(group)
  value.fill(9)
  const returned = group.ledger[0]?.verified.entry.value as Uint8Array
  returned.fill(8)
  const clone = group.clone()
  const copied = clone.ledger[0]?.verified.entry.value as Uint8Array
  copied.fill(7)
  expect(snapshot(group)).toEqual(before)
  expect(snapshot(clone)).toEqual(before)
})

test('copying supplied claims does not grant verification provenance', async () => {
  const { receiver, commit, token } = await fixture()
  await receiver.processMessage({ message: commit.commitMessage })
  const ledger = [...structuredClone(receiver.ledger)]
  const note = ledger.find((entry) => entry.token === token)
  if (note == null) throw new Error('Missing input claim')
  note.verified.entry.value = { nested: ['supplied'] }
  const group = await createGroupHandle({
    state: structuredClone(engineStateFor(receiver)),
    context: cloneEngineContext({ source: engineContextFor(receiver), anchor: receiver.anchor }),
    credential: receiver.credential,
    recoveryReceipts: [],
    capabilityTokens: receiver.capabilityTokens,
    ledger,
    resolveControllerChain: fixtureResolveControllerChain,
  })
  await group.applyLedgerEntries(group.ledgerTokens)
  expect(group.ledger.at(-1)?.verified.entry.value).toEqual({ nested: ['signed'] })
})

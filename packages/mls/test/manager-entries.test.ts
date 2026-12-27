import { createAdd, createRenew } from '@kokuin/controller'
import { encodePublicKey } from '@kokuin/token'
import { afterEach, expect, test, vi } from 'vitest'

import { commitLedgerEntries } from '../src/group-commit.js'
import { createGroup } from '../src/group-create.js'
import { publishControllerLog } from '../src/group-lifecycle.js'
import { HUB_ENTRY_TYPE } from '../src/hub-entry.js'
import { ledgerEntryDigest, signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import { managerEntries } from '../src/manager-entries.js'
import { DEVICE_ENTRY_TYPE } from '../src/registry.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead } from './fixtures/controller-head.js'
import { countingProvider } from './fixtures/counting-provider.js'
import { pipelineGroup, timedBinding } from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.restoreAllMocks())

test('hub entries and app entries use the same historical manager predicate', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const f = await buildEpoch()
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const { group, identity } = await pipelineGroup({ controllerLog: f.log })
  const ids = []
  for (const signer of [identity, member.identity]) {
    for (const type of ['app.note', HUB_ENTRY_TYPE]) {
      const token = await signLedgerEntry({
        identity: signer,
        entry: {
          type,
          groupID: group.groupID,
          subject: group.groupID,
          value:
            type === HUB_ENTRY_TYPE
              ? { hubURL: 'https://hub.example/', hubStoreID: 'store', serverDID: 'did:key:zHub' }
              : 'note',
        },
      })
      await group.applyLedgerEntries([token])
      if (signer === member.identity) ids.push(ledgerEntryDigest(token))
    }
  }
  expect([...(await managerEntries(group))]).toEqual(ids)
  expect(group.hub?.hubStoreID).toBe('store')
})

test('the seed has no preceding manager authority and results are detached', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const f = await buildEpoch()
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: member.identity,
      groupID: 'seed-manager',
      controller: {
        id: f.did,
        head: fixtureHead(f.log.chain),
        member: { add: member.add, g: 0 },
        iat: 100,
      },
      controllerLog: f.log,
    }),
  )
  const entries = await managerEntries(group)
  expect([...entries]).toEqual([])
  ;(entries as Set<string>).add('detached')
  expect([...(await managerEntries(group))]).toEqual([])
})

test('ordinary groups have no manager entries', async () => {
  const { group } = await pipelineGroup({ standard: true })
  expect([...(await managerEntries(group))]).toEqual([])
})

test.each([false, true])(
  'the first entry ID decides even when it was dropped: %s',
  async (dropped) => {
    vi.spyOn(Date, 'now').mockReturnValue(150_000)
    const f = await buildEpoch()
    const { group, identity } = await pipelineGroup({ controllerLog: f.log })
    const token = await signLedgerEntry({
      identity,
      entry: { type: 'app.note', groupID: group.groupID, subject: identity.id, value: 'before' },
    })
    const first = await commitLedgerEntries({ group, identity, tokens: [token] })
    const add = await createAdd({
      ...f.root.root,
      did: f.did,
      head: f.head,
      parents: [f.head.epoch],
      member: {
        did: identity.longForm,
        key: encodePublicKey({ publicKey: identity.writeKey.publicKey, alg: 'EdDSA' }),
        lease: 2000,
      },
    })
    const next = await publishControllerLog({
      identity,
      group: first.newGroup,
      log: { ...f.log, events: [...f.log.events, add] },
    })
    if (next == null) throw new Error('Missing add')
    const repeated = await commitLedgerEntries({ group: next.newGroup, identity, tokens: [token] })
    if (dropped) {
      const ledger = [...repeated.newGroup.ledger]
      const index = ledger.findIndex(({ entryID }) => entryID === ledgerEntryDigest(token))
      const held = ledger[index]
      if (held == null) throw new Error('Missing first entry')
      ledger[index] = {
        ...held,
        verified: { ...held.verified, entry: { ...held.verified.entry, groupID: 'other' } },
      }
      vi.spyOn(repeated.newGroup, 'ledger', 'get').mockReturnValue(ledger)
    }
    expect(await managerEntries(repeated.newGroup)).not.toContain(ledgerEntryDigest(token))
    const later = await signLedgerEntry({
      identity,
      entry: { type: 'app.note', groupID: group.groupID, subject: identity.id, value: 'after' },
    })
    const verified = await verifyLedgerEntry({ token: later })
    if (verified == null) throw new Error('Missing entry')
    const held = { token: later, entryID: ledgerEntryDigest(later), verified }
    const ledger = [...repeated.newGroup.ledger, held, held]
    vi.spyOn(repeated.newGroup, 'ledger', 'get').mockReturnValue(ledger)
    expect(await managerEntries(repeated.newGroup)).toContain(ledgerEntryDigest(later))
  },
)

test('one manager pass verifies each controller signature once across clock projections', {
  timeout: 90_000,
}, async () => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const f = await buildEpoch({ members: 3, renewEvery: 2000 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const author = f.members[1]
  if (author == null) throw new Error('Missing author')
  for (let lease = 2001; lease < 3026; lease++)
    f.log.events.push(
      await createRenew({
        did: f.did,
        head: f.head,
        parents: [member.add, author.add],
        signer: { member: author },
        add: member.add,
        lease,
      }),
    )
  const identity = member.identity
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'manager-clock-cost',
      controller: await timedBinding({ identity, iat: 100, exp: 900 }),
      controllerLog: f.log,
    }),
  )
  let current = group
  const entryIDs: Array<string> = []
  for (let time = 151; time < 153; time++) {
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: f.did,
        value: { op: 'clock', time, attest: true },
      },
    })
    entryIDs.push(ledgerEntryDigest(token))
    current = (await commitLedgerEntries({ group: current, identity, tokens: [token] })).newGroup
  }
  const counter = countingProvider()
  vi.spyOn(current, 'crypto', 'get').mockReturnValue(counter.crypto)
  expect([...(await managerEntries(current))]).toEqual(entryIDs)
  expect(counter.counts.size).toBe(f.log.chain.length + f.log.events.length)
  expect([...counter.counts.values()]).toEqual(Array.from({ length: counter.counts.size }, () => 1))
})

import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { createGroup, DEVICE_ENTRY_TYPE, serializeGroupState, signLedgerEntry } from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import type { JournalEntry } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { createCommitReceipt, createDeviceCommitJournal } from '../src/commit-journal.js'
import { decodeCommitRecord, encodeCommitRecord, isSameBinding } from '../src/commit-record.js'
import { createRemovalNotes } from '../src/removal-notes.js'

const binding = {
  id: 'did:example:controller',
  head: { sequence: 0, digest: 'head' },
  capabilityDigest: 'grant',
  holderGrantDigest: 'holder',
  member: { add: 'add', g: 0 },
  iat: 123,
}

async function fixture() {
  const identity = await randomDeviceIdentity()
  const { group } = await createGroup({ identity, groupID: 'renewal', now: Date.now })
  const record = {
    kind: 'renew' as const,
    candidate: serializeGroupState(group),
    added: [],
    removed: [],
    renewal: { binding, capabilityTokens: ['grant'], replaces: 'old' },
  }
  const entry: JournalEntry = {
    publishID: 'new',
    expectedHead: null,
    epoch: 0,
    commit: new Uint8Array([1]),
    tokens: [],
    bodies: ['log'],
    kind: 'renew',
    journal: encodeCommitRecord(record),
  }
  return { identity, record, entry }
}

test('a renewal record round-trips', async () => {
  const { record } = await fixture()
  expect(decodeCommitRecord(encodeCommitRecord(record))).toEqual(record)
})

test('a renewal record without its binding is unreadable', async () => {
  const { record } = await fixture()
  for (const invalid of [
    { ...record, renewal: undefined },
    { ...record, renewal: { capabilityTokens: [] } },
    { ...record, renewal: { ...record.renewal, binding: { id: 'incomplete' } } },
    { ...record, kind: 'ledger' },
    { ...record, droppedTokens: ['log'] },
  ]) {
    expect(() => decodeCommitRecord(encodeCommitRecord(invalid as typeof record))).toThrow(
      'Unreadable device commit record',
    )
  }
})

test.each([
  { controller: 'other' },
  { head: { sequence: 1, digest: 'head' } },
  { head: { sequence: 0, digest: 'other' } },
  { capabilityDigest: 'other' },
  { holderGrantDigest: 'other' },
  { member: { add: 'other', g: 0 } },
  { member: { add: 'add', g: 1 } },
  { iat: 124 },
])('a renewal counts as installed only with exactly its binding: %j', (change) => {
  const leaf = { ...binding, controller: binding.id, leafKey: new Uint8Array([1]) }
  expect(isSameBinding(leaf, binding)).toBe(true)
  expect(isSameBinding({ ...leaf, ...change }, binding)).toBe(false)
  expect(isSameBinding(undefined, binding)).toBe(false)
})

test('a renewal receipt carries no bodies or dropped tokens', async () => {
  const { entry } = await fixture()
  expect(createCommitReceipt({ entry, outcome: 'lost', isCovered: false })).toMatchObject({
    kind: 'renew',
    bodies: [],
  })
  expect(createCommitReceipt({ entry, outcome: 'lost', isCovered: true })).toBeNull()
})

test('a stored attempt removes only the receipt it replaces, atomically at every write', async () => {
  const { entry } = await fixture()
  for (const boundary of [1, 2, 'before-write', 'after-write'] as const) {
    const base = await createMemoryDeviceWorld().open()
    const receipts = ['old', 'other'].map((publishID) => ({
      publishID,
      kind: 'renew' as const,
      outcome: 'rebuilding' as const,
      bodies: [],
      journal: entry.journal,
    }))
    await (await base.device(base.base)).groups.insert({
      groupID: 'renewal',
      revision: 0,
      status: 'active',
      membership: 0,
      anchored: false,
      anchor: new Uint8Array(),
      hubStoreID: null,
      designatedHubURL: null,
      source: null,
      hubChange: null,
      installedPublishID: null,
      receipts,
    })
    const crash = createCrashingStorage(base)
    if (typeof boundary === 'number') crash.crashAfter(boundary)
    const storage =
      typeof boundary === 'number'
        ? crash.storage
        : {
            ...base,
            group: async (scope: typeof base.base, groupID: string) => {
              const ports = await base.group(scope, groupID)
              return {
                ...ports,
                commitJournal: {
                  ...ports.commitJournal,
                  put: async (entry: JournalEntry) => {
                    if (boundary === 'after-write') await ports.commitJournal.put(entry)
                    throw new Error('transaction interrupted')
                  },
                },
              }
            },
          }
    const journal = createDeviceCommitJournal({ storage, groupID: 'renewal' })
    await journal.put(entry).catch(() => {})
    const stored = await (await base.group(base.base, 'renewal')).commitJournal.get()
    const remaining = (await (await base.device(base.base)).groups.get('renewal'))?.receipts
    expect(remaining?.map(({ publishID }) => publishID)).toEqual(
      stored == null ? ['old', 'other'] : ['other'],
    )
    if (typeof boundary === 'number') expect(stored).not.toBeNull()
    else expect(stored).toBeNull()
  }
})

test.each([{ op: 'log' }, { op: 'clock', time: 123 }])(
  'recovered device entries are withheld whatever commit they came from: %j',
  async (value) => {
    const { identity } = await fixture()
    const token = await signLedgerEntry({
      identity,
      entry: { groupID: 'renewal', type: DEVICE_ENTRY_TYPE, subject: binding.id, value },
    })
    const app = await signLedgerEntry({
      identity,
      entry: { groupID: 'renewal', type: 'app', subject: identity.id, value: 'app' },
    })
    const notes = createRemovalNotes({
      creatorManaged: false,
      controlled: true,
      ownDID: identity.id,
    })
    expect(await notes.withhold([token, app])).toEqual({ resent: [app], hubs: [], leaves: [] })
    const releaseReenact = vi.fn(async (_tokens: Array<string>) => {})
    releaseReenact.mockRejectedValueOnce(new Error('crash before release'))
    await expect(notes.release({ releaseReenact })).rejects.toThrow('crash before release')
    const restarted = createRemovalNotes({
      creatorManaged: false,
      controlled: true,
      ownDID: identity.id,
    })
    expect(await restarted.withhold([token])).toEqual({ resent: [], hubs: [], leaves: [] })
    await restarted.release({ releaseReenact })
    expect(releaseReenact.mock.calls).toEqual([[[token]], [[token]]])
    const ordinary = createRemovalNotes({
      creatorManaged: false,
      controlled: false,
      ownDID: identity.id,
    })
    expect(await ordinary.withhold([token, app])).toEqual({
      resent: [token, app],
      hubs: [],
      leaves: [],
    })
  },
)

test('an attested clock entry is not withheld', async () => {
  const { identity } = await fixture()
  const token = await signLedgerEntry({
    identity,
    entry: {
      groupID: 'renewal',
      type: DEVICE_ENTRY_TYPE,
      subject: binding.id,
      value: { op: 'clock', time: 123, attest: true },
    },
  })
  expect(
    await createRemovalNotes({
      creatorManaged: false,
      controlled: true,
      ownDID: identity.id,
    }).withhold([token]),
  ).toEqual({ resent: [token], hubs: [], leaves: [] })
})

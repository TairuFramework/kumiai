import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { serializeGroupState } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import type { CommitJournalOutcome, JournalEntry } from '@kumiai/rpc'
import { testCommitReadmissionConformance } from '@kumiai/rpc-conformance'
import { defineErrors } from '@sozai/error'
import { expect, test } from 'vitest'

import { createDeviceCommitJournal, type DeviceCommitAdmission } from '../src/commit-journal.js'
import { decodeCommitRecord, encodeCommitRecord } from '../src/commit-record.js'

const AppErrors = defineErrors('AP', { NOT_READY: 'unavailable' })

async function fixture() {
  const real = await createRealGroupFactory(createLedgerEntrySlot)(0, 'journal')
  const storage = await createMemoryDeviceWorld().open()
  const groupID = real.committer.handle.groupID
  await (await storage.device(storage.base)).groups.insert({
    groupID,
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
    receipts: [],
  })
  const journal = encodeCommitRecord({
    kind: 'remove',
    candidate: serializeGroupState(real.committer.handle),
    appData: new Uint8Array([5]),
    invite: new Uint8Array([9]),
    added: [],
    removed: ['did:example:member'],
  })
  const entry: JournalEntry = {
    publishID: 'publish',
    expectedHead: null,
    epoch: 0,
    commit: new Uint8Array([1]),
    tokens: [],
    bodies: [],
    kind: 'remove',
    journal,
  }
  return { storage, groupID, entry }
}

test('versioned commit records round trip bytes and refuse malformed schemas', async () => {
  const { entry } = await fixture()
  const decoded = decodeCommitRecord(entry.journal)
  expect(decoded.appData).toEqual(new Uint8Array([5]))
  expect(decoded.invite).toEqual(new Uint8Array([9]))
  expect(decodeCommitRecord(encodeCommitRecord(decoded))).toEqual(decoded)
  for (const value of ['null', '{}', '{"version":2}', '{"version":1,"kind":"other"}'])
    expect(() => decodeCommitRecord(new TextEncoder().encode(value))).toThrow(
      'Unreadable device commit record',
    )
})

for (const outcome of [
  'installed',
  'rebuilding',
  'lost',
  'recovered',
] satisfies Array<CommitJournalOutcome>) {
  for (const installed of [false, true]) {
    test(`clearing ${outcome}, installed ${installed}, stores its receipt atomically`, async () => {
      const { storage, groupID, entry } = await fixture()
      const journal = createDeviceCommitJournal({ storage, groupID })
      await journal.put(entry)
      if (installed) {
        const records = (await storage.device(storage.base)).groups
        const record = await records.get(groupID)
        if (record == null) throw new Error('Missing record')
        await records.replace({ ...record, installedPublishID: entry.publishID })
      }
      await journal.clear({ publishID: entry.publishID, outcome })
      expect(await journal.get()).toBeNull()
      const record = await (await storage.device(storage.base)).groups.get(groupID)
      expect(record?.receipts).toHaveLength(!installed && outcome !== 'installed' ? 1 : 0)
    })
  }
}

test('admission refusal rolls back app writes and the journal', async () => {
  const { storage, groupID, entry } = await fixture()
  const journal = createDeviceCommitJournal({
    storage,
    groupID,
    hooks: {
      admitCommit: async (tx) => {
        await (await storage.device(tx)).hubs.setServerDID({
          hubURL: 'effect',
          expected: null,
          serverDID: 'effect',
        })
        throw new Error('refused')
      },
    },
  })
  await expect(journal.put(entry)).rejects.toThrow('refused')
  expect(await journal.get()).toBeNull()
  expect(await (await storage.device(storage.base)).hubs.getServerDID('effect')).toBeNull()
})

test('admission names the entries that a rebuild left out', async () => {
  const { storage, groupID, entry } = await fixture()
  const admitted: Array<Array<string>> = []
  const journal = createDeviceCommitJournal({
    storage,
    groupID,
    hooks: {
      admitCommit: async (_tx, { droppedTokens }) => {
        admitted.push(droppedTokens)
      },
    },
  })
  await journal.put(entry)
  await journal.clear({ publishID: entry.publishID, outcome: 'rebuilding' })
  const record = { ...decodeCommitRecord(entry.journal), droppedTokens: ['outdated'] }
  await journal.put({ ...entry, publishID: 'rebuilt', journal: encodeCommitRecord(record) })
  expect(admitted).toEqual([[], ['outdated']])
})

test.each([true, false])(
  'a refused commit that is installed later reports its left-out entries once (settled: %s)',
  async (isSettled) => {
    const { storage, groupID, entry } = await fixture()
    const journal = createDeviceCommitJournal({ storage, groupID })
    const { publishID } = entry
    const record = { ...decodeCommitRecord(entry.journal), droppedTokens: ['outdated'] }
    await journal.put({ ...entry, journal: encodeCommitRecord(record) })
    await journal.clear({ publishID, outcome: 'refused' })
    const { groups } = await storage.device(storage.base)
    const update = async (change: { receipts?: Array<never>; installedPublishID?: string }) => {
      const group = await groups.get(groupID)
      if (group == null) throw new Error('Missing record')
      await groups.replace({ ...group, ...change })
    }
    if (isSettled) await update({ receipts: [] })
    await journal.acceptRefused({ publishID, sequenceID: 'late' })
    await update({ installedPublishID: publishID })
    await journal.clear({ publishID, outcome: 'installed' })
    expect(await journal.get()).toBeNull()
    expect(await journal.listRefused()).toEqual([])
    expect((await groups.get(groupID))?.receipts).toMatchObject(
      isSettled ? [] : [{ publishID, outcome: 'refused', bodies: [] }],
    )
  },
)

test('an unreadable journal blocks reads and clears without discarding it', async () => {
  const { storage, groupID, entry } = await fixture()
  const raw = (await storage.group(storage.base, groupID)).commitJournal
  await raw.put({ ...entry, journal: new Uint8Array([0]) })
  const journal = createDeviceCommitJournal({ storage, groupID })
  await expect(journal.get()).rejects.toThrow('Unreadable device commit record')
  await expect(journal.clear({ publishID: entry.publishID, outcome: 'lost' })).rejects.toThrow(
    'Unreadable device commit record',
  )
  await expect(journal.put(entry)).rejects.toThrow('Unreadable device commit record')
  expect(await raw.get()).not.toBeNull()
})

test('a rebuilt candidate replaces the open rebuilding receipt', async () => {
  const { storage, groupID, entry } = await fixture()
  const journal = createDeviceCommitJournal({ storage, groupID })
  await journal.put(entry)
  await journal.clear({ publishID: entry.publishID, outcome: 'rebuilding' })
  await journal.put({ ...entry, publishID: 'replacement' })
  expect((await (await storage.device(storage.base)).groups.get(groupID))?.receipts).toEqual([])
  expect((await journal.get())?.publishID).toBe('replacement')
})

test('a failed journal clear rolls back its receipt in the same transaction', async () => {
  const f = await fixture()
  const storage = {
    ...f.storage,
    group: async (scope: typeof f.storage.base, groupID: string) => {
      const ports = await f.storage.group(scope, groupID)
      return {
        ...ports,
        commitJournal: {
          ...ports.commitJournal,
          clear: async (params: { publishID: string; outcome: CommitJournalOutcome }) => {
            await ports.commitJournal.clear(params)
            throw new Error('clear failed')
          },
        },
      }
    },
  }
  const journal = createDeviceCommitJournal({ storage, groupID: f.groupID })
  await journal.put(f.entry)
  await expect(journal.clear({ publishID: f.entry.publishID, outcome: 'lost' })).rejects.toThrow(
    'clear failed',
  )
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  expect((await journal.get())?.publishID).toBe(f.entry.publishID)
}, 30_000)

test.each([
  { name: 'installed', installed: true, outcome: 'rebuilding' },
  { name: 'already owed', installed: false, outcome: 'lost' },
] as const)(
  'a commit whose entries are $name keeps a receipt for its dropped ones',
  async ({ installed, outcome }) => {
    const { storage, groupID, entry } = await fixture()
    const record = decodeCommitRecord(entry.journal)
    const journal = createDeviceCommitJournal({ storage, groupID })
    const rebuilt: JournalEntry = {
      ...entry,
      kind: 'ledger',
      bodies: ['kept'],
      journal: encodeCommitRecord({
        ...record,
        kind: 'ledger',
        removed: [],
        droppedTokens: ['dropped'],
      }),
    }
    await journal.put(rebuilt)
    const { groups } = await storage.device(storage.base)
    const group = await groups.get(groupID)
    if (group == null) throw new Error('Missing record')
    const owed = {
      publishID: 'owed',
      outcome: 'recovered' as const,
      kind: 'ledger' as const,
      bodies: ['kept'],
      journal: rebuilt.journal,
    }
    const receipts = installed ? [] : [owed]
    await groups.replace({
      ...group,
      installedPublishID: installed ? entry.publishID : null,
      receipts,
    })
    await journal.clear({ publishID: entry.publishID, outcome })
    expect((await groups.get(groupID))?.receipts).toEqual([
      ...receipts,
      {
        publishID: entry.publishID,
        outcome: 'lost',
        kind: 'ledger',
        bodies: [],
        journal: rebuilt.journal,
      },
    ])
  },
)

testCommitReadmissionConformance({
  label: 'device commit journal',
  createHarness: async ({ decide }) => {
    const { storage, groupID, entry } = await fixture()
    return {
      journal: createDeviceCommitJournal({
        storage,
        groupID,
        hooks: {
          admitCommit: async () => {
            if ((await decide()) === 'refused') throw new Error('refused')
          },
        },
      }),
      createEntry: ({ publishID }) => ({ ...entry, publishID }),
    }
  },
  createUndecidedError: () => AppErrors.create('NOT_READY'),
})

test.each(['ledger', 'invite', 'remove', 'renew'] as const)(
  'a second admission of the same publishID gets the same notice (%s)',
  async (kind) => {
    const { storage, groupID, entry } = await fixture()
    const notices: Array<DeviceCommitAdmission> = []
    const bodies = ['first entry', 'second entry']
    const journal = createDeviceCommitJournal({
      storage,
      groupID,
      hooks: {
        admitCommit: async (_tx, notice) => {
          notices.push(structuredClone(notice))
        },
      },
    })
    const record = {
      ...decodeCommitRecord(entry.journal),
      kind,
      invite: kind === 'invite' ? new Uint8Array([4, 5, 6]) : undefined,
      ...(kind === 'renew'
        ? {
            renewal: {
              binding: { id: 'controller', head: { sequence: 0, digest: 'head' } },
              capabilityTokens: [],
            },
          }
        : { droppedTokens: ['dropped'] }),
    }
    await journal.put({ ...entry, kind, bodies, journal: encodeCommitRecord(record) })
    expect(await journal.readmit({ publishID: entry.publishID })).toBe('admitted')
    expect(notices).toHaveLength(2)
    expect(notices[1]).toStrictEqual(notices[0])
    expect(notices[1]).toMatchObject({
      publishID: entry.publishID,
      kind,
      invite: record.invite,
      ledgerTokens: bodies,
    })
  },
)

async function askedAgain(error: Error) {
  const { storage, groupID, entry } = await fixture()
  let isStored = false
  const journal = createDeviceCommitJournal({
    storage,
    groupID,
    hooks: {
      admitCommit: async (tx) => {
        if (!isStored) return
        await (await storage.device(tx)).hubs.setServerDID({
          hubURL: 'effect',
          expected: null,
          serverDID: 'effect',
        })
        throw error
      },
    },
  })
  await journal.put(entry)
  isStored = true
  return {
    journal,
    entry,
    effect: async () => (await storage.device(storage.base)).hubs.getServerDID('effect'),
  }
}

test('a refused admission rolls back what the app wrote', async () => {
  const f = await askedAgain(new Error('refused'))
  expect(await f.journal.readmit({ publishID: f.entry.publishID })).toBe('refused')
  expect(await f.effect()).toBeNull()
  expect(await f.journal.get()).toEqual(f.entry)
})

test('an unavailable app keeps the stored commit', async () => {
  const unavailable = AppErrors.create('NOT_READY')
  const f = await askedAgain(unavailable)
  await expect(f.journal.readmit({ publishID: f.entry.publishID })).rejects.toBe(unavailable)
  expect(await f.effect()).toBeNull()
  expect(await f.journal.get()).toEqual(f.entry)
})

test('a storage failure during a second admission is no refusal', async () => {
  const f = await fixture()
  const failure = new Error('storage failed')
  let failing = false
  const journal = createDeviceCommitJournal({
    storage: {
      ...f.storage,
      withTransaction: (scope, fn) =>
        f.storage.withTransaction(scope, async (tx) => {
          const result = await fn(tx)
          if (failing) throw failure
          return result
        }),
    },
    groupID: f.groupID,
    hooks: { admitCommit: async () => {} },
  })
  await journal.put(f.entry)
  failing = true
  await expect(journal.readmit({ publishID: f.entry.publishID })).rejects.toBe(failure)
  failing = false
  expect(await journal.get()).toEqual(f.entry)
})

test.each(['ledger', 'invite', 'remove', 'renew'] as const)(
  'replay false survives the record and restart receipt for %s without losing original bodies',
  async (kind) => {
    const { storage, groupID, entry } = await fixture()
    const record = {
      ...decodeCommitRecord(entry.journal),
      kind,
      replay: false,
      ...(kind === 'renew'
        ? {
            renewal: {
              binding: { id: 'controller', head: { sequence: 0, digest: 'head' } },
              capabilityTokens: [],
            },
          }
        : {}),
    }
    const blob = encodeCommitRecord(record)
    expect(decodeCommitRecord(blob)).toEqual(record)
    const journal = createDeviceCommitJournal({ storage, groupID })
    await journal.put({ ...entry, kind, replay: false, journal: blob, bodies: ['original'] })
    const restarted = createDeviceCommitJournal({ storage, groupID })
    expect(await restarted.get()).toMatchObject({ replay: false, bodies: ['original'] })
    await restarted.clear({ publishID: entry.publishID, outcome: 'lost' })
    const stored = await (await storage.device(storage.base)).groups.get(groupID)
    expect(stored?.receipts).toMatchObject([{ bodies: [], journal: blob }])
  },
)

test('removal and reset requests survive restart and admission receives detached metadata', async () => {
  const { storage, groupID, entry } = await fixture()
  const record = {
    ...decodeCommitRecord(entry.journal),
    replay: false,
    removal: {
      deny: ['offline'],
      remove: [{ did: 'manager', add: 'add' }],
      alsoRemove: ['dependent'],
    },
    reset: { generation: 2, head: { sequence: 3, digest: 'reset-head' } },
  }
  const blob = encodeCommitRecord(record)
  expect(decodeCommitRecord(blob)).toEqual(record)
  const journal = createDeviceCommitJournal({
    storage,
    groupID,
    hooks: {
      admitCommit: async (_tx, notice) => {
        expect(notice).toMatchObject({ removal: record.removal, reset: record.reset })
        notice.removal?.deny.push('changed')
        if (notice.reset != null) notice.reset.head.digest = 'changed'
      },
    },
  })
  await journal.put({ ...entry, replay: false, journal: blob })
  await journal.clear({ publishID: entry.publishID, outcome: 'lost' })
  const receipt = (await (await storage.device(storage.base)).groups.get(groupID))?.receipts[0]
  expect(receipt == null ? null : decodeCommitRecord(receipt.journal)).toEqual(record)
})

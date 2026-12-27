import { createMultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { commitLedgerEntries, createGroup, signLedgerEntry } from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import type { JournalEntry } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { decodeCommitRecord, encodeCommitRecord } from '../src/commit-record.js'
import * as commitsModule from '../src/commits.js'
import { createDevice } from '../src/device.js'

for (const custom of [false, true]) {
  test(`local ledger commits install with their app effect, custom ${custom}`, async () => {
    const storage = await createMemoryDeviceWorld().open()
    const identity = await createMultiKeyIdentity({
      writeSeed: crypto.getRandomValues(new Uint8Array(32)),
      authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
      agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
    })
    const device = await createDevice({
      identity,
      storage,
      runtime: createRuntime(),
      protocols: {},
      handlers: () => ({}),
      hooks: {
        stateChanged: async (tx, change) => {
          expect(change.cause).toBe('ownCommit')
          expect(change.controllerChains).toEqual([])
          expect(change.appData).toEqual(new Uint8Array([6]))
          await (await storage.device(tx)).hubs.setServerDID({
            hubURL: 'effect',
            expected: null,
            serverDID: 'applied',
          })
        },
      },
    })
    try {
      const group = await device.createGroup()
      const before = await group.snapshot()
      const token = await signLedgerEntry({
        identity,
        entry: { type: 'app.value', groupID: group.id, subject: identity.id, value: 'value' },
      })
      if (custom)
        await group.commit({
          appData: new Uint8Array([6]),
          controllerChains: [],
          build: async ({ group }) => ({
            kind: 'ledger',
            result: await commitLedgerEntries({ group, identity, tokens: [token] }),
          }),
        })
      else
        await group.commitLedger({
          tokens: [token],
          appData: new Uint8Array([6]),
          controllerChains: [],
        })
      expect((await group.snapshot()).epoch).toBe(before.epoch + 1)
      expect(await (await storage.device(storage.base)).hubs.getServerDID('effect')).toBe('applied')
      const record = await (await storage.device(storage.base)).groups.get(group.id)
      expect(record?.installedPublishID).toBeTypeOf('string')
      expect(record?.receipts).toEqual([])
      expect(await (await storage.group(storage.base, group.id)).commitJournal.get()).toBeNull()
    } finally {
      await device.dispose()
    }
  }, 30_000)
}

test('a custom candidate with another anchor is rejected before journalling', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const device = await createDevice({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
  })
  try {
    const group = await device.createGroup()
    await expect(
      group.commit({
        build: async () => {
          const foreignIdentity = await createMultiKeyIdentity({
            writeSeed: crypto.getRandomValues(new Uint8Array(32)),
            authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
            agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
          })
          const foreign = await createGroup({
            identity: foreignIdentity,
            groupID: group.id,
            now: Date.now,
          })
          const token = await signLedgerEntry({
            identity: foreignIdentity,
            entry: {
              type: 'app.value',
              groupID: group.id,
              subject: foreignIdentity.id,
              value: 'foreign',
            },
          })
          return {
            kind: 'ledger',
            result: await commitLedgerEntries({
              group: foreign.group,
              identity: foreignIdentity,
              tokens: [token],
            }),
          }
        },
      }),
    ).rejects.toThrow()
    expect((await (await storage.group(storage.base, group.id)).commitJournal.get()) == null).toBe(
      true,
    )
  } finally {
    await device.dispose()
  }
}, 30_000)

async function holdFixture() {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await randomDeviceIdentity()
  const joined = vi.fn()
  const replayed = Promise.withResolvers<{
    commits: commitsModule.DeviceGroupCommits
    peer: Parameters<commitsModule.DeviceGroupCommits['replay']>[0]
  }>()
  const create = commitsModule.createDeviceGroupCommits
  const spy = vi.spyOn(commitsModule, 'createDeviceGroupCommits').mockImplementation((params) => {
    const commits = create(params)
    return {
      ...commits,
      commit: (...args) => {
        const result = commits.commit(...args)
        joined()
        return result
      },
      replay: async (peer) => {
        await commits.replay(peer)
        replayed.resolve({ commits, peer })
      },
    }
  })
  const device = await createDevice({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
  })
  const group = await device.createGroup()
  const { commits, peer } = await replayed.promise
  return {
    storage,
    group,
    commits,
    peer,
    joined,
    token: (value: string) =>
      signLedgerEntry({
        identity,
        entry: { type: 'app.value', groupID: group.id, subject: identity.id, value },
      }),
    ledger: async (tokens: Array<string>, before = Promise.resolve()) =>
      group.commit({
        build: async ({ group }) => {
          await before
          return {
            kind: 'ledger',
            result: await commitLedgerEntries({ group, identity, tokens }),
          }
        },
      }),
    close: async () => {
      await device.dispose()
      spy.mockRestore()
    },
  }
}

test('a hold lets queued commits finish and rejects later ones until it is released', async () => {
  const f = await holdFixture()
  try {
    const gate = Promise.withResolvers<void>()
    const running = f.ledger([await f.token('running')], gate.promise)
    const queued = f.ledger([await f.token('queued')])
    await vi.waitFor(() => expect(f.joined).toHaveBeenCalledTimes(2))
    const error = new Error('held')
    const release = f.commits.hold(error)
    await expect(f.ledger([await f.token('refused')])).rejects.toBe(error)
    await expect(f.group.commitLedger({ tokens: [await f.token('refused')] })).rejects.toBe(error)
    await expect(f.group.remove('did:key:nobody')).rejects.toBe(error)
    gate.resolve()
    await Promise.all([running, queued])
    release()
    await f.ledger([await f.token('released')])
    expect((await f.group.snapshot()).ledger.map((entry) => entry.verified.entry.value)).toEqual([
      'running',
      'queued',
      'released',
    ])
  } finally {
    await f.close()
  }
}, 30_000)

test('a held group still settles a receipt with an owed ledger entry', async () => {
  const f = await holdFixture()
  try {
    const records = (await f.storage.device(f.storage.base)).groups
    const record = await records.get(f.group.id)
    const state = await (await f.storage.store(f.storage.base)).get(f.group.id)
    if (record == null || state == null || state.deleted) throw new Error('Missing group')
    const token = await f.token('owed')
    await records.replace({
      ...record,
      receipts: [
        {
          publishID: 'owed',
          outcome: 'recovered',
          kind: 'ledger',
          bodies: [token],
          journal: encodeCommitRecord({
            kind: 'ledger',
            candidate: state.serialized,
            added: [],
            removed: [],
          }),
        },
      ],
    })
    const release = f.commits.hold(new Error('held'))
    await f.commits.replay(f.peer)
    release()
    expect((await records.get(f.group.id))?.receipts).toEqual([])
    expect((await f.group.snapshot()).ledger.map((entry) => entry.verified.entry.value)).toEqual([
      'owed',
    ])
  } finally {
    await f.close()
  }
}, 30_000)

test('a null custom build leaves the epoch and admission unchanged', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const admitCommit = vi.fn()
  const device = await createDevice({
    identity: await randomDeviceIdentity(),
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
    hooks: { admitCommit },
  })
  try {
    const group = await device.createGroup()
    const before = await group.snapshot()
    await group.commit({ build: async () => null })
    expect((await group.snapshot()).epoch).toBe(before.epoch)
    expect(admitCommit).not.toHaveBeenCalled()
    expect(await (await storage.group(storage.base, group.id)).commitJournal.get()).toBeNull()
  } finally {
    await device.dispose()
  }
})

test('a non-replayable build retains its original bodies in the opaque journal', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await randomDeviceIdentity()
  const create = commitsModule.createDeviceGroupCommits
  const entries: Array<JournalEntry> = []
  const spy = vi.spyOn(commitsModule, 'createDeviceGroupCommits').mockImplementation((params) => {
    const commits = create(params)
    const put = commits.journal.put
    commits.journal.put = async (entry) => {
      entries.push(structuredClone(entry))
      await put(entry)
    }
    return commits
  })
  const device = await createDevice({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
  })
  try {
    const group = await device.createGroup()
    const token = await signLedgerEntry({
      identity,
      entry: { groupID: group.id, subject: identity.id, type: 'app', value: 'value' },
    })
    await group.commit({
      build: async ({ group }) => ({
        kind: 'ledger',
        replay: false,
        result: await commitLedgerEntries({ group, identity, tokens: [token] }),
      }),
    })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ replay: false, bodies: [token] })
    if (entries[0] == null) throw new Error('Missing journal entry')
    expect(decodeCommitRecord(entries[0].journal)).toMatchObject({ replay: false, bodies: [token] })
    expect((await group.snapshot()).ledger.map(({ token }) => token)).toContain(token)
  } finally {
    await device.dispose()
    spy.mockRestore()
  }
})

import { encodeEventFrame } from '@kumiai/broadcast'
import { encodeClientState, type GroupHandle } from '@kumiai/mls'
import { APP_TOPIC_LABEL, bindDurableClock, durableClockOf } from '@kumiai/rpc'
import { expect, test } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createRegistryAppPublication } from '../src/app-publication.js'
import { createRegistryCheckpointService } from '../src/checkpoint.js'
import { createControlAdoptionPort } from '../src/control-adoption.js'
import { createControlBuildPort } from '../src/control-build.js'
import { createGroupCrypto } from '../src/crypto.js'
import { groupDurableVersion } from '../src/durable-clock.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import { memoryFaults } from '../src/memory-faults.js'
import { createMemoryTransaction } from '../src/memory-transaction.js'
import { createGroupMLS } from '../src/mls.js'
import { sealDeliveredEntries } from './fixtures/delivered-entries.js'
import {
  buildRealCommit,
  createRealGroup,
  persistedTestAccess,
  testGroupMLSDependencies,
  testHandleAccess,
} from './fixtures/real-group.js'
import { createRegistryFixture } from './fixtures/registry.js'
import {
  createControlCrashHarness,
  createStorageFixture,
  writeSideRow,
} from './fixtures/storage-persistence.js'
import { nextChange } from './fixtures/storage-seed.js'
import { createTransactionalStore } from './fixtures/transactional-access.js'

test('writeVersion moves on every committed group write and never on a read-only or rolled-back transaction', async () => {
  const db = createMemoryTransaction({ rows: {} })
  expect(db).toHaveProperty('writeVersion')
  const version = Reflect.get(db, 'writeVersion') as (groupID: string) => number
  const scope = { groupID: 'group-A', devicePackages: false }
  const row = JSON.stringify(['group-A', 1, 'probe'])
  expect(version('group-A')).toBe(0)
  await db.transact(scope, async (tx) => {
    tx.rows.cursor?.get(row)
  })
  expect(version('group-A')).toBe(0)
  await expect(
    db.transact(scope, async (tx) => {
      tx.rows.cursor?.set(row, 'rolled back')
      throw new Error('abort')
    }),
  ).rejects.toThrow('abort')
  expect(version('group-A')).toBe(0)
  await db.transact(scope, async (tx) => {
    tx.rows.cursor?.set(row, 'one')
  })
  expect(version('group-A')).toBe(1)
  expect(version('group-B')).toBe(0)
  await db.transact({ ...scope, devicePackages: true }, async (tx) => {
    tx.rows.cursor?.set(row, 'two')
  })
  expect(version('group-A')).toBe(2)
  await db.transact({ ...scope, devicePackages: true }, async (tx) => {
    tx.rows.device?.set(JSON.stringify(['device-A', null, 'probe']), 'device only')
  })
  expect(version('group-A')).toBe(2)
})

test.each(['crypto', 'mls', 'control build'] as const)(
  '%s rejects inputs from different clocks',
  async (kind) => {
    const group = await createRealGroup(1, `mixed-clock-${kind}`)
    const member = group.members[0]
    if (member === undefined) throw new Error('Missing member')
    const store = createTransactionalStore(member.handle)
    const access = bindDurableClock(
      { current: () => 0 },
      testHandleAccess({
        handle: () => member.handle,
        adopt: (next) => {
          member.handle = next
        },
      }),
    )
    const second = { current: () => 0 }
    const control = bindDurableClock(second, { ...store.control, [durableClockOf]: second })
    const build = () =>
      createControlBuildPort({
        access,
        control,
        restoreCandidate: async () => member.handle,
        build: async () => {
          throw new Error('No build expected')
        },
        saveBuilt: bindDurableClock(second, (...args: Parameters<typeof store.saveBuilt>) =>
          store.saveBuilt(...args),
        ),
        now: () => 0,
        newID: () => 'mixed-build',
      })
    const create =
      kind === 'crypto'
        ? () =>
            createGroupCrypto({
              access,
              pending: bindDurableClock(second, {
                persistOpened: async () => {},
                list: async () => [],
                complete: async () => {},
              }),
            })
        : kind === 'mls'
          ? () =>
              createGroupMLS({
                ...testGroupMLSDependencies(access, control),
                identity: member.identity,
                entrySlot: member.slot,
              })
          : build
    expect(create).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
  },
)

test('transitionOwned, outbox acceptance, handler transact and device writes share one per-group clock', async () => {
  const fixture = await createStorageFixture({ id: 'group-A', mode: 'double' })
  try {
    const device = fixture.ports.device
    const groups = device.groups
    const key = { groupID: 'group-A', incarnation: 1 }
    const clock = groupDurableVersion(groups, key.groupID)
    expect(groupDurableVersion(groups, key.groupID)).toBe(clock)
    expect(groupDurableVersion(fixture.entry(), key.groupID)).toBe(clock)
    const ports = groups.ports(key)
    for (const port of [ports.anchor, ports.control, ports.cursor, ports.outbox])
      expect(Reflect.get(port, durableClockOf)).toBe(clock)
    let before = clock.current()
    await groups.loadState(key)
    expect(clock.current()).toBe(before)
    await ports.cursor.save({ topicID: 'clock-topic', position: '10' })
    expect(clock.current()).toBeGreaterThan(before)
    before = clock.current()
    const completion = createHandlerCompletion({ persistence: groups, key })
    expect(Reflect.get(completion, durableClockOf)).toBe(clock)
    await completion.transact(['frame-1'], async (tx) => {
      await writeSideRow(tx, 'clock-handler', new Uint8Array([1]))
    })
    expect(clock.current()).toBeGreaterThan(before)
    before = clock.current()
    await device.transition(
      {
        mutationID: 'clock-device',
        expectedRevision: (await device.load()).revision,
        group: await nextChange(groups, key.groupID, 'clock-device'),
      },
      async (stores) => {
        await stores.group?.incarnation(1).cursor.save('clock-topic', '11')
      },
    )
    expect(clock.current()).toBeGreaterThan(before)
  } finally {
    await fixture.close()
  }
})

test('real MLS commit adoption and captured persist callbacks advance the standalone store clock', async () => {
  const group = await createRealGroup(1, 'standalone-clock')
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing member')
  const store = createTransactionalStore(member.handle)
  const access = persistedTestAccess(
    {
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    },
    store,
  )
  const clock = Reflect.get(store, durableClockOf)
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, store.control),
    identity: member.identity,
    entrySlot: member.slot,
  })
  expect(Reflect.get(mls, durableClockOf)).toBe(clock)
  let before = clock.current()
  await access.read((handle) => handle.epoch)
  expect(clock.current()).toBe(before)
  const source = group.committer.handle
  const commit = await buildRealCommit(group, {})
  await mls.processCommit({
    commit,
    context: {
      senderDID: group.committer.identity.id,
      sealedEntries: await sealDeliveredEntries(source, [...group.bodies.values()]),
    },
  })
  expect(clock.current()).toBeGreaterThan(before)
  before = clock.current()
  await store.save(
    store.snapshot().revision,
    encodeClientState(member.handle.state),
    member.handle.ledgerTokens,
  )
  expect(clock.current()).toBeGreaterThan(before)
})

test.each(['real-mls', 'double'] as const)(
  'outbox acceptance, appPublication.prepare and checkpoint service writes move the provider clock: %s',
  async (mode) => {
    const fixture = await createRegistryFixture({
      mode,
      setup: 'empty',
      groupID: `opaque-clock-${mode}`,
      backgroundMaintenance: 'gated',
    })
    try {
      const key = await fixture.registry.seed(await fixture.makeHandle(0), { packageUse: null })
      const access = await fixture.registry.access(key.groupID)
      const clock = groupDurableVersion(fixture.device.groups, key.groupID)
      expect(Reflect.get(access, durableClockOf)).toBe(clock)
      const crypto = createGroupCrypto({ access })
      expect(crypto.durableClock).toBe(clock)
      expect(Reflect.get(crypto, durableClockOf)).toBe(clock)
      const ports = fixture.device.groups.ports(key)
      await ports.anchor.save({
        anchor: {
          epoch: 0,
          secret: (await crypto.exportSecret({ label: APP_TOPIC_LABEL })).secret,
        },
      })
      const entry = {
        seq: 0,
        protocol: 'chat',
        prc: 'posted',
        data: encodeEventFrame({ prc: 'posted', data: {} }),
        status: 'accepted' as const,
        lastAttempt: null,
      }
      let before = clock.current()
      await ports.outbox.put(entry)
      expect(clock.current()).toBeGreaterThan(before)
      const publication = createRegistryAppPublication(access)
      expect(Reflect.get(publication, durableClockOf)).toBe(clock)
      before = clock.current()
      await publication.prepare(entry, null)
      expect(clock.current()).toBeGreaterThan(before)
      const checkpoints = createRegistryCheckpointService(fixture.registry, key)
      expect(Reflect.get(checkpoints, durableClockOf)).toBe(clock)
      before = clock.current()
      await checkpoints.updateRecords({ remove: [] })
      expect(clock.current()).toBeGreaterThan(before)
    } finally {
      await fixture.close()
    }
  },
)

test.each(['real-mls', 'double'] as const)(
  'control saveBuilt and adopt move their underlying clock: %s',
  async (mode) => {
    const fixture = await createControlCrashHarness(mode)
    try {
      const clock = groupDurableVersion(fixture.groups, fixture.key.groupID)
      const built = await fixture.build()
      let before = clock.current()
      expect(await fixture.saveBuilt(built.intent, built.slot, built.expected, 'clock-build')).toBe(
        'saved',
      )
      expect(clock.current()).toBeGreaterThan(before)
      before = clock.current()
      await fixture.peer.replay()
      expect(await fixture.groups.loadState(fixture.key)).toMatchObject({
        epoch: built.slot.epoch + 1,
      })
      expect(clock.current()).toBeGreaterThan(before)
    } finally {
      await fixture.close()
    }
  },
)

test('simple access propagates the captured persist callback clock', async () => {
  const group = await createRealGroup(1, 'persist-clock')
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing member')
  const store = createTransactionalStore(member.handle)
  const clock = Reflect.get(store, durableClockOf)
  const access = simpleHandleAccess({
    key: store.control.key,
    handle: () => member.handle,
    stateVersion: () => store.snapshot().revision,
    adopt: (next) => {
      member.handle = next
    },
    persist: bindDurableClock(clock, (handle: GroupHandle) =>
      store.save(store.snapshot().revision, encodeClientState(handle.state), handle.ledgerTokens),
    ),
  })
  expect(Reflect.get(access, durableClockOf)).toBe(clock)
  const before = clock.current()
  await access.mutate(async (handle) => {
    await handle.encrypt({ plaintext: new Uint8Array([1]) })
  })
  expect(clock.current()).toBeGreaterThan(before)
})

test('external committed row writes move only their group clock', () => {
  const db = createMemoryTransaction({ rows: {} })
  memoryFaults(db).forceCommittedRow('cursor', JSON.stringify(['group-A', 1, 'host']), '1')
  expect(db.writeVersion('group-A')).toBe(1)
  expect(db.writeVersion('group-B')).toBe(0)
})

test('control ports preserve the clock on captured prepareBuild and adopt callbacks', async () => {
  const group = await createRealGroup(1, 'control-callback-clock')
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing member')
  const store = createTransactionalStore(member.handle)
  const access = persistedTestAccess(
    {
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    },
    store,
  )
  const clock = Reflect.get(store, durableClockOf)
  const build = createControlBuildPort({
    access,
    control: store.control,
    saveBuilt: store.saveBuilt,
    restoreCandidate: async () => member.handle,
    build: async () => {
      throw new Error('No build expected')
    },
    now: () => 0,
    newID: () => 'callback-clock',
  })
  const adoption = createControlAdoptionPort({
    access,
    control: store.control,
    restoreCandidate: async () => member.handle,
  })
  for (const writer of [build, build.prepareBuild, adoption, adoption.adopt, store.saveBuilt])
    expect(Reflect.get(writer, durableClockOf)).toBe(clock)
})

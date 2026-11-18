import { type AppDrainExemption, digestAppliedCommit, type GroupKey } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { entryCapability } from '../src/entry-capability.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import type { RegistryHandleAccess } from '../src/registry/types.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'

type Exemption = {
  id: string
  key: GroupKey
  transition: string
  scope: { kind: 'source'; key: GroupKey }
  cause: 'abandon'
  at: number
}
type Drain = {
  abandon(params: {
    exemption: Exemption
    drop?: { frameID: string; topicID: string; position: string }
  }): Promise<void>
  exemptions(key: GroupKey): Promise<Array<Exemption>>
  listAppDrainNotices(): Promise<Array<{ id: string; exemption: Exemption }>>
  ackAppDrainNotice(id: string): Promise<void>
}
function drain(access: RegistryHandleAccess): Drain {
  for (const name of ['abandon', 'exemptions', 'listAppDrainNotices', 'ackAppDrainNotice'])
    expect(access.pending).toHaveProperty(name, expect.any(Function))
  return access.pending as typeof access.pending & Drain
}
function exemption(key: GroupKey, transition = 'transition'): Exemption {
  return {
    id: 'give-up',
    key,
    transition,
    scope: { kind: 'source', key },
    cause: 'abandon',
    at: 17,
  }
}

for (const mode of ['real-mls', 'double'] as const) {
  describe(`app drain exemptions (${mode})`, () => {
    async function run(
      fn: (group: Awaited<ReturnType<typeof createRegistryCryptoGroup>>) => Promise<void>,
    ) {
      const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
        backgroundMaintenance: 'gated',
      })
      try {
        await fn(group)
      } finally {
        await group.close()
      }
    }
    test('abandon writes exemption and notice atomically', () =>
      run(async (group) => {
        const pending = drain(group.access())
        const before = await group.fixture().inspectRows()
        const fault = group.fixture().armNextWorkFault('after-first-write')
        await expect(pending.abandon({ exemption: exemption(group.key) })).rejects.toThrow()
        await fault.mutationID
        expect(await group.fixture().inspectRows()).toEqual(before)
        expect(await pending.exemptions(group.key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([])
      }))
    test('drop-frame marks done and covers cursor in the same write', () =>
      run(async (group) => {
        drain(group.access())
        const bytes = await group.sender.handle.encrypt({
          plaintext: new TextEncoder().encode(
            JSON.stringify({
              v: 2,
              payload: { typ: 'event', prc: 'posted', data: { text: 'drop' } },
            }),
          ),
        })
        const { frameID } = await import('@kumiai/rpc')
        const drop = {
          frameID: frameID('app-topic', bytes),
          topicID: 'app-topic',
          position: '000000000002',
        }
        const before = await group.fixture().inspectRows()
        const fault = group.fixture().armNextWorkFault('after-first-write')
        const row: AppDrainExemption = {
          ...exemption(group.key),
          cause: 'drop-frame',
          scope: {
            kind: 'occurrence',
            topicID: drop.topicID,
            position: drop.position,
            frameID: drop.frameID,
          },
        }
        await expect(group.access().pending.abandon({ exemption: row, drop })).rejects.toThrow()
        await fault.mutationID
        expect(await group.fixture().inspectRows()).toEqual(before)
        expect(
          await group.fixture().device.groups.ports(group.key).cursor.load('app-topic'),
        ).toBeNull()
        await group.access().pending.abandon({ exemption: row, drop })
        expect(await group.fixture().device.groups.ports(group.key).cursor.load('app-topic')).toBe(
          drop.position,
        )
        // Clearing transport removes cursors, but the durable done marker still refuses this exact frame.
        const life = await group.fixture().device.groups.load(group.key.groupID)
        await group
          .fixture()
          .device.groups.transition(
            { groupID: group.key.groupID, mutationID: crypto.randomUUID(), expected: life },
            async (stores) => stores.incarnation(group.key.incarnation).clearTransport(),
          )
        expect(
          await group.access().openBatch([
            {
              ciphertext: bytes,
              frame: {
                ...group.key,
                id: drop.frameID,
                topicID: drop.topicID,
                position: drop.position,
                protocol: 'chat',
                segment: 1,
              },
            },
          ]),
        ).toMatchObject([{ kind: 'refused', reason: 'duplicate' }])
        const later = await group.access().openBatch([
          {
            ciphertext: bytes,
            frame: {
              ...group.key,
              id: drop.frameID,
              topicID: drop.topicID,
              position: '000000000003',
              protocol: 'chat',
              segment: 1,
            },
          },
        ])
        expect(later[0]?.kind, JSON.stringify(later)).toBe('opened')
      }))
    test('drop cannot advance a cursor past earlier saved plaintext', () =>
      run(async (group) => {
        const { encodeEventFrame } = await import('@kumiai/broadcast')
        const { frameID } = await import('@kumiai/rpc')
        const ciphertext = await group.sender.handle.encrypt({
          plaintext: encodeEventFrame({ prc: 'posted', data: { text: 'earlier' } }),
        })
        const frame = {
          ...group.key,
          id: frameID('app-topic', ciphertext),
          topicID: 'app-topic',
          position: '000000000001',
          protocol: 'chat',
          segment: 1,
        }
        const opened = await group.access().openBatch([{ ciphertext, frame }])
        expect(opened[0]?.kind, JSON.stringify(opened)).toBe('opened')
        const drop = { frameID: 'later', topicID: 'app-topic', position: '000000000002' }
        const row: AppDrainExemption = {
          ...exemption(group.key),
          cause: 'drop-frame',
          scope: { kind: 'occurrence', ...drop },
        }
        await expect(group.access().pending.abandon({ exemption: row, drop })).rejects.toThrow()
        expect(
          await group.fixture().device.groups.ports(group.key).cursor.load('app-topic'),
        ).toBeNull()
        expect(await group.access().pending.list()).toMatchObject([{ frame }])
        expect(await group.access().pending.exemptions(group.key)).toEqual([])
        expect(await group.access().pending.listAppDrainNotices()).toEqual([])
      }))
    test('dropping a poisoned occurrence keeps the same ciphertext pending at a later position', () =>
      run(async (group) => {
        const { encodeEventFrame } = await import('@kumiai/broadcast')
        const { frameID } = await import('@kumiai/rpc')
        const ciphertext = await group.sender.handle.encrypt({
          plaintext: encodeEventFrame({ prc: 'posted', data: { text: 'later' } }),
        })
        const frame = {
          ...group.key,
          id: frameID('app-topic', ciphertext),
          topicID: 'app-topic',
          position: '000000000005',
          protocol: 'chat',
          segment: 1,
        }
        expect(await group.access().openBatch([{ ciphertext, frame }])).toMatchObject([
          { kind: 'opened' },
        ])
        const groups = group.fixture().device.groups
        const drop = { frameID: frame.id, topicID: frame.topicID, position: '000000000002' }
        await groups.transition(
          {
            groupID: group.key.groupID,
            mutationID: crypto.randomUUID(),
            expected: await groups.load(group.key.groupID),
          },
          async (stores) => {
            await stores.incarnation(group.key.incarnation).pending.poison([
              {
                frame: { ...frame, position: drop.position },
                reason: 'malformed-plaintext',
                keyConsumed: true,
              },
            ])
          },
        )
        await group.access().pending.abandon({
          exemption: {
            ...exemption(group.key),
            cause: 'drop-frame',
            scope: { kind: 'occurrence', ...drop },
          },
          drop,
        })
        expect(await group.access().pending.list()).toMatchObject([{ frame }])
        const capability = entryCapability(groups)
        if (capability === null) throw new Error('Missing entry capability')
        expect(
          await capability.read(group.key.groupID, (reads) =>
            reads.appFrame(group.key.incarnation, frame.id),
          ),
        ).toMatchObject({ poison: null, pending: { frame } })
      }))
    test('a surviving notice without an exemption makes replay a no-op', () =>
      run(async (group) => {
        const pending = group.access().pending
        const row = exemption(group.key)
        await pending.abandon({ exemption: row })
        const groups = group.fixture().device.groups
        await groups.transition(
          {
            groupID: group.key.groupID,
            mutationID: crypto.randomUUID(),
            expected: await groups.load(group.key.groupID),
          },
          async (stores) => {
            // A persisted crash window from a store predating adoption tombstones.
            stores.tx.rows['app-drain-exemption']?.clear()
          },
        )
        expect(await pending.exemptions(group.key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([{ id: row.id, exemption: row }])
        const before = await group.fixture().inspectRows()
        await expect(pending.abandon({ exemption: { ...row, at: 99 } })).rejects.toThrow(
          'Conflicting app drain exemption',
        )
        await pending.abandon({ exemption: row })
        expect(await pending.exemptions(group.key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([{ id: row.id, exemption: row }])
        expect(await group.fixture().inspectRows()).toEqual(before)
      }))
    test('incarnation deletion removes adopted-transition tombstones', () =>
      run(async (group) => {
        const adoption = await group.prepareAppDrainAdoption()
        await group
          .access()
          .pending.abandon({ exemption: exemption(group.key, adoption.transition) })
        await adoption.adopt()
        expect((await group.fixture().inspectRows())['app-drain-adopted']?.size).toBe(1)
        await group.fixture().registry.delete(group.key)
        expect((await group.fixture().inspectRows())['app-drain-adopted']?.size).toBe(0)
      }))
    test.each(['before read', 'inside read'] as const)(
      'exemptions refuses a revoked source binding %s',
      (when) =>
        run(async (group) => {
          const pending = group.access().pending
          await pending.abandon({ exemption: exemption(group.key) })
          const { control } = registrySourceExecutor(group.fixture().registry)
          const invalidate = () => control.invalidate(group.key, new Error('revoked source'))
          const capability = entryCapability(group.fixture().device.groups)
          if (capability === null) throw new Error('Missing entry capability')
          let readsStarted = 0
          const read = capability.read.bind(capability)
          vi.spyOn(capability, 'read').mockImplementation((groupID, fn) => {
            readsStarted++
            return read(groupID, (reads) => {
              if (when === 'inside read') invalidate()
              return fn(reads)
            })
          })
          if (when === 'before read') invalidate()
          try {
            await expect(pending.exemptions(group.key)).rejects.toThrow()
            expect(readsStarted).toBe(when === 'before read' ? 0 : 1)
          } finally {
            vi.restoreAllMocks()
          }
        }),
    )
    test('a mismatched source key refuses before any decision or notice write', () =>
      run(async (group) => {
        const pending = drain(group.access())
        const other = { ...group.key, incarnation: 2 }
        await expect(pending.abandon({ exemption: exemption(other) })).rejects.toThrow()
        await expect(pending.exemptions(other)).rejects.toThrow()
        expect(await pending.exemptions(group.key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([])
      }))
    test('transport clearing keeps exemptions and notices', () =>
      run(async (group) => {
        const pending = drain(group.access())
        const row = exemption(group.key)
        await pending.abandon({ exemption: row })
        const life = await group.fixture().device.groups.load(group.key.groupID)
        await group
          .fixture()
          .device.groups.transition(
            { groupID: group.key.groupID, mutationID: crypto.randomUUID(), expected: life },
            async (stores) => stores.incarnation(group.key.incarnation).clearTransport(),
          )
        expect(await pending.exemptions(group.key)).toEqual([row])
        expect(await pending.listAppDrainNotices()).toEqual([{ id: row.id, exemption: row }])
      }))
    test('adoption deletes the exemption of its transition', () =>
      run(async (group) => {
        const pending = drain(group.access())
        const commit = await group.prepareCommit()
        const row = exemption(group.key, digestAppliedCommit(commit))
        const other = { ...row, id: 'other', transition: 'other-transition' }
        await pending.abandon({ exemption: row })
        await pending.abandon({ exemption: other })
        const { applyManagedCommit } = await import('./fixtures/managed-commit.js')
        await applyManagedCommit(group.fixture(), group.access(), commit)
        expect(await pending.exemptions(group.key)).toEqual([other])
      }))
    test('notice survives incarnation retirement', () =>
      run(async (group) => {
        const pending = drain(group.access())
        const row = exemption(group.key)
        await pending.abandon({ exemption: row })
        await group.fixture().registry.delete(group.key)
        const notices = await pending.listAppDrainNotices()
        const lifetime = await group.fixture().device.groups.load(group.key.groupID)
        expect(notices).toEqual([
          { id: row.id, exemption: row },
          {
            id: expect.any(String),
            exemption: {
              id: expect.any(String),
              key: group.key,
              transition: lifetime?.mutationID,
              scope: { kind: 'source', key: group.key },
              cause: 'delete',
              at: expect.any(Number),
            },
          },
        ])
        const restarted = await group.fixture().reopen()
        try {
          const groups = restarted.device.groups
          expect(groups).toHaveProperty('listAppDrainNotices', expect.any(Function))
          expect(groups).toHaveProperty('ackAppDrainNotice', expect.any(Function))
          const read = Reflect.get(groups, 'listAppDrainNotices') as (
            groupID: string,
          ) => Promise<unknown>
          const ack = Reflect.get(groups, 'ackAppDrainNotice') as (
            groupID: string,
            id: string,
          ) => Promise<void>
          expect(await read(group.key.groupID)).toEqual(notices)
          await ack(group.key.groupID, row.id)
          expect(await read(group.key.groupID)).toEqual(notices.slice(1))
          for (const notice of notices.slice(1)) await ack(group.key.groupID, notice.id)
          expect(await read(group.key.groupID)).toEqual([])
        } finally {
          await restarted.close()
        }
      }))
    test('adoption deletes exemption, crash before ack, notice replays full payload', () =>
      run(async (group) => {
        const pending = drain(group.access())
        const commit = await group.prepareCommit()
        const row = exemption(group.key, digestAppliedCommit(commit))
        await pending.abandon({ exemption: row })
        const { applyManagedCommit } = await import('./fixtures/managed-commit.js')
        await applyManagedCommit(group.fixture(), group.access(), commit)
        await group.reopen()
        const restored = drain(group.access())
        expect(await restored.exemptions(group.key)).toEqual([])
        expect(await restored.listAppDrainNotices()).toEqual([{ id: row.id, exemption: row }])
        await restored.ackAppDrainNotice('missing')
        await restored.ackAppDrainNotice(row.id)
        await restored.ackAppDrainNotice(row.id)
        expect(await restored.listAppDrainNotices()).toEqual([])
      }))
  })
}

for (const host of ['simple', 'transactional'] as const) {
  test(`portable adoption deletes only its transition in the state write; notice survives restart (${host})`, async () => {
    const { createRealGroup, persistedTestAccess, testGroupMLSDependencies } = await import(
      './fixtures/real-group.js'
    )
    const { createTransactionalStore, createTransactionalAccess } = await import(
      './fixtures/transactional-access.js'
    )
    const { createGroupCrypto } = await import('../src/crypto.js')
    const { createGroupMLS } = await import('../src/mls.js')
    const { commitKeyRotation } = await import('@kumiai/mls')
    const { testAdmission } = await import('./fixtures/admission.js')
    const group = await createRealGroup(1, `portable-drain-${host}`)
    const member = group.members[0]
    if (member === undefined) throw new Error('Missing member')
    const store = createTransactionalStore(member.handle)
    const tx = await createTransactionalAccess(member, store)
    const access =
      host === 'transactional'
        ? tx.access
        : persistedTestAccess(
            {
              handle: () => member.handle,
              adopt: (next) => {
                member.handle = next
              },
            },
            store,
          )
    const crypto = createGroupCrypto({ access, pending: tx.pending })
    const mls = createGroupMLS({
      ...testGroupMLSDependencies(access, store.control),
      identity: member.identity,
      entrySlot: member.slot,
    })
    const rotation = await commitKeyRotation(group.committer.handle)
    const key = { groupID: member.handle.groupID, incarnation: 1 }
    const row = exemption(key, digestAppliedCommit(rotation.commitMessage))
    const other = { ...row, id: 'other', transition: 'other' }
    await crypto.pending.abandon({ exemption: row })
    await crypto.pending.abandon({ exemption: other })
    store.beforeWrite = () => {
      throw new Error('adoption rollback')
    }
    await expect(
      mls.processCommit({ commit: rotation.commitMessage, context: {}, admission: testAdmission }),
    ).rejects.toThrow('adoption rollback')
    expect(await crypto.pending.exemptions(key)).toEqual([row, other])
    store.beforeWrite = undefined
    expect(
      await mls.processCommit({
        commit: rotation.commitMessage,
        context: {},
        admission: testAdmission,
      }),
    ).toMatchObject({ applied: true })
    const restarted = await createTransactionalAccess(member, await store.fork())
    const pending = createGroupCrypto({
      access: restarted.access,
      pending: restarted.pending,
    }).pending
    expect(await pending.exemptions(key)).toEqual([other])
    await pending.abandon({ exemption: row })
    expect(await pending.exemptions(key)).toEqual([other])
    expect(await pending.listAppDrainNotices()).toEqual([
      { id: row.id, exemption: row },
      { id: other.id, exemption: other },
    ])
    await pending.ackAppDrainNotice(row.id)
    await pending.abandon({ exemption: row })
    expect(await pending.exemptions(key)).toEqual([other])
    expect(await pending.listAppDrainNotices()).toEqual([{ id: other.id, exemption: other }])
  })
}

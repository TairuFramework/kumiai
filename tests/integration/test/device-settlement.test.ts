import { RequestError } from '@enkaku/client'
import { EnkakuErrors } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import { createDevice } from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { HubProtocolError } from '@kumiai/hub-client'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { commitLedgerEntries, removeMember, signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { toB64U } from '@sozai/codec'
import { getLogger } from '@sozai/log'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

for (const operation of ['commit', 'remove', 'invite'] as const) {
  test(`installed ${operation} resolves while an older loss hook fails and retries`, async () => {
    const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
    const storage = await createMemoryDeviceWorld().open()
    const identity = await deviceIdentity()
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: () => wire.openTransport(),
    }
    let inject = false
    let refuse = true
    const logger = getLogger('installed-settlement')
    const warnings = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    cleanup.push(async () => {
      warnings.mockRestore()
    })
    const commitLost = vi.fn(async () => {
      if (refuse) throw new RangeError('app refuses settlement')
    })
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity,
      storage,
      logger,
      hooks: {
        commitLost,
        stateChanged: async (tx, change) => {
          if (!inject || change.cause !== 'ownCommit') return
          inject = false
          const row = await (await storage.store(tx)).get(change.after.groupID)
          const records = (await storage.device(tx)).groups
          const current = await records.get(change.after.groupID)
          if (row == null || row.deleted || current == null) throw new Error('Missing state')
          const journal = new TextEncoder().encode(
            JSON.stringify({
              version: 1,
              kind: 'invite',
              candidate: { ...row.serialized, mlsState: toB64U(row.serialized.mlsState) },
              added: ['did:example:missing'],
              removed: [],
            }),
          )
          expect(
            await records.replace({
              ...current,
              receipts: [
                ...current.receipts,
                { publishID: 'older', outcome: 'lost', kind: 'invite', bodies: [], journal },
              ],
            }),
          ).toBe(true)
        },
      },
    })
    cleanup.push(() => alice.dispose())
    const bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    cleanup.push(() => bob.dispose())
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
    await bob.join(await a.invite((await bob.prepareJoin()).request))
    const carol = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    cleanup.push(() => carol.dispose())
    const request = await carol.prepareJoin()
    const token = await signLedgerEntry({
      identity,
      entry: { type: 'app.value', groupID: a.id, subject: identity.id, value: true },
    })
    inject = true
    if (operation === 'invite') {
      const invite = await a.invite(request.request)
      expect((await carol.join(invite)).id).toBe(a.id)
    } else if (operation === 'remove') await expect(a.remove(bob.did)).resolves.toBeUndefined()
    else
      await expect(
        a.commit({
          build: async ({ group }) => ({
            kind: 'ledger',
            result: await commitLedgerEntries({ group, identity, tokens: [token] }),
          }),
        }),
      ).resolves.toBeUndefined()
    expect(commitLost).toHaveBeenCalled()
    expect(warnings).toHaveBeenCalled()
    expect(alice.failedGroups()).toEqual([])
    refuse = false
    await vi.waitFor(
      async () =>
        expect((await (await storage.device(storage.base)).groups.get(a.id))?.receipts).toEqual([]),
      { timeout: 20_000 },
    )
    expect(alice.failedGroups()).toEqual([])
  }, 60_000)
}

for (const interruption of ['throwing hook', 'lost reply', 'refusal'] as const) {
  test(`a commit rejected by a ${interruption} settles without another command`, async () => {
    const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
    const identity = await deviceIdentity()
    const { adapter } = wire.connect(identity)
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: () => wire.openTransport(),
    }
    let armed = false
    const publish = adapter.publish.bind(adapter)
    vi.spyOn(adapter, 'publish').mockImplementation(async (params: HubPublishParams) => {
      if (!armed || params.publishID == null || interruption === 'throwing hook')
        return publish(params)
      armed = false
      if (interruption === 'lost reply') await publish(params)
      throw new RequestError(
        EnkakuErrors.params(interruption === 'refusal' ? 'INVALID_MESSAGE' : 'HANDLER_FAILED', {
          message: interruption,
        }),
      )
    })
    const admitted: Array<string> = []
    const installed: Array<string | undefined> = []
    const storage = await createMemoryDeviceWorld().open()
    const alice = await createDevice({
      ...common,
      identity,
      storage,
      hubs: { acquire: () => adapter },
      hooks: {
        admitCommit: async (_tx, notice) => {
          admitted.push(notice.publishID)
        },
        stateChanged: async (_tx, change) => {
          if (change.cause !== 'ownCommit') return
          if (armed && interruption === 'throwing hook') {
            armed = false
            throw new RangeError(interruption)
          }
          installed.push(change.publishID)
        },
      },
    })
    cleanup.push(() => alice.dispose())
    const bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    cleanup.push(() => bob.dispose())
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
    const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
    const { epoch } = await a.snapshot()
    const token = await signLedgerEntry({
      identity,
      entry: { type: 'app.value', groupID: a.id, subject: identity.id, value: true },
    })
    armed = true
    await expect(a.commitLedger({ tokens: [token] })).rejects.toThrow(interruption)
    await vi.waitFor(async () => expect((await a.snapshot()).epoch).toBe(epoch + 1), {
      timeout: 20_000,
    })
    await vi.waitFor(async () => expect((await b.snapshot()).epoch).toBe(epoch + 1), {
      timeout: 20_000,
    })
    await vi.waitFor(async () =>
      expect(await (await storage.group(storage.base, a.id)).commitJournal.get()).toBeNull(),
    )
    expect(admitted).toHaveLength(interruption === 'refusal' ? 3 : 2)
    expect(admitted.at(-1)).toBe(admitted[1])
    expect(installed).toEqual([...new Set(admitted)])
    expect(alice.failedGroups()).toEqual([])
  }, 60_000)
}

test.each([2, 5])(
  'an anchored commit is installed after %s wrong replies of the hub that stored it',
  async (wrongReplies) => {
    const wire = wireFixture(cleanup, { authorize: () => true })
    const identity = await deviceIdentity()
    const { adapter } = wire.connect(identity)
    const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
    const storage = await createMemoryDeviceWorld().open()
    const installed: Array<string | undefined> = []
    const failed = vi.fn()
    const device = await createDevice({
      identity,
      storage,
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519', bytes: key.publicKey }),
        signController: async () => null,
      },
      hubs: { acquire: () => adapter },
      hooks: {
        stateChanged: async (_tx, change) => {
          if (change.cause === 'ownCommit') installed.push(change.publishID)
        },
      },
    })
    cleanup.push(() => device.dispose())
    device.events.on('groupFailed', failed)
    const group = await device.createGroup({ hub: 'https://hub.example/', anchored: true })
    await vi.waitFor(() => expect(group.health().activation).toBe('active'), 20_000)
    const { epoch } = await group.snapshot()
    const answers: Array<{ at: number; publishID: string; sequenceID: string }> = []
    const publish = adapter.publish.bind(adapter)
    vi.spyOn(adapter, 'publish').mockImplementation(async (params: HubPublishParams) => {
      const result = await publish(params)
      if (params.publishID == null || !('expectedHead' in params)) return result
      answers.push({ at: performance.now(), publishID: params.publishID, ...result })
      if (answers.length > wrongReplies) return result
      throw new HubProtocolError({
        procedure: 'hub/v1/publish',
        message: 'Invalid hub/v1/publish response',
        issues: [],
      })
    })
    const token = await signLedgerEntry({
      identity,
      entry: { type: 'app.value', groupID: group.id, subject: identity.id, value: true },
    })
    await expect(group.commitLedger({ tokens: [token] })).rejects.toMatchObject({
      reason: 'COMMIT_OUTCOME_UNKNOWN',
      cause: expect.any(HubProtocolError),
    })
    await vi.waitFor(async () => {
      expect((await group.snapshot()).epoch).toBe(epoch + 1)
      expect(group.health()).toMatchObject({ running: true, activation: 'active' })
    }, 40_000)
    expect(await (await storage.group(storage.base, group.id)).commitJournal.get()).toBeNull()
    expect(answers).toHaveLength(wrongReplies + 1)
    expect(new Set(answers.map(({ publishID }) => publishID))).toEqual(new Set(installed))
    expect(new Set(answers.map(({ sequenceID }) => sequenceID)).size).toBe(1)
    const elapsed = (answers.at(-1)?.at ?? 0) - (answers[0]?.at ?? 0)
    if (wrongReplies === 5) expect(elapsed).toBeGreaterThan(500)
    expect(failed).not.toHaveBeenCalled()
  },
  60_000,
)

for (const custom of [false, true]) {
  test(`a real competing removal rejects a ${custom ? 'custom commit' : 'remove'} rebuild with CommitLostError`, async () => {
    const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
    const identity = await deviceIdentity()
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: () => wire.openTransport(),
    }
    const storage = await createMemoryDeviceWorld().open()
    const alice = await createDevice({ hubs: unpacedHubs(), ...common, identity, storage })
    const bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    const carol = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    cleanup.push(
      () => alice.dispose(),
      () => bob.dispose(),
      () => carol.dispose(),
    )
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
    const b = await bob.join(
      await a.invite((await bob.prepareJoin()).request, { permission: 'admin' }),
    )
    await carol.join(await a.invite((await carol.prepareJoin()).request))
    await vi.waitFor(async () => expect((await b.snapshot()).members).toHaveLength(3), {
      timeout: 20_000,
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const publish = wire.store.publish.bind(wire.store)
    let pause = true
    wire.store.publish = async (params) => {
      if (
        pause &&
        normalizeDID(params.senderDID) === normalizeDID(identity.id) &&
        params.publishID != null
      ) {
        pause = false
        entered.resolve()
        await release.promise
      }
      return await publish(params)
    }
    const pending = custom
      ? a.commit({
          build: async ({ group }) => {
            const leafIndex = group.findMemberLeafIndex(carol.did)
            if (leafIndex == null) throw new Error('Member not found')
            return { kind: 'remove', result: await removeMember({ group, identity, leafIndex }) }
          },
        })
      : a.remove(carol.did)
    const outcome = pending.catch((error: unknown) => error)
    try {
      await entered.promise
      await b.remove(carol.did)
    } finally {
      release.resolve()
    }
    expect(await outcome).toMatchObject({
      name: 'CommitLostError',
      cause: { message: 'Member not found' },
    })
    expect((await (await storage.device(storage.base)).groups.get(a.id))?.receipts).toEqual([])
  }, 60_000)
}

test('every durable loss settlement write preserves effects with an open own commit', async () => {
  let boundaries = 0
  for (let boundary = 0; boundary <= boundaries; boundary++) {
    const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
    const world = createMemoryDeviceWorld()
    const storage = await world.open()
    const identity = await deviceIdentity()
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: () => wire.openTransport(),
    }
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    const interrupted = createCrashingStorage(storage)
    let bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity,
      storage: interrupted.storage,
    })
    const carol = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
    const b = await bob.join(
      await a.invite((await bob.prepareJoin()).request, { permission: 'admin' }),
    )
    await carol.join(await a.invite((await carol.prepareJoin()).request))
    await vi.waitFor(async () => expect((await b.snapshot()).members).toHaveLength(3), {
      timeout: 20_000,
    })
    const groupPort = interrupted.storage.group
    let arm = true
    interrupted.storage.group = async (scope, groupID) => {
      const ports = await groupPort(scope, groupID)
      return {
        ...ports,
        commitJournal: {
          ...ports.commitJournal,
          put: async (entry) => {
            if (arm) {
              arm = false
              interrupted.crashAfter(1)
            }
            await ports.commitJournal.put(entry)
          },
        },
      }
    }
    await b.remove(carol.did).catch(() => {})
    try {
      expect(await (await storage.group(storage.base, a.id)).commitJournal.get()).not.toBeNull()
      await bob.dispose().catch(() => {})
      const token = await signLedgerEntry({
        identity,
        entry: { type: 'app.value', groupID: a.id, subject: bob.did, value: true },
      })
      await a.commitLedger({ tokens: [token] })
      const crash = createCrashingStorage(await world.open())
      if (boundary > 0) crash.crashAfter(boundary)
      const hook = async (tx: MemoryScope) => {
        const hubs = (await storage.device(tx)).hubs
        const prior = await hubs.getServerDID('settled-effect')
        expect(
          await hubs.setServerDID({
            hubURL: 'settled-effect',
            expected: prior,
            serverDID: String(Number(prior ?? '0') + 1),
          }),
        ).toBe(true)
      }
      const hooks = {
        commitLost: hook,
      }
      const initial = crash.writes()
      bob = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity,
        storage: crash.storage,
        hooks,
      }).catch(async () => {
        return await createDevice({
          hubs: unpacedHubs(),
          ...common,
          identity,
          storage: await world.open(),
          hooks,
        })
      })
      await vi.waitFor(
        async () => {
          if (boundary > 0 && crash.writes() >= initial + boundary) return
          const record = await (await storage.device(storage.base)).groups.get(a.id)
          expect(record?.receipts).toEqual([])
          expect(await (await storage.group(storage.base, a.id)).commitJournal.get()).toBeNull()
          expect(
            await (await storage.device(storage.base)).hubs.getServerDID('settled-effect'),
            JSON.stringify({
              boundary,
              status: record?.status,
              failures: bob.failedGroups().map((entry) => String(entry.error)),
            }),
          ).toBe('1')
        },
        { timeout: 20_000 },
      )
      if (boundary === 0) boundaries = crash.writes() - initial
      const durable = await (await storage.device(storage.base)).groups.get(a.id)
      const effect = await (await storage.device(storage.base)).hubs.getServerDID('settled-effect')
      if (effect === '1') expect(durable?.receipts).toEqual([])
      await bob.dispose().catch(() => {})
      bob = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity,
        storage: await world.open(),
        hooks,
      })
      await vi.waitFor(
        async () => {
          expect(
            await (await storage.device(storage.base)).hubs.getServerDID('settled-effect'),
          ).toBe('1')
          expect((await (await storage.device(storage.base)).groups.get(a.id))?.receipts).toEqual(
            [],
          )
        },
        { timeout: 20_000 },
      )
    } finally {
      await Promise.allSettled([bob.dispose(), alice.dispose(), carol.dispose()])
    }
  }
  expect(boundaries).toBeGreaterThan(0)
}, 180_000)

test('rejoin clears a stalled encrypted message from the previous membership', async () => {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const common = {
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols: { app: { ping: { type: 'event' as const, retain: 'log' as const } } },
    handlers: () => ({ app: { ping: async () => {} } }),
    createHubTransport: () => wire.openTransport(),
  }
  const alice = await createDevice({
    hubs: unpacedHubs(),
    ...common,
    identity: await deviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
  })
  const storage = await createMemoryDeviceWorld().open()
  const store = storage.store
  let refuse = false
  storage.store = async (scope) => {
    if (refuse) throw new Error('opened message storage unavailable')
    return await store(scope)
  }
  const bob = await createDevice({
    hubs: unpacedHubs(),
    ...common,
    identity: await deviceIdentity(),
    storage,
  })
  cleanup.push(
    () => alice.dispose(),
    () => bob.dispose(),
  )
  const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
  const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
  await b.protocol('app').dispatch('ping')
  refuse = true
  await a.protocol('app').dispatch('ping')
  await vi.waitFor(() => expect(b.stalledFrames()).toHaveLength(1), { timeout: 20_000 })
  await a.remove(bob.did)
  refuse = false
  expect(await bob.join(await a.invite((await bob.prepareJoin()).request))).toBe(b)
  expect(b.stalledFrames()).toEqual([])
  await b.protocol('app').dispatch('ping')
}, 60_000)

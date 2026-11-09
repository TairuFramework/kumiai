import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  GroupHandle,
  type KeyPackageBundle,
  processWelcome,
} from '@kumiai/mls'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createGroupCrypto } from '../src/crypto.js'
import { deviceEntryCapability } from '../src/device-entry-capability.js'
import { entryCapability } from '../src/entry-capability.js'
import { createMemoryPackageStores } from '../src/memory-package-stores.js'
import { ReentrantOwnershipError } from '../src/persistence-errors.js'
import type { PackageUse } from '../src/persistence-types.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { deferred } from '../src/runtime.js'
import { drainRegistryMaintenance } from '../src/testing.js'
import { observeKDF } from './fixtures/crypto-primitives.js'
import { createDevicePackages, provisionDevicePackage } from './fixtures/device-packages.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import {
  createGatedRegistryFixture,
  createRegistryFixture,
  type RegistryFixture,
} from './fixtures/registry.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { flushReady } from './fixtures/source-executor.js'

afterEach(() => vi.restoreAllMocks())

async function invitation(fixture: RegistryFixture, groupID: string, bundle: KeyPackageBundle) {
  const author = randomIdentity()
  const options = fixture.environment.options
  const { group } = await createGroup({ identity: author, groupID, ...options })
  const { invite } = await createInvite({
    group,
    identity: author,
    recipientDID: fixture.identity.id,
    permission: 'admin',
  })
  const added = await commitInvite({ group, invite, keyPackage: bundle.publicPackage })
  const joined = await processWelcome({
    identity: fixture.identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    ratchetTree: added.newGroup.state.ratchetTree,
    options,
  })
  return joined.group
}

async function aliases(mode: 'real-mls' | 'double') {
  const fixture = await createRegistryFixture({ mode, setup: 'empty', groupID: 'welcome-A' })
  const bundle = await createKeyPackageBundle({
    identity: fixture.identity,
    ...fixture.environment.options,
  })
  const uses: Array<PackageUse> = []
  for (const sourceID of ['A', 'B']) {
    uses.push(
      await provisionDevicePackage({
        device: fixture.device,
        options: fixture.environment.options,
        identity: fixture.identity,
        sourceID,
        kind: 'ordinary',
        bundle,
      }),
    )
  }
  Object.assign(
    fixture.packages,
    createDevicePackages(
      fixture.device,
      ['A', 'B', 'C'].map((sourceID) => ({ sourceID, kind: 'ordinary' as const })),
    ),
  )
  const candidates = await Promise.all(
    ['welcome-A', 'welcome-B'].map(async (groupID) =>
      registryHandle({
        mode,
        handle: await invitation(fixture, groupID, bundle),
        options: fixture.environment.options,
      }),
    ),
  )
  const stores = ['A', 'B', 'C'].map(
    (sourceID) => createMemoryPackageStores({ device: fixture.device, sourceID }).ordinary,
  )
  const cleanup = () => {
    const entry = deviceEntryCapability(fixture.device)
    if (entry === null) throw new Error('Missing device capability')
    return entry.read((stores) => stores.cleanup.list())
  }
  const [candidateA, candidateB] = candidates
  const [useA, useB] = uses
  const [storeA, storeB, storeC] = stores
  if (
    candidateA === undefined ||
    candidateB === undefined ||
    useA === undefined ||
    useB === undefined ||
    storeA === undefined ||
    storeB === undefined ||
    storeC === undefined
  )
    throw new Error('Missing aliases')
  return {
    fixture,
    candidates: [candidateA, candidateB] as const,
    uses: [useA, useB] as const,
    stores: [storeA, storeB, storeC] as const,
    cleanup,
  }
}

for (const mode of ['real-mls', 'double'] as const) {
  describe(`Welcome package exclusion (${mode})`, () => {
    test.each(['race', 'sequential'] as const)(
      'source aliases cannot install one ordinary ref into two groups (%s)',
      async (order) => {
        const { fixture, candidates, uses, stores, cleanup } = await aliases(mode)
        try {
          const owner = fixture.registry
          const install = (index: 0 | 1) =>
            owner.seed(candidates[index], { packageUse: uses[index] })
          const results =
            order === 'race'
              ? await Promise.allSettled([install(0), install(1)])
              : [
                  await install(0).then((value) => ({ status: 'fulfilled' as const, value })),
                  await install(1).then(
                    (value) => ({ status: 'fulfilled' as const, value }),
                    (reason) => ({ status: 'rejected' as const, reason }),
                  ),
                ]
          expect(
            results.filter((result) => result.status === 'fulfilled'),
            'only one installation wins',
          ).toHaveLength(1)
          const winner = results.find((result) => result.status === 'fulfilled')
          if (winner?.status !== 'fulfilled') throw new Error('Missing winner')
          for (const store of stores) {
            expect(await store.receipt(uses[0].ref)).toEqual({ groupID: winner.value.groupID })
            expect(await store.list(fixture.identity.id)).toEqual([])
          }
          const loserID = winner.value.groupID === 'welcome-A' ? 'welcome-B' : 'welcome-A'
          expect(await fixture.device.groups.load(loserID)).toBeNull()
          expect(await fixture.device.groups.loadTrust(loserID)).toBeNull()
          expect(
            await fixture.device.groups.loadState({ groupID: loserID, incarnation: 1 }),
          ).toBeNull()
          expect(results.find((result) => result.status === 'rejected')).toMatchObject({
            reason: { name: 'SeedAdmissionRefusedError', reason: 'package-consumed' },
          })
          expect(await cleanup()).toEqual([
            {
              ...uses[winner.value.groupID === 'welcome-A' ? 0 : 1],
              id: JSON.stringify([
                'welcome-cleanup',
                fixture.identity.id,
                winner.value.groupID === 'welcome-A' ? 'A' : 'B',
                uses[0].ref,
              ]),
              ownerDID: fixture.identity.id,
              groupID: winner.value.groupID,
              notAfter: expect.any(Number),
            },
          ])
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['after-first-write', 'before-commit'] as const)(
      'Welcome write failure burns nothing (%s)',
      async (point) => {
        const { fixture, candidates, uses, stores, cleanup } = await aliases(mode)
        try {
          const owner = fixture.registry
          await fixture.device.groups.load('welcome-A')
          const before = await fixture.inspectRows()
          fixture.armNextWorkFault(point)
          await expect(owner.seed(candidates[0], { packageUse: uses[0] })).rejects.toThrow(
            `Injected ${point} failure`,
          )
          expect(await fixture.inspectRows()).toEqual(before)
          expect(await stores[0].receipt(uses[0].ref)).toBeNull()
          expect(await stores[0].list(fixture.identity.id)).toHaveLength(1)
          expect(await cleanup()).toEqual([])
          expect(await owner.seed(candidates[1], { packageUse: uses[1] })).toEqual({
            groupID: 'welcome-B',
            incarnation: 1,
          })
          expect(await stores[0].receipt(uses[0].ref)).toEqual({ groupID: 'welcome-B' })
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['commit', 'rollback'] as const)(
      'ambiguous Welcome fences competitors until both-owner proof (%s)',
      async (outcome) => {
        const { fixture, candidates, uses, stores } = await aliases(mode)
        const owner = fixture.registry
        const fault = fixture.armNextWorkFault('pending')
        let firstDone = false
        let secondDone = false
        let deviceDone = false
        let groupDone = false
        let hooks = 0
        fixture.onPhase('hook', () => {
          hooks++
        })
        const first = owner.seed(candidates[0], { packageUse: uses[0] }).then(
          (value) => {
            firstDone = true
            return { value }
          },
          (error: unknown) => {
            firstDone = true
            return { error }
          },
        )
        try {
          await fault.rejected
          const second = owner.seed(candidates[1], { packageUse: uses[1] }).then(
            (value) => {
              secondDone = true
              return { value }
            },
            (error: unknown) => {
              secondDone = true
              return { error }
            },
          )
          const groupRead = fixture.device.groups.load('welcome-A').then(() => {
            groupDone = true
          })
          const deviceRead = fixture.device.load().then(() => {
            deviceDone = true
          })
          // An independent owner milestone gives queued contenders an opportunity to run.
          await fixture.device.groups.load('independent-group')
          await flushReady()
          expect(hooks).toBe(0)
          expect(firstDone).toBe(false)
          expect(secondDone).toBe(false)
          expect(deviceDone).toBe(false)
          expect(groupDone).toBe(false)
          await fault.finish(outcome)
          const firstResult = await first
          const secondResult = await second
          await deviceRead
          await groupRead
          expect(hooks).toBe(outcome === 'commit' ? 1 : 0)
          if (outcome === 'commit') {
            expect(firstResult).toHaveProperty('value', { groupID: 'welcome-A', incarnation: 1 })
            expect(secondResult).toMatchObject({ error: { reason: 'package-consumed' } })
          } else {
            expect(firstResult).toHaveProperty('error')
            expect(secondResult).toHaveProperty('value', { groupID: 'welcome-B', incarnation: 1 })
          }
          expect(await stores[0].receipt(uses[0].ref)).toEqual({
            groupID: outcome === 'commit' ? 'welcome-A' : 'welcome-B',
          })
        } finally {
          await fault.finish(outcome)
          await fixture.close()
        }
      },
    )

    test('ordinary history keeps distinct package uses across installations', async () => {
      const fixture = await createRegistryFixture({
        mode,
        setup: 'empty',
        groupID: 'ordinary-history',
      })
      try {
        const history = await fixture.welcomeHistory('ordinary')
        expect(history).toHaveProperty('packageUses')
        const uses = (
          history as unknown as {
            packageUses: Record<
              'exact' | 'alternate' | 'restored' | 'newer' | 'unusedOlder',
              PackageUse
            >
          }
        ).packageUses
        expect(
          new Set(
            ['exact', 'alternate', 'newer', 'unusedOlder'].map(
              (name) => uses[name as keyof typeof uses].ref,
            ),
          ).size,
        ).toBe(4)
        expect(uses.restored).toEqual(uses.exact)
        const owner = fixture.registry
        const store = createMemoryPackageStores({
          device: fixture.device,
          sourceID: uses.exact.sourceID,
        }).ordinary
        expect(await owner.seed(history.exact, { packageUse: uses.exact })).toEqual({
          groupID: 'ordinary-history',
          incarnation: 1,
        })
        await expect(owner.seed(history.newer, { packageUse: uses.newer })).rejects.toMatchObject({
          reason: 'replace-required',
        })
        expect(await store.receipt(uses.newer.ref)).toBeNull()
        expect(await owner.seed(history.newer, { replace: true, packageUse: uses.newer })).toEqual({
          groupID: 'ordinary-history',
          incarnation: 2,
        })
        const before = await fixture.inspectRows()
        expect(await owner.seed(history.unusedOlder, { packageUse: uses.unusedOlder })).toEqual({
          groupID: 'ordinary-history',
          incarnation: 2,
        })
        expect(await fixture.inspectRows()).toEqual(before)
        expect(await store.receipt(uses.unusedOlder.ref)).toBeNull()
        await owner.delete({ groupID: 'ordinary-history', incarnation: 2 })
        expect(await owner.seed(history.unusedOlder, { packageUse: uses.unusedOlder })).toEqual({
          groupID: 'ordinary-history',
          incarnation: 3,
        })
        expect(await store.receipt(uses.unusedOlder.ref)).toEqual({ groupID: 'ordinary-history' })
      } finally {
        await fixture.close()
      }
    })

    test('last resort installs distinct unspent groups without receipts', async () => {
      const fixture = await createRegistryFixture({
        mode,
        setup: 'empty',
        groupID: 'reusable-history',
      })
      try {
        const history = await fixture.welcomeHistory('last-resort')
        expect(history).toHaveProperty('packageUses')
        const uses = (
          history as unknown as {
            packageUses: Record<
              'exact' | 'alternate' | 'restored' | 'newer' | 'unusedOlder',
              PackageUse
            >
          }
        ).packageUses
        expect(new Set(Object.values(uses).map((use) => use.ref)).size).toBe(1)
        const owner = fixture.registry
        await owner.seed(history.exact, { packageUse: uses.exact })
        await owner.delete({ groupID: 'reusable-history', incarnation: 1 })
        await owner.seed(history.alternate, { replace: true, packageUse: uses.alternate })
        await owner.seed(history.newer, { replace: true, packageUse: uses.newer })
        for (const name of ['exact', 'alternate'] as const) {
          await expect(
            owner.seed(history[name], { replace: true, packageUse: uses[name] }),
          ).rejects.toMatchObject({ reason: 'spent' })
        }
        const store = createMemoryPackageStores({
          device: fixture.device,
          sourceID: uses.exact.sourceID,
        }).lastResort
        expect(await store.list(fixture.identity.id)).toHaveLength(1)
        const source = fixture.packages.sources.find((source) => source.kind === 'last-resort')
        const bundle = (await source?.bundles())?.[0]
        if (bundle === undefined) throw new Error('Missing reusable bundle')
        const other = await registryHandle({
          mode,
          handle: await invitation(fixture, 'other-reusable-group', bundle),
          options: fixture.environment.options,
        })
        expect(await owner.seed(other, { packageUse: uses.exact })).toEqual({
          groupID: 'other-reusable-group',
          incarnation: 1,
        })
        expect(await store.list(fixture.identity.id)).toHaveLength(1)
        expect(await store.receipt(uses.exact.ref)).toBeNull()
        const entry = deviceEntryCapability(fixture.device)
        if (entry === null) throw new Error('Missing device capability')
        expect(await entry.read((stores) => stores.cleanup.list())).toEqual([])
      } finally {
        await fixture.close()
      }
    })

    test.each([
      'fresh invitation readmits without restoring terminal source',
      'Welcome cannot revive retained source references',
    ])('%s', async () => {
      const fixture = await createRegistryFixture({
        mode,
        setup: 'empty',
        groupID: 'terminal-destination',
      })
      try {
        const history = await fixture.welcomeHistory('ordinary')
        const exactUse = history.packageUses.exact
        const newerUse = history.packageUses.newer
        const owner = fixture.registry
        const key = await owner.seed(history.exact, { packageUse: exactUse })
        const access = await owner.access(key.groupID)
        const gate = await owner.sourceWire(key)
        const clone = createGroupCrypto({ access })
        const source = registrySourceExecutor(owner)
        const binding = await source.control.admit(key, 'source')
        const result = await source.executor.execute({
          binding,
          command: 'source.inspect',
          input: undefined,
        })
        const entry = entryCapability(fixture.device.groups)
        if (entry === null) throw new Error('Missing group capability')
        const record = await fixture.device.groups.loadState(key)
        if (record === null) throw new Error('Missing source')
        await entry.run(
          { groupID: key.groupID, mutationID: 'remove-source' },
          async (reads, closing) => {
            const lifetime = await reads.lifetime()
            const terminal = { ...record, version: record.version + 1, terminal: true }
            return closing.freeze({
              source: key,
              reason: 'terminal',
              prepared: { expected: lifetime, value: terminal },
              domain: { states: [terminal], lifetime: null },
            })
          },
          async (stores, terminal) => {
            await stores.incarnation(key.incarnation).state.save(terminal)
          },
        )
        await fixture.corruptState(key)
        const restores = fixture.restoreCount(key.groupID)
        let destinationRestores = 0
        fixture.overrideRestore(async (candidate) => {
          if (candidate.incarnation === 1 && candidate.version > 1)
            throw new Error('Terminal source restore attempted')
          destinationRestores++
          const { decodeClientState, restoreGroup } = await import('@kumiai/mls')
          const state = decodeClientState(candidate.state)
          if (state === undefined) throw new Error('Invalid candidate')
          return restoreGroup({
            state,
            credential: candidate.credential,
            ledgerEntries: candidate.ledger,
            options: fixture.environment.options,
          })
        })
        expect(await owner.seed(history.newer, { replace: true, packageUse: newerUse })).toEqual({
          groupID: key.groupID,
          incarnation: 2,
        })
        expect(fixture.restoreCount(key.groupID) - restores).toBe(destinationRestores)
        expect(destinationRestores).toBeGreaterThan(0)
        await expect(access.read()).rejects.toBeInstanceOf(Error)
        expect(() => gate.assertInvocation()).toThrow()
        await expect(async () =>
          clone.exportSecret({ label: 'retained-exporter' }),
        ).rejects.toBeInstanceOf(Error)
        await expect(
          source.executor.execute({
            binding: result.binding,
            command: 'source.inspect',
            input: undefined,
          }),
        ).rejects.toBeInstanceOf(Error)
        const fresh = await owner.access(key.groupID)
        expect((await fresh.read()).source.key.incarnation).toBe(2)
        await drainRegistryMaintenance(fresh)
        expect(
          (await createGroupCrypto({ access: fresh }).exportSecret({ label: 'fresh-exporter' }))
            .secret,
        ).toBeInstanceOf(Uint8Array)
        let invocations = 0
        const invoke = (wire: typeof gate) => {
          wire.assertInvocation()
          invocations++
        }
        expect(() => invoke(gate)).toThrow()
        expect(invocations).toBe(0)
        invoke(await owner.sourceWire({ groupID: key.groupID, incarnation: 2 }))
        expect(invocations).toBe(1)
        expect(() => gate.assertInvocation()).toThrow()
      } finally {
        await fixture.close()
      }
    })

    test('retired winner cannot reprovision through another source', async () => {
      const { fixture, candidates, uses, stores } = await aliases(mode)
      let cold = fixture
      try {
        const original = (await stores[0].list(fixture.identity.id))[0]
        if (original === undefined) throw new Error('Missing package material')
        await fixture.registry.seed(candidates[0], { packageUse: uses[0] })
        await fixture.registry.delete({ groupID: 'welcome-A', incarnation: 1 })
        cold = await fixture.reopen()
        Object.assign(
          cold.packages,
          createDevicePackages(
            cold.device,
            ['A', 'B', 'C'].map((sourceID) => ({ sourceID, kind: 'ordinary' as const })),
          ),
        )
        await cold.registry.start()
        for (const sourceID of ['A', 'B', 'C']) {
          const store = createMemoryPackageStores({ device: cold.device, sourceID }).ordinary
          await expect(store.put({ ownerDID: cold.identity.id, record: original })).rejects.toThrow(
            'already consumed',
          )
          expect(await store.receipt(uses[0].ref)).toEqual({ groupID: 'welcome-A' })
          expect(await store.list(cold.identity.id)).toEqual([])
        }
      } finally {
        await cold.close()
        await fixture.close()
      }
    })
  })
}

test.each([false, true])(
  'warmed seal and Combined Welcome obey device-before-group rules (context=%s)',
  async (context) => {
    const probe = observeKDF()
    const fixture = await createGatedRegistryFixture({
      mode: 'real-mls',
      setup: 'empty',
      groupID: crypto.randomUUID(),
      ...(context ? { ownershipContext: createAsyncLocalOwnershipContext() } : {}),
    })
    const history = await fixture.welcomeHistory('ordinary')
    const sourceKey = await fixture.registry.seed(history.exact, {
      packageUse: history.packageUses.exact,
    })
    const access = await fixture.registry.access(sourceKey.groupID)
    await drainRegistryMaintenance(access)
    const roots: Array<Promise<unknown>> = []
    probe.observe(() => {
      if (roots.length === 0) roots.push(fixture.device.load().catch((error: unknown) => error))
    })
    const entered = deferred<void>()
    const released = deferred<void>()
    const encrypt = GroupHandle.prototype.encryptApplication
    let armed = true
    vi.spyOn(GroupHandle.prototype, 'encryptApplication').mockImplementation(async function (
      this: GroupHandle,
      ...args
    ) {
      if (armed) {
        armed = false
        entered.resolve()
        await released.promise
      }
      return Reflect.apply(encrypt, this, args)
    })
    const sealing = access.seal(new Uint8Array([1]), { aad: new Uint8Array(), intent: 'ephemeral' })
    let installing: Promise<unknown> | undefined
    let deviceRead: Promise<unknown> | undefined
    try {
      await entered.promise
      let installed = false
      installing = fixture.registry
        .seed(history.newer, { replace: true, packageUse: history.packageUses.newer })
        .then((key) => {
          installed = true
          return key
        })
      await flushReady()
      expect(installed).toBe(false)
      let deviceReadDone = false
      deviceRead = fixture.device.load().then(() => {
        deviceReadDone = true
      })
      await flushReady()
      expect(deviceReadDone, 'Welcome retains D while the warmed seal owns G').toBe(false)
      released.resolve()
      await sealing
      await installing
      await deviceRead
      expect(roots).toHaveLength(1)
      expect(await roots[0]).toBeInstanceOf(ReentrantOwnershipError)
      const key = { groupID: sourceKey.groupID, incarnation: 2 }
      await fixture.device.groups
        .ports(key)
        .cursor.save({ topicID: 'completion', position: 'done' })
      expect(await fixture.device.groups.ports(key).cursor.load('completion')).toBe('done')
      expect((await fixture.device.groups.ports(key).control.load()).operations).toEqual([])
      expect((await (await fixture.registry.access(key.groupID)).read()).source.key).toEqual(key)
    } finally {
      released.resolve()
      await Promise.allSettled([sealing, installing, deviceRead])
      await fixture.close()
    }
  },
)

test.each([false, true])(
  'destination private callbacks cannot acquire device or group roots (context=%s)',
  async (context) => {
    const probe = observeKDF()
    const fixture = await createGatedRegistryFixture({
      mode: 'real-mls',
      setup: 'empty',
      groupID: crypto.randomUUID(),
      ...(context ? { ownershipContext: createAsyncLocalOwnershipContext() } : {}),
    })
    try {
      const history = await fixture.welcomeHistory('ordinary')
      const roots: Array<Promise<unknown>> = []
      probe.observe(() => {
        if (roots.length === 0) {
          roots.push(fixture.device.load().catch((error: unknown) => error))
          roots.push(
            fixture.device.groups.load('unrelated-destination').catch((error: unknown) => error),
          )
        }
      })
      await fixture.registry.seed(history.exact, { packageUse: history.packageUses.exact })
      expect(roots).toHaveLength(2)
      for (const root of roots) expect(await root).toBeInstanceOf(ReentrantOwnershipError)
    } finally {
      await fixture.close()
    }
  },
)

test('Welcome preserves asynchronous crypto provider failure identity without burning', async () => {
  const fixture = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'empty',
    groupID: crypto.randomUUID(),
  })
  try {
    const history = await fixture.welcomeHistory('ordinary')
    const provider = fixture.environment.options.cryptoProvider
    if (provider === undefined) throw new Error('Missing configured provider')
    const failure = new Error('Destination provider unavailable')
    vi.spyOn(provider, 'getCiphersuiteImpl').mockRejectedValueOnce(failure)
    await expect(
      fixture.registry.seed(history.exact, { packageUse: history.packageUses.exact }),
    ).rejects.toBe(failure)
    const store = createMemoryPackageStores({
      device: fixture.device,
      sourceID: history.packageUses.exact.sourceID,
    }).ordinary
    expect(await store.receipt(history.packageUses.exact.ref)).toBeNull()
    expect(await fixture.device.groups.load(history.exact.groupID)).toBeNull()
  } finally {
    await fixture.close()
  }
})

test('package provisioning preserves configured provider failure', async () => {
  const fixture = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'empty',
    groupID: crypto.randomUUID(),
  })
  try {
    const provider = fixture.environment.options.cryptoProvider
    if (provider === undefined) throw new Error('Missing configured provider')
    const failure = new Error('Package provider unavailable')
    vi.spyOn(provider, 'getCiphersuiteImpl').mockRejectedValueOnce(failure)
    await expect(
      provisionDevicePackage({
        device: fixture.device,
        identity: fixture.identity,
        sourceID: 'source',
        kind: 'ordinary',
        options: fixture.environment.options,
      }),
    ).rejects.toBe(failure)
  } finally {
    await fixture.close()
  }
})

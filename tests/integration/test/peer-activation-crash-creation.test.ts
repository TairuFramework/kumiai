import type { SerializedGroupState } from '@kumiai/mls'
import { createHubAnchoredGroup } from '@kumiai/mls-rpc'
import { describe, expect, test } from 'vitest'

import {
  advance,
  CommitBoundaryFault,
  cleanup,
  expectRecovered,
  ProcessCrash,
} from './fixtures/activation-crash.js'
import { activationScenario } from './fixtures/activation-peer.js'

for (const creationBoundary of [
  'controller',
  'registration.put',
  'persist',
  'register',
  'registration.clear',
  'initial.prove',
  'initial.bind',
  'initial.save',
  'initial.subscribe',
] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`creation ${creationBoundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'creation and registration crash boundaries resume one genesis (%s)',
        async (variant) => {
          let armed = true
          let hits = 0
          let persisted = false
          let secondGroupCreated = false
          let welcomeBeforeGate = false
          let gateSucceeded = false
          const registrations: Array<Uint8Array> = []
          const startupFailed = Promise.withResolvers<unknown>()
          const invoke = async <TResult>(
            boundary: typeof creationBoundary,
            operation: () => Promise<TResult>,
          ): Promise<TResult> => {
            if (!armed || boundary !== creationBoundary) return operation()
            hits++
            if (timing === 'landed') await operation()
            throw new CommitBoundaryFault(`${boundary} ${timing}`)
          }
          const f = await activationScenario({
            variant,
            cleanup,
            create: async (params) => {
              const store = params.registrationStore
              const signer = params.controllerSigner
              const run = () =>
                createHubAnchoredGroup({
                  ...params,
                  controllerSigner: {
                    ...signer,
                    controllerKey: (request) =>
                      invoke('controller', () => signer.controllerKey(request)),
                  },
                  registrationStore: {
                    ...store,
                    put: (record) => invoke('registration.put', () => store.put(record)),
                  },
                  persist: (result) =>
                    invoke('persist', async () => {
                      secondGroupCreated ||= persisted
                      await params.persist(result)
                      persisted = true
                    }),
                })
              if (['controller', 'registration.put', 'persist'].includes(creationBoundary)) {
                await expect(run()).rejects.toBeInstanceOf(CommitBoundaryFault)
                expect(persisted).toBe(creationBoundary === 'persist' && timing === 'landed')
                armed = false
                if (!persisted) {
                  const orphan = await store.get()
                  if (orphan != null) await store.clear()
                  await run()
                }
              } else await run()
            },
            creatorHooks: {
              hub: (hub) => {
                const chain = hub.chain
                if (chain == null) throw new Error('Missing registration chain')
                return {
                  ...hub,
                  subscribe: (request) =>
                    invoke('initial.subscribe', async () => hub.subscribe(request)),
                  chain: {
                    ...chain,
                    register: (request) =>
                      invoke('register', async () => {
                        registrations.push(request.genesis.slice())
                        return chain.register(request)
                      }),
                    prove: (request) => invoke('initial.prove', () => chain.prove(request)),
                    bind: (request) => invoke('initial.bind', () => chain.bind(request)),
                  },
                }
              },
              params: (params) => {
                const store = params.registrationStore
                const anchors = params.anchorStore
                if (store == null || anchors == null) throw new Error('Missing creation stores')
                return {
                  ...params,
                  anchorStore: {
                    ...anchors,
                    save: (slot) =>
                      slot.proved == null
                        ? anchors.save(slot)
                        : invoke('initial.save', () => anchors.save(slot)),
                  },
                  onError: (event) => {
                    params.onError?.(event)
                    if (event.trigger === 'startup') startupFailed.resolve(event.error)
                  },
                  registrationStore: {
                    ...store,
                    clear: () => invoke('registration.clear', () => store.clear()),
                  },
                }
              },
            },
          })
          if (armed) {
            const error = await startupFailed.promise
            expect(
              error instanceof CommitBoundaryFault ||
                (error instanceof Error && error.cause instanceof CommitBoundaryFault),
            ).toBe(true)
            if (creationBoundary !== 'registration.clear' || timing !== 'landed')
              await expect(
                f.prepareAdmission({ member: f.creator }).then((admission) => {
                  welcomeBeforeGate ||= !gateSucceeded
                  return admission
                }),
              ).rejects.toBeInstanceOf(Error)
            await f.creator.close()
            armed = false
            await f.creator.restart()
          } else await f.creator.restart()
          expect(hits).toBeGreaterThan(0)
          expect(await f.creator.stores.stores.registrationStore.get()).toBeNull()
          const slot = await f.creator.stores.stores.anchorStore.load()
          if (slot?.proved == null) throw new Error('Missing creator proof')
          expect(slot.proved.epoch).toBe(f.creator.crypto.epoch())
          await expectRecovered({ member: f.creator, ...slot.proved })
          if (f.genesis == null) throw new Error('Missing persisted genesis')
          for (const genesis of registrations) expect(genesis).toEqual(f.genesis)
          gateSucceeded = true
          const bob = await f.invite({ member: f.creator }).then((member) => {
            welcomeBeforeGate ||= !gateSucceeded
            return member
          })
          await bob.peer.resync()
          expect((await bob.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
            f.creator.crypto.epoch(),
          )
          expect(welcomeBeforeGate).toBe(false)
          expect(secondGroupCreated).toBe(false)
          await bob.restart()
          expect(bob.crypto.epoch()).toBe(f.creator.crypto.epoch())
        },
      )
    })
  }
}

for (const timing of ['before', 'landed'] as const) {
  describe(`Welcome persistence ${timing}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'creation and registration crash boundaries resume one genesis (%s)',
      async (variant) => {
        const f = await activationScenario({ variant, cleanup })
        await f.creator.peer.resync()
        const admission = await f.prepareAdmission({ member: f.creator })
        let persisted: SerializedGroupState | undefined
        await expect(
          admission.admit({
            persist: async (snapshot) => {
              if (timing === 'landed') persisted = structuredClone(snapshot)
              throw new CommitBoundaryFault('Host Welcome persistence uncertain')
            },
          }),
        ).rejects.toBeInstanceOf(CommitBoundaryFault)
        const bob =
          persisted == null
            ? await admission.admit()
            : await f.open({ identity: admission.identity, snapshot: persisted })
        await bob.peer.resync()
        const proof = (await bob.stores.stores.anchorStore.load())?.proved
        expect(proof?.epoch).toBe(f.creator.crypto.epoch())
        expect(await bob.stores.stores.registrationStore.get()).toBeNull()
        await bob.restart()
        expect((await bob.stores.stores.anchorStore.load())?.proved).toEqual(proof)
        expect(bob.plaintexts).toEqual([])
      },
    )
  })
}

for (const boundary of [
  'rendezvous.subscribe',
  'prove',
  'slot.save',
  'commit.subscribe',
] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`joining member ${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'a member that crashes during first activation resumes its admission (%s)',
        async (variant) => {
          const crash = new ProcessCrash<typeof boundary>({ boundary, timing })
          let proved = false
          const f = await activationScenario({ variant, cleanup })
          await f.creator.peer.resync()
          const admission = await f.prepareAdmission({ member: f.creator })
          crash.arm()
          const bob = await admission.admit({
            hooks: {
              hub: (hub) => {
                const chain = hub.chain
                if (chain == null) throw new Error('Missing member chain')
                return {
                  ...hub,
                  subscribe: (request) =>
                    crash.invoke(proved ? 'commit.subscribe' : 'rendezvous.subscribe', async () =>
                      hub.subscribe(request),
                    ),
                  chain: {
                    ...chain,
                    prove: (request) => crash.invoke('prove', () => chain.prove(request)),
                  },
                }
              },
              params: (params) => {
                const store = params.anchorStore
                if (store == null) throw new Error('Missing anchor store')
                return {
                  ...params,
                  anchorStore: {
                    ...store,
                    save: (slot) =>
                      slot.proved == null
                        ? store.save(slot)
                        : crash.invoke('slot.save', async () => {
                            await store.save(slot)
                            proved = true
                          }),
                  },
                }
              },
            },
          })
          await crash.crashed
          await bob.close()
          expect((await bob.stores.stores.anchorStore.load())?.proved != null).toBe(
            boundary === 'commit.subscribe' || (boundary === 'slot.save' && timing === 'landed'),
          )
          crash.revive()
          await bob.restart()
          const current = (await f.creator.stores.stores.anchorStore.load())?.proved
          if (current == null) throw new Error('Missing creator proof')
          await expectRecovered({ member: bob, ...current })
          await advance(f.creator)
          const next = (await f.creator.stores.stores.anchorStore.load())?.proved
          if (next == null) throw new Error('Missing next proof')
          expect(next.epoch).toBe(current.epoch + 1)
          await expectRecovered({ member: bob, ...next })
        },
      )
    })
  }
}

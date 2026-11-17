import type { GroupOptions } from '@kumiai/mls'
import * as Mls from '@kumiai/mls'
import { PeerRemovedError } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { createLedgerEntrySlot } from '../src/mls.js'
import { DisplacedGroupHandleError, StorageOutcomeUnknownError } from '../src/persistence-errors.js'
import type { RecoveryBindingRequest } from '../src/recovery.js'
import * as Recovery from '../src/recovery.js'
import * as Codec from '../src/recovery-codec.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import { automaticRegistrySwitches } from '../src/registry/switch.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { deferred } from '../src/runtime.js'
import { createRetainingOwnershipContext } from './fixtures/ownership-context.js'
import { loadLifecyclePipelineFixture } from './fixtures/real-group.js'
import { flushReady } from './fixtures/source-executor.js'
import { sourceReplayFixture, sourceReplayModes } from './fixtures/source-replay.js'

describe.each(sourceReplayModes)('$mode / $context ownership context', (mode) => {
  const setup = (options: GroupOptions = {}) => sourceReplayFixture({ ...mode, options })

  test('direct switch refuses before candidate capture', async () => {
    const s = await setup()
    const capture = vi.spyOn(Mls, 'relinquishSend')
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      const candidate = await s.managed()
      await s.remove()
      capture.mockClear()
      decode.mockClear()
      restore.mockClear()
      const result = await s.switchCandidate(candidate).catch((error: unknown) => error)
      expect(capture, 'terminal admission precedes candidate capture').not.toHaveBeenCalled()
      expect(decode, 'terminal admission precedes candidate decode').not.toHaveBeenCalled()
      expect(restore, 'terminal admission precedes candidate restoration').not.toHaveBeenCalled()
      expect(result).toBeInstanceOf(PeerRemovedError)
    } finally {
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test('semantic adopted replay uses no private candidate restore', async () => {
    const s = await setup()
    const capture = vi.spyOn(Mls, 'relinquishSend')
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      const candidate = await s.managed()
      const destination = await s.switchCandidate(candidate)
      capture.mockClear()
      decode.mockClear()
      restore.mockClear()
      expect(await s.switchCandidate(candidate)).toEqual(destination)
      expect(
        capture,
        'adopted replay compares stored identity without candidate capture',
      ).not.toHaveBeenCalled()
      expect(decode, 'adopted replay never decodes private candidate bytes').not.toHaveBeenCalled()
      expect(restore, 'adopted replay never restores private state').not.toHaveBeenCalled()
      await expect(
        s.f.registry.switchIncarnation(candidate, {
          ...s.params,
          proof: { ...s.params.proof, payloadDigest: 'different-semantic-tuple' },
        }),
      ).rejects.toThrow()
      expect(capture).not.toHaveBeenCalled()
      expect(decode).not.toHaveBeenCalled()
      expect(restore).not.toHaveBeenCalled()
      expect(
        (
          await s.source.executor.execute({
            binding: s.binding,
            command: 'recovery.resolveSwitch',
            input: [s.record],
          })
        ).value,
      ).toEqual({ kind: 'committed', destination })
      expect(restore).not.toHaveBeenCalled()
      expect(
        await registryRecoveryCoordinator(s.f.registry).resolveRecoverySwitch(s.record),
      ).toEqual({ kind: 'committed', destination })
    } finally {
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test('resolution refuses removal before candidate decode', async () => {
    const s = await setup()
    const entered = deferred<void>()
    const release = deferred<void>()
    const original = s.f.device.groups.resolve
    const resolve = vi.spyOn(s.f.device.groups, 'resolve').mockImplementation(async (...args) => {
      try {
        return await original(...args)
      } finally {
        entered.resolve()
        await release.promise
      }
    })
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    const auth = vi.spyOn(Mls, 'authenticateRecoveryReply')
    const restore = vi.spyOn(Mls, 'restoreGroup')
    let work: Promise<unknown> | undefined
    try {
      work = registryRecoveryCoordinator(s.f.registry)
        .resolveRecoverySwitch(s.record)
        .catch((error: unknown) => error)
      await entered.promise
      await s.remove()
      decode.mockClear()
      auth.mockClear()
      restore.mockClear()
      release.resolve()
      expect(await work).toBeInstanceOf(PeerRemovedError)
      expect(decode, 'resolution after removal decodes nothing').not.toHaveBeenCalled()
      expect(auth).not.toHaveBeenCalled()
      expect(restore).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await work
      resolve.mockRestore()
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  for (const primitive of ['authentication', 'restore'] as const) {
    test(`replay retains ownership through authentication and restore: ${primitive}`, async () => {
      const entered = deferred<void>()
      const release = deferred<void>()
      let paused = false
      let enabled = false
      const calls = vi.fn()
      let removal: Promise<void> | undefined
      const pause = async () => {
        calls()
        if (enabled && !paused) {
          paused = true
          entered.resolve()
          await release.promise
        }
      }
      const provider: GroupOptions['cryptoProvider'] = {
        async getCiphersuiteImpl(id) {
          const suite = await Mls.nobleCryptoProvider.getCiphersuiteImpl(id)
          return {
            ...suite,
            hpke: {
              ...suite.hpke,
              async open(...args) {
                await pause()
                return suite.hpke.open(...args)
              },
            },
          }
        },
      }
      const s = await setup(primitive === 'authentication' ? { cryptoProvider: provider } : {})
      let replay: ReturnType<typeof s.replay> | undefined
      const apply = Mls.GroupHandle.prototype.applyLedgerEntries
      const spy =
        primitive === 'restore'
          ? vi
              .spyOn(Mls.GroupHandle.prototype, 'applyLedgerEntries')
              .mockImplementation(async function (this: Mls.GroupHandle, ...args) {
                await pause()
                return await apply.apply(this, args)
              })
          : undefined
      try {
        calls.mockClear()
        await s.replay()
        expect(calls, 'live replay reaches the actual nested primitive').toHaveBeenCalled()
        calls.mockClear()
        enabled = true
        replay = s.replay()
        await entered.promise
        let prepared = false
        let committed = false
        removal = s
          .remove(() => {
            prepared = true
          })
          .then(() => {
            committed = true
          })
        await flushReady()
        expect(prepared, 'removal cannot prepare while replay retains G').toBe(false)
        expect(committed).toBe(false)
        release.resolve()
        const candidate = (await replay).value
        await removal
        calls.mockClear()
        const result = await s.switchCandidate(candidate).catch((error: unknown) => error)
        expect(result, 'switch re-admits independently after replay releases G').toBeInstanceOf(
          PeerRemovedError,
        )
        expect(calls).not.toHaveBeenCalled()
      } finally {
        release.resolve()
        await replay?.catch(() => {})
        await removal
        spy?.mockRestore()
        await s.f.close()
      }
    })
  }

  test('switch rollback revalidates frozen source and candidate', async () => {
    const s = await setup()
    try {
      const port = await createRegistryGroupMLS({
        registry: s.f.registry,
        key: s.key,
        identity: s.f.identity,
        recovery: s.f.environment,
        target: { targetID: 'registry-recovery-hub', topicID: 'commits/replay' },
        entrySlot: createLedgerEntrySlot(),
      })
      const candidate = await s.managed()
      const fault = s.f.armWorkFault(s.params.write.mutationID, 'pending')
      const switching = s.switchCandidate(candidate).catch((error: unknown) => error)
      await Promise.race([
        fault.rejected,
        switching.then((error) => {
          throw error ?? new Error('Missing pending switch')
        }),
      ])
      await fault.finish('rollback')
      expect(await switching).toBeInstanceOf(StorageOutcomeUnknownError)
      await expect(port.exportRecoverySecret()).rejects.toThrow()
      expect((await s.source.control.admit(s.key, 'recovery')).generation).not.toBe(
        s.binding.generation,
      )
      expect(await s.switchCandidate(candidate)).toEqual({ ...s.key, incarnation: 2 })
    } finally {
      await s.f.close()
    }
  })

  async function automaticSwitchRenewal(
    lifecycleChange:
      | 'live'
      | 'removed'
      | 'changed-source'
      | 'foreign-renewal'
      | 'foreign-callback-request',
  ) {
    const lifecycle = await loadLifecyclePipelineFixture()
    const identity = lifecycle.agent(63)
    const now = Math.floor(Date.now() / 1000)
    const controller = await lifecycle.timedBinding({ identity, iat: now - 20, exp: now + 1000 })
    const options = { controllerLog: { chain: controller.prefix, events: [] }, controller }
    const base = (await Mls.createGroup({ identity, groupID: 'replay', ...options })).group
    const companion = lifecycle.agent(83)
    const bundle = await Mls.createKeyPackageBundle({
      identity: companion,
      controller: await lifecycle.timedBinding({
        identity: companion,
        iat: now - 20,
        exp: now + 1000,
      }),
    })
    const { invite } = await Mls.createInvite({
      group: base,
      identity,
      recipientDID: companion.id,
    })
    const added = await Mls.commitInvite({
      group: base,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const joined = (
      await Mls.processWelcome({
        identity: companion,
        invite,
        welcome: added.welcomeMessage,
        keyPackageBundle: bundle,
        options,
      })
    ).group
    const advanced = (await Mls.commitKeyRotation(joined)).newGroup
    const retained = createRetainingOwnershipContext()
    const callback = vi.fn<(request: RecoveryBindingRequest) => void>()
    const s = await sourceReplayFixture({
      ...mode,
      identity,
      options,
      source: added.newGroup,
      responder: { identity: companion, group: advanced },
      recoveryBinding: async (request) => {
        callback(request)
        try {
          s.entry.assertRoot()
        } catch (error) {
          rootFailure = error
        }
        entered.resolve()
        await release.promise
        if (rootFailure !== undefined) throw rootFailure
        return controller
      },
    })
    const entered = deferred<void>()
    const release = deferred<void>()
    let rootFailure: unknown
    let work: Promise<unknown> | undefined
    let probe: Promise<unknown> | undefined
    let callbackRequests = 0
    if (lifecycleChange === 'foreign-renewal') {
      const execute = s.source.executor.execute.bind(s.source.executor)
      vi.spyOn(s.source.executor, 'execute').mockImplementation((request) =>
        retained.port.run({}, () => execute(request)),
      )
    }
    const inspect = vi.spyOn(Mls, 'inspectRecoveryGroupInfo')
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    try {
      expect(s.recovery.source.trust.binding).not.toBeNull()
      await s.f.acceptedOrdinary(await s.f.registry.access(s.key.groupID), { accepted: false })
      expect((await s.f.device.groups.ports(s.key).control.load()).commitOnce).not.toBeNull()
      s.params.source = await s.f.registry.recoverySource(s.key.groupID)
      const candidate = await s.managed()
      if (lifecycleChange === 'foreign-renewal') {
        const port = await createRegistryGroupMLS({
          registry: s.f.registry,
          key: s.key,
          identity,
          recovery: { ...s.f.environment, recoveryBinding: async () => null },
          target: { targetID: 'registry-recovery-hub', topicID: 'commits/replay' },
          entrySlot: createLedgerEntrySlot(),
        })
        const held = await port.createRecoveryRequest({ requestID: 'retained-switch-renewal' })
        const sealed = await Mls.sealCapturedGroupInfo({
          group: advanced,
          identity: companion,
          request: new TextDecoder().decode(held.request),
          captureHead: null,
        })
        inspect.mockRejectedValueOnce(new Mls.LeafBindingError('floating-refused'))
        await port.capturedRecovery?.inspectCapture({
          sealed,
          requestID: 'retained-switch-renewal',
          requestKey: held.requestKey,
          epochFloor: null,
        })
        const replay = retained.retained('RecoveryBindingRenewal') as {
          request: RecoveryBindingRequest
        }
        const own = replay.request
        Object.defineProperty(replay, 'request', {
          get: () => ({ ...own, controllerID: 'another-controller' }),
        })
        inspect.mockRejectedValueOnce(replay)
      } else {
        inspect.mockRejectedValueOnce(new Mls.LeafBindingError('floating-refused'))
        if (lifecycleChange === 'foreign-callback-request') {
          inspect.mockRejectedValueOnce(new Mls.LeafBindingError('floating-refused'))
          const inspectCapture = Recovery.inspectRecoveryCapture
          vi.spyOn(Recovery, 'inspectRecoveryCapture').mockImplementation(async (params) => {
            return await inspectCapture({
              ...params,
              environment: {
                ...params.environment,
                recoveryBinding: async (request) => {
                  callbackRequests++
                  return (
                    (await params.environment.recoveryBinding?.(
                      callbackRequests === 2
                        ? { ...request, controllerID: 'another-controller' }
                        : request,
                    )) ?? null
                  )
                },
              },
            })
          })
        }
      }
      automaticRegistrySwitches.add(candidate)
      work = s.switchCandidate(candidate).catch((error: unknown) => error)
      await Promise.race([
        entered.promise,
        work.then((result) => {
          throw result
        }),
      ])
      let read = false
      probe = s.entry.read(s.key.groupID, async (reads) => {
        await reads.control(s.key.incarnation)
        read = true
      })
      await flushReady()
      expect(rootFailure, 'host renewal can call entry.assertRoot outside G').toBeUndefined()
      expect(read, 'a held renewal callback does not block G').toBe(true)
      await probe
      if (lifecycleChange === 'removed') await s.remove()
      if (lifecycleChange === 'changed-source')
        await s.f.device.groups.ports(s.key).control.apply(
          {
            putOutcomes: [{ id: 'renewal-source-changed', opID: null, kind: 'unknown', at: 1 }],
          },
          crypto.randomUUID(),
        )
      decode.mockClear()
      release.resolve()
      const result = await work
      if (lifecycleChange === 'foreign-callback-request') {
        expect(callback, 'the outer request matched before reinspection').toHaveBeenCalledOnce()
        expect(callback.mock.calls[0]?.[0].controllerID).toBe(controller.id)
        expect(callbackRequests, 'both inspections request a binding').toBe(2)
        expect(result, 'the callback refuses an answer for its different request').toBeInstanceOf(
          DisplacedGroupHandleError,
        )
        expect(result).toMatchObject({
          message: 'Recovery binding renewal answered another request',
        })
        expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
      } else if (lifecycleChange === 'foreign-renewal') {
        expect(callback, 'retained renewal reaches automatic switch catch').toHaveBeenCalledOnce()
        expect(callback.mock.calls[0]?.[0].controllerID).toBe('another-controller')
        expect(
          result,
          'automatic switch refuses a renewal answered for another request',
        ).toBeInstanceOf(DisplacedGroupHandleError)
        expect(result).toMatchObject({
          message: 'Recovery binding renewal answered another request',
        })
        expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
      } else if (lifecycleChange === 'live') {
        expect(result, 'fresh inspection and preparation install the unchanged candidate').toEqual({
          ...s.key,
          incarnation: 2,
        })
        expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(2)
        expect(decode).toHaveBeenCalled()
      } else {
        expect(result).toMatchObject({
          name: lifecycleChange === 'removed' ? 'PeerRemovedError' : 'RegistrySourceMovedError',
        })
        expect(
          decode,
          'renewal revalidates the source before further candidate decoding',
        ).not.toHaveBeenCalled()
        expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
      }
    } finally {
      release.resolve()
      await work
      await probe
      vi.restoreAllMocks()
      await s.f.close()
    }
  }
  test.each(['live', 'removed', 'changed-source'] as const)(
    'automatic switch renewal releases ownership before the host callback: %s',
    automaticSwitchRenewal,
  )
  test('automatic switch refuses a renewal answered for another request', async () => {
    await automaticSwitchRenewal('foreign-renewal')
  })
  test('automatic switch binding callback refuses another request on reinspection', async () => {
    await automaticSwitchRenewal('foreign-callback-request')
  })

  test('switch rollback retry survives a transient preparation failure', async () => {
    const s = await setup()
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      const candidate = await s.managed()
      const fault = s.f.armWorkFault(s.params.write.mutationID, 'pending')
      const switching = s.switchCandidate(candidate).catch((error: unknown) => error)
      await Promise.race([
        fault.rejected,
        switching.then((error) => {
          throw error ?? new Error('Missing pending switch')
        }),
      ])
      await fault.finish('rollback')
      expect(await switching).toBeInstanceOf(StorageOutcomeUnknownError)
      const original = s.binding.generation
      const fresh = (await s.source.control.admit(s.key, 'recovery')).generation
      expect(fresh).not.toBe(original)
      const failure = new Error('Transient restore unavailable')
      restore.mockRejectedValueOnce(failure)
      await expect(s.switchCandidate(candidate)).rejects.toBe(failure)
      restore.mockClear()
      const result = await s.switchCandidate(candidate).catch((error: unknown) => error)
      expect(result, 'unchanged rollback guards permit the third attempt').toEqual({
        ...s.key,
        incarnation: 2,
      })
      expect(restore, 'retry performs fresh private preparation').toHaveBeenCalled()
      await expect(s.replay()).rejects.toMatchObject({ name: 'DisplacedGroupHandleError' })
    } finally {
      restore.mockRestore()
      await s.f.close()
    }
  })

  test('switch rollback refuses changed frozen guards before candidate work', async () => {
    const s = await setup()
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    try {
      const candidate = await s.managed()
      s.f.armWorkFault(s.params.write.mutationID, 'after-first-write')
      await expect(s.switchCandidate(candidate)).rejects.toThrow()
      await s.f.device.groups
        .ports(s.key)
        .control.apply(
          { putOutcomes: [{ id: 'changed-domain', opID: null, kind: 'unknown', at: 1 }] },
          crypto.randomUUID(),
        )
      decode.mockClear()
      await expect(s.switchCandidate(candidate)).rejects.toThrow()
      expect(
        decode,
        'fresh rollback authority checks every frozen guard before private preparation',
      ).not.toHaveBeenCalled()
      expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
    } finally {
      decode.mockRestore()
      await s.f.close()
    }
  })

  test.each(['reconstructed', 'manual'] as const)(
    'replay authenticates its exact saved record before restoration: %s',
    async (variant) => {
      const s = await setup()
      let f = s.f
      const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
      const authenticate = vi.spyOn(Mls, 'authenticateRecoveryReply')
      const restore = vi.spyOn(Mls, 'restoreGroup')
      try {
        let authorisationID: string | undefined
        if (variant === 'reconstructed') f = await f.reopen()
        else {
          const manual = f.manualRecovery()
          const selected = await manual.authoriseManualRecovery(s.key, {
            mode: 'resync',
            targetID: s.record.target.targetID,
            commitTopicID: s.record.target.topicID,
            allowOpenFork: false,
          })
          authorisationID = selected.id
          await manual
            .manualRecoveryControl(selected.id)
            .apply(
              { putRejoin: { ...s.record, trigger: 'manual', authorisationID: selected.id } },
              crypto.randomUUID(),
            )
        }
        const { registrySourceExecutor } = await import('../src/registry/source-executor.js')
        const source = registrySourceExecutor(f.registry)
        const binding = await source.control.admit(s.key, 'recovery')
        const replay = () =>
          source.executor.execute({
            binding,
            command: 'recovery.replay',
            input: { key: s.key, recordID: s.record.id, authorisationID },
          })
        decode.mockClear()
        authenticate.mockClear()
        restore.mockClear()
        expect(Object.keys((await replay()).value)).toEqual(['id'])
        expect(decode, 'live saved replay reaches its actual candidate decoder').toHaveBeenCalled()
        expect(
          authenticate,
          'live saved replay reaches actual reply authentication',
        ).toHaveBeenCalled()
        expect(restore, 'live saved replay reaches actual private restoration').toHaveBeenCalled()
        const state = await f.device.groups.loadState(s.key)
        if (state === null || state.deleted) throw new Error('Missing source')
        await f.installRows({
          key: s.key,
          state: { ...state, version: state.version + 1, terminal: true },
          control: { deleteRejoin: true },
        })
        decode.mockClear()
        authenticate.mockClear()
        restore.mockClear()
        const result = await replay().catch((error: unknown) => error)
        expect(result).toBeInstanceOf(PeerRemovedError)
        expect(decode).not.toHaveBeenCalled()
        expect(authenticate).not.toHaveBeenCalled()
        expect(restore).not.toHaveBeenCalled()
      } finally {
        vi.restoreAllMocks()
        await f.close()
      }
    },
  )

  test('resolution command is registered before peer orchestration', async () => {
    const s = await setup()
    try {
      const result = await s.source.executor
        .execute({ binding: s.binding, command: 'recovery.resolveSwitch', input: [s.record] })
        .catch((error: unknown) => error)
      expect(result).toMatchObject({ value: { kind: 'rolled-back' } })
    } finally {
      await s.f.close()
    }
  })

  test('direct switch preparation rejects an unrestricted write before candidate work', async () => {
    const s = await setup()
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      const candidate = await s.managed()
      restore.mockClear()
      const write = {
        ...s.params.write,
        destination: { control: { ...s.params.write.destination.control, applied: [] } },
      }
      const result = await s.source.executor
        .execute({
          binding: s.binding,
          command: 'recovery.switch.prepare',
          input: [candidate, { ...s.params, write }],
        })
        .catch((error: unknown) => error)
      expect(result).toBeInstanceOf(TypeError)
      expect(restore).not.toHaveBeenCalled()
      expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
    } finally {
      restore.mockRestore()
      await s.f.close()
    }
  })

  test('switch copies candidate data before entering an owner', async () => {
    const s = await setup()
    try {
      const candidate = await s.managed()
      const readID = vi.fn(() => {
        s.entry.assertRoot()
        return candidate.id
      })
      const input = {
        get id() {
          return readID()
        },
      }
      const result = await s.switchCandidate(input).catch((error: unknown) => error)
      expect(result).toEqual({ ...s.key, incarnation: 2 })
      expect(readID, 'host getters run once during root data admission').toHaveBeenCalledTimes(1)
      readID.mockClear()
      expect(await s.switchCandidate(input)).toEqual({ ...s.key, incarnation: 2 })
      expect(readID).toHaveBeenCalledTimes(1)
    } finally {
      await s.f.close()
    }
  })
})

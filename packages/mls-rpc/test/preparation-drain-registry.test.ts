import { randomIdentity } from '@kokuin/token'
import { encodeEventFrame } from '@kumiai/broadcast'
import { type GroupKey, openedDeliveryBinding } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { observeSourceClosure } from '../src/closing-preparation.js'
import { coordinatorBinding, entryCapability } from '../src/entry-capability.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import { setAdmissionExecution } from '../src/registry/admission-configuration.js'
import { RetirementWorkChangedError, registryRetirement } from '../src/registry/retirement.js'
import type { GroupHandleRegistry } from '../src/registry/types.js'
import { manageRecoveryCandidate } from './fixtures/managed-recovery.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createRegistryFixture } from './fixtures/registry.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'

async function setup(mode: 'real-mls' | 'double') {
  const context = createAsyncLocalOwnershipContext()
  const groupID = crypto.randomUUID()
  const fixture = await createRegistryFixture({
    mode,
    setup: 'seeded',
    groupID,
    backgroundMaintenance: 'gated',
    openedDeliveryContext: context,
    deliverOpened: async () => {},
  })
  const key = { groupID, incarnation: 1 }
  const entry = entryCapability(fixture.device.groups)
  if (entry === null) throw new Error('Missing entry')
  const plant = (senderDID = fixture.identity.id) =>
    entry.run(
      { groupID, mutationID: crypto.randomUUID() },
      async (reads) => ({ expected: await reads.lifetime(), value: null }),
      async (stores) => {
        await stores.incarnation(1).pending.put([
          {
            frame: {
              ...key,
              id: 'pending',
              protocol: 'chat',
              procedure: 'posted',
              topicID: 'chat',
              segment: 1,
              position: '1',
            },
            payload: encodeEventFrame({ prc: 'posted', data: {} }),
            senderDID,
            epoch: 1,
            idempotencyKey: 'pending',
          },
        ])
      },
    )
  const prepare = () => {
    expect(fixture.registry).toHaveProperty('prepareStoredOpened', expect.any(Function))
    return (
      fixture.registry as GroupHandleRegistry & {
        prepareStoredOpened(key: GroupKey): Promise<{ remaining: number }>
      }
    ).prepareStoredOpened(key)
  }
  return { fixture, key, entry, context, plant, prepare }
}

describe.each(['real-mls', 'double'] as const)('preparation drain (%s)', (mode) => {
  test('prepareStoredOpened drains through the attached source without handoff', async () => {
    const f = await setup(mode)
    try {
      await f.plant()
      expect(await f.prepare()).toEqual({ remaining: 1 })
      const access = await f.fixture.registry.access(f.key.groupID)
      const pending = access.pending
      const binding = openedDeliveryBinding(pending)
      if (binding === undefined) throw new Error('Missing opened binding')
      const handoff = vi.fn(async () => {})
      const deliver = vi.fn(async () => {})
      const prepare = vi.fn(async () => {
        await createHandlerCompletion({
          persistence: f.fixture.device.groups,
          key: f.key,
        }).complete(['pending'])
        return { remaining: 0 }
      })
      const source = { prepare, handoff, deliver, completed: async () => {} }
      const detach = binding.attach(f.context, source)
      try {
        expect(await f.prepare()).toEqual({ remaining: 0 })
        expect(prepare).toHaveBeenCalledTimes(1)
        expect(handoff).not.toHaveBeenCalled()
        expect(deliver).not.toHaveBeenCalled()
        await f.plant()
        expect(await f.prepare()).toEqual({ remaining: 0 })
        expect(prepare).toHaveBeenCalledTimes(2)
      } finally {
        detach()
      }
    } finally {
      await f.fixture.close()
    }
  })

  test('prepareStoredOpened rejects asynchronously after registry disposal', async () => {
    const f = await setup(mode)
    try {
      await f.fixture.registry.dispose()
      let preparing: Promise<{ remaining: number }> | undefined
      expect(() => {
        preparing = f.fixture.registry.prepareStoredOpened(f.key)
      }).not.toThrow()
      await expect(preparing).rejects.toThrow()
    } finally {
      await f.fixture.close()
    }
  })

  test('registry preparation restores and delivers through the real peer and lane', async () => {
    const f = await setup(mode)
    const seen: Array<string> = []
    const running = await startLeaseRotationPeer({
      mode,
      fixture: f.fixture,
      key: f.key,
      outbox: f.fixture.device.groups.ports(f.key).outbox,
      handler: async (event) => {
        if (event.idempotencyKey === undefined) throw new Error('Missing idempotency key')
        seen.push(event.idempotencyKey)
      },
    })
    try {
      await running.owner.ready
      const peer = running.owner.peer()
      if (peer === null) throw new Error('Missing live peer')
      vi.useFakeTimers()
      await f.plant(randomIdentity().id)
      expect(await f.prepare()).toEqual({ remaining: 1 })
      expect(seen).toEqual([])
      await peer.replay()
      expect(seen).toEqual([])
      expect(await f.prepare()).toEqual({ remaining: 0 })
      expect(seen).toEqual(['pending'])
      expect(await f.entry.read(f.key.groupID, (reads) => reads.pendingFrames(1))).toEqual([])
    } finally {
      vi.useRealTimers()
      running.owner.dispose()
      await running.owner.drained()
      await f.fixture.close()
    }
  })

  test('pending work inserted after preparation resolves is refused by assertRetirementDrained inside the switch transaction, before any submit hook runs', async () => {
    const f = await setup(mode)
    try {
      const recovery = await f.fixture.confirmedRecovery(f.key, { confirm: true, format: 'legacy' })
      const params = {
        source: await f.fixture.registry.recoverySource(f.key.groupID),
        rejoinID: recovery.record.id,
        proof: recovery.proof,
        write: {
          mutationID: crypto.randomUUID(),
          source: { rejoinID: recovery.record.id },
          destination: {
            control: {
              cursor: {
                position: recovery.proof.position,
                epoch: Number(recovery.candidate.epoch),
              },
            },
          },
        },
      }
      const candidate = await manageRecoveryCandidate(
        f.fixture.registry,
        recovery.candidate,
        params,
      )
      expect(await f.prepare()).toEqual({ remaining: 0 })
      const validate = vi.fn()
      const close = vi.fn()
      setAdmissionExecution(params, { submit: { validate, close } })
      const revocations = vi.fn()
      const binding = coordinatorBinding(f.fixture.device.groups)
      if (binding === null) throw new Error('Missing binding')
      const stop = observeSourceClosure(binding, revocations)
      // Drive the switch transaction directly, bypassing the legacy terminal drain.
      const retirement = registryRetirement(f.fixture.registry)
      vi.spyOn(retirement, 'beginRetirement').mockReturnValue({
        generation: 1,
        prepare: async () => ({ remaining: 0 }),
        cleanup: () => {},
        close: () => {},
        drain: async () => {},
        settle: () => {},
      })
      vi.spyOn(retirement, 'drainOpened').mockResolvedValue()
      const run = f.entry.run.bind(f.entry)
      const refused = new Error('Switch preparation refused')
      let refusal: unknown
      vi.spyOn(f.entry, 'run').mockImplementation(async (...args) => {
        if (args[0].mutationID !== params.write.mutationID) return run(...args)
        await f.plant()
        try {
          return await run(...args)
        } catch (error) {
          refusal = error
          throw refused
        }
      })
      try {
        await expect(f.fixture.registry.switchIncarnation(candidate, params)).rejects.toBe(refused)
        expect(refusal).toBeInstanceOf(RetirementWorkChangedError)
        expect(validate).not.toHaveBeenCalled()
        expect(close).not.toHaveBeenCalled()
        expect(revocations).not.toHaveBeenCalled()
      } finally {
        stop()
        vi.restoreAllMocks()
      }
    } finally {
      await f.fixture.close()
    }
  })
})

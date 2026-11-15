import { commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import { asLogPosition } from '@kumiai/rpc'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import type { ClosingPreparation } from '../src/entry-capability.js'
import { SubmissionFenceError } from '../src/persistence-errors.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { testAdmission } from './fixtures/admission.js'
import { sealDeliveredEntries } from './fixtures/delivered-entries.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { memoryModel } from './fixtures/sealed-memory-mls.js'
import { sourceExecutorFixture } from './fixtures/source-executor.js'

afterEach(() => vi.restoreAllMocks())

async function managed(mode: 'real-mls' | 'double', supplied: boolean) {
  const notifications = vi.fn()
  const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    options: { keyRetention: { retainKeysForEpochs: 1 }, onLedgerEntries: notifications },
    ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
  })
  onTestFinished(() => group.close())
  const f = group.fixture()
  const local = group.group.members[0]
  if (local === undefined) throw new Error('Missing local member')
  const mls = await createRegistryGroupMLS({
    registry: f.registry,
    key: group.key,
    recovery: f.environment,
    identity: f.identity,
    entrySlot: local.slot,
    target: { targetID: 'hub', topicID: 'commits' },
  })
  const author = group.group.committer
  expect(
    await mls.processCommit({
      commit: await group.prepareCommit(),
      context: {},
      admission: testAdmission,
    }),
  ).toMatchObject({ applied: true })
  const token = await signLedgerEntry({
    identity: author.identity,
    entry: {
      type: 'note',
      groupID: group.key.groupID,
      subject: author.identity.id,
      value: 'fresh',
    },
  })
  const commit =
    mode === 'double'
      ? memoryModel(author.handle).buildCommit([token])
      : (await commitLedgerEntries({ group: author.handle, tokens: [token] })).commitMessage
  const input = {
    commit,
    context: {
      sealedEntries: await sealDeliveredEntries(author.handle, [token]),
      adoption: (staged: { epochAfter: number }) => ({
        mutationID: 'final-refusal',
        changes: { cursor: { position: asLogPosition('01'), epoch: staged.epochAfter } },
      }),
    },
  }
  notifications.mockClear()
  return { group, f, mls, input, notifications }
}

for (const mode of ['real-mls', 'double'] as const) {
  for (const supplied of [false, true]) {
    test(`managed fence abort restores handle from persisted bytes (${mode}, ownership=${supplied})`, async () => {
      const { group, f, mls, input, notifications } = await managed(mode, supplied)
      const before = await f.inspectRows()
      const persisted = await f.device.groups.loadState(group.key)
      if (persisted === null || persisted.deleted) throw new Error('Missing persisted state')
      const projections = vi.fn()
      const stop = group.access().runtime.onEpochChanged(projections)
      onTestFinished(stop)
      let valid = true
      f.onPhase('effects', () => {
        valid = false
      })
      const validate = vi.fn(() => valid)
      const outcome = await mls
        .processCommit({
          ...input,
          admission: { ...testAdmission, validate },
        })
        .catch((error: unknown) => error)
      expect(group.access().epoch()).toBe(persisted.epoch)
      expect(await mls.readEpoch()).toBe(persisted.epoch)
      expect(projections).toHaveBeenCalledTimes(0)
      expect(notifications).toHaveBeenCalledTimes(0)
      expect(validate).toHaveBeenCalledTimes(1)
      expect(await f.inspectRows()).toEqual(before)
      expect(outcome).toMatchObject({
        applied: false,
        advanced: false,
        prerequisite: { kind: 'app-drain' },
      })
      f.onPhase('effects', () => {})
      expect(await mls.processCommit({ ...input, admission: testAdmission })).toMatchObject({
        applied: true,
      })
      expect(projections).toHaveBeenCalledTimes(1)
      expect(notifications).toHaveBeenCalledTimes(1)
    })
  }
}

test('discarded closing expectation lets the next attempt freeze fresh', async () => {
  const f = await sourceExecutorFixture()
  let preparation: ClosingPreparation | undefined
  const refusal = new Error('phase one refused')
  const run = (abort: boolean) =>
    f.entry.run(
      { groupID: f.seed.key.groupID, mutationID: 'closing-attempt' },
      async (reads, closing) => {
        preparation = closing
        const record = await reads.state(1)
        if (record === null || record.deleted) throw new Error('Missing state')
        const state = { ...record, terminal: true, version: record.version + 1 }
        return closing.freeze({
          source: f.seed.key,
          reason: 'terminal',
          prepared: { expected: await reads.lifetime(), value: { state } },
          domain: { states: [state], lifetime: null },
        })
      },
      async (stores, value) => {
        stores.tx.onSubmit({
          validate: () => {
            if (abort) throw refusal
          },
        })
        await stores.incarnation(1).state.save(value.state)
      },
    )
  await expect(run(true)).rejects.toBe(refusal)
  expect(await f.persistence.groups.loadState(f.seed.key)).toMatchObject({ terminal: false })
  if (preparation === undefined) throw new Error('Missing closing preparation')
  const discard = Reflect.get(preparation, 'discard')
  expect(discard).toBeTypeOf('function')
  if (typeof discard !== 'function') throw new Error('Missing discard')
  discard('unrelated-attempt')
  await f.save('progress')
  await expect(run(false)).rejects.toThrow('Closing rollback retry source or domain moved')
  discard('closing-attempt')
  discard('closing-attempt')
  await expect(run(false)).resolves.toBeUndefined()
  expect(await f.persistence.groups.loadState(f.seed.key)).toMatchObject({ terminal: true })
})

for (const outcome of ['commit', 'rollback'] as const) {
  test(`ambiguous outcome keeps D7 ownership (${outcome})`, async () => {
    const { group, f, mls, input, notifications } = await managed('double', true)
    const beforeEpoch = group.access().epoch()
    const fault = f.armWorkFault('final-refusal', 'pending')
    const applied = mls.processCommit({ ...input, admission: testAdmission })
    void applied.catch(() => {})
    let competing: Promise<unknown> | undefined
    let finished = false
    try {
      await Promise.race([
        fault.rejected,
        applied.then(() => {
          throw new Error('No ambiguity')
        }),
      ])
      const entered = vi.fn()
      competing = f.registry.access(group.key.groupID).then(entered)
      void competing.catch(() => {})
      // A checkpoint observes ready continuations without resolving the held backend.
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(entered).toHaveBeenCalledTimes(0)
      expect(group.access().epoch()).toBe(beforeEpoch)
      expect(notifications).toHaveBeenCalledTimes(0)
      await fault.finish(outcome)
      finished = true
      const result = await applied.catch((error: unknown) => error)
      await competing
      expect(entered).toHaveBeenCalledTimes(1)
      if (outcome === 'commit') {
        expect(result).toMatchObject({ applied: true })
        expect(group.access().epoch()).toBe(beforeEpoch + 1)
        expect(notifications).toHaveBeenCalledTimes(1)
      } else {
        expect(result).toBeInstanceOf(Error)
        expect(result).not.toBeInstanceOf(SubmissionFenceError)
        expect(group.access().epoch()).toBe(beforeEpoch)
        expect(notifications).toHaveBeenCalledTimes(0)
      }
    } finally {
      if (!finished) await fault.finish(outcome)
      await applied.catch(() => {})
      await competing?.catch(() => {})
    }
  })
}

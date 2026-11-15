import { commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import { asLogPosition } from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import { createClosingPreparation } from '../src/closing-preparation.js'
import type { ClosingPreparation } from '../src/entry-capability.js'
import { memoryFaults } from '../src/memory-faults.js'
import { createOwnerQueues, takeOwnerSubmitHooks } from '../src/owner-queue.js'
import { GroupStateConflictError, SubmissionFenceError } from '../src/persistence-errors.js'
import type { PendingCommitFault } from '../src/persistence-types.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { runSubmitHooks } from '../src/submit-hooks.js'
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
        stores.tx.onRollback(() => {
          if (preparation === undefined) throw new Error('Missing closing preparation')
          const current = preparation
          expect.soft(() => current.discard('closing-attempt')).toThrow(GroupStateConflictError)
        })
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
  const aborted = preparation
  expect(() => aborted.discard('unrelated-attempt')).toThrow(GroupStateConflictError)
  await f.entry.run(
    { groupID: f.seed.key.groupID, mutationID: 'unrelated-preparation' },
    async (reads, closing) => {
      expect(() => closing.discard('closing-attempt')).toThrow(GroupStateConflictError)
      return { expected: await reads.lifetime(), value: undefined }
    },
    async () => {},
  )
  await f.save('progress')
  await expect(run(false)).rejects.toThrow('Closing rollback retry source or domain moved')
  expect(() => aborted.discard('closing-attempt')).not.toThrow()
  expect(() => aborted.discard('closing-attempt')).not.toThrow()
  await expect(run(false)).resolves.toBeUndefined()
  expect(await f.persistence.groups.loadState(f.seed.key)).toMatchObject({ terminal: true })
  // An older refusal cannot erase the replacement attempt's expectations under the same ID.
  expect(() => aborted.discard('closing-attempt')).toThrow(GroupStateConflictError)
})

for (const outcome of ['commit', 'rollback'] as const) {
  test(`discard refuses ambiguous and after-submit outcomes (${outcome})`, async () => {
    const f = await sourceExecutorFixture()
    const submitted = defer<PendingCommitFault>()
    let preparation: ClosingPreparation | undefined
    let arm = true
    const run = () =>
      f.entry.run(
        { groupID: f.seed.key.groupID, mutationID: 'submitted-closing' },
        async (reads, closing) => {
          preparation = closing
          const record = await reads.state(1)
          if (record === null || record.deleted) throw new Error('Missing state')
          const state = { ...record, terminal: true, version: record.version + 1 }
          const prepared = await closing.freeze({
            source: f.seed.key,
            reason: 'terminal',
            prepared: { expected: await reads.lifetime(), value: { state } },
            domain: { states: [state], lifetime: null },
          })
          expect.soft(() => closing.discard('submitted-closing')).toThrow(GroupStateConflictError)
          return prepared
        },
        async (stores, value) => {
          if (preparation === undefined) throw new Error('Missing closing preparation')
          const current = preparation
          expect.soft(() => current.discard('submitted-closing')).toThrow(GroupStateConflictError)
          await stores.incarnation(1).state.save(value.state)
          if (arm) {
            arm = false
            submitted.resolve(memoryFaults(f.db).rejectCommitPending())
          }
        },
      )
    const applied = run()
    void applied.catch(() => {})
    const fault = await submitted.promise
    let finished = false
    try {
      await fault.rejected
      if (preparation === undefined) throw new Error('Missing closing preparation')
      const ambiguous = preparation
      expect.soft(() => ambiguous.discard('submitted-closing')).toThrow(GroupStateConflictError)
      await fault.finish(outcome)
      finished = true
      const result = await applied.catch((error: unknown) => error)
      expect(() => ambiguous.discard('submitted-closing')).toThrow(GroupStateConflictError)
      if (outcome === 'rollback') {
        expect(result).toBeInstanceOf(Error)
        await f.save('progress')
        await expect(run()).rejects.toThrow('Closing rollback retry source or domain moved')
      } else {
        expect(result).toBeUndefined()
        expect(await f.persistence.groups.loadState(f.seed.key)).toMatchObject({ terminal: true })
        await expect(run()).rejects.toBeInstanceOf(GroupStateConflictError)
      }
    } finally {
      if (!finished) await fault.finish(outcome)
      await applied.catch(() => {})
    }
  })
}

test('fence-refused retry discard preserves an earlier submitted rollback expectation', async () => {
  const f = await sourceExecutorFixture()
  const submitted = defer<PendingCommitFault>()
  const refusal = new Error('phase one refused retry')
  let preparation: ClosingPreparation | undefined
  const run = (outcome: 'rollback-after-submit' | 'fence-refusal' | 'commit') =>
    f.entry.run(
      { groupID: f.seed.key.groupID, mutationID: 'reused-closing' },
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
          validate() {
            if (outcome === 'fence-refusal') throw refusal
          },
        })
        await stores.incarnation(1).state.save(value.state)
        if (outcome === 'rollback-after-submit')
          submitted.resolve(memoryFaults(f.db).rejectCommitPending())
      },
    )
  const applied = run('rollback-after-submit')
  void applied.catch(() => {})
  const fault = await submitted.promise
  try {
    await fault.rejected
  } finally {
    await fault.finish('rollback')
  }
  await expect(applied).rejects.toMatchObject({ name: 'StorageOutcomeUnknownError' })
  expect(await f.persistence.groups.loadState(f.seed.key)).toMatchObject({ terminal: false })
  await expect(run('fence-refusal')).rejects.toBe(refusal)
  if (preparation === undefined) throw new Error('Missing refused preparation')
  const refused = preparation
  expect(() => refused.discard('reused-closing')).not.toThrow()
  expect(() => refused.discard('reused-closing')).not.toThrow()
  await f.save('progress')
  await expect(run('commit')).rejects.toThrow('Closing rollback retry source or domain moved')
  expect(await f.persistence.groups.loadState(f.seed.key)).toMatchObject({ terminal: false })
})

test('discard refuses a prepared attempt superseded by an in-entry retry', async () => {
  const f = await sourceExecutorFixture()
  const owners = createOwnerQueues()
  const refusal = new Error('phase one refused original attempt')
  let preparation: ClosingPreparation | undefined
  let submitted = false
  await f.entry.read(f.seed.key.groupID, async (reads) => {
    await owners.run(
      'transition',
      { groupID: f.seed.key.groupID, ownerDID: null },
      async (entry) => {
        await entry.enter('prepare')
        const { closing } = createClosingPreparation({
          entry,
          reads,
          request: { groupID: f.seed.key.groupID, mutationID: 'retried-closing' },
          coordinator: owners,
        })
        preparation = closing
        const record = await reads.state(1)
        if (record === null || record.deleted) throw new Error('Missing state')
        const state = { ...record, terminal: true, version: record.version + 1 }
        await closing.freeze({
          source: f.seed.key,
          reason: 'terminal',
          prepared: { expected: await reads.lifetime(), value: { state } },
          domain: { states: [state], lifetime: null },
        })
        await entry.enter('work')
        entry.onSubmit({
          validate: () => {
            throw refusal
          },
        })
        await entry.enter('outcome')
        const context = { startVersion: () => 0 }
        expect(() => runSubmitHooks(takeOwnerSubmitHooks(entry), context)).toThrow(refusal)
        await entry.enter('work')
        entry.onSubmit({
          close: () => {
            submitted = true
          },
        })
        await entry.enter('outcome')
        runSubmitHooks(takeOwnerSubmitHooks(entry), context)
        entry.settle('committed')
      },
    )
  })
  expect(submitted).toBe(true)
  if (preparation === undefined) throw new Error('Missing original preparation')
  const stale = preparation
  expect(() => stale.discard('retried-closing')).toThrow(GroupStateConflictError)
})

test.each(['work', 'before-commit'] as const)(
  'discard refuses an ordinary %s failure and preserves changed-source guards',
  async (phase) => {
    const f = await sourceExecutorFixture()
    let preparation: ClosingPreparation | undefined
    const run = () =>
      f.entry.run(
        { groupID: f.seed.key.groupID, mutationID: 'ordinary-closing' },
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
          await stores.incarnation(1).state.save(value.state)
          if (phase === 'work') throw new Error('Ordinary work failure')
          memoryFaults(f.db).failNext('before-commit')
        },
      )
    await expect(run()).rejects.toThrow(
      phase === 'work' ? 'Ordinary work failure' : 'Injected before-commit failure',
    )
    if (preparation === undefined) throw new Error('Missing closing preparation')
    const failed = preparation
    expect(() => failed.discard('ordinary-closing')).toThrow(GroupStateConflictError)
    await f.save('progress')
    await expect(run()).rejects.toThrow('Closing rollback retry source or domain moved')
  },
)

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

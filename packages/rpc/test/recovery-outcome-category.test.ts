import { createMemoryRecoveryJournal, drainUntil } from '@kumiai/rpc-testing'
import { defineErrors, getErrorDetails, hasCategory } from '@sozai/error'
import { expect, test, vi } from 'vitest'

import { buildLedgerCommit } from './fixtures/peer.js'
import { prepareUnconfirmedRecovery } from './fixtures/unconfirmed-recovery.js'

const Failures = defineErrors('TT', { CONNECTION_DOWN: 'unavailable' })
const connectionDown = () => Failures.create('CONNECTION_DOWN', { message: 'offline' })

async function setup() {
  const recoveryJournal = createMemoryRecoveryJournal()
  const s = await prepareUnconfirmedRecovery({ recoveryJournal })
  return { ...s, recoveryJournal }
}

test('a connection lost before a recovery publication exists stays unavailable', async () => {
  const s = await setup()
  const failure = connectionDown()
  vi.spyOn(s.alice.mls, 'prepareRecovery').mockRejectedValue(failure)
  await expect(s.alice.peer.recover()).rejects.toBe(failure)
  expect(await s.recoveryJournal.get()).toBeNull()
})

test('a connection lost after another commit replaced the recovery stays unavailable', async () => {
  const s = await setup()
  const failure = connectionDown()
  const put = s.recoveryJournal.put.bind(s.recoveryJournal)
  const stored = vi.spyOn(s.recoveryJournal, 'put').mockImplementationOnce(async (record) => {
    await put(record)
    await s.bob.peer.commit({
      build: buildLedgerCommit({ member: s.bob, tokens: ['circle:x=Bob'] }),
    })
    vi.spyOn(s.alice.mls, 'createRecoveryRequest').mockRejectedValue(failure)
  })
  const cleared = vi.spyOn(s.recoveryJournal, 'clear')
  let error: unknown
  void s.alice.peer.recover().catch((reason: unknown) => {
    error = reason
  })
  await drainUntil({ done: () => error != null, description: 'recovery settled' })
  expect(error).toBe(failure)
  expect(stored).toHaveBeenCalledOnce()
  expect(cleared).toHaveBeenCalledOnce()
  expect(await s.recoveryJournal.get()).toBeNull()
  expect(s.confirmations()).toBe(0)
})

test('a connection lost after the recovery publication exists interrupts the recovery', async () => {
  const s = await setup()
  const failure = connectionDown()
  vi.spyOn(s.recoveryJournal, 'markPublished').mockRejectedValueOnce(failure)
  const error = await s.alice.peer.recover().catch((reason: unknown) => reason)
  expect(await s.recoveryJournal.get()).not.toBeNull()
  expect(getErrorDetails(error)).toMatchObject({
    category: 'outcomeUnknown',
    reason: 'RECOVERY_INTERRUPTED',
  })
  expect(error).toMatchObject({ cause: failure })
  expect(s.events).toContainEqual(expect.objectContaining({ reason: 'error', error: failure }))
})

test('a connection lost after the recovery was adopted interrupts the recovery', async () => {
  const s = await setup()
  s.restorePublish()
  const failure = connectionDown()
  const clear = s.recoveryJournal.clear.bind(s.recoveryJournal)
  vi.spyOn(s.recoveryJournal, 'clear').mockImplementation(async (publishID) => {
    await clear(publishID)
    vi.spyOn(s.alice.mls, 'getLedger').mockRejectedValue(failure)
  })
  const recovering = s.alice.peer.recover().catch((reason: unknown) => reason)
  let error: unknown
  void recovering.then((reason) => {
    error = reason
  })
  await drainUntil({ done: () => error != null, description: 'recovery settled' })
  expect(await s.recoveryJournal.get()).toBeNull()
  expect(s.alice.mls.epoch()).toBe(2)
  expect(hasCategory(error, 'outcomeUnknown')).toBe(true)
  expect(error).toMatchObject({ data: { reason: 'RECOVERY_INTERRUPTED' }, cause: failure })
})

test('a recovery record that cannot be read back interrupts the recovery', async () => {
  const s = await setup()
  const failure = connectionDown()
  vi.spyOn(s.recoveryJournal, 'put').mockImplementation(async () => {
    vi.spyOn(s.recoveryJournal, 'get').mockRejectedValue(connectionDown())
    throw failure
  })
  await expect(s.alice.peer.recover()).rejects.toMatchObject({
    data: { reason: 'RECOVERY_INTERRUPTED' },
    cause: failure,
  })
})

import { expect, test } from 'vitest'

import { createWriteAheadHarness } from './fixtures/adoption-write-ahead.js'

const windows = [
  { crash: 'beforeObligation', obligations: 0, journal: false, accepted: false, published: false },
  { crash: 'beforeJournal', obligations: 1, journal: false, accepted: false, published: false },
  { crash: 'beforePublish', obligations: 1, journal: true, accepted: false, published: false },
  { crash: 'afterPublish', obligations: 1, journal: true, accepted: false, published: true },
  { crash: 'beforeAdopt', obligations: 1, journal: true, accepted: true, published: true },
  { crash: 'afterJournalClear', obligations: 1, journal: false, accepted: false, published: true },
  { crash: 'afterControl', obligations: 1, journal: false, accepted: false, published: true },
] as const

test.each(windows)('preserves durable state at $crash', async (window) => {
  const h = createWriteAheadHarness()
  await expect(h.publish({ crash: window.crash })).rejects.toThrow('crash')
  expect(await h.restartStore().list()).toHaveLength(window.obligations)
  const entry = await h.journal.get()
  expect(entry !== null).toBe(window.journal)
  expect(entry?.acceptedAs != null).toBe(window.accepted)
  expect(h.published.length !== 0).toBe(window.published)
  if (entry != null) expect(entry.transition).toEqual(h.transition)
})

test('keeps the obligation after accepted control until reconciliation clears it', async () => {
  const h = createWriteAheadHarness()
  await h.publish()
  expect(await h.journal.get()).toBeNull()
  expect(await h.restartStore().list()).toEqual([h.record])
  expect(h.trace).toEqual([
    'obligation',
    'journal',
    'publish',
    'accepted',
    'adopt',
    'journal.clear',
    'control',
  ])
})

test('does not write a journal or publish when the obligation write fails', async () => {
  const h = createWriteAheadHarness()
  h.refuseObligation()
  await expect(h.publish()).rejects.toThrow('write failed')
  expect(await h.journal.get()).toBeNull()
  expect(h.published).toEqual([])
})

test('retains the orphan without publishing when the journal write fails', async () => {
  const h = createWriteAheadHarness()
  h.refuseJournal()
  await expect(h.publish()).rejects.toThrow('journal failed')
  expect(await h.restartStore().list()).toEqual([h.record])
  expect(h.published).toEqual([])
  expect(h.signRequests).toEqual([])
  await h.observe()
  expect(await h.restartStore().list()).toEqual([])
  expect(h.signRequests).toEqual([])
})

test('clears the journal before the matching obligation on definite head mismatch', async () => {
  const h = createWriteAheadHarness()
  await h.publish({ headMismatch: true })
  expect(h.trace.slice(-3)).toEqual(['journal.clear', 'obligation.clear', 'discard'])
  expect(await h.journal.get()).toBeNull()
  expect(await h.restartStore().list()).toEqual([])
})

test('retains the obligation if head mismatch cleanup crashes between clears', async () => {
  const h = createWriteAheadHarness()
  await expect(h.publish({ headMismatch: true, crash: 'afterJournalClear' })).rejects.toThrow(
    'crash',
  )
  expect(await h.journal.get()).toBeNull()
  expect(await h.restartStore().list()).toEqual([h.record])
})

test('replays the exact signed transition after publication loses its acknowledgement', async () => {
  const h = createWriteAheadHarness()
  await expect(h.publish({ crash: 'afterPublish' })).rejects.toThrow('crash')
  await h.replay()
  expect(h.published).toHaveLength(2)
  expect(h.published[1]).toEqual(h.published[0])
  expect(await h.journal.get()).toBeNull()
  expect(await h.restartStore().list()).toEqual([h.record])
})

test('repairs an accepted journal without publishing or signing a new transition', async () => {
  const h = createWriteAheadHarness()
  await expect(h.publish({ crash: 'beforeAdopt' })).rejects.toThrow('crash')
  const published = structuredClone(h.published)
  await h.replay()
  expect(h.published).toEqual(published)
  expect(h.trace.slice(-2)).toEqual(['adopt', 'journal.clear'])
  expect(await h.journal.get()).toBeNull()
})

test('excludes reconciliation from the record-only stage while the journal write is paused', async () => {
  const h = createWriteAheadHarness()
  const pause = h.pauseJournal()
  const publication = h.publish()
  await pause.entered
  const observation = h.observe()
  expect(await h.restartStore().list()).toHaveLength(1)
  expect(h.observations).toEqual([])
  pause.release()
  await publication
  await observation
  expect(h.observations).toEqual([{ obligations: 0, journal: false }])
})

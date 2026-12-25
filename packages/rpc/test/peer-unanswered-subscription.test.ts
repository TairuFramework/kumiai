import { drainUntil } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { delegatedPeers } from './fixtures/delegated-recovery.js'

async function unansweredCommitTopic() {
  const s = await delegatedPeers()
  const answered = Promise.withResolvers<void>()
  const asked = vi.fn<() => void>()
  const subscribe = s.hub.subscribe.bind(s.hub)
  let refusesActivation = false
  vi.spyOn(s.hub, 'subscribe').mockImplementation(async (params) => {
    if (params.topicID === s.topic) {
      if (refusesActivation) throw new Error('Topic unavailable')
      if (params.retention != null) {
        asked()
        await answered.promise
      }
    }
    return subscribe(params)
  })
  return {
    ...s,
    asked,
    answered,
    refuseActivation: (refusing: boolean) => {
      refusesActivation = refusing
    },
  }
}

test('recovery completes when the hub does not answer the commit topic subscription it opens', async () => {
  const s = await unansweredCommitTopic()
  s.refuseActivation(true)
  const alice = await s.restart()
  await expect(alice.peer.resync()).rejects.toThrow('Topic unavailable')
  expect(s.asked).not.toHaveBeenCalled()
  s.refuseActivation(false)
  s.verdicts.push('confirmed')
  s.publications.push('001')
  expect(await s.finish()).toMatchObject({ advanced: true })
  expect(s.asked).toHaveBeenCalledOnce()
  expect(alice.mls.epoch()).toBe(2)
  expect(alice.recoveryJournal.record()).toBeNull()
  expect(alice.peer.isActivated()).toBe(true)
})

test('recovery ends while an earlier commit topic subscription is unanswered and completes after the answer', async () => {
  const s = await unansweredCommitTopic()
  const alice = await s.restart()
  await drainUntil({
    done: () => s.asked.mock.calls.length > 0,
    description: 'the commit topic subscription',
  })
  s.verdicts.push('confirmed')
  s.publications.push('001')
  await expect(s.finish()).rejects.toMatchObject({ name: 'RequestTimeoutError' })
  expect(alice.recoveryJournal.record()).toMatchObject({ position: '001', abandoned: false })
  s.answered.resolve()
  expect(await s.finish()).toMatchObject({ advanced: true })
  expect(alice.recoveryJournal.record()).toBeNull()
  expect(alice.mls.epoch()).toBe(2)
  expect(s.published).toHaveLength(1)
})

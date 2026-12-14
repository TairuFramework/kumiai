import type { StoredMessage } from '@kumiai/hub-protocol'
import { expect, onTestFinished, test, vi } from 'vitest'

import { recoveryFlowFixture } from './fixtures/anchored-recovery-flow.js'

test.each(['walk', 'receive'] as const)(
  'authenticated guarded %s applies real wire commits without message binding bytes',
  async (entry) => {
    const f = await recoveryFlowFixture()
    await f.proofs.proveInstalled()
    let received: Promise<IteratorResult<StoredMessage>> | undefined
    if (entry === 'receive') {
      await f.bindings.prepare({ tag: f.identity.commitTag, historical: true })
      const incoming = f.adapter
        .receive({
          subscriberDID: f.device.id,
          topicID: f.identity.commitTopicID,
        })
        [Symbol.asyncIterator]()
      onTestFinished(async () => {
        await incoming.return?.()
      })
      received = incoming.next()
    }
    const position = await f.publishMemberCommit()
    const fetch = f.adapter.fetchTopic.bind(f.adapter)
    const requests = vi.spyOn(f.adapter, 'fetchTopic').mockImplementation(async (request) => {
      const result = await fetch(request)
      for (const message of result.messages) expect(message.binding).toBeUndefined()
      return result
    })
    if (entry === 'walk') expect(await f.walker.walk()).toBe(true)
    else {
      const delivery = await received
      if (delivery == null || delivery.done) throw new Error('Missing real wire delivery')
      expect(delivery.value.binding).toBeUndefined()
      await f.walker.receive(delivery.value)
    }
    expect(f.applied).toEqual([position])
    expect(f.savedProof()?.nodeID).toBe(f.node(1))
    expect(requests.mock.calls[0]?.[0]).toMatchObject({
      topicID: f.identity.commitTopicID,
      node: f.node(0),
      requireBound: f.identity.chainID,
      bound: true,
    })
  },
)

test('a refused real wire guard cannot authorise inspection from message metadata', async () => {
  const f = await recoveryFlowFixture()
  await f.proofs.proveInstalled()
  await f.publishMemberCommit()
  const fetch = f.adapter.fetchTopic.bind(f.adapter)
  vi.spyOn(f.adapter, 'fetchTopic').mockImplementation((request) =>
    fetch({ ...request, requireBound: f.node(3) }),
  )
  await expect(f.walker.walk()).rejects.toThrow()
  expect(f.applied).toEqual([])
  expect(f.savedProof()?.nodeID).toBe(f.node(0))
})

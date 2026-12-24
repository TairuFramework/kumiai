import { AuthorizationDeniedError } from '@kumiai/hub-protocol'
import { defineErrors } from '@sozai/error'
import { afterEach, expect, test, vi } from 'vitest'

import { createAnchoredApplyFixture, disposeAnchoredApply } from './fixtures/anchored-apply.js'

const StorageErrors = defineErrors('ST', {
  CONNECTION_DOWN: 'unavailable',
  WRITE_UNSURE: 'outcomeUnknown',
})

afterEach(async () => {
  vi.useRealTimers()
  await disposeAnchoredApply()
})

test.each(['CONNECTION_DOWN', 'WRITE_UNSURE'] as const)(
  'a pass requested before the lifecycle retry does not keep the group blocked (%s)',
  async (reason) => {
    const changes: Array<unknown> = []
    const f = await createAnchoredApplyFixture({
      handlers: { 'chat/changed': ({ data }: { data: unknown }) => void changes.push(data) },
    })
    await f.member.peer.dispose()
    const carol = await f.openMember({ localDID: 'carol' })
    const commit = await f.build({ nonce: 'applied', removes: ['alice'] })
    let isRefused = true
    let subscribes = 0
    f.onSubscribe(async (topicID, params) => {
      if (topicID !== commit.topicID || params.proof == null || params.retention == null) return
      subscribes++
      await params.proof()
      if (isRefused) throw new AuthorizationDeniedError()
    })
    const { peer, mls } = f.restart()
    await expect.poll(() => subscribes).toBeGreaterThan(0)
    await peer.replay()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    isRefused = false
    await f.hubEvents.emit('status', { type: 'disconnected' })
    const readEpoch = vi.spyOn(mls, 'readEpoch').mockRejectedValueOnce(StorageErrors.create(reason))
    peer.reauthorize()
    await vi.advanceTimersByTimeAsync(100)
    expect(readEpoch).toHaveBeenCalled()
    expect(peer.isActivated()).toBe(false)
    const publish = vi.spyOn(f.hub, 'publish')
    await peer.retryAppDelivery(commit.topicID)
    await vi.advanceTimersByTimeAsync(1000)
    expect(peer.isActivated()).toBe(false)
    expect(publish).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(peer.isActivated()).toBe(true)
    await commit.send()
    await commit.adopt()
    await vi.advanceTimersByTimeAsync(5000)
    expect(mls.epoch()).toBe(2)
    await carol.peer.dispose()
  },
)

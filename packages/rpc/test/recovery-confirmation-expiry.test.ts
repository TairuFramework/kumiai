import { setTimeout as nativeDelay } from 'node:timers/promises'
import { drainUntil, type FakeHub } from '@kumiai/rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { encodeRecoveryConfirmRequest } from '../src/recovery.js'
import { rendezvousTopic } from '../src/topic.js'
import { publishCommit, publishedCommitDigest } from './fixtures/commits.js'
import { prepareUnconfirmedRecovery } from './fixtures/unconfirmed-recovery.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

test('an expired outcome confirms the same journalled recovery commit on retry', async () => {
  const s = await prepareUnconfirmedRecovery()
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
  s.restorePublish()
  const publish = s.hub.publish.bind(s.hub)
  let dropping = true
  let dropped = 0
  vi.spyOn(s.hub, 'publish').mockImplementation((params) => {
    if (
      params.senderDID === 'bob' &&
      decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryVerdict &&
      dropping
    ) {
      dropped++
      return publish({ ...params, topicID: `undelivered/${params.topicID}` })
    }
    return publish(params)
  })
  let firstSettled = false
  const first = s.alice.peer.recover().finally(() => {
    firstSettled = true
  })
  await drainUntil({ done: () => dropped > 0, description: 'lost responder verdict' })
  await drainUntil({
    done: async () => {
      await nativeDelay(10)
      await vi.advanceTimersByTimeAsync(120)
      return firstSettled
    },
    description: 'first settlement',
  })
  expect(await first).toEqual({ advanced: false, reenact: [] })
  expect(s.alice.mls.epoch()).toBe(1)
  dropping = false
  await vi.advanceTimersByTimeAsync(1000)
  let settled = false
  const retry = s.alice.peer.recover().finally(() => {
    settled = true
  })
  await drainUntil({
    done: async () => {
      await nativeDelay(10)
      await vi.advanceTimersByTimeAsync(120)
      return settled
    },
    description: 'retry settlement',
  })
  expect(await retry).toEqual({ advanced: true, reenact: [] })
  expect(s.alice.mls.epoch()).toBe(s.bob.mls.epoch())
  expect(s.alice.recoveryJournal?.record()).toBeNull()
  expect(
    s.hub.published.filter((frame) => frame.senderDID === 'alice' && frame.topicID === s.topicID),
  ).toHaveLength(1)
})

test.each(['digest', 'position', 'advanced', 'derived-epoch', 'stranded'] as const)(
  'an expired outcome refuses unsafe reconstruction: %s',
  async (guard) => {
    const s = await prepareUnconfirmedRecovery()
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
    const { sequenceID: position } = await publishCommit({
      hub: s.hub,
      senderDID: 'carol',
      recoverySecret: s.recoverySecret,
      epoch: 1,
      external: true,
    })
    await s.bob.peer.resync()
    expect(s.bob.mls.epoch()).toBe(2)
    await vi.advanceTimersByTimeAsync(601)
    s.restorePublish()
    const requestID = 'expired-outcome-request'
    const request = {
      requestID,
      request: await s.alice.mls.createRecoveryRequest({ purpose: 'rejoin', requestID }),
      position,
      commitDigest: publishedCommitDigest(s.hub, position),
    }
    if (guard === 'advanced') {
      await publishCommit({
        hub: s.hub,
        senderDID: 'carol',
        recoverySecret: s.recoverySecret,
        epoch: 2,
      })
      await s.bob.peer.resync()
      expect(s.bob.mls.epoch()).toBe(3)
    }
    if (guard === 'stranded') {
      await publishCommit({
        hub: s.hub,
        senderDID: 'carol',
        recoverySecret: s.recoverySecret,
        epoch: 4,
      })
      await s.bob.peer.resync()
      expect((await s.bob.appOutbox.getCommitCursor())?.stranded).toBe(true)
    }
    const derive = s.bob.mls.confirmationKey.bind(s.bob.mls)
    const derivations = vi.spyOn(s.bob.mls, 'confirmationKey')
    let rejectedKey: Uint8Array | undefined
    if (guard === 'derived-epoch') {
      derivations.mockImplementation(async (params) => {
        const result = await derive(params)
        rejectedKey = result.key
        return { ...result, epoch: result.epoch + 1 }
      })
    }
    const sealed = vi.spyOn(s.bob.mls, 'sealRecoveryVerdict')
    await s.hub.publish({
      senderDID: 'alice',
      topicID: rendezvousTopic(s.recoverySecret),
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryConfirmRequest,
        payload: encodeRecoveryConfirmRequest({
          ...request,
          ...(guard === 'digest' ? { commitDigest: 'another-digest' } : {}),
          ...(guard === 'position' ? { position: `${request.position}x` } : {}),
        }),
      }),
    })
    await nativeDelay(30)
    await vi.advanceTimersByTimeAsync(100)
    await nativeDelay(30)
    expect(sealed).not.toHaveBeenCalled()
    expect(derivations).toHaveBeenCalledTimes(guard === 'derived-epoch' ? 1 : 0)
    if (guard === 'derived-epoch') expect(rejectedKey).toEqual(new Uint8Array(32))
  },
)

test('a member commit applied by a responder cannot rebuild a confirmation', async () => {
  const s = await prepareUnconfirmedRecovery()
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
  const hub: FakeHub = s.hub
  const { sequenceID: position } = await publishCommit({
    hub,
    senderDID: 'carol',
    recoverySecret: s.recoverySecret,
    epoch: 1,
  })
  await s.bob.peer.resync()
  expect(s.bob.mls.epoch()).toBe(2)
  await vi.advanceTimersByTimeAsync(601)
  const requestID = 'member-commit-confirmation'
  const request = await s.alice.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const derivations = vi.spyOn(s.bob.mls, 'confirmationKey')
  const sealed = vi.spyOn(s.bob.mls, 'sealRecoveryVerdict')
  s.restorePublish()
  await hub.publish({
    senderDID: 'alice',
    topicID: rendezvousTopic(s.recoverySecret),
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.recoveryConfirmRequest,
      payload: encodeRecoveryConfirmRequest({
        requestID,
        request,
        position,
        commitDigest: publishedCommitDigest(hub, position),
      }),
    }),
  })
  await nativeDelay(30)
  await vi.advanceTimersByTimeAsync(100)
  await nativeDelay(30)
  expect(sealed).not.toHaveBeenCalled()
  expect(derivations).not.toHaveBeenCalled()
})

import { HubErrors } from '@kumiai/hub-protocol'
import type { HubProofFactory } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'
import { InstalledProofUnavailableError } from '../src/proof-readiness.js'

test('waiting for an unanswered topic subscription has a deadline', async () => {
  vi.useFakeTimers()
  const hub = new FakeHub()
  hub.subscribe = () => new Promise<never>(() => {})
  const mux = createHubMux({ hub, localDID: 'alice', answerTimeoutMs: 10 })
  mux.start()
  mux.retainTopic('waiting')
  const settled = vi.fn()
  const waiting = mux.waitForSubscription('waiting')
  void waiting?.then(settled, settled)
  try {
    await vi.advanceTimersByTimeAsync(10)
    expect(settled).toHaveBeenCalledOnce()
    await expect(waiting).rejects.toMatchObject({ name: 'RequestTimeoutError' })
  } finally {
    await mux.dispose()
    vi.useRealTimers()
  }
})

test('a released subscription upgrade cannot replace a reopened topic', async () => {
  const hub = new FakeHub()
  const asked: Array<{ proof?: HubProofFactory; resolve(): void }> = []
  hub.subscribe = (params) =>
    new Promise<void>((resolve) => asked.push({ proof: params.proof, resolve }))
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  const oldProof = async () => 'old'
  const newProof = async () => 'new'
  const close = mux.onInbound({ topicID: 'reopened', listener: () => {} })
  const closeUpgrade = mux.onInbound({
    topicID: 'reopened',
    listener: () => {},
    options: { proof: oldProof },
  })
  close()
  closeUpgrade()
  mux.onInbound({ topicID: 'reopened', listener: () => {}, options: { proof: newProof } })
  try {
    expect(asked).toHaveLength(2)
    expect(await asked[1]?.proof?.()).toBe('new')
    asked[0]?.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(asked).toHaveLength(2)
  } finally {
    await mux.dispose()
  }
})

test('disposing settles a subscription wait even when the hub ignores cancellation', async () => {
  vi.useFakeTimers()
  const hub = new FakeHub()
  hub.subscribe = () => new Promise<never>(() => {})
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  mux.retainTopic('waiting')
  const checked = expect(mux.waitForSubscription('waiting')).rejects.toMatchObject({
    name: 'PeerDisposedError',
  })
  try {
    await mux.dispose()
    await checked
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    await mux.dispose()
    vi.useRealTimers()
  }
})

test('a subscription waiting for proof still has a deadline', async () => {
  vi.useFakeTimers()
  const hub = new FakeHub()
  const proofWait = new InstalledProofUnavailableError({
    wait: () => new Promise<never>(() => {}),
    isPending: () => true,
  })
  hub.subscribe = () => {
    throw proofWait
  }
  const mux = createHubMux({ hub, localDID: 'alice', answerTimeoutMs: 10 })
  mux.start()
  mux.retainTopic('waiting')
  const checked = expect(mux.waitForSubscription('waiting')).rejects.toMatchObject({
    name: 'RequestTimeoutError',
  })
  try {
    await vi.advanceTimersByTimeAsync(10)
    await checked
  } finally {
    await mux.dispose()
    vi.useRealTimers()
  }
})

test('a proof wait that throws because the peer closes leaves no unhandled rejection', async () => {
  const unhandled: Array<unknown> = []
  const record = (reason: unknown) => unhandled.push(reason)
  const others = process.listeners('unhandledRejection')
  process.removeAllListeners('unhandledRejection')
  process.on('unhandledRejection', record)
  const hub = new FakeHub()
  const closed = new AbortController()
  closed.abort()
  const subscribe = vi.fn(() => {
    throw new InstalledProofUnavailableError({
      wait: () => {
        closed.signal.throwIfAborted()
        return Promise.resolve()
      },
      isPending: () => false,
    })
  })
  hub.subscribe = subscribe
  const onSubscribeFailed = vi.fn()
  const mux = createHubMux({ hub, localDID: 'alice', onSubscribeFailed })
  try {
    mux.start()
    mux.retainTopic('closing')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(unhandled).toEqual([])
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(onSubscribeFailed).not.toHaveBeenCalled()
  } finally {
    await mux.dispose()
    process.off('unhandledRejection', record)
    for (const listener of others) process.on('unhandledRejection', listener)
  }
})

test('another holder preserves a pending proof upgrade', async () => {
  const hub = new FakeHub()
  const asked: Array<{ proof?: HubProofFactory; resolve(): void }> = []
  hub.subscribe = (params) =>
    new Promise<void>((resolve) => asked.push({ proof: params.proof, resolve }))
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  mux.onInbound({ topicID: 'upgraded', listener: () => {} })
  mux.onInbound({
    topicID: 'upgraded',
    listener: () => {},
    options: { proof: async () => 'current' },
  })
  mux.onInbound({ topicID: 'upgraded', listener: () => {} })
  try {
    asked[0]?.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(asked).toHaveLength(2)
    expect(await asked[1]?.proof?.()).toBe('current')
  } finally {
    await mux.dispose()
  }
})

test('reopening a held topic with the same proof does not subscribe again', async () => {
  const hub = new FakeHub()
  const subscribe = vi.fn(async () => {})
  hub.subscribe = subscribe
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  const options = { proof: async () => 'proof' }
  try {
    for (let index = 0; index < 4; index++) {
      const close = mux.onInbound({ topicID: 'held', listener: () => {}, options })
      await new Promise<void>((resolve) => setImmediate(resolve))
      close()
    }
    expect(subscribe).toHaveBeenCalledOnce()
  } finally {
    await mux.dispose()
  }
})

test('a refused topic reopened with a new proof does not use the old one', async () => {
  const hub = new FakeHub()
  const proofs: Array<string | undefined> = []
  hub.subscribe = async (params) => {
    proofs.push(await params.proof?.())
    throw HubErrors.create('SUBSCRIPTION_QUOTA')
  }
  const mux = createHubMux({ hub, localDID: 'alice', subscribeRetryDelaysMs: [] })
  mux.start()
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
  try {
    for (const proof of ['old', 'new']) {
      const close = mux.onInbound({
        topicID: 'refused',
        listener: () => {},
        options: { proof: async () => proof },
      })
      await turn()
      close()
    }
    expect(proofs).toEqual(['old', 'new'])
  } finally {
    await mux.dispose()
  }
})

test('a proof upgrade released at once does not subscribe without a holder', async () => {
  const hub = new FakeHub()
  const subscribe = vi.fn(async () => {})
  hub.subscribe = subscribe
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
  try {
    const close = mux.onInbound({ topicID: 'held', listener: () => {} })
    await turn()
    const closeUpgrade = mux.onInbound({
      topicID: 'held',
      listener: () => {},
      options: { proof: async () => 'proof' },
    })
    close()
    closeUpgrade()
    await turn()
    expect(subscribe).toHaveBeenCalledOnce()
  } finally {
    await mux.dispose()
  }
})

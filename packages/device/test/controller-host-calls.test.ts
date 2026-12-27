import type { RecoverySnapshot } from '@kumiai/mls-rpc'
import { expect, test } from 'vitest'

import { createHostCalls, trackControllers } from '../src/host-calls.js'

const request = {
  groupID: 'group',
  controllerID: 'controller',
  current: { id: 'controller', head: { sequence: 0, digest: 'head' } },
  recorded: { head: null, generation: 0 },
}

test.each([false, true])(
  'a recovery renewal callback is tracked until it ends: throws=%s',
  async (throws) => {
    const calls = createHostCalls()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const error = new Error('app unavailable')
    const controllers = trackControllers({
      calls,
      controllers: {
        renew: async () => {
          entered.resolve()
          await release.promise
          if (throws) throw error
          return null
        },
      },
    })
    const result = controllers?.renew?.(request)
    await entered.promise
    expect(calls.isRunning()).toBe(true)
    release.resolve()
    if (throws) await expect(result).rejects.toBe(error)
    else expect(await result).toBeNull()
    expect(calls.isRunning()).toBe(false)
  },
)

test('an aborted signal releases the tracked callback before its late rejection', async () => {
  const calls = createHostCalls()
  const signal = new AbortController()
  const release = Promise.withResolvers<null>()
  const controllers = trackControllers({
    calls,
    signal: signal.signal,
    controllers: { renew: () => release.promise },
  })
  const error = new Error('stopped')
  const result = expect(controllers?.renew?.(request)).rejects.toBe(error)
  expect(calls.isRunning()).toBe(true)
  signal.abort(error)
  await result
  expect(calls.isRunning()).toBe(false)
  release.reject(new Error('late rejection'))
  await Promise.resolve()
  expect(calls.isRunning()).toBe(false)
})

test.each(['authorizeRequester', 'openCandidate', 'isSignerAllowed', 'assertCurrent'] as const)(
  'recovery policy %s is copied, tracked and interrupted without waiting for its answer',
  async (method) => {
    const calls = createHostCalls()
    const stop = new AbortController()
    const release = Promise.withResolvers<void>()
    const tx = { scope: 'device' }
    const snapshot: RecoverySnapshot = {
      groupID: 'group',
      epoch: 0,
      anchor: { controller: 'controller', creatorDID: 'creator', version: 1 },
      members: [],
      registry: { controllers: new Map(), devices: new Map(), leaves: new Map() },
      bindings: new Map(),
      capabilityTokens: new Map(),
      revokedDIDs: new Set<string>(),
      terminalRevokedDIDs: new Set<string>(),
      roster: { roles: new Map() },
      hub: null,
      ledger: [],
      memberLongForms: new Map(),
    }
    const signer = { did: 'signer', binding: null }
    const pause = async () => {
      await release.promise
    }
    const controllers = trackControllers({
      calls,
      signal: stop.signal,
      controllers: {
        authorizeRequester: async ({ group }) => {
          group.members.length = 5
          await pause()
          return true
        },
        openCandidate: async ({ group }) => {
          group.members.length = 5
          if (method === 'openCandidate') await pause()
          return {
            isSignerAllowed: async (value) => {
              value.did = 'changed'
              await pause()
              return true
            },
            assertCurrent: async (scope, signers) => {
              expect(scope).toBe(tx)
              if (signers[0] != null) signers[0].did = 'changed'
              await pause()
            },
          }
        },
      },
    })
    let answer: Promise<unknown> | undefined
    if (method === 'authorizeRequester')
      answer = controllers?.authorizeRequester?.({ group: snapshot, requesterDID: 'requester' })
    else if (method === 'openCandidate') answer = controllers?.openCandidate?.({ group: snapshot })
    else {
      const authority = await controllers?.openCandidate?.({ group: snapshot })
      answer =
        method === 'isSignerAllowed'
          ? authority?.isSignerAllowed(signer)
          : authority?.assertCurrent(tx, [signer])
    }
    expect(snapshot.members).toEqual([])
    expect(signer.did).toBe('signer')
    expect(calls.isRunning()).toBe(method !== 'authorizeRequester')
    const stopped = new Error('stopped')
    const rejected = expect(answer).rejects.toBe(stopped)
    stop.abort(stopped)
    await rejected
    expect(calls.isRunning()).toBe(false)
    release.resolve()
    await Promise.resolve()
    expect(calls.isRunning()).toBe(false)
  },
)

test('an answer queued just before stopping is discarded', async () => {
  const calls = createHostCalls()
  const stop = new AbortController()
  const release = Promise.withResolvers<null>()
  const controllers = trackControllers({
    calls,
    signal: stop.signal,
    controllers: { renew: () => release.promise },
  })
  const error = new Error('stopped after answer')
  const answer = expect(controllers?.renew?.(request)).rejects.toBe(error)
  release.resolve(null)
  queueMicrotask(() => stop.abort(error))
  await answer
  expect(calls.isRunning()).toBe(false)
})

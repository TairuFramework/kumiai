import { randomIdentity } from '@kokuin/token'
import { expect, test } from 'vitest'

import { createGroup, GroupHandle } from '../src/index.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { engineCheckpoint, engineState } from './fixtures/engine.js'

test('GroupHandle exposes no engine state', async () => {
  expect('state' in GroupHandle.prototype).toBe(false)
  expect('context' in GroupHandle.prototype).toBe(false)
  expect('create' in GroupHandle).toBe(false)
  const keys = Object.keys(await import('../src/index.js'))
  for (const key of [
    'ClientState',
    'encodeClientState',
    'decodeClientState',
    'sanitizeRatchetTree',
    'mergeReceiveSecretTree',
    'MergeReceiveSecretTreeParams',
    'restoreGroup',
    'RestoreGroupParams',
    'GroupHandleParams',
  ])
    expect(keys).not.toContain(key)
})

async function group() {
  return (
    await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      identity: randomIdentity(),
      groupID: 'public-surface',
      now: Date.now,
    })
  ).group
}

test('the ts-mls state object carries no reservation', async () => {
  const handle = await group()
  await handle.reserveHandshakeGeneration(() => {})
  expect(engineState(handle)).not.toHaveProperty('handshakeReservation')
  expect(engineCheckpoint(handle).reservation).not.toBeNull()
})

test('a reserve whose persist fails leaves no reservation', async () => {
  const handle = await group()
  await expect(
    handle.reserveHandshakeGeneration(() => {
      throw new Error('disk failed')
    }),
  ).rejects.toThrow('disk failed')
  expect(engineCheckpoint(handle).reservation).toBeNull()
})

test('a consume whose persist fails keeps the consumed evidence', async () => {
  const handle = await group()
  await handle.reserveHandshakeGeneration(() => {})
  await expect(
    handle.consumeHandshakeReservation(() => {
      throw new Error('disk failed')
    }),
  ).rejects.toThrow('disk failed')
  expect(engineCheckpoint(handle).reservation?.consumed).toBe(true)
})

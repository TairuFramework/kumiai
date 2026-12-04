import {
  DuplicateFrameError,
  decodeFrame,
  ExpiredFrameError,
  encodeFrame,
} from '@kumiai/hub-tunnel'
import {
  isGenerationExpired,
  KUMIAI_KEY_RETENTION_CONFIG,
  readMessageEpoch,
  serializeGroupState,
} from '@kumiai/mls'
import { expect, test } from 'vitest'

import { MLSEncryptor } from '../src/index.js'
import { encryptorGroup } from './fixtures/encryptor-group.js'
import { EncryptorTestRegistry } from './fixtures/encryptor-registry.js'

async function pairedGroup(groupID: string) {
  const { alice, bob } = await encryptorGroup(groupID)
  const senderRegistry = new EncryptorTestRegistry()
  senderRegistry.track(alice.handle)
  const receiverRegistry = new EncryptorTestRegistry()
  receiverRegistry.track(bob.handle)
  const sending = new MLSEncryptor({
    registry: senderRegistry,
    groupID,
    peerDID: bob.identity.id,
    role: 'dialer',
  })
  const receiving = () =>
    new MLSEncryptor({
      registry: receiverRegistry,
      groupID,
      peerDID: alice.identity.id,
      role: 'listener',
    })
  const seal = (sessionID: string) =>
    sending.encrypt(encodeFrame({ v: 1, sessionID, seq: 0, kind: 'session-end' }))
  return { seal, receiving, receiverRegistry, receiverHandle: bob.handle }
}

test('a frame redelivered to another reader of the group is reported as a duplicate, not a decrypt failure', async () => {
  const group = await pairedGroup('redelivery')
  const ciphertext = await group.seal('first-session')
  const first = group.receiving()
  expect(decodeFrame(await first.decrypt(ciphertext))).toMatchObject({
    sessionID: 'first-session',
  })
  const state = serializeGroupState(group.receiverHandle)
  const receives = group.receiverRegistry.receives.length

  // The hub redelivers the frame after a reconnect, to whichever reader now drains the topic.
  await expect(group.receiving().decrypt(ciphertext)).rejects.toBeInstanceOf(DuplicateFrameError)
  await expect(first.decrypt(ciphertext)).rejects.toBeInstanceOf(DuplicateFrameError)
  // Refused before the ratchet: no state change, nothing accepted, no failure reported.
  expect(serializeGroupState(group.receiverHandle)).toEqual(state)
  expect(group.receiverRegistry.receives.slice(receives)).toEqual([0, 0])
  expect(group.receiverRegistry.failures).toEqual([])

  // A frame nobody opened yet still opens.
  const next = await group.seal('second-session')
  expect(decodeFrame(await group.receiving().decrypt(next))).toMatchObject({
    sessionID: 'second-session',
  })
})

test('a frame that never opened is not a duplicate', async () => {
  const group = await pairedGroup('never-opened')
  const ciphertext = await group.seal('session')
  const tampered = ciphertext.slice()
  tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff
  const reader = group.receiving()
  const failure = await reader.decrypt(tampered).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  expect(failure).not.toBeInstanceOf(DuplicateFrameError)
  // Nor is a second attempt on the same bytes: only an opened frame counts.
  expect(await reader.decrypt(tampered).catch((error: unknown) => error)).not.toBeInstanceOf(
    DuplicateFrameError,
  )
})

// One sender ratchet is spent across several lanes the receiver drains apart. A newer frame
// on one lane can open before a backlog on another, which must still open.
test('a backlog opens after a newer frame of the same sender', async () => {
  const group = await pairedGroup('backlog')
  const backlog: Array<Uint8Array> = []
  for (let i = 0; i < 20; i++) backlog.push(await group.seal(`backlog-${i}`))
  const newest = await group.seal('newest')
  const reader = group.receiving()
  expect(decodeFrame(await reader.decrypt(newest))).toMatchObject({ sessionID: 'newest' })
  for (const [index, ciphertext] of backlog.entries()) {
    expect(decodeFrame(await group.receiving().decrypt(ciphertext))).toMatchObject({
      sessionID: `backlog-${index}`,
    })
  }
})

test('a frame older than the retained keys is reported as expired, not a decrypt failure', async () => {
  const group = await pairedGroup('expired')
  const backlog: Array<Uint8Array> = []
  for (let i = 0; i <= KUMIAI_KEY_RETENTION_CONFIG.retainGenerations; i++) {
    backlog.push(await group.seal(`backlog-${i}`))
  }
  const reader = group.receiving()
  await reader.decrypt(await group.seal('newest'))
  const oldest = backlog[0] as Uint8Array
  const failure = await reader.decrypt(oldest).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(ExpiredFrameError)
  const cause = (failure as Error).cause
  expect(isGenerationExpired(cause)).toBe(true)
  expect(group.receiverRegistry.failures).toEqual([
    { groupID: 'expired', epoch: Number(readMessageEpoch(oldest)), error: cause },
  ])
  expect(decodeFrame(await reader.decrypt(backlog[1] as Uint8Array))).toMatchObject({
    sessionID: 'backlog-1',
  })
})

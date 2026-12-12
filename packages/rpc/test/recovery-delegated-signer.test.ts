import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { expect, test, vi } from 'vitest'

import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

test('an idle expired delegate is erased at the retained deadline', async () => {
  const key = hubKeyPairFromSeed(new Uint8Array(32).fill(7))
  const mls = createMemoryGroupMLS({
    localDID: 'alice',
    members: ['alice'],
    hubAnchor: { genesisKey: key.publicKey, initialControllerKey: null },
    recoveryDelegateKey: () => key,
  })
  vi.useFakeTimers()
  try {
    await mls.createRecoveryRequest({ requestID: 'expiry', purpose: 'rejoin', deadlineMs: 150_000 })
    await vi.advanceTimersByTimeAsync(120_001)
    expect(key.secretKey.some((byte) => byte !== 0)).toBe(true)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(key.secretKey).toEqual(new Uint8Array(32))
  } finally {
    vi.useRealTimers()
  }
})

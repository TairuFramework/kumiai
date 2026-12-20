import { expect, test, vi } from 'vitest'

import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { randomIdentity } from './fixtures/device.js'

const fault = vi.hoisted(() => ({ encode: false }))

vi.mock('ts-mls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ts-mls')>()
  return {
    ...actual,
    encode: ((...args: Parameters<typeof actual.encode>) => {
      if (fault.encode) throw new Error('encoder fault')
      return actual.encode(...args)
    }) as typeof actual.encode,
  }
})

const { createGroup } = await import('../src/group.js')
const { createRecoveryRequest, openSealedGroupInfo, SealedGroupInfoError, sealGroupInfo } =
  await import('../src/recovery.js')

test('an encoder fault while checking the GroupInfo is a typed malformed refusal', async () => {
  const alice = await randomIdentity()
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: alice,
    groupID: 'encoder-fault',
  })
  const { request, ephemeralPrivateKey } = await createRecoveryRequest({
    group,
    identity: alice,
    requestID: 'heal-1',
  })
  const sealed = await sealGroupInfo({ group, identity: alice, request })
  const open = () =>
    openSealedGroupInfo({ group, sealed, requestID: 'heal-1', ephemeralPrivateKey })
  await expect(open()).resolves.toBeInstanceOf(Uint8Array)

  fault.encode = true
  try {
    await expect(open()).rejects.toThrow(SealedGroupInfoError)
    await expect(open()).rejects.toMatchObject({ reason: 'malformed' })
  } finally {
    fault.encode = false
  }
})

import { randomIdentity } from '@kokuin/token'
import { expect, test } from 'vitest'

import { createOwnerQueues } from '../src/owner-queue.js'
import { PersistencePhaseError } from '../src/persistence-errors.js'
import { sourceCryptoScope } from '../src/registry/source-crypto-commands.js'
import { scopedRecoveryEnvironment } from '../src/registry/source-recovery-commands.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'

test.each([false, true])(
  'a released owner attempt cannot reuse its crypto suite after fresh admission (context=%s)',
  async (context) => {
    const queues = createOwnerQueues({
      ownershipContext: context ? createAsyncLocalOwnershipContext() : undefined,
    })
    const identity = randomIdentity()
    const environment = { identity, options: {} }
    const message = new Uint8Array([1, 2, 3])
    const scopes = { ownerDID: null, groupID: 'crypto-scope' }
    const released = await queues.run('read', scopes, async (entry) => {
      await entry.enter('prepare')
      const scope = sourceCryptoScope(entry.attempt(), () => {})
      const provider = scopedRecoveryEnvironment(environment, scope).options.cryptoProvider
      if (provider === undefined) throw new Error('Missing scoped crypto provider')
      const suite = await provider.getCiphersuiteImpl(1)
      const sign = suite.signature.sign
      const signature = await sign(identity.privateKey, message)
      expect(await suite.signature.verify(identity.publicKey, message, signature)).toBe(true)
      return { suite, sign }
    })

    await queues.run('read', scopes, async (entry) => {
      await entry.enter('prepare')
      const scope = sourceCryptoScope(entry.attempt(), () => {})
      const provider = scopedRecoveryEnvironment(environment, scope).options.cryptoProvider
      if (provider === undefined) throw new Error('Missing scoped crypto provider')
      const suite = await provider.getCiphersuiteImpl(1)
      const signature = await suite.signature.sign(identity.privateKey, message)
      expect(await suite.signature.verify(identity.publicKey, message, signature)).toBe(true)
      await expect(async () => {
        await released.suite.signature.sign(identity.privateKey, message)
      }).rejects.toThrow(PersistencePhaseError)
      await expect(async () => {
        await released.sign(identity.privateKey, message)
      }).rejects.toThrow(PersistencePhaseError)
    })
  },
)

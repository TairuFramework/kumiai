import { confirmationTag } from '@kumiai/mls'
import {
  createRegistryHandleAccess,
  GroupHandleRegistry,
  RecoveryAuthorityLostError,
} from '@kumiai/mls-rpc'
import { createMemoryGroupStateWorld } from '@kumiai/mls-rpc-testing'
import { recoveryIdentity } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect } from 'vitest'

import { createRealBoundRecovery } from './bound-group.js'
import { fixtureResolveControllerChain } from './controller-head.js'

export async function createRefusedRecovery() {
  let checks = 0
  let dispose = async () => {}
  const { requester, responder } = await createRealBoundRecovery({
    makeAccess: async (member) => {
      const world = createMemoryGroupStateWorld()
      const scopes = {
        ...world.scopes,
        resolveControllerChain: () => fixtureResolveControllerChain,
      }
      const registry = new GroupHandleRegistry({ scopes, runtime: createRuntime() })
      dispose = () => registry.dispose()
      await registry.seed({
        groupID: member.handle.groupID,
        handle: member.handle,
        scope: scopes.base,
      })
      return createRegistryHandleAccess({
        registry,
        groupID: member.handle.groupID,
        scope: scopes.base,
        initialEpoch: Number(member.handle.epoch),
      })
    },
    recoveryPolicy: {
      openCandidate: async () => ({
        isSignerAllowed: async () => true,
        assertCurrent: async () => {
          checks++
          throw new RecoveryAuthorityLostError('Recovery authority ended')
        },
      }),
    },
  })
  const requestID = 'refused-authority'
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await requester.applyRecovery({
    requestID,
    sealed: await responder.sealGroupInfo(request),
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('Missing refused recovery')
  const commitDigest = toB64U(recoveryIdentity(pending.commit))
  const position = 'refused'
  await pending.confirmationKey({ position, commitDigest })
  expect((await responder.processCommit({ commit: pending.commit, context: {} })).advanced).toBe(
    true,
  )
  const { key } = await responder.confirmationKey({ position, commitDigest })
  try {
    const verified = await responder.verifyRecoveryRequest(request)
    if (verified == null) throw new Error('Missing request')
    const sealed = await responder.sealRecoveryVerdict({
      request,
      verdict: {
        groupID: verified.groupID,
        requestID,
        position,
        commitDigest,
        verdict: 'confirmed',
        epoch: pending.epoch,
        tag: confirmationTag({ key, requestID }),
      },
    })
    const opened = await requester.openRecoveryVerdict({ sealed, requestID })
    if (opened == null) throw new Error('Missing confirmation')
    expect(await pending.judgeVerdict(opened)).toBe('authoritative')
  } finally {
    key.fill(0)
    requester.discardRecoveryRequest(requestID)
  }
  return { requester, responder, pending, checks: () => checks, dispose }
}

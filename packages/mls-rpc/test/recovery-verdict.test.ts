import { confirmationTag, recoverySignerEligible } from '@kumiai/mls'
import { expect, test } from 'vitest'

import { createVerdictJudge, type RecoveryCandidate } from '../src/recovery.js'
import { createRealBoundRecovery } from './fixtures/bound-group.js'

test('retained revocation knowledge alone makes fixed-tree verdicts advisory', async () => {
  const s = await createRealBoundRecovery({})
  const requestID = 'retained-revocation'
  const request = await s.requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await s.requester.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
  const candidate = pending as RecoveryCandidate
  const { group, sourceTree, knownRegistry } = candidate
  const signer = candidate.signer
  const controller = group.anchor.controller
  if (controller == null) throw new Error('Missing controller')
  const known = {
    ...knownRegistry,
    devices: new Map(knownRegistry.devices).set(signer, {
      controller,
      status: 'revoked' as const,
      proofRef: { chainIndex: 1 },
    }),
  }
  expect(group.bindingOfDID(signer)).toBeDefined()
  expect(known.controllers).toBe(knownRegistry.controllers)
  const treeHash = group.treeHash.slice()
  const epoch = group.epoch
  const params = { now: Date.now, group, sourceTree, requestID, trustedResponders: null }
  const control = createVerdictJudge({ ...params, known: knownRegistry })
  const revoked = createVerdictJudge({ ...params, known })
  const binding = {
    groupID: group.groupID,
    requestID,
    position: 'position',
    commitDigest: 'digest',
  }
  const key = await control.confirmationKey(binding)
  expect(await revoked.confirmationKey(binding)).toEqual(key)
  const verdicts = [
    { ...binding, verdict: 'refused' as const, reason: 'policy' as const },
    {
      ...binding,
      verdict: 'confirmed' as const,
      epoch: Number(epoch),
      tag: confirmationTag({ key, requestID }),
    },
  ]
  for (const verdict of verdicts) {
    const opened = { signer, verdict }
    expect(await control.judgeVerdict(opened)).toBe('authoritative')
    expect(await revoked.judgeVerdict(opened)).toBe('advisory')
  }
  expect(await recoverySignerEligible({ ...params, registry: knownRegistry, signer })).toBe(true)
  expect(await recoverySignerEligible({ ...params, registry: known, signer })).toBe(false)
  expect(group.treeHash).toEqual(treeHash)
  expect(group.epoch).toBe(epoch)
  expect(group.registry.devices.get(signer)?.status).not.toBe('revoked')
})

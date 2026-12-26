import { confirmationTag } from '@kumiai/mls'
import {
  createGroupMLS,
  createRegistryHandleAccess,
  GroupHandleRegistry,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { type OpenedRecoveryVerdict, recoveryIdentity } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { vi } from 'vitest'

import type { GroupStatePrecondition, HandleAccess, RecoveryPolicy } from '../../src/index.js'
import type { RecoveryCandidate } from '../../src/recovery.js'
import { createRegistryCryptoGroup } from './registry-world.js'
import { createUnconfirmedScopes } from './unconfirmed-scopes.js'

export async function createRecoveryOutcomeWorld(options?: {
  direct?: true
  simple?: true
  policy?: RecoveryPolicy<MemoryScope>
  host?: GroupStatePrecondition<MemoryScope>
  wrap?: (access: HandleAccess<MemoryScope>) => HandleAccess<MemoryScope>
}) {
  const world = await createRegistryCryptoGroup('recovery-outcome')
  const member = world.group.real.members[0]
  if (member == null) throw new Error('Missing requester')
  const fault = createUnconfirmedScopes(world.bobMember.world.scopes)
  const { scopes } = fault
  const registry = new GroupHandleRegistry({ scopes, runtime: createRuntime() })
  let held = member.handle
  const originalAccess: HandleAccess<MemoryScope> =
    options?.simple === true
      ? {
          ...simpleHandleAccess({
            handle: () => held,
            adopt: (next) => {
              held = next
            },
          }),
          withPrecondition: undefined,
        }
      : createRegistryHandleAccess({
          registry,
          groupID: world.groupID,
          scope: scopes.base,
          initialEpoch: 1,
          ...(options?.direct === true
            ? {}
            : { precondition: () => options?.host ?? (async () => true) }),
        })
  const access = options?.wrap?.(originalAccess) ?? originalAccess
  const requester = createGroupMLS({
    access,
    identity: member.identity,
    entrySlot: member.slot,
    recoveryPolicy: options?.policy,
  })
  const responder = createGroupMLS({
    access: createRegistryHandleAccess({
      registry: world.aliceRegistry,
      groupID: world.groupID,
      scope: world.aliceMember.world.scopes.base,
      initialEpoch: 1,
    }),
    identity: world.alice,
    entrySlot: world.group.real.committer.slot,
  })
  let sequence = 0
  const requestIDs = new WeakMap<RecoveryCandidate, string>()
  const candidate = async () => {
    const requestID = `outcome-${sequence++}`
    const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
    const pending = await requester.applyRecovery({
      sealed: await responder.sealGroupInfo(request),
      requestID,
    })
    requester.discardRecoveryRequest(requestID)
    if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    const result = pending as RecoveryCandidate
    requestIDs.set(result, requestID)
    return result
  }
  const replaceOriginal = access.replace.bind(access)
  const replace = vi.spyOn(access, 'replace')
  const unreadable = () =>
    world.bobMember.store.intercept('get', () => async () => {
      throw new Error('Unreadable outcome')
    })
  const otherRegistry = () => {
    const other = new GroupHandleRegistry<MemoryScope>({ scopes, runtime: createRuntime() })
    world.restarts.push(other)
    return other
  }
  return {
    ...world,
    ...fault,
    registry,
    access,
    requester,
    responder,
    candidate,
    verdict: async (pending: RecoveryCandidate): Promise<OpenedRecoveryVerdict> => {
      const requestID = requestIDs.get(pending)
      if (requestID == null) throw new Error('Missing request ID')
      const position = '0'
      const commitDigest = toB64U(recoveryIdentity(pending.commit))
      const key = await pending.confirmationKey({ position, commitDigest })
      return {
        signer: world.alice.id,
        verdict: {
          groupID: world.groupID,
          requestID,
          position,
          commitDigest,
          verdict: 'confirmed',
          epoch: pending.epoch,
          tag: confirmationTag({ key, requestID }),
        },
      }
    },
    replace,
    replaceOriginal,
    unreadable,
    otherRegistry,
    close: async () => {
      vi.restoreAllMocks()
      await registry.dispose()
      await world.aliceRegistry.dispose()
      await world.bobRegistry.dispose()
      for (const other of world.restarts) await other.dispose()
    },
  }
}

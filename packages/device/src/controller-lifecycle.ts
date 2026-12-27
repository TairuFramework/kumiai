import { encodePublicKey, type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import type { GroupHandle } from '@kumiai/mls'
import {
  attestTreeTime,
  ControllerHeadUnavailableError,
  controllerLogDelta,
  createControllerHeadCache,
  isRemovedManager,
  LeafBindingError,
  MLSErrors,
  memberRootsOf,
  publishControllerLog,
  RevokeProofError,
  recordedController,
  removeLapsedLeaves,
  removeLeavingLeaves,
  requestLeave,
  resolveControllerHead,
  revokeWithProof,
  survivorTargets,
} from '@kumiai/mls'
import type { HandleAccess } from '@kumiai/mls-rpc'

import type { DeviceGroupCommits, SettlementPeer } from './commits.js'
import type { DeviceCommitParams, DeviceResetRequest } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { UnexpectedRemovalsError } from './errors.js'

export type ControllerLifecycleCommitParams = DeviceCommitParams & {
  preview: boolean
  operation?: 'leave'
}

export type ControllerLifecycleParams = {
  identity: MultiKeyIdentity
  now: () => number
  access: HandleAccess
  commit(peer: SettlementPeer, input: ControllerLifecycleCommitParams): Promise<void>
}

function assertController(group: GroupHandle): void {
  if (group.anchor.controller == null)
    throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', {
      message: 'This operation requires a controller',
    })
}

export function createControllerLifecycle({
  identity,
  now,
  access,
  commit,
}: ControllerLifecycleParams): Pick<
  DeviceGroupCommits,
  | 'dependentsOf'
  | 'publishLog'
  | 'removeLapsed'
  | 'revoke'
  | 'applyReset'
  | 'attestTime'
  | 'leave'
  | 'removeLeaving'
> {
  return {
    leave: async (peer) => {
      await access.read((group) => {
        assertController(group)
        const leaving = [...group.registry.leaves.values()].some(
          (request) => !request.closed && request.did === normalizeDID(identity.id),
        )
        if (!leaving && group.listMembers().length === 1)
          throw MLSErrors.create('LAST_MEMBER_CANNOT_LEAVE', {
            message: 'The last member must forget the group instead',
          })
      })
      await commit(peer, {
        preview: true,
        operation: 'leave',
        build: async ({ group }) => {
          assertController(group)
          const result = await requestLeave({ group, identity }).catch((cause: unknown) => {
            if (MLSErrors.isDirect(cause, 'LAST_MEMBER_CANNOT_LEAVE'))
              throw MLSErrors.create('LAST_MEMBER_CANNOT_LEAVE', {
                message: 'The last member must forget the group instead',
                cause,
              })
            throw cause
          })
          return result == null ? null : { kind: 'ledger', replay: false, result }
        },
      })
    },
    removeLeaving: async (peer) => {
      await access.read(assertController)
      await commit(peer, {
        preview: true,
        build: async ({ group }) => {
          assertController(group)
          const { result } = await removeLeavingLeaves({ group, identity })
          return result == null ? null : { kind: 'remove', replay: false, result }
        },
      })
    },
    dependentsOf: (add) =>
      access.read(async (group) => {
        assertController(group)
        return survivorTargets({ group, add })
      }),
    applyReset: async (peer, input) => {
      const params = structuredClone(input)
      await access.read(assertController)
      await commit(peer, {
        preview: true,
        build: async ({ group }) => {
          assertController(group)
          if (params?.log == null)
            throw DeviceErrors.create('CONTROLLER_LOG_MISSING', {
              message: 'A controller log is required',
            })
          const controller = group.anchor.controller as string
          if (
            await isRemovedManager({
              registry: group.registry,
              controller,
              did: identity.id,
              crypto: group.crypto,
            })
          )
            throw new LeafBindingError('member-removed')
          const delta = await controllerLogDelta({ group, log: params.log })
          if (delta == null) return null
          const generation = params.log.chain.at(-1)?.event.g ?? 0
          const recorded = await recordedController(group)
          if (generation <= (recorded?.generation ?? 0))
            throw new RevokeProofError('generation-floor')
          const required = () =>
            DeviceErrors.create('CONTROLLER_GRANT_REQUIRED', {
              message: 'Renew with a direct controller grant in the reset generation first',
            })
          const binding = group.bindingOfDID(identity.id)
          if (binding?.head == null) throw required()
          const primary = memberRootsOf({
            tokens: group.tokenLookup(),
            binding: { ...binding, id: controller, head: binding.head },
            leafDID: identity.id,
          })[0]
          if (primary?.slot !== 'capability' || primary.root.kind !== 'root') throw required()
          const cache = createControllerHeadCache()
          cache.addChainSource(params.log.chain)
          const chain = await resolveControllerHead({
            controllerID: controller,
            head: binding.head,
            controllerHeadCache: cache,
            crypto: group.crypto,
          }).catch((error: unknown) => {
            if (error instanceof ControllerHeadUnavailableError) throw required()
            throw error
          })
          if (chain.at(-1)?.event.g !== generation) throw required()
          const built = await revokeWithProof({ group, identity, log: params.log, reset: true })
          if (built.status === 'not-provable') throw new RevokeProofError(built.reason)
          if (built.status !== 'built') throw required()
          const reset = (await recordedController(built.result.newGroup)) as DeviceResetRequest
          return { kind: 'remove', result: built.result, replay: false, reset }
        },
      })
    },
    revoke: async (peer, input) => {
      const params = structuredClone(input)
      await access.read(assertController)
      const removal = {
        deny: [...new Set((params?.deny ?? []).map(normalizeDID))].sort(),
        remove: (params?.remove ?? []).map(({ did, add }) => ({ did: normalizeDID(did), add })),
        alsoRemove: [...new Set((params?.alsoRemove ?? []).map(normalizeDID))].sort(),
      }
      const consent = new Set([
        ...removal.deny,
        ...removal.remove.map(({ did }) => did),
        ...removal.alsoRemove,
      ])
      let outcome: 'revoked' | 'already-revoked' = 'already-revoked'
      await commit(peer, {
        preview: true,
        build: async ({ group }) => {
          assertController(group)
          if (params?.log == null)
            throw DeviceErrors.create('CONTROLLER_LOG_MISSING', {
              message: 'A controller log is required',
            })
          const built = await revokeWithProof({
            group,
            identity,
            log: params.log,
            deny: removal.deny,
            remove: removal.remove,
            survivors: params.survivors,
            evidence: params.evidence,
          })
          if (built.status === 'not-provable') {
            if (
              built.reason === 'no-rev' &&
              removal.deny.length === 0 &&
              removal.remove.length === 0 &&
              removal.alsoRemove.every((did) => group.findMemberLeafIndex(did) == null) &&
              (await controllerLogDelta({ group, log: params.log })) == null
            ) {
              outcome = 'already-revoked'
              return null
            }
            throw new RevokeProofError(built.reason)
          }
          if (built.status === 'self-affected')
            throw DeviceErrors.create('COMMIT_DENIED', { message: 'A device cannot revoke itself' })
          if (built.status === 'already-revoked') {
            outcome = 'already-revoked'
            return null
          }
          const bans = built.effects.flatMap((effect) =>
            effect.kind === 'deny' && !removal.deny.includes(normalizeDID(effect.did))
              ? [normalizeDID(effect.did)]
              : [],
          )
          const unexpected = built.effects.flatMap((effect) => {
            if (effect.kind === 'deny')
              return bans.includes(normalizeDID(effect.did)) ? [effect.did] : []
            const { did, add } = effect.member
            return removal.alsoRemove.includes(normalizeDID(did)) ||
              removal.remove.some(
                (member) => member.did === normalizeDID(did) && member.add === add,
              )
              ? []
              : [did]
          })
          unexpected.push(
            ...group
              .listMembers()
              .filter(
                ({ id }) =>
                  built.result.newGroup.findMemberLeafIndex(id) == null &&
                  !consent.has(normalizeDID(id)),
              )
              .map(({ id }) => id),
          )
          if (unexpected.length > 0) throw new UnexpectedRemovalsError({ dids: unexpected, bans })
          outcome = 'revoked'
          return { kind: 'remove', result: built.result, replay: false, removal }
        },
      })
      return outcome
    },
    publishLog: async (peer, input) => {
      const params = structuredClone(input)
      await access.read(assertController)
      return commit(peer, {
        preview: true,
        build: async ({ group }) => {
          assertController(group)
          if (params?.log == null)
            throw DeviceErrors.create('CONTROLLER_LOG_MISSING', {
              message: 'A controller log is required',
            })
          const result = await publishControllerLog({ group, identity, log: params.log })
          return result == null ? null : { kind: 'ledger', replay: false, result }
        },
      })
    },
    attestTime: async (peer, input = {}) => {
      const params = structuredClone(input)
      await access.read(assertController)
      const interval = params.ifOlderThanMs ?? 86_400_000
      if (!Number.isFinite(interval) || interval < 0)
        throw DeviceErrors.create('ATTEST_INTERVAL_INVALID', {
          message: 'Attestation interval must be finite and non-negative',
        })
      return commit(peer, {
        preview: true,
        build: async ({ group }) => {
          assertController(group)
          const projection = group.registry.controllers.get(
            normalizeDID(group.anchor.controller as string),
          )
          const key = encodePublicKey({ publicKey: identity.writeKey.publicKey, alg: 'EdDSA' })
          const previous = projection?.attestations.get(key)
          const time = now()
          if (previous != null && time - previous * 1000 < interval) return null
          const result = await attestTreeTime({ group, identity, now: () => time })
          return result == null ? null : { kind: 'ledger', replay: false, result }
        },
      })
    },
    removeLapsed: async (peer, input = {}) => {
      const params = structuredClone(input)
      await access.read(assertController)
      return commit(peer, {
        preview: params.dids?.length === 0,
        build: async ({ group }) => {
          assertController(group)
          const { result } = await removeLapsedLeaves({ group, identity, dids: params.dids })
          return result == null ? null : { kind: 'remove', replay: false, result }
        },
      })
    },
  }
}

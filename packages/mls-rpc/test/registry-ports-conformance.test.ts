import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { serializeGroupState } from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  createRotationSigner,
  GroupHandleRegistry,
  GroupStateErrors,
  type RegistryHandleAccessParams,
  simpleHandleAccess,
  withRotationSigner,
} from '@kumiai/mls-rpc'
import {
  buildRealCommit,
  buildRealExternalCommit,
  createMemoryGroupStateWorld,
  type MemoryScope,
  type RealMember,
  sealRealRecoveryVerdict,
} from '@kumiai/mls-rpc-testing'
import { type GroupCryptoUnwrapParams, isAppFrameStorageError } from '@kumiai/rpc'
import {
  testGroupCryptoConformance,
  testGroupMLSConformance,
  testPendingGroupCryptoConformance,
} from '@kumiai/rpc-conformance'
import { equalBytes } from '@sozai/bytes'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createRealBoundAdmission, createRealBoundRecovery } from './fixtures/bound-group.js'
import {
  createConformanceCommitter,
  createConformanceTransition,
} from './fixtures/commit-transition.js'
import {
  createHubHandoverBuilder,
  createOverCapHandoverBuilder,
} from './fixtures/hub-handover-builder.js'
import { withoutRecoveryDelegate } from './fixtures/recovery-request.js'
import { createRefusedRecovery } from './fixtures/refused-recovery.js'
import { createManualScheduler, createRegistryGroup } from './fixtures/registry-world.js'

const runtime = createRuntime()

for (const fast of [true, false]) {
  testGroupCryptoConformance({
    label: fast
      ? 'createRegistryGroupCrypto over the memory world'
      : 'createGroupCrypto over registry HandleAccess',
    createGroup: async ({ size, id, hub = true }) => {
      const group = await createRegistryGroup({
        size,
        id: `registry-crypto-${fast}-${id}`,
        ...(hub
          ? {
              hub: {
                genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
                initialControllerKey: null,
              },
            }
          : {}),
      })
      let hintOffset = 0
      const accesses = group.members.map((member) =>
        createRegistryHandleAccess({
          registry: member.registry,
          groupID: group.groupID,
          scope: member.world.scopes.base,
          initialEpoch: Number(group.real.committer.handle.epoch),
        }),
      )
      const ports = group.members.map((member) => {
        const initialEpoch = Number(group.real.committer.handle.epoch)
        return fast
          ? createRegistryGroupCrypto({
              registry: member.registry,
              groupID: group.groupID,
              initialEpoch,
              runtime,
            })
          : createGroupCrypto({
              access: createRegistryHandleAccess({
                registry: member.registry,
                groupID: group.groupID,
                scope: member.world.scopes.base,
                initialEpoch,
              }),
            })
      })
      const members = group.members.map((member, index) => {
        const port = ports[index]
        if (port == null) throw new Error('missing crypto port')
        return { did: member.did, crypto: port }
      })
      return {
        setEpochHintOffset: (offset) => {
          hintOffset = offset
          for (const [index, member] of members.entries()) {
            const port = ports[index]
            if (port == null) throw new Error('missing crypto port')
            member.crypto = { ...port, epoch: () => port.epoch() + hintOffset }
            expect(member.crypto.epoch()).toBe(port.epoch() + offset)
          }
        },
        members,
        rotate: async (transcript) => {
          const parent = group.real.committer.handle
          const commit = await buildRealCommit(group.real, {})
          const rotation = await createRotationSigner({
            parent,
            child: group.real.committer.handle,
          }).signRotation(transcript)
          for (const access of accesses)
            await access.mutate((handle, persist) =>
              handle.processMessage({ message: commit, persist }),
            )
          return rotation
        },
        advance: async () => {
          const commit = await buildRealCommit(group.real, {})
          for (const access of accesses)
            await access.mutate((handle, persist) =>
              handle.processMessage({ message: commit, persist }),
            )
        },
        removeMember: async (index) => {
          const commit = await buildRealCommit(group.real, { removes: index })
          for (const [at, access] of accesses.entries()) {
            if (at === index) continue
            await access.mutate((handle, persist) =>
              handle.processMessage({ message: commit, persist }),
            )
          }
        },
      }
    },
  })
}

testPendingGroupCryptoConformance({
  label: 'createRegistryGroupCrypto with pending over the memory world',
  isStorageError: isAppFrameStorageError,
  createFixture: async (id) => {
    const scheduler = createManualScheduler()
    const group = await createRegistryGroup({
      size: 1,
      id: `registry-pending-${id}`,
      registry: { scheduleReceiveFlush: scheduler.schedule },
    })
    const member = group.members[0]
    if (member == null) throw new Error('missing registry member')
    const { registry, world } = member
    const groupID = group.groupID
    const baseStore = await world.scopes.store(world.scopes.base)
    const pending = {
      scope: world.scopes.base,
      list: () => baseStore.listOpened(groupID),
      complete: (id: string) => baseStore.completeOpened(groupID, id),
    }
    let fail = false
    member.store.intercept('saveOpened', (next) => async (params) => {
      if (fail) throw new Error('storage unavailable')
      return next(params)
    })
    let live = await registry.readHandle({ groupID, fn: (handle) => handle })
    let storedState = serializeGroupState(live).mlsState
    const refresh = async () => {
      live = await registry.readHandle({ groupID, fn: (handle) => handle })
      const stored = await baseStore.get(groupID)
      if (stored == null || stored.deleted) throw new Error('missing stored group')
      storedState = stored.serialized.mlsState
    }
    let unnamed = false
    const open = registry.openStaged.bind(registry)
    registry.openStaged = (id, fn) =>
      open(id, (handle, persist) => {
        if (unnamed)
          handle.decryptStaged = async () => {
            throw new Error('unnamed sender')
          }
        return fn(handle, persist)
      })
    const crypto = createRegistryGroupCrypto({
      registry,
      groupID,
      initialEpoch: Number(live.epoch),
      runtime,
      pending,
    })
    const receiver = {
      ...crypto,
      unwrap: async (params: GroupCryptoUnwrapParams) => {
        try {
          return await crypto.unwrap(params)
        } finally {
          await scheduler.runNext()
          await refresh()
        }
      },
    }
    const access = createRegistryHandleAccess({
      registry,
      groupID,
      scope: world.scopes.base,
      initialEpoch: Number(live.epoch),
    })
    return {
      senderDID: group.real.committer.identity.id,
      sender: createGroupCrypto({
        access: simpleHandleAccess({
          handle: () => group.real.committer.handle,
          adopt: (next) => {
            group.real.committer.handle = next
          },
        }),
      }),
      receiver,
      restore: async () =>
        createRegistryGroupCrypto({
          registry: member.restart(),
          groupID,
          initialEpoch: Number(live.epoch),
          runtime,
          pending,
        }),
      failPersist: (yes) => {
        fail = yes
      },
      saveHandle: async () => {
        await registry.settled(groupID)
        await refresh()
      },
      liveContextOwned: () => {
        const state = serializeGroupState(live).mlsState
        return equalBytes(state, storedState)
      },
      liveState: () => serializeGroupState(live).mlsState,
      persistCalls: () => member.store.count('saveOpened'),
      unnamedSender: () => {
        unnamed = true
        return () => {
          unnamed = false
        }
      },
      advance: async () => {
        const commit = await buildRealCommit(group.real, {})
        await access.mutate((handle, persist) =>
          handle.processMessage({ message: commit, persist }),
        )
        await refresh()
      },
    }
  },
})

async function boundAccess(member: RealMember) {
  const world = createMemoryGroupStateWorld()
  const registry = new GroupHandleRegistry({ scopes: world.scopes, runtime })
  const groupID = member.handle.groupID
  await registry.seed({ groupID, handle: member.handle, scope: world.scopes.base })
  return createRegistryHandleAccess({
    registry,
    groupID,
    scope: world.scopes.base,
    initialEpoch: Number(member.handle.epoch),
  })
}

for (const withPolicy of [false, true])
  testGroupMLSConformance({
    createRefusedRecovery,
    confirmBeforeAccept: withPolicy ? true : undefined,
    lowerEpochRecovery: 'refused',
    overCapHandover: true,
    label: withPolicy
      ? 'createGroupMLS with a candidate policy over registry HandleAccess'
      : 'createGroupMLS over registry HandleAccess',
    createBoundAdmission: (binding) => createRealBoundAdmission(boundAccess, binding),
    createBoundRecovery: (binding, hub) =>
      createRealBoundRecovery({
        makeAccess: boundAccess,
        options: {},
        bindingKind: binding,
        hub,
        recoveryPolicy: withPolicy
          ? {
              openCandidate: async () => ({
                isSignerAllowed: async () => true,
                assertCurrent: async () => {},
              }),
            }
          : undefined,
      }),
    createGroup: async ({ size, id, hub }) => {
      const committerIdentity = hub == null ? undefined : await createConformanceCommitter()
      const group = await createRegistryGroup({
        size,
        id: `registry-mls-${id}`,
        hub,
        committerIdentity,
      })
      let hintOffset = 0
      return {
        groupID: group.groupID,
        committerDID: group.real.committer.identity.id,
        setEpochHintOffset: (offset) => {
          hintOffset = offset
        },
        members: group.members.map((member, index) => {
          const real = group.real.members[index]
          if (real == null) throw new Error('missing real member')
          const access = createRegistryHandleAccess({
            registry: member.registry,
            groupID: group.groupID,
            scope: member.world.scopes.base,
            initialEpoch: Number(real.handle.epoch),
          })
          return {
            did: member.did,
            hubEpochKey: () =>
              createRegistryGroupCrypto({
                registry: member.registry,
                groupID: group.groupID,
                initialEpoch: Number(real.handle.epoch),
                runtime,
              }).hubEpochKey(),
            mls: createGroupMLS({
              access: { ...access, epoch: () => access.epoch() + hintOffset },
              recoveryPolicy: withPolicy
                ? {
                    openCandidate: async () => ({
                      isSignerAllowed: async () => true,
                      assertCurrent: async () => {},
                    }),
                  }
                : undefined,
              identity: real.identity,
              entrySlot: real.slot,
            }),
          }
        }),
        withoutDelegate: (request) => {
          const member = group.real.members[1]
          if (member == null) throw new Error('Missing requester')
          return withoutRecoveryDelegate(request, member.identity)
        },
        sealVerdictPayload: async ({ member: index, request, verdict }) => {
          const member = group.real.members[index]
          if (member == null) throw new Error('missing real member')
          return sealRealRecoveryVerdict({ member, request, verdict })
        },
        buildHubHandover: createHubHandoverBuilder(group.real),
        buildOverCapHandover: createOverCapHandoverBuilder(group.real),
        buildCommit: async (options) => {
          const parent = group.real.committer.handle
          const commit = await buildRealCommit(group.real, options ?? {})
          const pending = withRotationSigner({
            parent,
            child: group.real.committer.handle,
            pending: {
              commit,
              tokens: [],
              bodies: [],
              kind: options?.removes == null ? 'invite' : 'remove',
              journal: commit,
              onAccepted: async () => {},
            },
          })
          return {
            ...pending,
            ...(hub != null && {
              transition: await createConformanceTransition({
                parent,
                pending,
                committerDID: group.real.committer.identity.id,
                ...(options?.topicID == null ? {} : { topicID: options?.topicID }),
                ...(options?.delegated === true
                  ? { delegatedRequesterDID: committerIdentity?.longForm }
                  : {}),
              }),
            }),
            context: {
              senderDID:
                options?.delegated === true
                  ? group.real.committer.identity.longForm
                  : group.real.committer.identity.id,
              resolveLedgerEntries: group.real.resolveLedgerEntries,
            },
          }
        },
        buildExternalCommit: (params) => buildRealExternalCommit(group.real, params),
      }
    },
  })

test('a refused replacement precondition has a generic access error', async () => {
  const group = await createRegistryGroup({ size: 1, id: 'access-precondition' })
  const member = group.members[0]
  if (member == null) throw new Error('missing registry member')
  const access = createRegistryHandleAccess({
    registry: member.registry,
    groupID: group.groupID,
    scope: member.world.scopes.base,
    initialEpoch: 0,
    precondition: () => async () => false,
  })
  const next = await access.read((handle) => handle.clone())
  await expect(access.replace({ next, guard: async () => {} })).rejects.toSatisfy((error) =>
    GroupStateErrors.isDirect(error, 'GROUP_STATE_PRECONDITION_REFUSED'),
  )
})

test('custom adoption receives the candidate, guard and replacement precondition', async () => {
  const group = await createRegistryGroup({ size: 1, id: 'access-adoption' })
  const member = group.members[0]
  if (member == null) throw new Error('missing registry member')
  const precondition = vi.fn(async () => true)
  const guard = vi.fn(async () => {})
  const next = await member.registry.readHandle({
    groupID: group.groupID,
    fn: (handle) => handle.clone(),
  })
  const adoptHandle = vi.fn<NonNullable<RegistryHandleAccessParams<MemoryScope>['adoptHandle']>>(
    async () => {},
  )
  const access = createRegistryHandleAccess({
    registry: member.registry,
    groupID: group.groupID,
    scope: member.world.scopes.base,
    initialEpoch: 0,
    precondition: (candidate) => {
      expect(candidate).toBe(next)
      return precondition
    },
    adoptHandle,
  })
  await access.replace({ next, guard })
  expect(adoptHandle).toHaveBeenCalledExactlyOnceWith({
    handle: next,
    guard: expect.any(Function),
    precondition: expect.any(Function),
  })
  const forwarded = adoptHandle.mock.calls[0]?.[0]
  if (forwarded == null) throw new Error('Missing adoption')
  await forwarded.guard(next)
  expect(guard).toHaveBeenCalledExactlyOnceWith(next)
  expect(await forwarded.precondition?.(member.world.scopes.base, next)).toBe(true)
  expect(precondition).toHaveBeenCalledTimes(1)
})

test('beforeWrap propagates a generic access refusal before reserving a sender generation', async () => {
  const group = await createRegistryGroup({ size: 1, id: 'crypto-access' })
  const member = group.members[0]
  if (member == null) throw new Error('missing registry member')
  const failure = new Error('access refused')
  const beforeWrap = vi.fn(async () => {
    throw failure
  })
  const crypto = createRegistryGroupCrypto({
    registry: member.registry,
    groupID: group.groupID,
    initialEpoch: 0,
    runtime,
    beforeWrap,
  })
  await expect(crypto.wrap({ bytes: new Uint8Array([1]) })).rejects.toBe(failure)
  expect(beforeWrap).toHaveBeenCalledOnce()
  expect(member.store.count('reserveSenderGenerations')).toBe(0)
})

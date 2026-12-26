import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { restoreGroupState, serializeGroupState } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import {
  buildRealCommit,
  buildRealExternalCommit,
  createRealGroupFactory,
  sealRealRecoveryVerdict,
} from '@kumiai/mls-rpc-testing'
import {
  type GroupCrypto,
  type GroupMLS,
  isAppFrameStorageError,
  type PendingAppFrame,
} from '@kumiai/rpc'
import {
  type ConformanceCryptoMember,
  type ConformanceMLSMember,
  testGroupCryptoConformance,
  testGroupMLSConformance,
  testPendingGroupCryptoConformance,
} from '@kumiai/rpc-conformance'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createRotationSigner, withRotationSigner } from '../src/hub-signing.js'
import { createGroupMLS } from '../src/mls.js'
import { createRealBoundAdmission, createRealBoundRecovery } from './fixtures/bound-group.js'
import {
  createConformanceCommitter,
  createConformanceTransition,
} from './fixtures/commit-transition.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import {
  createHubHandoverBuilder,
  createOverCapHandoverBuilder,
} from './fixtures/hub-handover-builder.js'
import { withoutRecoveryDelegate } from './fixtures/recovery-request.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

const _cryptoIsAPort = (crypto: GroupCrypto): ConformanceCryptoMember['crypto'] => crypto
const _mlsIsAPort = (mls: GroupMLS): ConformanceMLSMember['mls'] => mls

const _cryptoCoversPort = (crypto: ConformanceCryptoMember['crypto']): GroupCrypto => crypto
const _mlsCoversPort = (mls: ConformanceMLSMember['mls']): GroupMLS => mls

testGroupCryptoConformance({
  label: 'createGroupCrypto over a real GroupHandle',
  createGroup: async ({ size, id, hub = true }) => {
    const factory = createRealGroupFactory(createLedgerEntrySlot, {
      ...(hub
        ? {
            hub: {
              genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
              initialControllerKey: null,
            },
          }
        : {}),
    })
    const group = await factory(size, `crypto-conformance-${id}`)
    let hintOffset = 0
    const accesses = group.members.map((member) =>
      (() => {
        const base = simpleHandleAccess({
          handle: () => member.handle,
          adopt: (next) => {
            member.handle = next
          },
        })
        return { ...base, epoch: () => base.epoch() + hintOffset }
      })(),
    )
    return {
      setEpochHintOffset: (offset) => {
        hintOffset = offset
      },
      members: accesses.map((access, index) => {
        const member = group.members[index]
        if (member == null) throw new Error('missing member')
        return { did: member.identity.id, crypto: createGroupCrypto({ access }) }
      }),
      rotate: async (transcript) => {
        const parent = group.committer.handle
        const commit = await buildRealCommit(group, {})
        const rotation = await createRotationSigner({
          parent,
          child: group.committer.handle,
        }).signRotation(transcript)
        for (const access of accesses)
          await access.mutate((handle, persist) =>
            handle.processMessage({ message: commit, persist }),
          )
        return rotation
      },
      advance: async () => {
        const commit = await buildRealCommit(group, {})
        for (const access of accesses)
          await access.mutate((handle, persist) =>
            handle.processMessage({ message: commit, persist }),
          )
      },
      removeMember: async (index) => {
        const commit = await buildRealCommit(group, { removes: index })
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

testPendingGroupCryptoConformance({
  label: 'createGroupCrypto over a real GroupHandle',
  isStorageError: isAppFrameStorageError,
  createFixture: async (id) => {
    const group = await createRealGroup(1, `pending-${id}`)
    const member = group.members[0]
    if (member == null) throw new Error('missing real group member')
    const originalHandle = member.handle
    let persistCalls = 0
    const store = {
      state: serializeGroupState(member.handle).mlsState,
      records: new Map<string, PendingAppFrame>(),
      fail: false,
    }
    const pending = {
      persistOpened: async (state: Uint8Array, record: PendingAppFrame) => {
        persistCalls++
        if (store.fail) throw new Error('database unavailable')
        store.state = state.slice()
        store.records.set(record.frame.id, record)
      },
      list: async () => [...store.records.values()],
      complete: async (recordID: string) => {
        store.records.delete(recordID)
      },
    }
    const receiver = createGroupCrypto({
      access: simpleHandleAccess({
        handle: () => member.handle,
        adopt: (next) => {
          member.handle = next
        },
      }),
      pending,
    })
    const restore = async () => {
      const handle = await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: { ...serializeGroupState(member.handle), mlsState: store.state },
        resolveLedgerEntries: member.slot.resolve,
      })
      return createGroupCrypto({
        access: simpleHandleAccess({ handle: () => handle, adopt: () => {} }),
        pending,
      })
    }
    return {
      senderDID: group.committer.identity.id,
      sender: createGroupCrypto({
        access: simpleHandleAccess({
          handle: () => group.committer.handle,
          adopt: (next) => {
            group.committer.handle = next
          },
        }),
      }),
      receiver,
      restore,
      failPersist: (yes: boolean) => {
        store.fail = yes
      },
      saveHandle: async () => {
        store.state = serializeGroupState(member.handle).mlsState
      },
      liveContextOwned: () => member.handle === originalHandle,
      liveState: () => serializeGroupState(member.handle).mlsState,
      persistCalls: () => persistCalls,
      unnamedSender: () => {
        const original = member.handle.decryptStaged
        member.handle.decryptStaged = async () => {
          throw new Error('unnamed sender')
        }
        return () => {
          member.handle.decryptStaged = original
        }
      },
      advance: async () => {
        const commit = await buildRealCommit(group, {})
        await member.handle.processMessage({ message: commit })
      },
    }
  },
})

testGroupMLSConformance({
  lowerEpochRecovery: 'installs',
  overCapHandover: true,
  label: 'createGroupMLS over a real GroupHandle',
  createBoundAdmission: (binding) => createRealBoundAdmission(undefined, binding),
  createBoundRecovery: (binding, hub) =>
    createRealBoundRecovery({ options: {}, bindingKind: binding, hub }),
  createGroup: async ({ size, id, hub }) => {
    const committerIdentity = hub == null ? undefined : await createConformanceCommitter()
    const group = await createRealGroupFactory(createLedgerEntrySlot, { hub, committerIdentity })(
      size,
      `mls-conformance-${id}`,
    )
    let hintOffset = 0
    return {
      groupID: group.committer.handle.groupID,
      withoutDelegate: (request) => {
        const member = group.members[1]
        if (member == null) throw new Error('Missing requester')
        return withoutRecoveryDelegate(request, member.identity)
      },
      sealVerdictPayload: async ({ member: index, request, verdict }) => {
        const member = group.members[index]
        if (member == null) throw new Error('missing member')
        return await sealRealRecoveryVerdict({ member, request, verdict })
      },
      setEpochHintOffset: (offset) => {
        hintOffset = offset
      },
      committerDID: group.committer.identity.id,
      members: group.members.map((member) => ({
        did: member.identity.id,
        hubEpochKey: () =>
          createGroupCrypto({
            access: simpleHandleAccess({ handle: () => member.handle, adopt: () => {} }),
          }).hubEpochKey(),
        mls: createGroupMLS({
          access: (() => {
            const base = simpleHandleAccess({
              handle: () => member.handle,
              adopt: (next) => {
                member.handle = next
              },
            })
            return { ...base, epoch: () => base.epoch() + hintOffset }
          })(),
          identity: member.identity,
          entrySlot: member.slot,
        }),
      })),
      buildHubHandover: createHubHandoverBuilder(group),
      buildOverCapHandover: createOverCapHandoverBuilder(group),
      buildCommit: async (options) => {
        const parent = group.committer.handle
        const commit = await buildRealCommit(group, options ?? {})
        const pending = withRotationSigner({
          parent,
          child: group.committer.handle,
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
              committerDID: group.committer.identity.id,
              ...(options?.topicID == null ? {} : { topicID: options?.topicID }),
              ...(options?.delegated === true
                ? { delegatedRequesterDID: committerIdentity?.longForm }
                : {}),
            }),
          }),
          context: {
            senderDID:
              options?.delegated === true
                ? group.committer.identity.longForm
                : group.committer.identity.id,
            resolveLedgerEntries: group.resolveLedgerEntries,
          },
        }
      },
      buildExternalCommit: async (params) => await buildRealExternalCommit(group, params),
    }
  },
})

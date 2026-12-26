import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { serializeGroupState } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import {
  buildRealCommit,
  buildRealExternalCommit,
  createRealGroupFactory,
  sealRealRecoveryVerdict,
} from '@kumiai/mls-rpc-testing'
import { isAppFrameStorageError, type PendingAppFrame } from '@kumiai/rpc'
import {
  testGroupCryptoConformance,
  testGroupMLSConformance,
  testPendingGroupCryptoConformance,
} from '@kumiai/rpc-conformance'
import { equalBytes } from '@sozai/bytes'

import type { HandleAccess } from '../src/access.js'
import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createRotationSigner, withRotationSigner } from '../src/hub-signing.js'
import { createGroupMLS } from '../src/mls.js'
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
import {
  createTransactionalAccess,
  createTransactionalStore,
  type TransactionalAccess,
} from './fixtures/transactional-access.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

function hinted(access: HandleAccess, offset: () => number): HandleAccess {
  return { ...access, epoch: () => access.epoch() + offset() }
}

testGroupCryptoConformance({
  label: 'createGroupCrypto over a transactional HandleAccess',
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
    const group = await factory(size, `tx-crypto-conformance-${id}`)
    let hintOffset = 0
    const hosts = await Promise.all(
      group.members.map((member) =>
        createTransactionalAccess({ member, store: createTransactionalStore(member.handle) }),
      ),
    )
    const accesses = hosts.map((host) => hinted(host.access, () => hintOffset))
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
  label: 'createGroupCrypto over a transactional HandleAccess',
  isStorageError: isAppFrameStorageError,
  createFixture: async (id) => {
    const group = await createRealGroup(1, `tx-pending-${id}`)
    const member = group.members[0]
    if (member == null) throw new Error('missing real group member')
    const store = createTransactionalStore(member.handle)
    let persistCalls = 0
    const counted = (host: TransactionalAccess) => ({
      ...host.pending,
      persistOpened: async (state: Uint8Array, record: PendingAppFrame) => {
        persistCalls++
        await host.pending.persistOpened(state, record)
      },
    })
    const host = await createTransactionalAccess({ member, store })
    let unnamed = false
    const receiver = createGroupCrypto({
      access: {
        ...host.access,
        open: (params) =>
          host.access.open({
            ...params,
            fn: (handle, persist) => {
              if (unnamed)
                handle.decryptStaged = async () => {
                  throw new Error('unnamed sender')
                }
              return params.fn(handle, persist)
            },
          }),
      },
      pending: counted(host),
    })
    const saveLive = async () => {
      const live = host.live()
      await store.save({
        serialized: store.snapshot().serialized,
        expected: store.snapshot().revision,
        state: serializeGroupState(live).mlsState,
        ledger: live.ledgerTokens,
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
      restore: async () => {
        const restarted = await createTransactionalAccess({ member, store: await store.fork() })
        return createGroupCrypto({ access: restarted.access, pending: counted(restarted) })
      },
      failPersist: (yes: boolean) => {
        store.beforeWrite = yes
          ? () => {
              throw new Error('database unavailable')
            }
          : undefined
      },
      saveHandle: saveLive,
      liveContextOwned: () => {
        return equalBytes(store.snapshot().state, serializeGroupState(host.live()).mlsState)
      },
      liveState: () => serializeGroupState(host.live()).mlsState,
      persistCalls: () => persistCalls,
      unnamedSender: () => {
        unnamed = true
        return () => {
          unnamed = false
        }
      },
      advance: async () => {
        const commit = await buildRealCommit(group, {})
        await host.access.mutate((handle, persist) =>
          handle.processMessage({ message: commit, persist }),
        )
      },
    }
  },
})

for (const withPolicy of [false, true])
  testGroupMLSConformance({
    lowerEpochRecovery: 'installs',
    overCapHandover: true,
    createBoundAdmission: (binding) =>
      createRealBoundAdmission(async (member) => {
        const host = await createTransactionalAccess({
          member,
          store: createTransactionalStore(member.handle),
        })
        return host.access
      }, binding),
    createBoundRecovery: (binding, hub) =>
      createRealBoundRecovery({
        recoveryPolicy: withPolicy ? { authorizeRequester: async () => true } : undefined,
        makeAccess: async (member) => {
          const host = await createTransactionalAccess({
            member,
            store: createTransactionalStore(member.handle),
          })
          return host.access
        },
        options: {},
        bindingKind: binding,
        hub,
      }),
    label: withPolicy
      ? 'createGroupMLS with requester policy over a transactional HandleAccess'
      : 'createGroupMLS over a transactional HandleAccess',
    createGroup: async ({ size, id, hub }) => {
      const committerIdentity = hub == null ? undefined : await createConformanceCommitter()
      const group = await createRealGroupFactory(createLedgerEntrySlot, { hub, committerIdentity })(
        size,
        `tx-mls-conformance-${id}`,
      )
      let hintOffset = 0
      const hosts = await Promise.all(
        group.members.map((member) =>
          createTransactionalAccess({ member, store: createTransactionalStore(member.handle) }),
        ),
      )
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
        members: group.members.map((member, index) => {
          const host = hosts[index]
          if (host == null) throw new Error('missing host')
          return {
            did: member.identity.id,
            hubEpochKey: () => createGroupCrypto({ access: host.access }).hubEpochKey(),
            mls: createGroupMLS({
              access: hinted(host.access, () => hintOffset),
              recoveryPolicy: withPolicy ? { authorizeRequester: async () => true } : undefined,
              identity: member.identity,
              entrySlot: member.slot,
            }),
          }
        }),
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

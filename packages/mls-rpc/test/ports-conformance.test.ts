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
import { createGroupMLS } from '../src/mls.js'
import { createRealBoundAdmission, createRealBoundRecovery } from './fixtures/bound-group.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

/**
 * The port contracts, against real MLS. The identical suites run in `@kumiai/rpc` over the test
 * doubles, and running the two against one contract is the whole point: a clause only one side
 * can pass is a divergence, and every divergence found this way had already cost something.
 */

// The suite's port shapes are structural — it cannot import `@kumiai/rpc` without putting a cycle
// in the package graph — so this is what keeps them honest: the REAL port types must be assignable
// to them, checked by the compiler rather than by eye. This package is the one place that may
// depend on both.
const _cryptoIsAPort = (crypto: GroupCrypto): ConformanceCryptoMember['crypto'] => crypto
const _mlsIsAPort = (mls: GroupMLS): ConformanceMLSMember['mls'] => mls

// THE TRIPWIRE, and the reverse direction is the whole point of it. The assignments above only
// prove the suite asks for nothing the port lacks; they say nothing about a port member the suite
// has never heard of. That gap is invisible by construction — a member with no clause produces no
// failure — and it was real: eight of `GroupMLS`'s twelve members had no contract at all, across
// the recovery and ledger lanes, which carry the group's whole authority state.
//
// These assignments fail to compile the moment a port grows a member the conformance shape does
// not carry. Adding one is then a decision — write the clause, or widen the shape and say why it
// has none — rather than something that happens silently.
const _cryptoCoversPort = (crypto: ConformanceCryptoMember['crypto']): GroupCrypto => crypto
const _mlsCoversPort = (mls: ConformanceMLSMember['mls']): GroupMLS => mls

testGroupCryptoConformance({
  label: 'createGroupCrypto over a real GroupHandle',
  createGroup: async ({ size, id }) => {
    const group = await createRealGroup(size, `crypto-conformance-${id}`)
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
  label: 'createGroupMLS over a real GroupHandle',
  createBoundAdmission: (binding) => createRealBoundAdmission(undefined, binding),
  createBoundRecovery: (binding) => createRealBoundRecovery(undefined, {}, binding),
  createGroup: async ({ size, id }) => {
    const group = await createRealGroup(size, `mls-conformance-${id}`)
    let hintOffset = 0
    return {
      groupID: group.committer.handle.groupID,
      sealVerdictPayload: async ({ member: index, request, verdict }) => {
        const member = group.members[index]
        if (member == null) throw new Error('missing member')
        return await sealRealRecoveryVerdict(member, request, verdict)
      },
      setEpochHintOffset: (offset) => {
        hintOffset = offset
      },
      committerDID: group.committer.identity.id,
      members: group.members.map((member) => ({
        did: member.identity.id,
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
      buildCommit: async (options) => ({
        commit: await buildRealCommit(group, options ?? {}),
        context: {
          senderDID: group.committer.identity.id,
          resolveLedgerEntries: group.resolveLedgerEntries,
        },
      }),
      buildExternalCommit: async (params) => await buildRealExternalCommit(group, params),
    }
  },
})

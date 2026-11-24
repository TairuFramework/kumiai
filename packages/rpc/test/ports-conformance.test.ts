import { createIdentity, encodeMultibase } from '@kokuin/token'
import { encodeEventFrame } from '@kumiai/broadcast'
import {
  type ConformanceAppOutbox,
  type ConformanceCryptoMember,
  type ConformanceMLSMember,
  createPendingDrainDouble,
  createVersionedDoubles,
  testAnchorStoreConformance,
  testAppOutboxConformance,
  testForkRecoveryConformance,
  testGroupCryptoConformance,
  testGroupMLSConformance,
  testPendingGroupCryptoConformance,
} from '@kumiai/rpc-conformance'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF, toUTF } from '@sozai/codec'
import { expect, test } from 'vitest'

import { testReplacementAdmissionConformance } from '../../rpc-conformance/src/group-mls.js'
import type { AdmissionContext } from '../src/admission.js'
import type { AppOutbox } from '../src/app-outbox.js'
import { digestAppliedCommit } from '../src/classify.js'
import {
  type GroupCrypto,
  type GroupMLS,
  isAppFrameStorageError,
  type PendingAppFrame,
} from '../src/crypto.js'
import { bindDurableClock } from '../src/durable-clock.js'
import { bindRemovalLifecycle } from '../src/removal.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { sealDeliveredEntries } from './fixtures/commits.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryHostDatabase } from './fixtures/host-db.js'
import {
  createCapturedMemoryRecovery,
  createForkRecoveryMemoryFixture,
} from './fixtures/memory-captured-recovery.js'
import {
  createMemoryGroupMLS,
  encodeMemoryCommit,
  type MemoryControllerLog,
  type MemoryRecoveryBinding,
  memoryAuthenticator,
  memoryEntryID,
  sealMemoryRecoveryVerdict,
  tagMemoryCommit,
} from './fixtures/memory-group-mls.js'
import { memorySafetyHost } from './fixtures/memory-safety-host.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'

/**
 * The two doubles the whole rpc suite executes against, run against the port contracts
 * themselves — the same move `hub-conformance.test.ts` makes for the hub doubles, and for the same
 * reason. Every peer-level test in this package holds one of these and none of them checked that
 * it behaves like the port it stands in for, which is how the app lane came to open every live
 * frame twice: the fake's `unwrap` was a pure XOR and the real one spends a ratchet key.
 *
 * `@kumiai/mls-rpc` runs the identical suites over the real implementations. A clause that only
 * one side can pass is a divergence, and finding one is the point.
 */

// The conformance shapes are structural (the suite cannot depend on this package without a
// cycle), so this is the check that they still describe the real ports: a `GroupCrypto` and a
// `GroupMLS` must be usable as one without a cast. `@kumiai/mls-rpc` makes the same assertion from
// the other side.
const _cryptoIsAPort = (crypto: GroupCrypto): ConformanceCryptoMember['crypto'] => crypto
const _mlsIsAPort = (mls: GroupMLS): ConformanceMLSMember['mls'] => mls

const DIDS = ['did:key:alice', 'did:key:bob', 'did:key:carol', 'did:key:dave']

function didAt(index: number): string {
  const did = DIDS[index]
  if (did == null) throw new Error('the suite asked for more members than the harness has DIDs')
  return did
}

testGroupCryptoConformance({
  label: 'createFakeCrypto',
  createGroup: async ({ size }) => {
    let hintOffset = 0
    const members = Array.from({ length: size }, (_, index) => ({
      did: didAt(index),
      // One shared base secret and one shared XOR key: fake members of one group.
      crypto: createFakeCrypto({ epoch: 1, localDID: didAt(index) }),
    }))
    return {
      members: members.map((member) => ({
        did: member.did,
        crypto: { ...member.crypto, epoch: () => member.crypto.epoch() + hintOffset },
      })),
      setEpochHintOffset: (offset) => {
        hintOffset = offset
      },
      advance: async () => {
        for (const member of members) member.crypto.setEpoch(member.crypto.epoch() + 1)
      },
      removeMember: async (index) => {
        // A Remove advances every member but the one it drops — the removed member's handle stops
        // at the last epoch it holds, which is what cutting a member off means.
        for (const [at, member] of members.entries()) {
          if (at !== index) member.crypto.setEpoch(member.crypto.epoch() + 1)
        }
      },
    }
  },
})

testPendingGroupCryptoConformance({
  label: 'createFakeCrypto',
  isStorageError: isAppFrameStorageError,
  createFixture: async () => {
    let persistCalls = 0
    const store = {
      state: new Uint8Array() as Uint8Array,
      records: new Map<string, PendingAppFrame>(),
      fail: false,
    }
    const versioned = createVersionedDoubles()
    let adoptionSequence = 0
    const appliedTransitions: Array<string> = []
    const drain = createPendingDrainDouble({
      appliedTransitions: () => appliedTransitions,
      key: { groupID: 'pending-group', incarnation: 1 },
      records: store.records,
      committed: versioned.externalWrite,
    })
    const pending = bindDurableClock(versioned.clock, {
      ...drain,
      persistOpened: versioned.write(async (state: Uint8Array, record: PendingAppFrame) => {
        persistCalls++
        if (drain.done(record.frame)) throw new Error('Dropped app frame')
        if (store.fail) throw new Error('database unavailable')
        store.state = state.slice()
        store.records.set(record.frame.id, record)
      }),
      list: async () => [...store.records.values()],
      complete: versioned.write(async (recordID: string) => {
        store.records.delete(recordID)
      }),
    })
    const sender = createFakeCrypto({ epoch: 1, localDID: 'did:key:alice' })
    const receiver = createFakeCrypto({ epoch: 1, localDID: 'did:key:bob', pending })
    store.state = receiver.saveState()
    return {
      encode: (text: string) => encodeEventFrame({ prc: 'posted', data: { text } }),
      senderDID: 'did:key:alice',
      sender,
      receiver,
      restore: async () =>
        createFakeCrypto({ epoch: 1, localDID: 'did:key:bob', pending, state: store.state }),
      prepareAppDrainAdoption: async () => {
        const transition = `fake-adoption:${++adoptionSequence}`
        return {
          transition,
          adopt: async () => {
            if (store.fail) throw new Error('database unavailable')
            drain.adoptTransition(transition)
            appliedTransitions.push(transition)
            if (appliedTransitions.length > 64) appliedTransitions.shift()
            receiver.setEpoch(receiver.epoch() + 1)
            store.state = receiver.saveState()
            versioned.externalWrite()
          },
        }
      },
      failAbandonAfterFirstWrite: drain.failAfterFirstWrite,
      appDrainAdoptedCount: async () => drain.adoptedTransitionCount(),
      appDrainCursor: drain.cursor,
      failPersist: (yes: boolean) => {
        store.fail = yes
      },
      saveHandle: async () => {
        store.state = receiver.saveState()
        versioned.externalWrite()
      },
      liveContextOwned: () => true,
      liveState: () => receiver.saveState(),
      persistCalls: () => persistCalls,
      unnamedSender: () => receiver.forceUnnamedSender(),
      advance: async () => {
        receiver.setEpoch(receiver.epoch() + 1)
      },
    }
  },
})

const COMMITTER_DID = 'did:key:committer'

test.each([
  { name: 'missing registry', log: undefined },
  {
    name: 'epoch cap',
    log: {
      chain: ['inception'],
      events: Array.from({ length: 33 }, (_, index) => ({
        id: `add-${index}`,
        op: 'add' as const,
        target: `add-${index}`,
      })),
    },
  },
])('member-rooted double admission refuses $name', async ({ log }) => {
  const binding = {
    id: 'controller',
    prefix: ['inception'],
    member: { add: 'add-0', g: 0 },
    iat: 100,
  }
  const receiver = createMemoryGroupMLS({
    controllerLog: log,
    localDID: 'bob',
    binding,
    members: ['alice', 'bob'],
  })
  const commit = encodeMemoryCommit(0, 'alice', [], {
    authenticator: receiver.authenticator(),
    adds: ['newcomer'],
    bindings: { newcomer: binding },
  })
  expect(await receiver.processCommit({ commit, context: {} })).toMatchObject({
    advanced: false,
    refusal: 'binding',
  })
  expect(await receiver.readEpoch()).toBe(0)
  expect(receiver.leaves()).toEqual(['alice', 'bob'])
})

test.each([
  { name: 'an unknown incarnation owner', member: undefined, key: 'newcomer-key' },
  {
    name: 'a different pinned key',
    member: { did: 'newcomer', key: 'pinned-key' },
    key: 'other-key',
  },
  {
    name: 'an unavailable signature key',
    member: { did: 'newcomer', key: 'pinned-key' },
    key: undefined,
  },
])('membership double admission refuses $name', async ({ member, key }) => {
  const binding: MemoryRecoveryBinding = {
    id: 'controller',
    prefix: ['inception'],
    member: { add: 'member-add', g: 0 },
    iat: 100,
  }
  const receiver = createMemoryGroupMLS({
    binding,
    controllerLog: {
      chain: ['inception'],
      events: [{ id: 'member-add', op: 'add', target: 'member-add', member }],
    },
    localDID: 'bob',
    members: ['alice', 'bob'],
  })
  const commit = encodeMemoryCommit(0, 'alice', [], {
    authenticator: receiver.authenticator(),
    adds: ['newcomer'],
    bindings: { newcomer: binding },
    signatureKeys: key == null ? undefined : { newcomer: key },
  })
  expect(await receiver.processCommit({ commit, context: {} })).toMatchObject({
    advanced: false,
    refusal: 'binding',
  })
  expect(await receiver.readEpoch()).toBe(0)
  expect(receiver.leaves()).toEqual(['alice', 'bob'])
})

for (const obligated of [false, true])
  testGroupMLSConformance({
    obligated,
    createOwnAdmission: async () => {
      const f = await memorySafetyHost('generic-own-admission', true)
      let reconciled = false
      const carry = f.mls.carryReceiveProgress
      f.mls.carryReceiveProgress = (candidate) => {
        carry(candidate)
        reconciled = true
      }
      return {
        adopt: await f.prepareAdoption(),
        candidateEpoch: f.mls.epoch() + 1,
        commitDigest: f.commitDigest,
        reconciled: () => reconciled,
        snapshot: () => f.mls.database().snapshot('generic-own-admission'),
        beforeWrite: (fn) => f.mls.database().seam('before-save', fn),
      }
    },
    createReplacementAdmission: createReplacementAdmissionFixture,
    createCapturedRecovery: createCapturedMemoryRecovery,
    label: `createMemoryGroupMLS / obligated ${obligated}`,
    createBoundRecovery: async (kind = 'root') => {
      const newcomer = await createIdentity({
        keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(63) }],
        didMethod: 'peer:4',
      })
      const newcomerLongForm = newcomer.longForm
      if (newcomerLongForm == null) throw new Error('Missing admission long form')
      const binding: MemoryRecoveryBinding = {
        id: 'controller',
        prefix: ['inception'],
        ...(kind === 'membership'
          ? { member: { add: 'member-add', g: 0 }, iat: 100 }
          : {
              capability:
                kind === 'mbr'
                  ? JSON.stringify({ mbr: { add: 'member-add', g: 0 }, iat: 100 })
                  : 'initial-capability',
            }),
      }
      let offered = binding
      const admissionCapability = (add: string) =>
        JSON.stringify({ mbr: { add, g: 0 }, iat: 100, aud: newcomer.id })
      const controllerLog: MemoryControllerLog = {
        chain: ['inception'],
        grants: ['initial-capability', 'renewed-capability'].map((capability) => ({
          capability,
          did: 'bob',
          key: 'bob-key',
        })),
        events: [
          {
            id: 'member-add',
            op: 'add',
            target: 'member-add',
            member: { did: 'bob', key: 'bob-key' },
            grants: [
              ...[100, 110].map((iat) => ({
                capability: JSON.stringify({ mbr: { add: 'member-add', g: 0 }, iat }),
                did: 'bob',
                key: 'bob-key',
              })),
              {
                capability: admissionCapability('member-add'),
                did: newcomer.id,
                key: 'newcomer-key',
              },
            ],
          },
        ],
      }
      const options = {
        binding,
        controllerLog,
        signatureKey: 'bob-key',
        recoveryBinding: async () => offered,
        members: ['alice', 'bob'],
      }
      const requester = createMemoryGroupMLS({ ...options, localDID: 'bob' })
      const responder = createMemoryGroupMLS({ ...options, localDID: 'alice' })
      return {
        requesterDID: 'bob',
        denialAliases: { long: newcomerLongForm, short: newcomer.id },
        buildRecoveryCommit: async () => ({
          commit: encodeMemoryCommit(await responder.readEpoch(), 'bob', [], {
            authenticator: responder.authenticator(),
            external: true,
            bindings: { bob: binding },
            signatureKeys: { bob: 'bob-key' },
          }),
          context: {},
        }),
        requester,
        responder,
        ratchet: async () => {
          requester.adopt(requester.buildCommit())
        },
        replaceBinding: async () => {
          offered =
            kind === 'membership'
              ? { ...binding, iat: 110 }
              : {
                  ...binding,
                  capability:
                    kind === 'mbr'
                      ? JSON.stringify({ mbr: { add: 'member-add', g: 0 }, iat: 110 })
                      : 'renewed-capability',
                }
        },
        buildManagementCommit: async (op) => {
          const event =
            op === 'log'
              ? {
                  id: 'new-add',
                  op: 'add',
                  target: 'unknown-add',
                  member: { did: newcomer.id, key: 'newcomer-key' },
                  grants: [
                    {
                      capability: admissionCapability('unknown-add'),
                      did: newcomer.id,
                      key: 'newcomer-key',
                    },
                  ],
                }
              : op === 'deny'
                ? { id: 'denial', op: 'deny', target: newcomer.id }
                : op === 'deny-alias'
                  ? { id: 'alias-denial', op: 'deny', target: newcomerLongForm }
                  : { id: 'removal', op: 'remove', target: 'member-add' }
          const token = `management:${JSON.stringify({ op: op === 'log' ? 'log' : 'revoke', proof: { chain: [], events: [event] }, effects: op === 'log' ? [] : [event] })}`
          const commit = responder.buildCommit([token])
          const sealedEntries = await sealDeliveredEntries(responder.epoch(), [token])
          responder.adopt(commit)
          return { commit, entries: [token], context: { sealedEntries } }
        },
        buildAdmission: async (authority) => ({
          commit: encodeMemoryCommit(await responder.readEpoch(), 'alice', [], {
            authenticator: responder.authenticator(),
            adds: [newcomer.id],
            signatureKeys: { [newcomer.id]: 'newcomer-key' },
            bindings: {
              [newcomer.id]:
                authority === 'foreign'
                  ? binding
                  : {
                      id: binding.id,
                      prefix: binding.prefix,
                      capability: admissionCapability(
                        authority === 'unavailable' ? 'unknown-add' : 'member-add',
                      ),
                    },
            },
          }),
          context: {},
        }),
      }
    },
    createGroup: async ({ size, id, obligated: requestedObligated }) => {
      let hintOffset = 0
      const dids = Array.from({ length: size }, (_, index) => didAt(index))
      const roster = [COMMITTER_DID, ...dids]
      // A NON-EMPTY LEDGER, because several clauses have no subject without one — the head check
      // has nothing to doctor against an empty list, and it would pass by taking its early return
      // while the same clause against real MLS (whose invites enact role entries) does real work.
      // A conformance clause exercised on one side only is the thing these suites exist to prevent.
      const ledgerTokens = [`ledger-a-${id}`, `ledger-b-${id}`]
      const databases = dids.map(() => createMemoryHostDatabase())
      const members = dids.map((did, index) => ({
        did,
        mls: createMemoryGroupMLS({
          obligated: requestedObligated,
          groupID: id,
          hostDB: databases[index],
          localDID: did,
          members: roster,
          epoch: 0,
          bodies: ledgerTokens,
        }),
      }))
      // The committer is OUTSIDE `members`, so every commit the suite hands a port is a RECEIVED
      // one. It keeps its own epoch: building a commit is what advances its author, and nothing
      // else may advance a member.
      const committer = createMemoryGroupMLS({
        groupID: id,
        localDID: COMMITTER_DID,
        members: roster,
        bodies: ledgerTokens,
      })
      let committerEpoch = 0
      // Disambiguates repeated `{ adds: true }` calls within one group's lifetime.
      let addCount = 0

      // Enact the ledger entries, so every member holds the same non-empty ledger the way it would
      // in life: a commit carrying them, applied. No new harness method — the group simply comes
      // with a ledger, as the real one does.
      const seed = encodeMemoryCommit(
        committerEpoch,
        COMMITTER_DID,
        ledgerTokens.map(memoryEntryID),
        { authenticator: memoryAuthenticator(committer) },
      )
      await committer.adopt(seed)
      committerEpoch += 1
      for (const member of members) {
        await member.mls.processCommit({
          admission: requestedObligated
            ? {
                admit: (report) => ({
                  ...report,
                  basis: 'coverage',
                  version: 0,
                  observationHealth: 0,
                  durable: { writeVersion: 0, retainedIngress: 0 },
                }),
                validate: () => true,
              }
            : undefined,
          commit: seed,
          context: {
            senderDID: COMMITTER_DID,
            sealedEntries: await sealDeliveredEntries(member.mls.epoch(), ledgerTokens),
          },
        })
      }

      return {
        observeSubmission: (admission, close) => {
          bindRemovalLifecycle(admission, {
            captureCancel: () => () => {},
            close,
            prepare: async () => ({ remaining: 0 }),
            settled: () => {},
            retry: () => {},
          })
        },
        groupID: id,
        restartMember: async (index) => {
          const member = members[index]
          const database = databases[index]
          if (member == null || database == null) throw new Error('missing member')
          const state = await database.loadState(id)
          if (state == null) throw new Error('missing state')
          const mls = createMemoryGroupMLS({
            groupID: id,
            hostDB: database,
            localDID: member.did,
            obligated: requestedObligated,
          })
          mls.restoreState(state)
          return { did: member.did, mls }
        },
        otherGroupMember: async (index) => {
          const did = didAt(index)
          return { did, mls: createMemoryGroupMLS({ groupID: `${id}-other`, localDID: did }) }
        },
        confirmationTag: ({ key, requestID }) =>
          encodeMultibase(hmac(sha256, key, fromUTF(requestID))),
        buildRotation: async (index) => {
          const member = members[index]
          if (member == null) throw new Error('missing member')
          return member.mls.buildCommit()
        },
        pauseNextSave: (index, pause) => {
          const database = databases[index]
          if (database == null) throw new Error('missing database')
          database.seam('before-save', pause)
        },
        sealVerdictPayload: async ({ member: index, request, verdict }) => {
          const member = members[index]
          if (member == null) throw new Error('missing member')
          return sealMemoryRecoveryVerdict(request, member.did, verdict)
        },
        members: members.map((member) => ({
          did: member.did,
          mls: { ...member.mls, epoch: () => member.mls.epoch() + hintOffset },
        })),
        setEpochHintOffset: (offset) => {
          hintOffset = offset
        },
        committerDID: COMMITTER_DID,
        readEvidence: (index) => {
          const member = members[index]
          if (member === undefined) throw new Error('missing member')
          return member.mls.readEvidence()
        },
        buildUnavailableCommit: async () =>
          tagMemoryCommit(
            fromUTF(
              JSON.stringify({
                epoch: committerEpoch,
                committerDID: COMMITTER_DID,
                entryIDs: [],
                signerDID: COMMITTER_DID,
                missingProposal: true,
              }),
            ),
            memoryAuthenticator(committer),
          ),
        buildCommit: async (options) => {
          const removes = options?.removes == null ? undefined : [didAt(options.removes)]
          // A genuinely new identity — never one already modelled in `members` — so a reuse test
          // can tell "the freed leaf went to an arrival" from "the freed leaf went to a DID the
          // suite already knew about".
          const adds =
            options?.adds === true
              ? [`did:key:conformance-newcomer-${id}-${addCount++}`]
              : undefined
          const commit = encodeMemoryCommit(committerEpoch, COMMITTER_DID, [], {
            authenticator: memoryAuthenticator(committer),
            ...(removes != null && { removes }),
            ...(adds != null && { adds }),
          })
          await committer.adopt(commit)
          committerEpoch += 1
          return { commit, context: { senderDID: COMMITTER_DID } }
        },
        buildExternalCommit: async ({ rejoining, forgeAs }) => ({
          genuine: encodeMemoryCommit(committerEpoch, didAt(rejoining), [], {
            authenticator: memoryAuthenticator(committer),
            external: true,
          }),
          // The forgery a publisher holding no key can produce from a frame it observed: the
          // claimed author is rewritten and the signature still belongs to the original signer.
          forged: encodeMemoryCommit(committerEpoch, forgeAs, [], {
            authenticator: memoryAuthenticator(committer),
            external: true,
            signerDID: didAt(rejoining),
          }),
        }),
      }
    },
  })

testAppOutboxConformance({ label: 'createMemoryAppOutbox', createOutbox: createMemoryAppOutbox })
const _outboxIsAPort = (outbox: AppOutbox): ConformanceAppOutbox => outbox

test.each([
  ['did:peer:4zRequester', 'did:peer:4zRequester:zDocument'],
  ['did:peer:4zRequester:zDocument', 'did:peer:4zRequester'],
])('recovery rejects normalized local signer %s as %s', async (localDID, signer) => {
  const options = { groupID: 'normalized-verdict', members: ['alice', localDID] }
  const requester = createMemoryGroupMLS({ ...options, localDID })
  const responder = createMemoryGroupMLS({ ...options, localDID: 'alice' })
  const { request, requestKey } = await requester.createRecoveryRequest({ requestID: 'normalized' })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID: 'normalized',
    requestKey,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('No candidate')
  const key = await pending.confirmationKey({ position: 'position', commitDigest: 'digest' })
  const tuple = {
    groupID: options.groupID,
    requestID: 'normalized',
    position: 'position',
    commitDigest: 'digest',
  }
  const restored = await requester.restoreRecovery(pending.serialize(), requestKey)
  for (const candidate of [pending, restored]) {
    expect(
      await candidate.judgeVerdict({
        signer,
        verdict: {
          ...tuple,
          verdict: 'confirmed',
          epoch: pending.epoch,
          tag: encodeMultibase(hmac(sha256, key, fromUTF('normalized'))),
        },
      }),
    ).toBe('advisory')
    expect(
      await candidate.judgeVerdict({
        signer,
        verdict: { ...tuple, verdict: 'refused', reason: 'policy' },
      }),
    ).toBe('advisory')
    expect(
      await candidate.judgeVerdict({ signer, verdict: { ...tuple, verdict: 'superseded' } }),
    ).toBe('advisory')
  }
})

test('ambiguous recovery save reads back committed state without another write', async () => {
  const groupID = 'ambiguous-recovery'
  const hostDB = createMemoryHostDatabase()
  let saves = 0
  const countedDB = {
    ...hostDB,
    saveState: async (...args: Parameters<typeof hostDB.saveState>) => {
      saves += 1
      await hostDB.saveState(...args)
    },
  }
  const requester = createMemoryGroupMLS({
    groupID,
    localDID: 'bob',
    members: ['alice', 'bob', 'carol'],
    hostDB: countedDB,
    bodies: ['before'],
  })
  requester.adopt(requester.buildCommit(['before']))
  const responder = createMemoryGroupMLS({
    groupID,
    localDID: 'alice',
    members: ['alice', 'bob', 'carol'],
    epoch: 5,
    bodies: ['after'],
  })
  responder.adopt(responder.buildCommit(['after']))
  const { request, requestKey } = await requester.createRecoveryRequest({ requestID: 'ambiguous' })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID: 'ambiguous',
    requestKey,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('No candidate')
  const restored = await requester.restoreRecovery(pending.serialize(), requestKey)
  const factory = () => ({
    mutationID: 'ambiguous-adoption',
    changes: {
      putOutcomes: [
        { id: 'rejoin-result', kind: 'reenact' as const, opID: null, at: 123, tokens: ['before'] },
      ],
    },
  })
  hostDB.commitThenRejectNext('save')
  await restored.onAccepted(factory)
  expect(await requester.readEpoch()).toBe(7)
  const stored = await hostDB.loadState(groupID)
  if (stored == null) throw new Error('Missing committed state')
  expect(JSON.parse(toUTF(stored)).epoch).toBe(7)
  await restored.onAccepted(factory)
  expect(await requester.readEpoch()).toBe(7)
  expect(requester.epoch()).toBe(7)
  expect(await requester.getLedger()).toEqual([])
  expect(await requester.isLedgerComplete()).toBe(false)
  expect(requester.leaves()).toEqual(['alice', 'bob', 'carol'])
  expect(saves).toBe(1)
  expect(await hostDB.control(groupID, { groupID, incarnation: 1 }).lastMutation()).toBe(
    'ambiguous-adoption',
  )
  expect((await hostDB.control(groupID, { groupID, incarnation: 1 }).load()).outcomes).toEqual([
    { id: 'rejoin-result', kind: 'reenact', opID: null, at: 123, tokens: ['before'] },
  ])
  const restarted = createMemoryGroupMLS({
    groupID,
    localDID: 'bob',
    members: ['alice', 'bob'],
    hostDB: countedDB,
  })
  await (await restarted.restoreRecovery(pending.serialize(), requestKey)).onAccepted(factory)
  expect(await restarted.readEpoch()).toBe(7)
  expect(restarted.leaves()).toEqual(['alice', 'bob', 'carol'])
  expect(await restarted.isLedgerComplete()).toBe(false)
  expect(saves).toBe(1)
})

testAnchorStoreConformance({
  label: 'rpc memory anchor store',
  createStore: createMemoryAnchorStore,
})

testAnchorStoreConformance({
  label: 'rpc host-db anchor store',
  createStore: () => createMemoryHostDatabase().anchorStore('anchor-conformance'),
})

test('a failed bootstrap save leaves the live and durable ledger incomplete until a persisted retry', async () => {
  const groupID = 'bootstrap-save-failure'
  const hostDB = createMemoryHostDatabase()
  const options = { groupID, localDID: 'bob', members: ['alice', 'bob'], hostDB }
  const requester = createMemoryGroupMLS(options)
  const responder = createMemoryGroupMLS({ groupID, localDID: 'alice', members: ['alice', 'bob'] })
  responder.adopt(responder.buildCommit(['persisted-ledger']))
  const { request, requestKey } = await requester.createRecoveryRequest({ requestID: 'bootstrap' })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID: 'bootstrap',
    requestKey,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('No candidate')
  await pending.onAccepted(() => ({ mutationID: 'bootstrap-adoption', changes: {} }))
  const adopted = await hostDB.loadState(groupID)
  expect(await requester.isLedgerComplete()).toBe(false)
  hostDB.failNext('mid-save')
  await expect(requester.bootstrapLedger(['persisted-ledger'])).rejects.toThrow(
    'Injected transaction failure',
  )
  expect(await requester.isLedgerComplete()).toBe(false)
  expect(await requester.getLedger()).toEqual([])
  expect(await hostDB.loadState(groupID)).toEqual(adopted)
  const afterFailure = createMemoryGroupMLS(options)
  if (adopted == null) throw new Error('Missing state')
  afterFailure.restoreState(adopted)
  expect(await afterFailure.isLedgerComplete()).toBe(false)
  await requester.bootstrapLedger(['persisted-ledger'])
  const saved = await hostDB.loadState(groupID)
  if (saved == null) throw new Error('Missing state')
  const restarted = createMemoryGroupMLS(options)
  restarted.restoreState(saved)
  expect(await restarted.isLedgerComplete()).toBe(true)
  expect(await restarted.getLedger()).toEqual(['persisted-ledger'])
  expect(await restarted.readRecoverySource()).toEqual(await requester.readRecoverySource())
})

testForkRecoveryConformance({
  label: 'independent memory double',
  createFixture: createForkRecoveryMemoryFixture,
})

async function createReplacementAdmissionFixture() {
  const mls = createMemoryGroupMLS({
    localDID: 'bob',
    storageID: 'replacement-admission',
    members: ['alice', 'bob'],
    recoverySecret: new Uint8Array(32).fill(73),
  })
  await mls.persistInitialState()
  const requestID = 'replacement-admission'
  const request = await mls.createRecoveryRequest({ requestID })
  const pending = await mls.applyRecovery({
    sealed: await mls.sealGroupInfo(request.request),
    requestID,
    requestKey: request.requestKey,
  })
  if (pending === null || 'renewalRequired' in pending) throw new Error('Missing pending recovery')
  return {
    install: (admission: AdmissionContext) =>
      pending.onAccepted(() => ({ mutationID: requestID, changes: {} }), admission),
    readable: [mls.epoch()],
    transition: digestAppliedCommit(pending.candidateIdentity.authenticator),
    snapshot: () => mls.database().snapshot('replacement-admission'),
    beforeWrite: (fn: () => void) => mls.database().seam('before-save', fn),
  }
}

testReplacementAdmissionConformance({
  label: 'memory group MLS',
  createFixture: createReplacementAdmissionFixture,
})

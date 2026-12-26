import {
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import {
  type ConformanceAppOutbox,
  type ConformanceCryptoMember,
  type ConformanceMLSGroup,
  type ConformanceMLSMember,
  testAnchorStoreConformance,
  testAppCursorStoreConformance,
  testAppOutboxConformance,
  testCommitJournalConformance,
  testGroupCryptoConformance,
  testGroupMLSConformance,
  testPendingGroupCryptoConformance,
  testRegistrationStoreConformance,
} from '@kumiai/rpc-conformance'
import { createMemoryPeerStoresFixture } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import type { AppOutbox } from '../src/app-outbox.js'
import { digestAppliedCommit } from '../src/classify.js'
import {
  type CommitTransition,
  type GroupCrypto,
  type GroupMLS,
  type HubAnchorKeys,
  isAppFrameStorageError,
  isRecoveryCandidateRefused,
  type PendingAppFrame,
} from '../src/crypto.js'
import { confirmationTag } from '../src/recovery-confirmation.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { deviceIdentity } from './fixtures/device.js'
import { createFakeCrypto, fakeEpochSecret, signFakeRotation } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import {
  createMemoryGroupMLS,
  encodeMemoryCommit,
  type MemoryControllerLog,
  type MemoryRecoveryBinding,
  memoryEntryID,
  sealMemoryRecoveryVerdict,
} from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'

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
  createGroup: async ({ size, hub = true }) => {
    const hubAnchor = hub
      ? {
          genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
          initialControllerKey: null,
        }
      : null
    let hintOffset = 0
    const members = Array.from({ length: size }, (_, index) => ({
      did: didAt(index),
      crypto: createFakeCrypto({ epoch: 1, localDID: didAt(index), hubAnchor }),
    }))
    return {
      members: members.map((member) => ({
        did: member.did,
        crypto: { ...member.crypto, epoch: () => member.crypto.epoch() + hintOffset },
      })),
      setEpochHintOffset: (offset) => {
        hintOffset = offset
      },
      rotate: async (transcript) => {
        const member = members[0]
        if (member == null) throw new Error('missing member')
        const rotation = signFakeRotation({
          epoch: member.crypto.epoch(),
          childEpoch: member.crypto.epoch() + 1,
          hubAnchor,
          transcript,
        })
        for (const member of members) member.crypto.setEpoch(member.crypto.epoch() + 1)
        return rotation
      },
      advance: async () => {
        for (const member of members) member.crypto.setEpoch(member.crypto.epoch() + 1)
      },
      removeMember: async (index) => {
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
    const sender = createFakeCrypto({ epoch: 1, localDID: 'did:key:alice' })
    const receiver = createFakeCrypto({ epoch: 1, localDID: 'did:key:bob', pending })
    store.state = receiver.saveState()
    return {
      senderDID: 'did:key:alice',
      sender,
      receiver,
      restore: async () =>
        createFakeCrypto({ epoch: 1, localDID: 'did:key:bob', pending, state: store.state }),
      failPersist: (yes: boolean) => {
        store.fail = yes
      },
      saveHandle: async () => {
        store.state = receiver.saveState()
      },
      liveContextOwned: () => true,
      liveState: () => receiver.saveState(),
      persistCalls: () => persistCalls,
      unnamedSender: () => receiver.forceUnnamedSender(),
      advance: async () => {
        receiver.setEpoch(2)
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
  const commit = encodeMemoryCommit({
    epoch: 0,
    committerDID: 'alice',
    entryIDs: [],
    options: {
      adds: ['newcomer'],
      bindings: { newcomer: binding },
    },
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
  const commit = encodeMemoryCommit({
    epoch: 0,
    committerDID: 'alice',
    entryIDs: [],
    options: {
      adds: ['newcomer'],
      bindings: { newcomer: binding },
      signatureKeys: key == null ? undefined : { newcomer: key },
    },
  })
  expect(await receiver.processCommit({ commit, context: {} })).toMatchObject({
    advanced: false,
    refusal: 'binding',
  })
  expect(await receiver.readEpoch()).toBe(0)
  expect(receiver.leaves()).toEqual(['alice', 'bob'])
})

async function createBoundRecovery(
  kind: 'root' | 'mbr' | 'membership' = 'root',
  hubAnchor?: HubAnchorKeys,
) {
  const newcomer = await deviceIdentity()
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
        member:
          kind === 'membership'
            ? { did: 'bob', key: 'bob-key' }
            : { did: 'manager', key: 'manager-key' },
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
    hubAnchor,
    binding,
    controllerLog,
    signatureKey: 'bob-key',
    recoveryBinding: async () => offered,
    members: ['alice', 'bob'],
  }
  const requester = createMemoryGroupMLS({ ...options, localDID: 'bob' })
  const responder = createMemoryGroupMLS({ ...options, localDID: 'alice' })
  return {
    withoutDelegate: async (request: Uint8Array) => {
      const { delegateKey: _delegateKey, ...payload } = JSON.parse(
        new TextDecoder().decode(request),
      )
      return new TextEncoder().encode(JSON.stringify(payload))
    },
    requesterDID: 'bob',
    denialAliases: { long: newcomerLongForm, short: newcomer.id },
    buildRecoveryCommit: async () => ({
      commit: encodeMemoryCommit({
        epoch: await responder.readEpoch(),
        committerDID: 'bob',
        entryIDs: [],
        options: {
          external: true,
          bindings: { bob: binding },
          signatureKeys: { bob: 'bob-key' },
        },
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
    buildManagementCommit: async (op: 'log' | 'deny' | 'deny-alias' | 'remove') => {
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
      responder.adopt(commit)
      return { commit, entries: [token], context: { resolveLedgerEntries: async () => [token] } }
    },
    buildAdmission: async (authority: 'effective' | 'removed' | 'unavailable' | 'foreign') => ({
      commit: encodeMemoryCommit({
        epoch: await responder.readEpoch(),
        committerDID: 'alice',
        entryIDs: [],
        options: {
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
        },
      }),
      context: {},
    }),
  }
}

async function createRefusedRecovery() {
  const members = ['alice', 'bob']
  const requester = createMemoryGroupMLS({ localDID: 'bob', members })
  const responder = createMemoryGroupMLS({ localDID: 'alice', members })
  const requestID = 'refused-recovery'
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('No pending recovery')
  const verified = await requester.verifyRecoveryRequest(request)
  if (verified == null) throw new Error('No verified request')
  const publication = {
    position: 'refused-position',
    commitDigest: digestAppliedCommit(pending.commit),
  }
  await pending.confirmationKey(publication)
  await responder.processCommit({ commit: pending.commit, context: { senderDID: 'bob' } })
  const { epoch, key } = await responder.confirmationKey(publication)
  const opened = await requester.openRecoveryVerdict({
    sealed: await responder.sealRecoveryVerdict({
      request,
      verdict: {
        ...publication,
        groupID: verified.groupID,
        requestID,
        verdict: 'confirmed',
        epoch,
        tag: confirmationTag(key, requestID),
      },
    }),
    requestID,
  })
  if (opened == null || (await pending.judgeVerdict(opened)) !== 'authoritative')
    throw new Error('No counted confirmation')
  requester.refuseNextRecoveryAdopt()
  return { requester, responder, pending }
}

test('a refused candidate stays refused when a later fault is armed', async () => {
  const { requester, pending } = await createRefusedRecovery()
  await expect(pending.onAccepted()).rejects.toSatisfy(isRecoveryCandidateRefused)
  requester.failNextRecoveryAdopt()
  requester.refuseNextRecoveryAdopt()
  await expect(pending.onAccepted()).rejects.toSatisfy(isRecoveryCandidateRefused)
  await expect(pending.onAccepted()).rejects.toSatisfy(isRecoveryCandidateRefused)
  expect(requester.epoch()).toBe(0)
})

testGroupMLSConformance({
  lowerEpochRecovery: 'installs',
  overCapHandover: true,
  label: 'createMemoryGroupMLS',
  createBoundRecovery,
  createBoundAdmission: createBoundRecovery,
  createRefusedRecovery,
  createGroup: async ({ size, id, hub }) => {
    let hintOffset = 0
    const dids = Array.from({ length: size }, (_, index) => didAt(index))
    const roster = [COMMITTER_DID, ...dids]
    const ledgerTokens = [`ledger-a-${id}`, `ledger-b-${id}`]
    const members = dids.map((did) => ({
      did,
      async hubEpochKey() {
        return await createFakeCrypto({
          epoch: await this.mls.readEpoch(),
          hubAnchor: hub,
        }).hubEpochKey()
      },
      mls: createMemoryGroupMLS({
        hubAnchor: hub,
        groupID: id,
        localDID: did,
        members: roster,
        epoch: 0,
        bodies: ledgerTokens,
      }),
    }))
    let committerEpoch = 0
    let addCount = 0

    const transitionAt = ({
      epoch,
      handover = null,
      delegated = false,
    }: {
      epoch: number
      handover?: Uint8Array | null
      delegated?: boolean
    }): CommitTransition | undefined => {
      if (hub == null) return undefined
      const chainID = deriveChainID(hub.genesisKey)
      const parentKey = hubKeyPairFromSeed(
        fakeEpochSecret({ epoch, label: 'kumiai/hub-epoch-key/v1', length: 32 }),
      )
      const childKey = hubKeyPairFromSeed(
        fakeEpochSecret({ epoch: epoch + 1, label: 'kumiai/hub-epoch-key/v1', length: 32 }),
      )
      const delegate = hubKeyPairFromSeed(new Uint8Array(32).fill(24))
      try {
        const parent = deriveNodeID({ chainID, publicKey: parentKey.publicKey })
        return {
          topicID: 'A'.repeat(43),
          rotation: encodeSignedHubStatement(
            signHubStatement({
              secretKey: delegated ? delegate.secretKey : parentKey.secretKey,
              statement: {
                kind: 'rotation',
                chainID,
                parent,
                epoch: epoch + 1,
                childKey: childKey.publicKey,
                committerDID: COMMITTER_DID,
                commitTopic: 'A'.repeat(43),
                expectedHead: null,
                publishID: 'memory-conformance',
                handover:
                  handover == null
                    ? null
                    : digestSignedHubStatement(decodeSignedHubStatement(handover)),
              },
            }),
          ),
          handover,
          delegation: delegated
            ? encodeSignedHubStatement(
                signHubStatement({
                  secretKey: parentKey.secretKey,
                  statement: {
                    kind: 'delegation',
                    chainID,
                    parent,
                    delegateKey: delegate.publicKey,
                    requesterDID: COMMITTER_DID,
                    notAfter: Math.floor(Date.now() / 1000) + 60,
                    nonce: new Uint8Array(32).fill(25),
                  },
                }),
              )
            : null,
        }
      } finally {
        parentKey.secretKey.fill(0)
        childKey.secretKey.fill(0)
        delegate.secretKey.fill(0)
      }
    }

    const seed = encodeMemoryCommit({
      epoch: committerEpoch,
      committerDID: COMMITTER_DID,
      entryIDs: ledgerTokens.map(memoryEntryID),
      options: {},
    })
    committerEpoch += 1
    for (const member of members) {
      await member.mls.processCommit({
        commit: seed,
        transition: transitionAt({ epoch: 0 }),
        context: {
          senderDID: COMMITTER_DID,
          resolveLedgerEntries: async () => ledgerTokens,
        },
      })
    }

    const buildHubHandover: ConformanceMLSGroup['buildHubHandover'] = async (handover) => {
      const commit = encodeMemoryCommit({
        epoch: committerEpoch,
        committerDID: COMMITTER_DID,
        options: { hubHandover: toB64U(encodeSignedHubStatement(handover)) },
      })
      committerEpoch += 1
      return {
        commit,
        context: { senderDID: COMMITTER_DID },
        transition: transitionAt({
          epoch: committerEpoch - 1,
          handover: encodeSignedHubStatement(handover),
        }),
      }
    }

    return {
      groupID: id,
      withoutDelegate: async (request) => {
        const { delegateKey: _delegateKey, ...payload } = JSON.parse(
          new TextDecoder().decode(request),
        )
        return new TextEncoder().encode(JSON.stringify(payload))
      },
      sealVerdictPayload: async ({ member: index, request, verdict }) => {
        const member = members[index]
        if (member == null) throw new Error('missing member')
        return sealMemoryRecoveryVerdict({ request, signer: member.did, verdict })
      },
      members: members.map((member) => ({
        did: member.did,
        hubEpochKey: () => member.hubEpochKey(),
        mls: { ...member.mls, epoch: () => member.mls.epoch() + hintOffset },
      })),
      setEpochHintOffset: (offset) => {
        hintOffset = offset
      },
      committerDID: COMMITTER_DID,
      buildHubHandover,
      buildOverCapHandover: buildHubHandover,
      buildCommit: async (options) => {
        const removes = options?.removes == null ? undefined : [didAt(options.removes)]
        const adds =
          options?.adds === true ? [`did:key:conformance-newcomer-${id}-${addCount++}`] : undefined
        const commit = encodeMemoryCommit({
          epoch: committerEpoch,
          committerDID: COMMITTER_DID,
          entryIDs: [],
          options: {
            ...(removes != null && { removes }),
            ...(adds != null && { adds }),
          },
        })
        committerEpoch += 1
        return {
          transition: transitionAt({ epoch: committerEpoch - 1, delegated: options?.delegated }),
          hubWitness: hub == null ? null : { needsController: true },
          commit,
          context: { senderDID: COMMITTER_DID },
        }
      },
      buildExternalCommit: async ({ rejoining, forgeAs }) => ({
        genuine: encodeMemoryCommit({
          epoch: committerEpoch,
          committerDID: didAt(rejoining),
          entryIDs: [],
          options: { external: true },
        }),
        forged: encodeMemoryCommit({
          epoch: committerEpoch,
          committerDID: forgeAs,
          entryIDs: [],
          options: {
            external: true,
            signerDID: didAt(rejoining),
          },
        }),
      }),
    }
  },
})

testAppOutboxConformance({ label: 'createMemoryAppOutbox', createOutbox: createMemoryAppOutbox })
const _outboxIsAPort = (outbox: AppOutbox): ConformanceAppOutbox => outbox

testAnchorStoreConformance({
  label: 'rpc memory anchor store',
  createStore: createMemoryAnchorStore,
})

testCommitJournalConformance({
  label: 'createMemoryCommitJournal',
  createJournal: createMemoryCommitJournal,
})

testRegistrationStoreConformance({
  label: 'memory peer registration store',
  createFixture: async () => {
    const fixture = createMemoryPeerStoresFixture()
    return {
      store: fixture.stores.registrationStore,
      reopen: async () => (await fixture.reopen()).registrationStore,
      rejectNext: fixture.rejectRegistration,
    }
  },
})

testAppCursorStoreConformance({
  label: 'memory peer app cursor store',
  createFixture: async () => {
    const fixture = createMemoryPeerStoresFixture()
    return {
      store: fixture.stores.appCursorStore,
      reopen: async () => (await fixture.reopen()).appCursorStore,
      rejectNext: fixture.rejectCursor,
    }
  },
})

testAppCursorStoreConformance({
  label: 'peer fixture app cursor store',
  createFixture: async () => {
    const store = createMemoryAppCursorStore()
    return { store, reopen: store.reopen, rejectNext: store.rejectNext }
  },
})

testAnchorStoreConformance({
  label: 'memory peer anchor store',
  createStore: () => {
    const fixture = createMemoryPeerStoresFixture()
    return {
      ...fixture.stores.anchorStore,
      reopen: async () => (await fixture.reopen()).anchorStore,
    }
  },
})

test('the memory double refuses a removed DID under a controller grant', async () => {
  const binding: MemoryRecoveryBinding = {
    id: 'controller',
    prefix: ['inception'],
    capability: 'root-grant',
  }
  const mls = createMemoryGroupMLS({
    binding,
    localDID: 'bob',
    members: ['alice', 'bob'],
    signatureKey: 'bob-key',
    controllerLog: {
      chain: ['inception'],
      grants: [{ capability: 'root-grant', did: 'bob', key: 'bob-key' }],
      events: [
        { id: 'add', op: 'add', target: 'add', member: { did: 'bob', key: 'bob-key' } },
        { id: 'remove', op: 'remove', target: 'add' },
      ],
    },
  })
  expect(await mls.prepareRecovery()).toBe('renewal-required')
})

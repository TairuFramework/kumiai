import type * as TokenModule from '@kokuin/token'
import { randomIdentity } from '@kokuin/token'
import * as Mls from '@kumiai/mls'
import {
  CommitValidationUnavailableError,
  type ControllerBinding,
  commitInvite,
  commitKeyRotation,
  commitLedgerEntries,
  createInvite,
  createKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  encodeControlEnvelope,
  exportGroupInfo,
  type GroupHandle,
  type GroupOptions,
  GroupRestoreError as InvalidCandidateError,
  joinGroupExternal,
  ledgerEntryDigest,
  nobleCryptoProvider,
  processWelcome,
  readCommitEntryIDs,
  removeMember,
  restoreGroup,
  signLedgerEntry,
} from '@kumiai/mls'
import type { GroupForkEvidence } from '@kumiai/rpc'
import * as Rpc from '@kumiai/rpc'
import {
  type AdoptionExpected,
  type AdoptionWrite,
  type AnchorStore,
  type AppCursorStore,
  type AppOutbox,
  asLogPosition,
  type BuiltCommit,
  bindDurableClock,
  type ControlHold,
  type ControlLogFrame,
  type ControlValidationPort,
  commitTopic,
  controlBatch,
  decodeCommitFrame,
  decodeHandshakeFrame,
  digestAppliedCommit,
  durableClockOf,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  type GroupPeerParams,
  HANDSHAKE_KIND,
  type LogPosition,
  type Operation,
  PeerRemovedError,
} from '@kumiai/rpc'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { sha256 } from '@noble/hashes/sha2.js'
import { defer } from '@sozai/async'
import { toB64U } from '@sozai/codec'
import {
  bytesToBase64,
  createCommit,
  createGroupInfoWithExternalPubAndRatchetTree,
  createProposal,
  decode,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  protocolVersions,
  joinGroupExternal as rawJoinGroupExternal,
  senderTypes,
  ValidationError,
  wireformats,
} from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { decodeControlJournal, encodeControlJournal } from '../src/control-journal.js'
import { createControlValidationPort } from '../src/control-validation.js'
import * as entryCrypto from '../src/crypto.js'
import { createGroupCrypto, deriveEntryKey, sealEntries } from '../src/crypto.js'
import { entryCapability } from '../src/entry-capability.js'
import { createMemoryGroupPersistence } from '../src/memory-group-persistence.js'
import { createMemoryTransaction } from '../src/memory-transaction.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { createOwnerQueues } from '../src/owner-queue.js'
import { encodeStoredValue } from '../src/persistence-codec.js'
import { createDeterministicAtRestCodec } from './fixtures/at-rest.js'
import { sealDeliveredEntries } from './fixtures/delivered-entries.js'
import { openedDeliveryContext } from './fixtures/ownership-context.js'
import {
  buildRealCommit,
  createRealGroup,
  createTestCompletion,
  testGroupMLSDependencies,
  testHandleAccess,
} from './fixtures/real-group.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { requireValue } from './fixtures/require-value.js'
import {
  buildSealedMemoryOperation,
  restoreMemoryControlSource,
  sealedMemoryValidation,
} from './fixtures/sealed-memory-mls.js'
import { createControlCrashHarness } from './fixtures/storage-persistence.js'
import { installSeed, makeStorageSeed } from './fixtures/storage-seed.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'

for (const mode of ['real-mls', 'double'] as const) {
  test(`ready control refuses an injected source version conflict (${mode})`, async () => {
    const h = await createControlCrashHarness(mode, undefined, undefined, true, true)
    try {
      const binding = requireValue(controlBatch(h.mls))
      const capability = requireValue(entryCapability(h.groups))
      const run = capability.run.bind(capability)
      const before = await h.groups.loadState(h.key)
      const control = await h.control.load()
      vi.spyOn(capability, 'run').mockImplementationOnce((request, prepare, work, effects) =>
        run(
          request,
          prepare,
          async (stores, prepared) => {
            const state = await stores.incarnation(h.key.incarnation).state.load()
            if (state === null) throw new Error('Missing source')
            await stores
              .incarnation(h.key.incarnation)
              .state.save({ ...state, version: state.version + 1 })
            return work(stores, prepared)
          },
          effects,
        ),
      )
      await expect(
        binding.run({
          source: 'conflict',
          prepare: async (scope) => {
            scope.stageControl(
              { cursor: { epoch: await scope.readEpoch(), position: asLogPosition('0001') } },
              'conflict',
            )
          },
        }),
      ).rejects.toMatchObject({ name: 'ControlAdoptionMovedError' })
      expect(await h.groups.loadState(h.key)).toEqual(before)
      expect(await h.control.load()).toEqual(control)
    } finally {
      await h.fixture.close()
    }
  })
  test(`ready control revalidates source and preserves authentication (${mode})`, async () => {
    const h = await createControlCrashHarness(mode, undefined, undefined, true, true)
    try {
      const built = await h.build()
      await h.saveBuilt(built.intent, built.slot, built.expected, 'bound-validation')
      const binding = controlBatch(h.mls)
      expect(binding).toBeDefined()
      const result = await requireValue(binding).run({
        source: 'bound-validation',
        prepare: async (scope) => {
          const validation = await scope.validation.restoreValidation(built.slot)
          expect(validation).not.toBeNull()
          expect(await requireValue(validation).verifyOwn(built.slot)).toBe(true)
          const frame = decodeCommitFrame(decodeHandshakeFrame(built.slot.payload).payload)
          const commit = frame.commit.slice()
          commit[commit.length - 1] = requireValue(commit[commit.length - 1]) ^ 1
          const payload = encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({ commit, sealedEntries: frame.sealedEntries }),
          })
          const damaged = {
            ...built.slot,
            payload,
            payloadDigest: toB64U(sha256(payload)),
            digest: digestAppliedCommit(commit),
          }
          const invalid = await scope.validation.restoreValidation(damaged)
          expect(await invalid?.verifyOwn(damaged)).toBe(false)
          return await requireValue(validation).validateFrame(
            {
              position: asLogPosition('00001'),
              payload: built.slot.payload,
              senderDID: randomIdentity().id,
            },
            built.slot,
          )
        },
      })
      expect(result.value).toMatchObject({ kind: 'valid', own: true })
    } finally {
      await h.fixture.close()
    }
  })
}

import { createTransactionalStore } from './fixtures/transactional-access.js'

const verifierFault = vi.hoisted((): { token: string; error: Error } => ({
  token: '',
  error: Object.assign(new Error('transient credential verifier'), { transient: true as const }),
}))
vi.mock('@kokuin/token', async (importOriginal) => {
  const actual = await importOriginal<typeof TokenModule>()
  return {
    ...actual,
    verifyToken: (...args: Parameters<typeof actual.verifyToken>) => {
      if (args[0].token === verifierFault.token) throw verifierFault.error
      return actual.verifyToken(...args)
    },
  }
})

async function fixture(
  options: GroupOptions = {},
  beforeJoin = 0,
  afterJoin = 0,
  blankLeaf = false,
  ownLedger = false,
) {
  const group = await createRealGroup(beforeJoin > 0 ? 0 : blankLeaf ? 2 : 1, 'validation')
  if (beforeJoin > 0) {
    for (let index = 0; index < beforeJoin; index++)
      group.committer.handle = (await commitKeyRotation(group.committer.handle)).newGroup
    const identity = randomIdentity()
    const { invite } = await createInvite({
      group: group.committer.handle,
      identity: group.committer.identity,
      recipientDID: identity.id,
      permission: 'member',
    })
    for (const token of invite.ledgerEntries) group.bodies.set(ledgerEntryDigest(token), token)
    const bundle = await createKeyPackageBundle({ identity })
    const added = await commitInvite({
      group: group.committer.handle,
      keyPackage: bundle.publicPackage,
      invite,
    })
    group.committer.handle = added.newGroup
    const slot = createLedgerEntrySlot()
    slot.install(group.resolveLedgerEntries)
    const joined = await processWelcome({
      identity,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveLedgerEntries: slot.resolve },
    })
    group.members.push({ identity, handle: joined.group, slot })
  }
  const member = ownLedger ? group.committer : group.members[0]
  if (member === undefined) throw new Error('missing member')
  if (blankLeaf) {
    const removed = group.members[1]
    if (removed === undefined) throw new Error('missing removed member')
    const removal = await removeMember({
      group: group.committer.handle,
      leafIndex: removed.handle.state.privatePath.leafIndex,
    })
    group.committer.handle = removal.newGroup
    await member.handle.processMessage({ message: removal.commitMessage })
    group.members.splice(1, 1)
  }
  for (let index = 0; index < afterJoin; index++) {
    const rotation = await commitKeyRotation(group.committer.handle)
    group.committer.handle = rotation.newGroup
    await member.handle.processMessage({ message: rotation.commitMessage })
  }
  const state = encodeClientState(member.handle.state)
  const source: AdoptionExpected & { identity: NonNullable<AdoptionExpected['identity']> } = {
    key: { groupID: member.handle.groupID, incarnation: 1 },
    stateVersion: 1,
    identity: {
      groupID: member.handle.groupID,
      incarnation: 1,
      epoch: Number(member.handle.epoch),
      authenticator: member.handle.state.keySchedule.epochAuthenticator.slice(),
    },
  }
  const bodies = ownLedger
    ? [
        await signLedgerEntry({
          identity: member.identity,
          entry: {
            type: 'note',
            groupID: member.handle.groupID,
            subject: member.identity.id,
            value: 'own body',
          },
        }),
      ]
    : []
  const rotation = ownLedger
    ? await commitLedgerEntries({ group: member.handle, tokens: bodies })
    : await commitKeyRotation(member.handle)
  const entryKey = ownLedger ? await deriveEntryKey({ handle: member.handle }) : null
  const payload = encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: encodeCommitFrame({
      commit: rotation.commitMessage,
      sealedEntries:
        entryKey === null
          ? new Uint8Array()
          : sealEntries({ key: entryKey, entries: encodeLedgerEntries(bodies) }),
    }),
  })
  entryKey?.fill(0)
  const built: BuiltCommit = {
    opID: 'own',
    kind: 'rotation',
    revokes: false,
    enqueuedAt: 0,
    deadline: 30000,
    epoch: Number(member.handle.epoch),
    incarnation: 1,
    authenticatorBefore: source.identity.authenticator.slice(),
    head: asLogPosition('000100'),
    expectedHead: asLogPosition('000100'),
    publishID: 'own',
    payload,
    payloadDigest: toB64U(sha256(payload)),
    digest: digestAppliedCommit(rotation.commitMessage),
    bodies,
    welcome: null,
    journal: encodeControlJournal({
      version: 1,
      source,
      checkpoint: asLogPosition('000100'),
      sourceState: state,
      sourceCredential: member.handle.credential,
      sourceLedger: member.handle.ledgerTokens,
      candidate: encodeClientState(rotation.newGroup.state),
    }),
  }
  const port = createControlValidationPort({
    identity: member.identity,
    options,
    restoreCandidate: async (candidate: Uint8Array) => {
      const decoded = decodeClientState(candidate)
      if (decoded == null) throw new InvalidCandidateError('missing candidate')
      return restoreGroup({
        state: decoded,
        credential: member.handle.credential,
        ledgerEntries: member.handle.ledgerTokens,
        options,
      })
    },
  })
  const frame = (commit: Uint8Array) => ({
    position: asLogPosition('000101'),
    senderDID: group.committer.identity.id,
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
    }),
  })
  return { group, member, built, source, state, port, frame }
}

async function commitAuthenticationFixture(mode: 'double' | 'real-mls') {
  const group = await createRealGroup(1, 'commit-authentication')
  const left = (await commitKeyRotation(group.committer.handle)).newGroup
  const right = (await commitKeyRotation(group.committer.handle)).newGroup
  expect(left.epoch).toBe(right.epoch)
  expect(left.state.keySchedule.epochAuthenticator).not.toEqual(
    right.state.keySchedule.epochAuthenticator,
  )
  const wrap = async (handle: GroupHandle) => {
    const wrapped = await registryHandle({ mode, handle, options: {} })
    return mode === 'real-mls'
      ? wrapped
      : restoreMemoryControlSource({
          state: wrapped.state,
          credential: wrapped.credential,
          ledgerEntries: wrapped.ledgerTokens,
        })
  }
  const source = await wrap(left)
  const sibling = await wrap(right)
  const author = async (handle: GroupHandle) => {
    if (mode === 'double') {
      const built = await buildSealedMemoryOperation(
        {
          id: 'rotation',
          kind: 'rotation',
          revokes: false,
          body: encodeStoredValue({}),
          seq: 1,
          enqueuedAt: 0,
          deadline: 30000,
          stage: 'intent',
        },
        handle,
      )
      return { commit: built.commit, candidate: built.journal }
    }
    const built = await createCommit({
      context: handle.context,
      state: handle.state,
      wireAsPublicMessage: true,
      authenticatedData: encodeControlEnvelope({ v: 1 }),
    })
    return {
      commit: encode(mlsMessageEncoder, built.commit),
      candidate: encodeClientState(built.newState),
    }
  }
  const own = await author(source)
  const journal = {
    version: 1 as const,
    source: {
      key: { groupID: source.groupID, incarnation: 1 },
      stateVersion: 1,
      identity: {
        groupID: source.groupID,
        incarnation: 1,
        epoch: Number(source.epoch),
        authenticator: source.state.keySchedule.epochAuthenticator.slice(),
      },
    },
    checkpoint: asLogPosition('000100'),
    sourceState: encodeClientState(source.state),
    sourceCredential: source.credential,
    sourceLedger: source.ledgerTokens,
    candidate: own.candidate,
  }
  const payload = encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: encodeCommitFrame({ commit: own.commit, sealedEntries: new Uint8Array() }),
  })
  const built: BuiltCommit = {
    opID: 'own',
    kind: 'rotation',
    revokes: false,
    enqueuedAt: 0,
    deadline: 30000,
    epoch: Number(source.epoch),
    incarnation: 1,
    authenticatorBefore: journal.source.identity.authenticator.slice(),
    head: journal.checkpoint,
    expectedHead: journal.checkpoint,
    publishID: 'own',
    payload,
    payloadDigest: toB64U(sha256(payload)),
    digest: digestAppliedCommit(own.commit),
    bodies: [],
    welcome: null,
    journal: encodeControlJournal(journal),
  }
  const port =
    mode === 'double'
      ? sealedMemoryValidation()
      : createControlValidationPort({
          identity: group.committer.identity,
          options: {},
          restoreCandidate: async (bytes) => {
            const state = decodeClientState(bytes)
            if (state === undefined) throw new InvalidCandidateError('Missing candidate')
            return restoreGroup({
              state,
              credential: source.credential,
              ledgerEntries: source.ledgerTokens,
            })
          },
        })
  return { source, sibling, author, own, journal, built, port }
}

for (const mode of ['double', 'real-mls'] as const) {
  // Missing tags are parity-only: the inner memory validator also rejects them.
  test.each([
    { kind: 'matching', coverage: 'matching' },
    { kind: 'untagged', coverage: mode === 'double' ? 'untagged (parity-only)' : 'untagged' },
    { kind: 'sibling', coverage: 'sibling' },
  ] as const)(
    `saved control validation authenticates the source epoch: $coverage / ${mode}`,
    async ({ kind }) => {
      const f = await commitAuthenticationFixture(mode)
      const authored = kind === 'sibling' ? await f.author(f.sibling) : f.own
      let commit = authored.commit
      if (kind === 'untagged') {
        if (mode === 'double') {
          const { tag: _tag, ...body } = JSON.parse(new TextDecoder().decode(commit))
          commit = new TextEncoder().encode(JSON.stringify(body))
        } else {
          const message = decode(mlsMessageDecoder, commit)
          if (message?.wireformat !== wireformats.mls_public_message)
            throw new Error('Expected public commit')
          message.publicMessage.auth.signature = new Uint8Array()
          commit = encode(mlsMessageEncoder, message)
        }
      }
      const payload = encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
      })
      let sourceState = f.journal.sourceState
      if (mode === 'double' && kind === 'sibling') {
        const state = decodeClientState(encodeClientState(f.sibling.state))
        if (state === undefined) throw new Error('Missing sibling state')
        // The snapshot accepts this commit. Only the saved-identity guard can refuse it.
        state.keySchedule.epochAuthenticator = f.journal.source.identity.authenticator.slice()
        sourceState = encodeClientState(state)
      }
      const built = {
        ...f.built,
        payload,
        payloadDigest: toB64U(sha256(payload)),
        digest: digestAppliedCommit(commit),
        journal: encodeControlJournal({ ...f.journal, sourceState, candidate: authored.candidate }),
      }
      const validation = await f.port.restoreValidation(built)
      if (validation === null) throw new Error('Missing validation')
      const result = await validation.validateFrame(
        {
          position: asLogPosition('000101'),
          senderDID: f.source.credential.id,
          payload,
        },
        built,
      )
      if (kind === 'matching') expect(result).toMatchObject({ kind: 'valid', own: true })
      else if (mode === 'double') expect(result).toEqual({ kind: 'invalid', reason: 'policy' })
      else expect(result).toEqual({ kind: 'invalid', reason: 'authentication' })
      expect(await validation.verifyOwn(built)).toBe(kind === 'matching')
    },
  )
}

test.each(['validateFrame', 'verifyOwn'] as const)(
  'sealed-memory %s authenticates against the saved identity before processing',
  async (method) => {
    const f = await commitAuthenticationFixture('double')
    const authenticator = f.sibling.state.keySchedule.epochAuthenticator.slice()
    const sourceState = decodeClientState(f.journal.sourceState)
    if (sourceState === undefined) throw new Error('Missing source state')
    // The journal identity must take precedence over the embedded memory snapshot.
    sourceState.keySchedule.epochAuthenticator = authenticator
    const built = {
      ...f.built,
      authenticatorBefore: authenticator,
      journal: encodeControlJournal({
        ...f.journal,
        sourceState: encodeClientState(sourceState),
        source: {
          ...f.journal.source,
          identity: { ...f.journal.source.identity, authenticator },
        },
      }),
    }
    const validation = await f.port.restoreValidation(built)
    if (validation === null) throw new Error('Missing validation')
    if (method === 'verifyOwn') expect(await validation.verifyOwn(built)).toBe(false)
    else
      expect(
        await validation.validateFrame(
          {
            position: asLogPosition('000101'),
            senderDID: f.source.credential.id,
            payload: built.payload,
          },
          built,
        ),
      ).toEqual({ kind: 'invalid', reason: 'policy' })
  },
)

test('wrong-epoch recovery bytes are rejected before copying state', async () => {
  const f = await fixture()
  const live = createGroupMLS({
    ...testGroupMLSDependencies(
      testHandleAccess({ handle: () => f.member.handle, adopt: () => {} }),
    ),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  const commit = (await commitKeyRotation(f.member.handle)).commitMessage
  await f.member.handle.processMessage({
    message: (await commitKeyRotation(f.group.committer.handle)).commitMessage,
  })
  const state = vi.spyOn(f.member.handle, 'state', 'get')
  expect(await live.validateRecoveryCommit(commit)).toEqual({
    epoch: Number(f.member.handle.epoch),
  })
  expect(state).not.toHaveBeenCalled()
})

test.each(['accept', 'reject', 'throw'] as const)(
  'request dry-run policy %s leaves state and receive keys unchanged',
  async (decision) => {
    const f = await fixture()
    const state = decodeClientState(f.state)
    if (state === undefined) throw new Error('Missing state')
    f.member.handle = await restoreGroup({
      state,
      credential: f.member.handle.credential,
      ledgerEntries: f.member.handle.ledgerTokens,
      options: {
        commitPolicy: () => {
          if (decision === 'throw') throw new Error('local fault')
          return decision
        },
      },
    })
    const commit = (
      await joinGroupExternal({
        identity: f.group.committer.identity,
        groupInfo: (await exportGroupInfo({ group: f.group.committer.handle })).groupInfo,
        credential: f.group.committer.handle.credential,
        resync: true,
      })
    ).commitMessage
    const live = createGroupMLS({
      ...testGroupMLSDependencies(
        testHandleAccess({
          handle: () => f.member.handle,
          adopt: (next) => {
            f.member.handle = next
          },
        }),
      ),
      identity: f.member.identity,
      entrySlot: f.member.slot,
    })
    const before = encodeClientState(f.member.handle.state)
    const result = await live.validateRecoveryCommit(commit)
    expect(result).toEqual(
      decision === 'reject'
        ? {
            epoch: Number(f.member.handle.epoch),
            refusal: 'policy',
            refusalAuthority: 'authenticated-commit',
          }
        : {
            epoch: Number(f.member.handle.epoch),
            ...(decision === 'accept' ? { valid: true } : {}),
          },
    )
    expect(encodeClientState(f.member.handle.state)).toEqual(before)
    const applied = await live.processCommit({ commit, context: {} })
    expect(applied.applied).toBe(decision === 'accept')
    if (decision === 'accept') expect(applied.advanced).toBe(true)
  },
)

test('request dry-run carries refusal authority and ordinary intake remains advisory', async () => {
  const f = await fixture({ commitPolicy: () => 'reject' })
  const state = decodeClientState(f.state)
  if (state === undefined) throw new Error('Missing state')
  f.member.handle = await restoreGroup({
    state,
    credential: f.member.handle.credential,
    ledgerEntries: f.member.handle.ledgerTokens,
    options: { commitPolicy: () => 'reject' },
  })
  const commit = (
    await joinGroupExternal({
      identity: f.group.committer.identity,
      groupInfo: (await exportGroupInfo({ group: f.group.committer.handle })).groupInfo,
      credential: f.group.committer.handle.credential,
      resync: true,
    })
  ).commitMessage
  const live = createGroupMLS({
    ...testGroupMLSDependencies(
      testHandleAccess({
        handle: () => f.member.handle,
        adopt: (next) => {
          f.member.handle = next
        },
      }),
    ),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  expect(await live.validateRecoveryCommit(commit)).toMatchObject({
    refusal: 'policy',
    refusalAuthority: 'authenticated-commit',
  })
  const intake = await live.processCommit({ commit, context: {} })
  expect(intake).toMatchObject({ applied: false, refusal: 'policy' })
  expect(intake).not.toHaveProperty('refusalAuthority')
  const decoded = decode(mlsMessageDecoder, commit)
  if (decoded?.wireformat !== wireformats.mls_public_message) throw new Error('Expected public')
  decoded.publicMessage.auth.signature[0] = (decoded.publicMessage.auth.signature[0] ?? 0) ^ 1
  const invalid = await live.processCommit({
    commit: encode(mlsMessageEncoder, decoded),
    context: {},
  })
  expect(invalid).toMatchObject({ applied: false })
  expect(invalid).not.toHaveProperty('refusalAuthority')
  expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
})

test.each(['host-policy', 'local-fault'] as const)(
  'a %s throw cannot give an authenticated external commit refusal authority',
  async (kind) => {
    const f = await fixture()
    const fault = new Error('policy store offline')
    const policy = vi.fn(() => {
      throw fault
    })
    const state = decodeClientState(f.state)
    if (state === undefined) throw new Error('Missing state')
    f.member.handle = await restoreGroup({
      state,
      credential: f.member.handle.credential,
      ledgerEntries: f.member.handle.ledgerTokens,
      options: { commitPolicy: policy },
    })
    const commit = (
      await joinGroupExternal({
        identity: f.group.committer.identity,
        groupInfo: (await exportGroupInfo({ group: f.group.committer.handle })).groupInfo,
        credential: f.group.committer.handle.credential,
        resync: true,
      })
    ).commitMessage
    const live = createGroupMLS({
      ...testGroupMLSDependencies(
        testHandleAccess({
          handle: () => f.member.handle,
          adopt: (next) => {
            f.member.handle = next
          },
        }),
      ),
      identity: f.member.identity,
      entrySlot: f.member.slot,
    })
    expect(await live.readCommitHeader(commit)).toMatchObject({ external: true })
    if (kind === 'local-fault')
      vi.spyOn(f.member.handle, 'processMessage').mockRejectedValueOnce(fault)
    const result = await live.processCommit({ commit, context: {} })
    expect(policy).toHaveBeenCalledTimes(kind === 'host-policy' ? 1 : 0)
    expect(result).toMatchObject({ applied: false })
    expect(result).not.toHaveProperty('refusalAuthority')
    expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
  },
)

async function validateInOrder(
  f: Awaited<ReturnType<typeof fixture>>,
  competitor?: Uint8Array,
  validation: ControlValidationPort = f.port,
  competitorPayload?: Uint8Array,
  store = createTransactionalStore(f.member.handle),
) {
  const intent: Operation & { stage: 'intent' } = {
    id: 'own',
    kind: 'rotation',
    revokes: false,
    body: new Uint8Array(),
    seq: 1,
    enqueuedAt: 0,
    deadline: 30000,
    stage: 'intent',
  }
  await store.control.apply(
    { putOperations: [intent], cursor: { position: f.built.head, epoch: f.built.epoch } },
    'intent',
  )
  expect(await store.saveBuilt(intent, { ...f.built, opID: intent.id }, f.source, 'built')).toBe(
    'saved',
  )
  const persisted = vi.fn(async (handle: GroupHandle, write?: AdoptionWrite) =>
    store.save(
      store.snapshot().revision,
      encodeClientState(handle.state),
      handle.ledgerTokens,
      undefined,
      write,
    ),
  )
  const access = testHandleAccess({
    handle: () => f.member.handle,
    adopt: (next) => {
      f.member.handle = next
    },
    stateVersion: () => store.snapshot().revision,
    persist: persisted,
  })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, store.control),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  const rows = [
    ...(competitor === undefined
      ? []
      : [
          {
            ...f.frame(competitor),
            ...(competitorPayload === undefined ? {} : { payload: competitorPayload }),
            position: asLogPosition('000101'),
          },
        ]),
    {
      payload: f.built.payload,
      position: asLogPosition(competitor === undefined ? '000101' : '000102'),
      senderDID: 'replayer',
    },
  ]
  const fetch = vi.fn(async (after: LogPosition | null) => ({
    messages: rows
      .filter((row) => after === null || row.position > after)
      .map((row) => ({
        sequenceID: row.position,
        payload: row.payload,
        senderDID: row.senderDID,
        topicID: 'commit',
        receivedAt: 1,
      })),
    head: rows.at(-1)?.position ?? null,
    oldest: rows[0]?.position ?? null,
    gap: false,
  }))
  const hold = vi.fn(async (_value: ControlHold) => {})
  const followWinner = vi.fn(async (frame: ControlLogFrame) => {
    if (competitor === undefined) throw new Error('missing competitor')
    const result = await mls.processCommit({
      commit: competitor,
      context: {
        sealedEntries: await sealDeliveredEntries(f.member.handle, [...f.group.bodies.values()]),
        adoption: (staged) => ({
          mutationID: 'winner',
          changes: {
            commitOnce: null,
            putApplied: [
              {
                epoch: f.built.epoch,
                digest: digestAppliedCommit(competitor),
                payloadDigest: toB64U(sha256(frame.payload)),
                sequenceID: frame.position,
                opID: null,
                removed: staged.removed,
              },
            ],
            cursor: {
              position: frame.position,
              epoch: staged.epochAfter,
              ...(staged.removed ? { stranded: true as const } : {}),
            },
          },
        }),
      },
    })
    return result.applied
      ? { kind: 'applied' as const, position: frame.position }
      : { kind: 'refused' as const }
  })
  const safety = safetyCallbacks()
  // Validate delivered copies in order. Settlement is exercised by the peer walker tests.
  const session = await validation.restoreValidation(f.built)
  let result:
    | { kind: 'unknown' }
    | { kind: 'superseded'; winner: LogPosition }
    | { kind: 'first-valid'; proof: { position: LogPosition; payloadDigest: string } } = {
    kind: 'unknown',
  }
  if (session !== null)
    for (const frame of rows) {
      const checked = await session.validateFrame(frame, f.built)
      if (checked.kind === 'unavailable') {
        break
      }
      if (checked.kind !== 'valid') continue
      if (checked.own) {
        result = {
          kind: 'first-valid',
          proof: { position: frame.position, payloadDigest: f.built.payloadDigest },
        }
        break
      }
      const applied = await followWinner(frame)
      if (applied.kind === 'applied') result = { kind: 'superseded', winner: frame.position }
      break
    }
  return { result, store, fetch, hold, haltFork: safety.haltFork, followWinner, persisted }
}

test.each(['private', 'public', 'external'] as const)(
  'earlier valid competitor supersedes an alternate-ID exact own replay: %s',
  async (kind) => {
    const f = await fixture()
    const competitor =
      kind === 'external'
        ? (
            await joinGroupExternal({
              identity: f.group.committer.identity,
              groupInfo: (await exportGroupInfo({ group: f.group.committer.handle })).groupInfo,
              credential: f.group.committer.handle.credential,
              resync: true,
            })
          ).commitMessage
        : kind === 'private'
          ? (await commitKeyRotation(f.group.committer.handle)).commitMessage
          : encode(
              mlsMessageEncoder,
              (
                await createCommit({
                  context: f.group.committer.handle.context,
                  state: f.group.committer.handle.state,
                  wireAsPublicMessage: true,
                  authenticatedData: encodeControlEnvelope({ v: 1 }),
                })
              ).commit,
            )
    const result = await validateInOrder(f, competitor)
    expect(result.result).toEqual({ kind: 'superseded', winner: asLogPosition('000101') })
    const evidence = await result.store.readEvidence()
    expect(evidence.cursor?.position).toBe(asLogPosition('000101'))
    expect(evidence.applied[0]?.payloadDigest).toBe(toB64U(sha256(f.frame(competitor).payload)))
    expect(f.member.handle.state.keySchedule.epochAuthenticator).toEqual(
      evidence.source.identity?.authenticator,
    )
    expect(evidence.source.identity?.authenticator).not.toEqual(f.source.identity?.authenticator)
    expect((await result.store.control.load()).welcomes).toEqual([])
    expect(result.persisted).toHaveBeenCalledOnce()
  },
)

test('first-valid self-removal wins without epoch advance', async () => {
  const f = await fixture()
  const removal = await removeMember({
    group: f.group.committer.handle,
    leafIndex: f.member.handle.state.privatePath.leafIndex,
  })
  const result = await validateInOrder(f, removal.commitMessage)
  expect(result.result).toEqual({ kind: 'superseded', winner: asLogPosition('000101') })
  const evidence = await result.store.readEvidence()
  expect(evidence.terminal).toBe(true)
  expect(evidence.source.identity?.epoch).toBe(f.built.epoch)
  expect(evidence.applied[0]?.removed).toBe(true)
  expect(evidence.cursor?.position).toBe(asLogPosition('000101'))
  expect((await result.store.control.load()).welcomes).toEqual([])
})

test('retained own construction verifies without processing own receive keys', async () => {
  const f = await fixture()
  const validation = await f.port.restoreValidation(f.built)
  expect(validation).not.toBeNull()
  expect(await validation?.verifyOwn(f.built)).toBe(true)
  expect(
    await validation?.validateFrame(
      { position: asLogPosition('000101'), payload: f.built.payload, senderDID: 'replayer' },
      f.built,
    ),
  ).toMatchObject({ kind: 'valid', own: true })
  expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
})

test('public member authentication precedes missing referenced proposal resolution', async () => {
  const f = await fixture()
  const committer = f.group.committer.handle
  const pending = {
    [bytesToBase64(new Uint8Array(32).fill(8))]: {
      proposal: {
        proposalType: defaultProposalTypes.remove,
        remove: { removed: f.member.handle.state.privatePath.leafIndex },
      },
      senderLeafIndex: committer.state.privatePath.leafIndex,
    },
  }
  const result = await createCommit({
    context: committer.context,
    state: { ...committer.state, unappliedProposals: pending },
    wireAsPublicMessage: true,
    authenticatedData: encodeControlEnvelope({ v: 1 }),
  })
  if (result.commit.wireformat !== wireformats.mls_public_message)
    throw new Error('expected public')
  const validation = await f.port.restoreValidation(f.built)
  const validMembership = encode(mlsMessageEncoder, result.commit)
  expect(await validation?.validateFrame(f.frame(validMembership), f.built)).toEqual({
    kind: 'unavailable',
    reason: 'missing-proposal',
  })
  const unavailable = await validateInOrder(f, validMembership)
  expect(unavailable.result).toEqual({ kind: 'unknown' })
  expect(unavailable.followWinner).not.toHaveBeenCalled()
  expect((await unavailable.store.control.load()).cursor?.position).toBe(f.built.head)
  expect((await unavailable.store.control.load()).commitOnce?.payloadDigest).toBe(
    f.built.payloadDigest,
  )
  if (result.commit.publicMessage.senderType !== senderTypes.member)
    throw new Error('expected member')
  const badMembership = encode(mlsMessageEncoder, {
    ...result.commit,
    publicMessage: {
      ...result.commit.publicMessage,
      membershipTag: new Uint8Array(result.commit.publicMessage.membershipTag.length),
    },
  })
  expect(await validation?.validateFrame(f.frame(badMembership), f.built)).toEqual({
    kind: 'invalid',
    reason: 'authentication',
  })
  expect((await validateInOrder(f, badMembership)).result).toMatchObject({ kind: 'first-valid' })
})

test('validator owns resolver callbacks and buffers on refused resolution', async () => {
  const onLedgerEntries = vi.fn()
  const f = await fixture({ onLedgerEntries })
  const before = {
    state: encodeClientState(f.member.handle.state),
    ledger: f.member.handle.ledgerTokens,
    admission: f.member.handle.sendAdmission(),
  }
  const commit = await buildRealCommit(f.group)
  const validation = await f.port.restoreValidation(f.built)
  expect(await validation?.validateFrame(f.frame(commit), f.built)).toMatchObject({
    kind: 'invalid',
  })
  expect(encodeClientState(f.member.handle.state)).toEqual(before.state)
  expect(f.member.handle.ledgerTokens).toEqual(before.ledger)
  expect(f.member.handle.sendAdmission()).toEqual(before.admission)
  expect(onLedgerEntries).not.toHaveBeenCalled()
})

async function publicLedger(f: Awaited<ReturnType<typeof fixture>>) {
  const token = await signLedgerEntry({
    identity: f.group.committer.identity,
    entry: {
      type: 'note',
      groupID: f.member.handle.groupID,
      subject: f.member.identity.id,
      value: 'isolated body',
    },
  })
  f.group.bodies.set(ledgerEntryDigest(token), token)
  const prepared = await commitLedgerEntries({ group: f.group.committer.handle, tokens: [token] })
  const result = await createCommit({
    context: f.group.committer.handle.context,
    state: f.group.committer.handle.state,
    wireAsPublicMessage: true,
    authenticatedData: encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(token)] }),
    extraProposals: [
      {
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: { extensions: prepared.newGroup.state.groupContext.extensions },
      },
    ],
  })
  const commit = encode(mlsMessageEncoder, result.commit)
  const key = await deriveEntryKey({ handle: f.member.handle })
  const payload = encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: encodeCommitFrame({
      commit,
      sealedEntries: sealEntries({ key, entries: encodeLedgerEntries([token]) }),
    }),
  })
  key.fill(0)
  return {
    commit,
    token,
    frame: { position: asLogPosition('000101'), senderDID: 'relay', payload },
  }
}

test.each([
  { workflow: 'header', pause: 'entry', target: 'restore' },
  { workflow: 'header', pause: 'restore', target: 'header' },
  { workflow: 'own', pause: 'restore', target: 'header' },
  { workflow: 'own', pause: 'header', target: 'signature' },
  { workflow: 'own', pause: 'signature', target: 'candidate' },
  { workflow: 'foreign', pause: 'restore', target: 'header' },
  { workflow: 'foreign', pause: 'header', target: 'process' },
  { workflow: 'foreign', pause: 'resolver', target: 'export' },
  { workflow: 'foreign', pause: 'export', target: 'open' },
  { workflow: 'own-ledger', pause: 'candidate', target: 'export' },
  { workflow: 'own-ledger', pause: 'export', target: 'open' },
  { workflow: 'own-ledger', pause: 'resolved', target: 'entry' },
  { workflow: 'own-copy', pause: 'header', target: 'signature' },
])(
  'retained validation refuses terminal $workflow $target after $pause',
  async ({ workflow, pause, target }) => {
    const f = await fixture({}, 0, 0, false, workflow === 'own-ledger')
    const ledger = await publicLedger(f)
    const entered = defer<void>()
    const release = defer<void>()
    let terminal = false
    const after: Array<string> = []
    const hold = async (name: string) => {
      if (pause !== name) return
      entered.resolve()
      await release.promise
    }
    const count = (name: string) => {
      if (terminal) after.push(name)
    }
    const open = entryCrypto.openEntries
    const rawOpen = vi.spyOn(entryCrypto, 'openEntries').mockImplementation((...args) => {
      count('open')
      return open(...args)
    })
    const verifyEntry = Mls.verifyLedgerEntry
    const rawEntry = vi.spyOn(Mls, 'verifyLedgerEntry').mockImplementation((...args) => {
      count('entry')
      return verifyEntry(...args)
    })
    const resolver = Rpc.createLedgerEntryResolver
    const rawResolver = vi.spyOn(Rpc, 'createLedgerEntryResolver').mockImplementation((...args) => {
      const resolve = resolver(...args)
      return async (...ids) => {
        const result = await resolve(...ids)
        await hold('resolved')
        return result
      }
    })
    const port = createControlValidationPort({
      identity: f.member.identity,
      options: {},
      ...{
        assertNotTerminal: () => {
          if (terminal) throw new PeerRemovedError()
        },
      },
      restoreSource: async (input) => {
        count('restore')
        const resolve = input.options?.resolveLedgerEntries
        const group = await restoreGroup({
          ...input,
          options: {
            ...input.options,
            resolveLedgerEntries: async (ids) => {
              await hold('resolver')
              if (resolve === undefined) throw new Error('Missing resolver')
              return resolve(ids)
            },
          },
        })
        const header = group.readCommitHeader.bind(group)
        const signature = group.verifyCommitSignature.bind(group)
        const exporter = group.exportSecret.bind(group)
        const process = group.processMessage.bind(group)
        group.readCommitHeader = async (...args) => {
          count('header')
          const result = await header(...args)
          await hold('header')
          return result
        }
        group.verifyCommitSignature = async (...args) => {
          count('signature')
          const result = await signature(...args)
          await hold('signature')
          return result
        }
        group.exportSecret = async (...args) => {
          count('export')
          const result = await exporter(...args)
          await hold('export')
          return result
        }
        group.processMessage = (...args) => {
          count('process')
          return process(...args)
        }
        await hold('restore')
        return group
      },
      restoreCandidate: async (candidate) => {
        count('candidate')
        const state = decodeClientState(candidate)
        if (state === undefined) throw new Error('Missing candidate')
        const result = await restoreGroup({
          state,
          credential: f.member.handle.credential,
          ledgerEntries: f.member.handle.ledgerTokens,
        })
        await hold('candidate')
        return result
      },
    })
    const validation = await port.restoreValidation(f.built)
    if (validation === null) throw new Error('Missing validation')
    const work = (async () => {
      if (pause === 'entry') await hold('entry')
      if (workflow === 'header') return validation.readCommitHeader(ledger.commit)
      if (workflow === 'own') return validation.verifyOwn(f.built)
      if (workflow === 'own-ledger') {
        const commit = decodeCommitFrame(decodeHandshakeFrame(f.built.payload).payload).commit
        return validation.validateFrame({ ...f.frame(commit), payload: f.built.payload }, f.built)
      }
      if (workflow === 'own-copy') {
        const state = decodeClientState(f.state)
        if (state === undefined) throw new Error('Missing source')
        const copy = await restoreGroup({
          state,
          credential: f.member.handle.credential,
          ledgerEntries: f.member.handle.ledgerTokens,
        })
        const commit = (await commitKeyRotation(copy)).commitMessage
        return validation.validateFrame(f.frame(commit), f.built)
      }
      return validation.validateFrame(ledger.frame, f.built)
    })().catch((error: unknown) => error)
    try {
      expect(await Promise.race([entered.promise.then(() => true), work.then(() => false)])).toBe(
        true,
      )
      terminal = true
      release.resolve()
      const result = await work
      expect(after).not.toContain(target)
      expect(result).toMatchObject({ name: 'PeerRemovedError' })
    } finally {
      release.resolve()
      await work
      rawOpen.mockRestore()
      rawEntry.mockRestore()
      rawResolver.mockRestore()
    }
  },
)

test('public member ledger commits run mandatory policy checks', async () => {
  const policy = vi.fn(() => 'accept' as const)
  const f = await fixture({ commitPolicy: policy })
  const ledger = await publicLedger(f)
  expect(readCommitEntryIDs(ledger.commit)).toEqual([ledgerEntryDigest(ledger.token)])
  const validation = await f.port.restoreValidation(f.built)
  expect(await validation?.validateFrame(ledger.frame, f.built)).toMatchObject({
    kind: 'valid',
    own: false,
  })
  expect(policy).toHaveBeenCalled()
  const searched = await validateInOrder(f, ledger.commit, f.port, ledger.frame.payload)
  expect(searched.result).toEqual({ kind: 'superseded', winner: asLogPosition('000101') })
  expect((await searched.store.control.load()).welcomes).toEqual([])
  const refused = await fixture({ commitPolicy: () => 'reject' })
  const rejectedLedger = await publicLedger(refused)
  expect(
    await (await refused.port.restoreValidation(refused.built))?.validateFrame(
      rejectedLedger.frame,
      refused.built,
    ),
  ).toEqual({ kind: 'invalid', reason: 'policy' })
})

test.each(['malformed-list', 'not-sealed'] as const)(
  'malformed ledger body reports malformed: %s',
  async (kind) => {
    const f = await fixture()
    const ledger = await publicLedger(f)
    const key = await deriveEntryKey({ handle: f.member.handle })
    const sealed =
      kind === 'malformed-list'
        ? sealEntries({ key, entries: new Uint8Array([1]) })
        : new Uint8Array([1])
    key.fill(0)
    const frame = {
      ...ledger.frame,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit: ledger.commit, sealedEntries: sealed }),
      }),
    }
    const validation = await f.port.restoreValidation(f.built)
    expect(await validation?.validateFrame(frame, f.built)).toEqual({
      kind: 'invalid',
      reason: 'malformed',
    })
  },
)

test('one source restore per header and frame, and own verification reuses its candidate', async () => {
  const getCiphersuiteImpl = vi.fn(nobleCryptoProvider.getCiphersuiteImpl)
  const f = await fixture({ cryptoProvider: { getCiphersuiteImpl } })
  const competitor = (await commitKeyRotation(f.group.committer.handle)).commitMessage
  const validation = await f.port.restoreValidation(f.built)
  if (validation === null) throw new Error('missing validation')
  getCiphersuiteImpl.mockClear()
  const header = await validation.readCommitHeader(competitor)
  expect(await validation.validateFrame(f.frame(competitor), f.built, header)).toMatchObject({
    kind: 'valid',
    own: false,
  })
  expect(getCiphersuiteImpl).toHaveBeenCalledOnce()
  getCiphersuiteImpl.mockClear()
  const { decodeCommitFrame, decodeHandshakeFrame } = await import('@kumiai/rpc')
  const ownCommit = decodeCommitFrame(decodeHandshakeFrame(f.built.payload).payload).commit
  const ownHeader = await validation.readCommitHeader(ownCommit)
  expect(
    await validation.validateFrame(
      { ...f.frame(ownCommit), payload: f.built.payload },
      f.built,
      ownHeader,
    ),
  ).toMatchObject({ kind: 'valid', own: true })
  expect(await validation.verifyOwn(f.built)).toBe(true)
  expect(getCiphersuiteImpl).toHaveBeenCalledTimes(2)
})

test('a frame at another epoch is malformed for this retained source', async () => {
  const f = await fixture()
  const rotation = await commitKeyRotation(f.group.committer.handle)
  const future = (await commitKeyRotation(rotation.newGroup)).commitMessage
  const validation = await f.port.restoreValidation(f.built)
  expect(await validation?.validateFrame(f.frame(future), f.built)).toEqual({
    kind: 'invalid',
    reason: 'malformed',
  })
})

test('validator owns its resolver callbacks and buffers', async () => {
  const validatorNotifications = vi.fn()
  const f = await fixture({ onLedgerEntries: validatorNotifications })
  const liveNotifications = vi.fn()
  const state = decodeClientState(f.state)
  if (state === undefined) throw new Error('missing state')
  f.member.handle = await restoreGroup({
    state,
    credential: f.member.handle.credential,
    ledgerEntries: f.member.handle.ledgerTokens,
    options: { onLedgerEntries: liveNotifications, resolveLedgerEntries: f.member.slot.resolve },
  })
  const events = vi.fn()
  f.member.handle.events.on('deviceRevoked', events)
  f.member.handle.events.on('controllerBeaconChanged', events)
  const ledger = await publicLedger(f)
  const validation = await f.port.restoreValidation(f.built)
  if (validation === null) throw new Error('missing validation')
  const before = {
    state: encodeClientState(f.member.handle.state),
    ledger: f.member.handle.ledgerTokens,
    admission: f.member.handle.sendAdmission(),
  }
  const pending = [
    validation.validateFrame(ledger.frame, f.built),
    validation.validateFrame(ledger.frame, f.built),
  ]
  expect(await Promise.all(pending)).toEqual([
    expect.objectContaining({ kind: 'valid' }),
    expect.objectContaining({ kind: 'valid' }),
  ])
  expect(encodeClientState(f.member.handle.state)).toEqual(before.state)
  expect(f.member.handle.ledgerTokens).toEqual(before.ledger)
  expect(f.member.handle.sendAdmission()).toEqual(before.admission)
  expect(validatorNotifications).not.toHaveBeenCalled()
  expect(liveNotifications).not.toHaveBeenCalled()
  expect(events).not.toHaveBeenCalled()
  const persist = vi.fn(async () => {})
  const access = testHandleAccess({
    handle: () => f.member.handle,
    adopt: (next) => {
      f.member.handle = next
    },
    persist,
  })
  const live = createGroupMLS({
    ...testGroupMLSDependencies(access),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  const [validated, applied] = await Promise.all([
    validation.validateFrame(ledger.frame, f.built),
    live.processCommit({
      commit: ledger.commit,
      context: {
        sealedEntries: await sealDeliveredEntries(f.member.handle, [...f.group.bodies.values()]),
      },
    }),
  ])
  expect(validated.kind).toBe('valid')
  expect(applied).toMatchObject({ applied: true, advanced: true })
  expect(liveNotifications).toHaveBeenCalledOnce()
  expect(validatorNotifications).not.toHaveBeenCalled()
  expect(persist).toHaveBeenCalledOnce()
  expect(events).not.toHaveBeenCalled()
  await expect(f.member.slot.resolve(['uninstalled'])).rejects.toThrow()
})

test.each(['Desired gen in the past', 'transient member AEAD'] as const)(
  'unavailable header or body resolution cannot hide an earlier winner: %s',
  async (message) => {
    const error = message.startsWith('Desired') ? new ValidationError(message) : new Error(message)
    const f = await fixture({
      cryptoProvider: {
        getCiphersuiteImpl: async (id) => {
          const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
          return {
            ...suite,
            hpke: {
              ...suite.hpke,
              decryptAead: async () => {
                throw error
              },
            },
          }
        },
      },
    })
    const competitor = (await commitKeyRotation(f.group.committer.handle)).commitMessage
    const validation = await f.port.restoreValidation(f.built)
    expect(await validation?.validateFrame(f.frame(competitor), f.built)).toMatchObject({
      kind: 'unavailable',
    })
    const result = await validateInOrder(f, competitor)
    expect(result.result).toEqual({ kind: 'unknown' })
    expect(result.persisted).not.toHaveBeenCalled()
    expect(result.followWinner).not.toHaveBeenCalled()
    expect((await result.store.control.load()).commitOnce?.payloadDigest).toBe(
      f.built.payloadDigest,
    )
    expect((await result.store.control.load()).cursor?.position).toBe(f.built.head)
    expect((await result.store.control.load()).welcomes).toEqual([])
    const state = decodeClientState(f.state)
    if (state === undefined) throw new Error('missing state')
    const capable = await restoreGroup({
      state,
      credential: f.member.handle.credential,
      ledgerEntries: f.member.handle.ledgerTokens,
    })
    await capable.processMessage({ message: competitor })
    expect(capable.epoch).toBe(BigInt(f.built.epoch + 1))
  },
)

test('sender-data derivation failures propagate typed unavailable diagnostics', async () => {
  const f = await fixture({
    cryptoProvider: {
      getCiphersuiteImpl: async (id) => {
        const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
        return {
          ...suite,
          kdf: {
            ...suite.kdf,
            expand: async (secret, info, length) => {
              if (new TextDecoder().decode(info).includes('MLS 1.0 key'))
                throw new Error('transient sender-data KDF')
              return suite.kdf.expand(secret, info, length)
            },
          },
        }
      },
    },
  })
  const competitor = (await commitKeyRotation(f.group.committer.handle)).commitMessage
  const state = decodeClientState(f.state)
  if (state === undefined) throw new Error('missing state')
  const unavailable = await restoreGroup({
    state,
    credential: f.member.handle.credential,
    ledgerEntries: f.member.handle.ledgerTokens,
    options: {
      cryptoProvider: {
        getCiphersuiteImpl: async (id) => {
          const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
          return {
            ...suite,
            kdf: {
              ...suite.kdf,
              expand: async () => {
                throw new Error('transient sender-data KDF')
              },
            },
          }
        },
      },
    },
  })
  await expect(unavailable.readCommitHeader(competitor)).rejects.toMatchObject({
    name: 'CommitValidationUnavailableError',
    cause: { message: 'transient sender-data KDF' },
  })
  const searched = await validateInOrder(f, competitor)
  expect(searched.result).toEqual({ kind: 'unknown' })
  expect(searched.followWinner).not.toHaveBeenCalled()
})

test('typed unavailable reason survives a message without diagnostic keywords', async () => {
  const f = await fixture({
    cryptoProvider: {
      getCiphersuiteImpl: async (id) => {
        const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
        return {
          ...suite,
          hpke: {
            ...suite.hpke,
            decryptAead: async () => {
              throw new CommitValidationUnavailableError('retry later', { reason: 'missing-key' })
            },
          },
        }
      },
    },
  })
  const competitor = (await commitKeyRotation(f.group.committer.handle)).commitMessage
  const validation = await f.port.restoreValidation(f.built)
  expect(await validation?.validateFrame(f.frame(competitor), f.built)).toEqual({
    kind: 'unavailable',
    reason: 'missing-key',
  })
})

test('an authenticated alternate own copy preserves unknown acceptance', async () => {
  const f = await fixture()
  const other = (await commitKeyRotation(f.member.handle)).commitMessage
  const validation = await f.port.restoreValidation(f.built)
  expect(await validation?.validateFrame(f.frame(other), f.built)).toEqual({
    kind: 'unavailable',
    reason: 'unexplained-own',
  })
  const searched = await validateInOrder(f, other)
  expect(searched.result).toEqual({ kind: 'unknown' })
  expect(searched.haltFork).not.toHaveBeenCalled()
  expect(searched.persisted).not.toHaveBeenCalled()
})

test('live unavailable validation refuses without moving or saving', async () => {
  const options: GroupOptions = {
    cryptoProvider: {
      getCiphersuiteImpl: async (id) => {
        const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
        return {
          ...suite,
          hpke: {
            ...suite.hpke,
            decryptAead: async () => {
              throw new ValidationError('Desired gen in the past')
            },
          },
        }
      },
    },
  }
  const f = await fixture(options)
  const state = decodeClientState(f.state)
  if (state === undefined) throw new Error('missing state')
  const handle = await restoreGroup({
    state,
    credential: f.member.handle.credential,
    ledgerEntries: f.member.handle.ledgerTokens,
    options,
  })
  const persist = vi.fn(async () => {})
  const access = testHandleAccess({
    handle: () => handle,
    adopt: () => {
      throw new Error('must not adopt')
    },
    persist,
  })
  const live = createGroupMLS({
    ...testGroupMLSDependencies(access),
    identity: f.member.identity,
    entrySlot: createLedgerEntrySlot(),
  })
  const competitor = (await commitKeyRotation(f.group.committer.handle)).commitMessage
  expect(await live.processCommit({ commit: competitor, context: {} })).toEqual({
    applied: false,
    advanced: false,
    epochBefore: f.built.epoch,
    epochAfter: f.built.epoch,
    validation: 'unavailable',
  })
  expect(encodeClientState(handle.state)).toEqual(f.state)
  expect(persist).not.toHaveBeenCalled()
})

test('conclusive member AEAD rejection is skippable poison', async () => {
  const f = await fixture()
  const competitor = (await commitKeyRotation(f.group.committer.handle)).commitMessage
  competitor[competitor.length - 1] = (competitor[competitor.length - 1] ?? 0) ^ 1
  const validation = await f.port.restoreValidation(f.built)
  expect(await validation?.validateFrame(f.frame(competitor), f.built)).toEqual({
    kind: 'invalid',
    reason: 'authentication',
  })
})

async function forgeSender(f: Awaited<ReturnType<typeof fixture>>, leafIndex: number) {
  const author = f.group.committer.handle
  const suite = author.context.cipherSuite
  const result = await createCommit({
    context: {
      ...author.context,
      cipherSuite: {
        ...suite,
        hpke: {
          ...suite.hpke,
          encryptAead: async (key, nonce, aad, plaintext) => {
            const altered = plaintext.slice()
            if (plaintext.length === 12) {
              new DataView(altered.buffer).setUint32(0, leafIndex)
            }
            return suite.hpke.encryptAead(key, nonce, aad, altered)
          },
        },
      },
    },
    state: author.state,
    authenticatedData: encodeControlEnvelope({ v: 1 }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

test.each(['altered-own', 'unverified-own-sender', 'unverified-own-signature'] as const)(
  'unauthenticated own claim is poison without a fork hold: %s',
  async (kind) => {
    const f = await fixture()
    let commit: Uint8Array
    if (kind === 'altered-own') {
      const { decodeCommitFrame, decodeHandshakeFrame } = await import('@kumiai/rpc')
      commit = decodeCommitFrame(decodeHandshakeFrame(f.built.payload).payload).commit.slice()
      const parsed = decode(mlsMessageDecoder, commit)
      if (parsed?.wireformat !== wireformats.mls_private_message)
        throw new Error('expected private')
      expect(parsed.privateMessage.ciphertext.length).toBeGreaterThan(
        f.member.handle.context.cipherSuite.kdf.size,
      )
      const last = parsed.privateMessage.ciphertext.length - 1
      parsed.privateMessage.ciphertext[last] = (parsed.privateMessage.ciphertext[last] ?? 0) ^ 1
      commit = encode(mlsMessageEncoder, parsed)
    } else if (kind === 'unverified-own-sender')
      commit = await forgeSender(f, f.member.handle.state.privatePath.leafIndex)
    else {
      const state = decodeClientState(f.state)
      if (state === undefined) throw new Error('missing source')
      state.signaturePrivateKey = f.group.committer.identity.privateKey
      const unverified = await createCommit({
        context: f.member.handle.context,
        state,
        authenticatedData: encodeControlEnvelope({ v: 1 }),
      })
      commit = encode(mlsMessageEncoder, unverified.commit)
    }
    const validation = await f.port.restoreValidation(f.built)
    expect(await validation?.readCommitHeader(commit)).toMatchObject({
      committerDID: f.member.identity.id,
    })
    expect(await validation?.validateFrame(f.frame(commit), f.built)).toEqual({
      kind: 'invalid',
      reason: 'authentication',
    })
    const searched = await validateInOrder(f, commit)
    expect(searched.result).toMatchObject({
      kind: 'first-valid',
      proof: { position: asLogPosition('000102') },
    })
    expect(searched.hold).not.toHaveBeenCalled()
    expect(searched.persisted).not.toHaveBeenCalled()
  },
)

test.each(['blank', 'unknown'] as const)(
  'unverified %s sender leaf is authentication poison in validation and the ordinary port',
  async (kind) => {
    const f = await fixture({}, 0, 0, kind === 'blank')
    const leaf = kind === 'blank' ? 2 : 999
    expect(f.member.handle.state.ratchetTree[leaf * 2]).toBeUndefined()
    const commit = await forgeSender(f, leaf)
    expect(await f.member.handle.readCommitHeader(commit)).toEqual({ epoch: f.member.handle.epoch })
    const validation = await f.port.restoreValidation(f.built)
    expect(await validation?.validateFrame(f.frame(commit), f.built)).toEqual({
      kind: 'invalid',
      reason: 'authentication',
    })
    const live = createGroupMLS({
      ...testGroupMLSDependencies(
        testHandleAccess({
          handle: () => f.member.handle,
          adopt: () => {
            throw new Error('must not adopt')
          },
        }),
      ),
      identity: f.member.identity,
      entrySlot: f.member.slot,
    })
    const refused = await live.processCommit({ commit, context: {} })
    expect(refused.validation).toBeUndefined()
    expect(refused).toMatchObject({
      applied: false,
      advanced: false,
      epochBefore: f.built.epoch,
      epochAfter: f.built.epoch,
    })
    const searched = await validateInOrder(f, commit)
    expect(searched.result).toMatchObject({ kind: 'first-valid' })
    expect(searched.hold).not.toHaveBeenCalled()
  },
)

test.each([
  { postSignatureFailure: false, resync: false },
  { postSignatureFailure: true, resync: false },
  { postSignatureFailure: false, resync: true },
])(
  'a self-signed external commit copying our DID is policy poison without a fork hold: $postSignatureFailure/$resync',
  async ({ postSignatureFailure, resync }) => {
    const postSignature = vi.fn(async () => {
      throw new ValidationError('Invalid proposals')
    })
    const f = await fixture(
      postSignatureFailure
        ? {
            cryptoProvider: {
              getCiphersuiteImpl: async (id) => {
                const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
                return {
                  ...suite,
                  hpke: { ...suite.hpke, importSecret: postSignature },
                }
              },
            },
          }
        : {},
    )
    const author = f.group.committer.handle
    const attacker = resync ? f.member.identity : randomIdentity()
    const bundle = await generateKeyPackageWithKey({
      credential: {
        credentialType: 1,
        identity: new TextEncoder().encode(JSON.stringify({ id: f.member.identity.id })),
      },
      signatureKeyPair: { signKey: attacker.privateKey, publicKey: attacker.publicKey },
      cipherSuite: author.context.cipherSuite,
      capabilities:
        author.state.ratchetTree[0]?.nodeType === nodeTypes.leaf
          ? author.state.ratchetTree[0].leaf.capabilities
          : undefined,
    })
    const result = await rawJoinGroupExternal({
      context: { ...author.context, authService: { validateCredential: async () => true } },
      groupInfo: await createGroupInfoWithExternalPubAndRatchetTree(
        author.state,
        [],
        author.context.cipherSuite,
      ),
      keyPackage: bundle.publicPackage,
      privateKeys: bundle.privatePackage,
      resync,
    })
    const commit = encode(mlsMessageEncoder, {
      version: protocolVersions.mls10,
      wireformat: wireformats.mls_public_message,
      publicMessage: result.publicMessage,
    })
    const validation = await f.port.restoreValidation(f.built)
    expect(await validation?.readCommitHeader(commit)).toMatchObject({
      committerDID: f.member.identity.id,
      external: true,
    })
    if (postSignatureFailure) expect(postSignature).toHaveBeenCalled()
    expect.soft(await validation?.validateFrame(f.frame(commit), f.built)).toEqual({
      kind: 'invalid',
      reason: 'policy',
    })
    expect.soft(await f.member.handle.verifyCommitSignature(commit)).toBe(false)
    const searched = await validateInOrder(f, commit)
    expect.soft(searched.result).toMatchObject({
      kind: 'first-valid',
      proof: { position: asLogPosition('000102') },
    })
    expect.soft(searched.hold).not.toHaveBeenCalled()
    expect(searched.followWinner).not.toHaveBeenCalled()
    expect(searched.persisted).not.toHaveBeenCalled()
    await expectPolicyPoison(f, commit, true)
  },
)

test.each([false, true])(
  'own signature verification rejects a different member (public: %s)',
  async (publicFrame) => {
    const f = await fixture()
    const result = await createCommit({
      context: f.group.committer.handle.context,
      state: f.group.committer.handle.state,
      wireAsPublicMessage: publicFrame,
      authenticatedData: encodeControlEnvelope({ v: 1 }),
    })
    const commit = encode(mlsMessageEncoder, result.commit)
    expect(await f.member.handle.verifyCommitSignature(commit)).toBe(false)
    expect(await f.group.committer.handle.verifyCommitSignature(commit)).toBe(true)
  },
)

async function credentialAdd(
  f: Awaited<ReturnType<typeof fixture>>,
  identity: ReturnType<typeof randomIdentity>,
  credentialIdentity: Uint8Array,
) {
  const author = f.group.committer.handle
  const bundle = await generateKeyPackageWithKey({
    credential: { credentialType: 1, identity: credentialIdentity },
    signatureKeyPair: { signKey: identity.privateKey, publicKey: identity.publicKey },
    cipherSuite: author.context.cipherSuite,
    capabilities:
      author.state.ratchetTree[0]?.nodeType === nodeTypes.leaf
        ? author.state.ratchetTree[0].leaf.capabilities
        : undefined,
  })
  const result = await createCommit({
    context: { ...author.context, authService: { validateCredential: async () => true } },
    state: author.state,
    wireAsPublicMessage: true,
    authenticatedData: encodeControlEnvelope({ v: 1 }),
    extraProposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  return encode(mlsMessageEncoder, result.commit)
}

async function expectPolicyPoison(
  f: Awaited<ReturnType<typeof fixture>>,
  commit: Uint8Array,
  external = false,
) {
  const validation = await f.port.restoreValidation(f.built)
  expect(await validation?.readCommitHeader(commit)).toMatchObject({
    committerDID: external ? f.member.identity.id : f.group.committer.identity.id,
  })
  expect.soft(await validation?.validateFrame(f.frame(commit), f.built)).toEqual({
    kind: 'invalid',
    reason: 'policy',
  })
  const persisted = vi.fn(async () => {})
  const access = testHandleAccess({
    handle: () => f.member.handle,
    adopt: (next) => {
      f.member.handle = next
    },
    persist: persisted,
  })
  const live = createGroupMLS({
    ...testGroupMLSDependencies(access),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  expect.soft(await live.processCommit({ commit, context: {} })).toEqual({
    applied: false,
    advanced: false,
    epochBefore: f.built.epoch,
    epochAfter: f.built.epoch,
    refusal: external ? 'policy' : 'binding',
  })
  expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
  expect(persisted).not.toHaveBeenCalled()
  const loadFixture = (name: string) =>
    import(new URL(`../../rpc/test/fixtures/${name}.ts`, import.meta.url).href)
  const { FakeHub } = (await loadFixture('fake-hub')) as {
    FakeHub: new () => GroupPeerParams<Record<string, never>>['hub']
  }
  const { createMemoryAnchorStore } = (await loadFixture('anchor')) as {
    createMemoryAnchorStore(): AnchorStore
  }
  const { createMemoryAppCursorStore } = (await loadFixture('app-cursor')) as {
    createMemoryAppCursorStore(): AppCursorStore
  }
  const { createMemoryAppOutbox } = (await loadFixture('outbox')) as {
    createMemoryAppOutbox(): AppOutbox
  }
  const hub = new FakeHub()
  const poison = await hub.publish({
    senderDID: f.group.committer.identity.id,
    topicID: commitTopic(await live.exportRecoverySecret()),
    payload: f.frame(commit).payload,
    retain: 'log',
  })
  const store = createTransactionalStore(f.member.handle)
  const onStrand = vi.fn()
  const peer = createGroupPeer({
    sourceWire: createMemorySourceWire(),
    completion: createTestCompletion(store.control.key),
    openedDeliveryContext,
    hub,
    crypto: createGroupCrypto({ access }),
    mls: live,
    control: store.control,
    prepareBuild: bindDurableClock(Reflect.get(store.control, durableClockOf), async () => {
      throw new Error('No pending operation')
    }),
    validation: f.port,
    readEvidence: store.readEvidence,
    adopt: bindDurableClock(Reflect.get(store.control, durableClockOf), async () => 'moved'),
    deliverWelcome: async () => {},
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    appOutbox: createMemoryAppOutbox(),
    appPublication: {
      assertRoot: () => {},
      snapshot: async () => null,
      prepare: async () => {
        throw new Error('This control fixture has no application publisher')
      },
    },
    appOutboxLimit: 16,
    localDID: f.member.identity.id,
    protocols: {},
    handlers: {},
    onStrand,
  })
  try {
    await vi.waitFor(async () => {
      const cursor = (await store.control.load()).cursor
      expect(onStrand.mock.calls.length > 0 || cursor?.position === poison.sequenceID).toBe(true)
    })
    expect((await store.control.load()).cursor).toMatchObject({ position: poison.sequenceID })
    expect((await store.control.load()).cursor?.stranded).toBeUndefined()
    expect(onStrand).not.toHaveBeenCalled()
    expect(await live.readEpoch()).toBe(f.built.epoch)
    expect(persisted).not.toHaveBeenCalled()
  } finally {
    await peer.dispose()
  }
  const searched = await validateInOrder(f, commit)
  expect.soft(searched.result).toMatchObject({
    kind: 'first-valid',
    proof: { position: asLogPosition('000102') },
  })
  expect(searched.hold).not.toHaveBeenCalled()
  expect(searched.persisted).not.toHaveBeenCalled()
}

test.each(['malformed-capability', 'Token expired', 'Unsupported signature algorithm'] as const)(
  'deterministic credential rejection is policy poison in validation and the ordinary port: %s',
  async (kind) => {
    const f = await fixture()
    const newcomer = randomIdentity()
    const helpers = (await import(
      new URL('../../mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
    )) as {
      timedBinding(params: {
        identity: typeof newcomer
        iat: number
        exp: number
      }): Promise<ControllerBinding>
    }
    const now = Math.floor(Date.now() / 1000)
    const binding = await helpers.timedBinding({
      identity: newcomer,
      iat: now - 10,
      exp: now + 500,
    })
    if (kind === 'malformed-capability') binding.capability = 'malformed'
    const commit = await credentialAdd(
      f,
      newcomer,
      new TextEncoder().encode(JSON.stringify({ id: newcomer.id, controller: binding })),
    )
    const previousError = verifierFault.error
    if (kind !== 'malformed-capability') {
      verifierFault.token =
        binding.capability ??
        (() => {
          throw new Error('Missing fixture capability')
        })()
      verifierFault.error = new Error(kind)
    }
    try {
      await expectPolicyPoison(f, commit)
    } finally {
      verifierFault.token = ''
      verifierFault.error = previousError
    }
  },
)

test.each(['not JSON', '{"v":2,"id":"did:key:invalid"}', '{"id":42}'])(
  'credential parse rejection is policy poison in validation and the ordinary port: %s',
  async (identity) => {
    const f = await fixture()
    const commit = await credentialAdd(f, randomIdentity(), new TextEncoder().encode(identity))
    await expectPolicyPoison(f, commit)
  },
)

test('authenticated public Add refused by credential authentication is policy poison', async () => {
  const f = await fixture()
  const author = f.group.committer.handle
  const stranger = randomIdentity()
  const bundle = await generateKeyPackageWithKey({
    credential: {
      credentialType: 1,
      identity: new TextEncoder().encode(JSON.stringify({ id: randomIdentity().id })),
    },
    signatureKeyPair: { signKey: stranger.privateKey, publicKey: stranger.publicKey },
    cipherSuite: author.context.cipherSuite,
    capabilities:
      author.state.ratchetTree[0]?.nodeType === nodeTypes.leaf
        ? author.state.ratchetTree[0].leaf.capabilities
        : undefined,
  })
  const result = await createCommit({
    context: { ...author.context, authService: { validateCredential: async () => true } },
    state: author.state,
    wireAsPublicMessage: true,
    authenticatedData: encodeControlEnvelope({ v: 1 }),
    extraProposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  const commit = encode(mlsMessageEncoder, result.commit)
  const validation = await f.port.restoreValidation(f.built)
  expect(await validation?.readCommitHeader(commit)).toMatchObject({
    committerDID: f.group.committer.identity.id,
  })
  expect(await validation?.validateFrame(f.frame(commit), f.built)).toEqual({
    kind: 'invalid',
    reason: 'policy',
  })
  expect((await validateInOrder(f, commit)).result).toMatchObject({ kind: 'first-valid' })
})

test.each(['credential', 'holder'] as const)(
  'transient credential verifier failure stops before a later exact own occurrence: %s',
  async (path) => {
    const f = await fixture()
    const newcomer = randomIdentity()
    const helpers = (await import(
      new URL('../../mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
    )) as {
      timedBinding(params: {
        identity: typeof newcomer
        iat: number
        exp: number
        issuer?: typeof newcomer
        parent?: string
      }): Promise<ControllerBinding>
    }
    const now = Math.floor(Date.now() / 1000)
    const holder = randomIdentity()
    const parent = await helpers.timedBinding({ identity: holder, iat: now - 20, exp: now + 1000 })
    const binding = await helpers.timedBinding({
      identity: newcomer,
      iat: now - 10,
      exp: now + 500,
      ...(path === 'holder' ? { issuer: holder, parent: parent.capability } : {}),
    })
    const bundle = await createKeyPackageBundle({ identity: newcomer, controller: binding })
    const { invite } = await createInvite({
      group: f.group.committer.handle,
      identity: f.group.committer.identity,
      recipientDID: newcomer.id,
      permission: 'member',
    })
    const added = await commitInvite({
      group: f.group.committer.handle,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const commit = added.commitMessage
    const key = await deriveEntryKey({ handle: f.member.handle })
    const payload = encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({
        commit,
        sealedEntries: sealEntries({ key, entries: encodeLedgerEntries(invite.ledgerEntries) }),
      }),
    })
    key.fill(0)
    const validation = await f.port.restoreValidation(f.built)
    expect(await validation?.validateFrame({ ...f.frame(commit), payload }, f.built)).toMatchObject(
      { kind: 'valid', own: false },
    )
    const token = path === 'holder' ? binding.holderGrant : binding.capability
    if (token === undefined) throw new Error('missing holder grant')
    verifierFault.token = token
    try {
      expect(
        await validation?.validateFrame({ ...f.frame(commit), payload }, f.built),
      ).toMatchObject({ kind: 'unavailable' })
      const searched = await validateInOrder(f, commit, f.port, payload)
      expect(searched.result).toEqual({ kind: 'unknown' })
      expect(searched.followWinner).not.toHaveBeenCalled()
      expect(searched.persisted).not.toHaveBeenCalled()
      expect((await searched.store.control.load()).cursor?.position).toBe(f.built.head)
      expect((await searched.store.control.load()).commitOnce?.payloadDigest).toBe(
        f.built.payloadDigest,
      )
      expect((await searched.store.control.load()).welcomes).toEqual([])
      const persisted = vi.fn(async () => {})
      const live = createGroupMLS({
        ...testGroupMLSDependencies(
          testHandleAccess({
            handle: () => f.member.handle,
            adopt: () => {
              throw new Error('must not adopt')
            },
            persist: persisted,
          }),
        ),
        identity: f.member.identity,
        entrySlot: f.member.slot,
      })
      expect(
        await live.processCommit({
          commit,
          context: {
            sealedEntries: await sealDeliveredEntries(f.member.handle, invite.ledgerEntries),
          },
        }),
      ).toMatchObject({
        validation: 'unavailable',
        applied: false,
        advanced: false,
        epochBefore: f.built.epoch,
        epochAfter: f.built.epoch,
      })
      expect(persisted).not.toHaveBeenCalled()
    } finally {
      verifierFault.token = ''
    }
  },
)

test('provider evidence reads identity version terminal and control in one snapshot', async () => {
  const db = createMemoryTransaction({ rows: {} })
  const groups = createMemoryGroupPersistence({
    owners: createOwnerQueues(),
    db,
    atRest: createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(39) }),
    providerID: 'evidence',
  })
  const seed = await makeStorageSeed({ id: 'evidence', incarnation: 1, epoch: 0, mode: 'real-mls' })
  await installSeed(groups, seed, 'seed')
  const transact = vi.spyOn(db, 'transact')
  const evidence = await groups.readEvidence(seed.key)
  expect(evidence).toMatchObject({
    source: {
      key: seed.key,
      stateVersion: seed.state.version,
      identity: { ...seed.key, epoch: seed.state.epoch },
    },
    cursor: null,
    applied: [],
    terminal: false,
  })
  expect(evidence.source.identity?.authenticator).toEqual(seed.state.epochAuthenticator)
  expect(transact).toHaveBeenCalledOnce()
})

test('dependency diagnostics survive binding-error replacement', async () => {
  const f = await fixture()
  const committer = f.group.committer.handle
  const pending = {
    [bytesToBase64(new Uint8Array(32).fill(8))]: {
      proposal: {
        proposalType: defaultProposalTypes.remove,
        remove: { removed: f.member.handle.state.privatePath.leafIndex },
      },
      senderLeafIndex: committer.state.privatePath.leafIndex,
    },
  }
  const reference = await createCommit({
    context: committer.context,
    state: { ...committer.state, unappliedProposals: pending },
    wireAsPublicMessage: true,
    authenticatedData: encodeControlEnvelope({ v: 1 }),
  })
  const receiver = async () => {
    const state = decodeClientState(f.state)
    if (state === undefined) throw new Error('missing state')
    return restoreGroup({
      state,
      credential: f.member.handle.credential,
      ledgerEntries: f.member.handle.ledgerTokens,
    })
  }
  const causeOf = async (group: GroupHandle, bytes: Uint8Array) => {
    try {
      await group.processMessage({ message: bytes })
    } catch (error) {
      if (error instanceof Error && error.cause instanceof Error) return error.cause
      throw error
    }
    throw new Error('expected dependency refusal')
  }
  const missingReference = await causeOf(
    await receiver(),
    encode(mlsMessageEncoder, reference.commit),
  )
  expect(missingReference.message).toBe('Could not find proposal with supplied reference')
  const proposed = await createProposal({
    context: committer.context,
    state: committer.state,
    proposal: {
      proposalType: defaultProposalTypes.group_context_extensions,
      groupContextExtensions: { extensions: committer.state.groupContext.extensions },
    },
  })
  const farState = decodeClientState(encodeClientState(proposed.newState))
  if (farState === undefined) throw new Error('missing future state')
  const sender = farState.secretTree.leafNodes[committer.state.privatePath.leafIndex * 2]
  if (sender === undefined) throw new Error('missing sender ratchet')
  sender.handshake.generation = 10000
  const future = await createCommit({
    context: committer.context,
    state: { ...farState, unappliedProposals: {} },
    authenticatedData: encodeControlEnvelope({ v: 1 }),
  })
  const futureBytes = encode(mlsMessageEncoder, future.commit)
  const futureGeneration = await causeOf(await receiver(), futureBytes)
  expect(futureGeneration.message).toBe('Desired generation too far in the future')
  const consumed = await receiver()
  await consumed.processMessage({ message: encode(mlsMessageEncoder, proposed.message) })
  const past = (await commitKeyRotation(committer)).commitMessage
  const consumedGeneration = await causeOf(consumed, past)
  expect(consumedGeneration.message).toBe('Desired gen in the past')
  const validation = await f.port.restoreValidation(f.built)
  const result = await validation?.validateFrame(f.frame(futureBytes), f.built)
  expect(result).toEqual({ kind: 'invalid', reason: 'authentication' })
  expect((await validateInOrder(f, futureBytes)).result).toMatchObject({ kind: 'first-valid' })
  const journal = decodeControlJournal(f.built.journal)
  const consumedBuild = {
    ...f.built,
    journal: encodeControlJournal({ ...journal, sourceState: encodeClientState(consumed.state) }),
  }
  const consumedValidation = await f.port.restoreValidation(consumedBuild)
  expect(await consumedValidation?.validateFrame(f.frame(past), consumedBuild)).toEqual({
    kind: 'unavailable',
    reason: 'missing-key',
  })
})

test.each(['external-authentication', 'body-resolver'] as const)(
  'unavailable header or body resolution cannot hide an earlier winner: %s',
  async (seam) => {
    const fault = new Error('transient dependency')
    const f = await fixture({
      cryptoProvider: {
        getCiphersuiteImpl: async (id) => {
          const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
          return seam === 'external-authentication'
            ? {
                ...suite,
                signature: {
                  ...suite.signature,
                  verify: async () => {
                    throw fault
                  },
                },
              }
            : {
                ...suite,
                kdf: {
                  ...suite.kdf,
                  expand: async (secret, info, length) => {
                    if (new TextDecoder().decode(info).includes('kumiai/ledger-entries/v1'))
                      throw fault
                    return suite.kdf.expand(secret, info, length)
                  },
                },
              }
        },
      },
    })
    const competitor =
      seam === 'external-authentication'
        ? (
            await joinGroupExternal({
              identity: f.group.committer.identity,
              groupInfo: (await exportGroupInfo({ group: f.group.committer.handle })).groupInfo,
              credential: f.group.committer.handle.credential,
              resync: true,
            })
          ).commitMessage
        : (await publicLedger(f)).commit
    if (seam === 'body-resolver') {
      const store = createTransactionalStore(f.member.handle)
      await expect(validateInOrder(f, competitor, f.port, undefined, store)).rejects.toBe(fault)
      const saved = await store.control.load()
      expect(saved.cursor?.position).toBe(f.built.head)
      expect(saved.commitOnce?.payloadDigest).toBe(f.built.payloadDigest)
      expect(saved.welcomes).toEqual([])
      expect(saved.applied).toEqual([])
      expect(saved.forkHalt).toBeNull()
      expect(saved.recoveryUnavailable).toBeNull()
      expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
      return
    }
    const result = await validateInOrder(f, competitor)
    expect(result.result).toEqual({ kind: 'unknown' })
    expect(result.followWinner).not.toHaveBeenCalled()
    expect(result.persisted).not.toHaveBeenCalled()
    expect((await result.store.control.load()).cursor?.position).toBe(f.built.head)
    expect((await result.store.control.load()).commitOnce?.payloadDigest).toBe(
      f.built.payloadDigest,
    )
    expect((await result.store.control.load()).welcomes).toEqual([])
  },
)

function safetyCallbacks() {
  let held = false
  return {
    safetyHold: () => (held ? ('fork-halted' as const) : null),
    haltFork: vi.fn(async (_evidence: GroupForkEvidence) => {
      held = true
    }),
  }
}

test.each(['outer', 'inner'] as const)(
  'real sealed-entry %s version poison advances the peer and preserves saved work',
  async (layer) => {
    const f = await fixture()
    const ledger = await publicLedger(f)
    const key = await deriveEntryKey({ handle: f.member.handle })
    const entries = encodeLedgerEntries([ledger.token])
    if (layer === 'inner') entries[0] = 2
    const sealed = sealEntries({ key, entries })
    key.fill(0)
    if (layer === 'outer') sealed[0] = 2
    const payload = encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit: ledger.commit, sealedEntries: sealed }),
    })
    const validation = await f.port.restoreValidation(f.built)
    expect(await validation?.validateFrame({ ...ledger.frame, payload }, f.built)).toEqual({
      kind: 'unavailable',
      reason: 'unsupported-version',
    })
    const searched = await validateInOrder(f, ledger.commit, f.port, payload)
    expect(searched.result).toEqual({ kind: 'unknown' })
    expect(searched.hold).not.toHaveBeenCalled()
    expect(searched.followWinner).not.toHaveBeenCalled()
    const store = searched.store
    await store.control.apply(
      {
        putOutcomes: [{ id: 'owed-outcome', opID: null, at: 1, kind: 'unknown' }],
        putWelcomes: [
          { opID: 'owed-welcome', welcome: new Uint8Array([7]), recipients: ['invitee'] },
        ],
      },
      'owed-work',
    )
    const before = await store.control.load()
    expect(before.commitOnce).not.toBeNull()
    expect(before.operations).toEqual([])
    const loadFixture = (name: string) =>
      import(new URL(`../../rpc/test/fixtures/${name}.ts`, import.meta.url).href)
    const { FakeHub } = (await loadFixture('fake-hub')) as {
      FakeHub: new () => GroupPeerParams<Record<string, never>>['hub']
    }
    const { createMemoryAnchorStore } = (await loadFixture('anchor')) as {
      createMemoryAnchorStore(): AnchorStore
    }
    const { createMemoryAppCursorStore } = (await loadFixture('app-cursor')) as {
      createMemoryAppCursorStore(): AppCursorStore
    }
    const { createMemoryAppOutbox } = (await loadFixture('outbox')) as {
      createMemoryAppOutbox(): AppOutbox
    }
    const hub = new FakeHub()
    vi.spyOn(hub, 'fetchTopic').mockImplementation(async (request) => ({
      gap: false,
      head: '000101',
      oldest: '000101',
      messages:
        request.after != null && request.after >= '000101'
          ? []
          : [
              {
                topicID: request.topicID,
                sequenceID: '000101',
                senderDID: 'relay',
                payload,
                receivedAt: 1,
              },
            ],
    }))
    const access = testHandleAccess({
      handle: () => f.member.handle,
      adopt: () => {
        throw new Error('poison must not adopt')
      },
      persist: async () => {
        throw new Error('poison must not persist MLS')
      },
    })
    const mls = createGroupMLS({
      ...testGroupMLSDependencies(access, store.control),
      identity: f.member.identity,
      entrySlot: f.member.slot,
    })
    const onStrand = vi.fn()
    const onRecovery = vi.fn()
    const deliverWelcome = vi.fn(async () => {})
    const peer = createGroupPeer({
      sourceWire: createMemorySourceWire(),
      completion: createTestCompletion(store.control.key),
      openedDeliveryContext,
      hub,
      crypto: createGroupCrypto({ access }),
      mls,
      control: store.control,
      prepareBuild: bindDurableClock(Reflect.get(store.control, durableClockOf), async () => {
        throw new Error('must retain the saved slot')
      }),
      validation: f.port,
      readEvidence: store.readEvidence,
      adopt: bindDurableClock(Reflect.get(store.control, durableClockOf), async () => 'moved'),
      deliverWelcome,
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      appOutbox: createMemoryAppOutbox(),
      appPublication: {
        assertRoot: () => {},
        snapshot: async () => null,
        prepare: async () => {
          throw new Error('This control fixture has no application publisher')
        },
      },
      appOutboxLimit: 16,
      localDID: f.member.identity.id,
      protocols: {},
      handlers: {},
      onStrand,
      onRecovery,
    })
    try {
      await peer.replay()
      const after = await store.control.load()
      expect(after.cursor).toMatchObject({ position: '000101', epoch: f.built.epoch })
      expect(after.cursor?.stranded).toBeUndefined()
      expect(after.strand).toBeNull()
      expect(after.forkHalt).toBeNull()
      expect(after.controlHold?.reason).not.toBe('unsupported-version')
      expect(after.commitOnce).toEqual({
        ...before.commitOnce,
        skipped: true,
        retryForbidden: false,
        reported: true,
      })
      expect(after.operations).toEqual(before.operations)
      expect(after.outcomes).toEqual(expect.arrayContaining(before.outcomes))
      expect(
        after.outcomes.some((row) => row.opID === f.built.opID && row.kind === 'unknown'),
      ).toBe(true)
      expect(after.welcomes).toEqual([])
      expect(deliverWelcome).toHaveBeenCalledWith(before.welcomes[0])
      expect(after.applied).toEqual(before.applied)
      expect(after.responses).toEqual(before.responses)
      expect(onStrand).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'unknown-version',
          confidence: 'claimed',
          diagnostic: 'upgrade-required',
        }),
      )
      expect(onRecovery).not.toHaveBeenCalled()
      expect(deliverWelcome).toHaveBeenCalledOnce()
      expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
    } finally {
      await peer.dispose()
    }
  },
)

test.each(['ordinary', 'validation-shaped'] as const)(
  'provider construction errors preserve identity during direct validation: %s',
  async (kind) => {
    const fault =
      kind === 'ordinary' ? new Error('provider offline') : new ValidationError('Invalid signature')
    const f = await fixture({
      cryptoProvider: {
        getCiphersuiteImpl: async () => {
          throw fault
        },
      },
    })
    const validation = await f.port.restoreValidation(f.built)
    if (validation === null) throw new Error('missing validation')
    await expect(
      validation.validateFrame({ ...f.frame(f.built.payload), payload: f.built.payload }, f.built),
    ).rejects.toBe(fault)
    await expect(validation.verifyOwn(f.built)).rejects.toBe(fault)
    expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
  },
)

test.each(['ordinary', 'validation-shaped'] as const)(
  'entry-key provider errors preserve identity instead of becoming copy poison: %s',
  async (kind) => {
    const fault =
      kind === 'ordinary' ? new Error('exporter offline') : new ValidationError('Invalid signature')
    const f = await fixture({
      cryptoProvider: {
        getCiphersuiteImpl: async (id) => {
          const suite = await nobleCryptoProvider.getCiphersuiteImpl(id)
          return {
            ...suite,
            kdf: {
              ...suite.kdf,
              expand: async (secret, info, length) => {
                if (new TextDecoder().decode(info).includes('kumiai/ledger-entries/v1')) throw fault
                return suite.kdf.expand(secret, info, length)
              },
            },
          }
        },
      },
    })
    const ledger = await publicLedger(f)
    const validation = await f.port.restoreValidation(f.built)
    if (validation === null) throw new Error('missing validation')
    await expect(validation.validateFrame(ledger.frame, f.built)).rejects.toBe(fault)
    expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
  },
)

test('own candidate provider errors escape without manufacturing an own-copy failure', async () => {
  const f = await fixture()
  const fault = new Error('candidate storage offline')
  const port = createControlValidationPort({
    identity: f.member.identity,
    options: {},
    restoreCandidate: async () => {
      throw fault
    },
  })
  const validation = await port.restoreValidation(f.built)
  if (validation === null) throw new Error('missing validation')
  await expect(
    validation.validateFrame({ ...f.frame(f.built.payload), payload: f.built.payload }, f.built),
  ).rejects.toBe(fault)
  expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
})

test.each([
  'malformed',
  'handshake-version',
  'commit-version',
  'resolver-authentication',
  'resolver-malformed',
  'resolver-missing',
  'own-copy',
  'own-blob-version',
] as const)(
  'direct delivered %s diagnostic preserves saved work without a safety sink',
  async (kind) => {
    const f = await fixture()
    const ledger = await publicLedger(f)
    let payload: Uint8Array = ledger.frame.payload.slice()
    const expected = {
      malformed: { kind: 'invalid', reason: 'malformed' },
      'handshake-version': { kind: 'unavailable', reason: 'unsupported-version' },
      'commit-version': { kind: 'unavailable', reason: 'unsupported-version' },
      'resolver-authentication': { kind: 'invalid', reason: 'authentication' },
      'resolver-malformed': { kind: 'invalid', reason: 'malformed' },
      'resolver-missing': { kind: 'unavailable', reason: 'resolver' },
      'own-copy': { kind: 'unavailable', reason: 'unexplained-own' },
      'own-blob-version': { kind: 'valid', own: true },
    }[kind]
    if (kind === 'malformed') payload = new Uint8Array()
    else if (kind === 'handshake-version') payload[2] = 99
    else if (kind === 'commit-version') {
      const commitFrame = encodeCommitFrame({
        commit: ledger.commit,
        sealedEntries: new Uint8Array(),
      })
      commitFrame[0] = 99
      payload = encodeHandshakeFrame({ kind: HANDSHAKE_KIND.commit, payload: commitFrame })
    } else if (kind === 'own-blob-version') {
      const commit = decodeCommitFrame(decodeHandshakeFrame(f.built.payload).payload).commit
      payload = encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array([99]) }),
      })
    } else if (kind === 'own-copy') {
      const own = (await commitKeyRotation(f.member.handle)).commitMessage
      payload = f.frame(own).payload
    } else {
      const key = await deriveEntryKey({ handle: f.member.handle })
      const entries =
        kind === 'resolver-malformed'
          ? new Uint8Array([1])
          : encodeLedgerEntries(kind === 'resolver-missing' ? [] : [ledger.token])
      const sealed = sealEntries({ key, entries })
      key.fill(0)
      if (kind === 'resolver-authentication')
        sealed[sealed.length - 1] = (sealed[sealed.length - 1] ?? 0) ^ 1
      payload = encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit: ledger.commit, sealedEntries: sealed }),
      })
    }
    const validation = await f.port.restoreValidation(f.built)
    expect(await validation?.validateFrame({ ...ledger.frame, payload }, f.built)).toMatchObject(
      expected,
    )
    const searched = await validateInOrder(f, ledger.commit, f.port, payload)
    if (kind === 'handshake-version' || kind === 'commit-version')
      expect(searched.result).toEqual({ kind: 'unknown' })
    else if (kind === 'own-copy' || kind === 'resolver-missing')
      expect(searched.result.kind).toBe('unknown')
    else expect(searched.result.kind).toBe('first-valid')
    const control = await searched.store.control.load()
    expect(searched.haltFork).not.toHaveBeenCalled()
    expect(control.forkHalt).toBeNull()
    expect(control.recoveryUnavailable).toBeNull()
    expect(control.controlHold).toBeNull()
    expect(control.commitOnce?.payload).toEqual(f.built.payload)
    expect(control.commitOnce?.journal).toEqual(f.built.journal)
    expect(control.operations).toEqual([])
    expect(control.applied).toEqual([])
    expect(control.responses).toEqual([])
    expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
  },
)

test.each(['ordinary', 'validation-shaped'] as const)(
  'host policy errors propagate with their identity: %s',
  async (kind) => {
    const fault =
      kind === 'ordinary'
        ? new Error('policy store offline')
        : new ValidationError('Invalid signature')
    const f = await fixture({
      commitPolicy: () => {
        throw fault
      },
    })
    const competitor = (await commitKeyRotation(f.group.committer.handle)).commitMessage
    const validation = await f.port.restoreValidation(f.built)
    if (validation === null) throw new Error('missing validation')
    await expect(validation.validateFrame(f.frame(competitor), f.built)).rejects.toBe(fault)
    expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
  },
)

test.each([undefined, null])(
  'resolver rejection %s retains its diagnostic authority',
  async (failure) => {
    const f = await fixture()
    const ledger = await publicLedger(f)
    const validation = await f.port.restoreValidation(f.built)
    const open = vi.spyOn(entryCrypto, 'openEntries').mockImplementation(() => {
      throw failure
    })
    try {
      expect(await validation?.validateFrame(ledger.frame, f.built)).toEqual({
        kind: 'unavailable',
        reason: 'resolver',
      })
      expect(open).toHaveBeenCalled()
      expect(encodeClientState(f.member.handle.state)).toEqual(f.state)
    } finally {
      open.mockRestore()
    }
  },
)

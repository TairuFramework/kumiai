import {
  commitKeyRotation,
  decodeClientState,
  encodeClientState,
  GroupRestoreError as InvalidCandidateError,
  removeMember,
  restoreGroup,
} from '@kumiai/mls'
import {
  type AdoptionWrite,
  asLogPosition,
  type ControlSlot,
  digestAppliedCommit,
  durableClockOf,
  encodeCommitFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  type Operation,
  type OwnOccurrence,
} from '@kumiai/rpc'
import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'
import { expect } from 'vitest'

import { createControlAdoptionPort } from '../../src/control-adoption.js'
import { encodeControlJournal } from '../../src/control-journal.js'
import { createRealGroup } from './real-group.js'
import { createTransactionalAccess, createTransactionalStore } from './transactional-access.js'

export async function controlAdoptionFixture(evictingRemoval = false, framed = false) {
  const group = await createRealGroup(1, 'control-adoption')
  const member = evictingRemoval ? group.committer : group.members[0]
  if (member === undefined) throw new Error('missing member')
  if (evictingRemoval) {
    member.handle = await restoreGroup({
      state: structuredClone(member.handle.state),
      credential: member.handle.credential,
      ledgerEntries: member.handle.ledgerTokens,
      options: { keyRetention: { retainKeysForEpochs: 1 } },
    })
    for (let i = 0; i < 2; i++) member.handle = (await commitKeyRotation(member.handle)).newGroup
  }
  const store = createTransactionalStore(member.handle, {
    anchor: { epoch: Number(member.handle.epoch), secret: new Uint8Array(32).fill(9) },
    pending: {
      epochBefore: Number(member.handle.epoch),
      epochAfter: Number(member.handle.epoch) + 1,
      rosterBefore: [member.identity.id],
      forced: false,
      advance: 'rotation-commit',
    },
  })
  const host = await createTransactionalAccess(member, store)
  const original = (await store.readEvidence()).source
  const target = group.members[0]
  if (target === undefined) throw new Error('Missing removal target')
  const rotation = evictingRemoval
    ? await removeMember({
        group: member.handle,
        leafIndex: target.handle.state.privatePath.leafIndex,
      })
    : await commitKeyRotation(member.handle)
  const intent: Operation & { stage: 'intent' } = {
    id: 'rotation',
    kind: 'rotation',
    revokes: false,
    body: new Uint8Array(),
    seq: 1,
    enqueuedAt: 0,
    deadline: 30_000,
    stage: 'intent',
  }
  await store.control.apply({ putOperations: [intent] }, 'enqueue')
  const source = (await store.readEvidence()).source
  const position = asLogPosition('000001')
  const payload = framed
    ? encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({
          commit: rotation.commitMessage,
          sealedEntries: new Uint8Array(),
        }),
      })
    : new Uint8Array([1, 2, 3])
  const slot: ControlSlot = {
    opID: intent.id,
    kind: intent.kind,
    revokes: intent.revokes,
    enqueuedAt: intent.enqueuedAt,
    deadline: intent.deadline,
    incarnation: 1,
    epoch: Number(member.handle.epoch),
    authenticatorBefore: member.handle.state.keySchedule.epochAuthenticator.slice(),
    head: null,
    expectedHead: null,
    publishID: 'rotation-publish',
    payload,
    payloadDigest: framed ? toB64U(sha256(payload)) : 'exact-full-payload',
    digest: framed ? digestAppliedCommit(rotation.commitMessage) : 'rotation-commit',
    bodies: [],
    welcome: null,
    journal: encodeControlJournal({
      version: 1,
      source: original,
      checkpoint: null,
      sourceState: encodeClientState(member.handle.state),
      sourceCredential: member.handle.credential,
      sourceLedger: member.handle.ledgerTokens,
      candidate: encodeClientState(rotation.newGroup.state),
    }),
  }
  const clock = Reflect.get(store, durableClockOf)
  const beforeBuild = clock.current()
  expect(await store.saveBuilt(intent, slot, source, 'build')).toBe('saved')
  expect(clock.current(), 'committed saveBuilt advances its clock').toBeGreaterThan(beforeBuild)
  const proof: OwnOccurrence = {
    source: (await store.readEvidence()).source,
    coverage: 'complete',
    position,
    payloadDigest: slot.payloadDigest,
  }
  const write: AdoptionWrite = {
    mutationID: 'landed',
    anchorLanded: 'rotation-commit',
    changes: {
      deleteOperations: [intent.id],
      commitOnce: null,
      putApplied: [
        {
          epoch: slot.epoch,
          digest: slot.digest,
          payloadDigest: slot.payloadDigest,
          sequenceID: position,
          opID: intent.id,
          removed: false,
        },
      ],
      cursor: { position, epoch: slot.epoch + 1 },
      putOutcomes: [{ id: 'landed-fact', opID: intent.id, at: 100, kind: 'landed', position }],
    },
  }
  const restoreCandidate = async (bytes: Uint8Array) => {
    const state = decodeClientState(bytes)
    if (state === undefined) throw new InvalidCandidateError('invalid candidate')
    return restoreGroup({
      state,
      credential: member.handle.credential,
      ledgerEntries: member.handle.ledgerTokens,
      options: {
        resolveLedgerEntries: member.slot.resolve,
        keyRetention: member.handle.context.clientConfig?.keyRetentionConfig,
      },
    })
  }
  const port = createControlAdoptionPort({
    access: host.access,
    control: store.control,
    restoreCandidate,
  })
  const expected = async () => ({ ...(await store.readEvidence()).source, occurrence: proof })
  return { store, host, slot, proof, write, port, expected, rotation, member, restoreCandidate }
}

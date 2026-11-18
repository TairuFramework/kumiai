import type { AdmissionContext } from '../../src/admission.js'
import { forkEventID, recoveryUnavailableEventID } from '../../src/control/safety.js'
import type { ControlSlot, Operation } from '../../src/control/types.js'
import { asLogPosition } from '../../src/cursor.js'
import { durableClockOf } from '../../src/durable-clock.js'
import { createMemoryGroupMLS, encodeMemoryControlJournal } from './memory-group-mls.js'
import { memoryOperationHost } from './peer.js'

export async function memorySafetyHost(did: string, progress = false) {
  const mls = createMemoryGroupMLS({
    recoverySecret: new Uint8Array(32).fill(73),
    localDID: did,
    storageID: did,
    ...(progress ? { epoch: 2, retainKeysForEpochs: 1 } : {}),
  })
  if (progress) {
    mls.setReceiveState(new Uint8Array([1]))
    await mls.adopt(mls.buildCommit())
    mls.setReceiveState(new Uint8Array([1]))
  }
  await mls.persistInitialState()
  const host = memoryOperationHost(mls)
  let cryptoCalls = 0
  const build = host.build
  host.build = async (op) => {
    cryptoCalls++
    return build(op)
  }
  const intent: Operation & { stage: 'intent' } = {
    id: 'rotation',
    kind: 'ledger',
    revokes: false,
    body: new TextEncoder().encode(JSON.stringify({ tokens: [] })),
    seq: 1,
    enqueuedAt: 0,
    deadline: Number.MAX_SAFE_INTEGER,
    stage: 'intent',
  }
  await host.control.apply({ putOperations: [intent] }, 'intent')
  const source = await mls.readRecoverySource()
  const before = mls.serializeState()
  const candidate = await host.build(intent)
  const slot: ControlSlot = {
    ...candidate,
    opID: intent.id,
    kind: intent.kind,
    revokes: intent.revokes,
    enqueuedAt: intent.enqueuedAt,
    deadline: intent.deadline,
    payload: candidate.commit,
    payloadDigest: 'prepared-payload',
    expectedHead: null,
    head: null,
    publishID: 'prepared',
    journal: encodeMemoryControlJournal({
      source,
      sourceState: before,
      candidate: candidate.journal,
    }),
  }
  const prepareAdoption = async () => {
    if (
      (await host.saveBuilt(intent, slot, (await host.readEvidence()).source, 'build')) !== 'saved'
    )
      throw new Error('Invalid build')
    const proof = {
      source: (await host.readEvidence()).source,
      coverage: 'complete' as const,
      position: asLogPosition('1'),
      payloadDigest: slot.payloadDigest,
    }
    return (admission?: AdmissionContext) =>
      host.readEvidence().then((evidence) =>
        host.adopt(
          slot.journal,
          { ...evidence.source, occurrence: proof },
          {
            mutationID: 'adopt',
            changes: {
              commitOnce: null,
              deleteOperations: [intent.id],
              putOutcomes: [
                {
                  id: 'own-final',
                  opID: intent.id,
                  at: 1,
                  kind: 'landed',
                  position: proof.position,
                },
              ],
              putApplied: [
                {
                  epoch: slot.epoch,
                  digest: slot.digest,
                  payloadDigest: slot.payloadDigest,
                  sequenceID: proof.position,
                  opID: intent.id,
                  removed: false,
                },
              ],
              cursor: { position: proof.position, epoch: slot.epoch + 1 },
            },
          },
          admission,
        ),
      )
  }
  return {
    clock: Reflect.get(mls, durableClockOf),
    mls,
    host,
    commitDigest: slot.digest,
    prepareAdoption,
    prepareBuild: () =>
      host.prepareBuild(intent, async () => ({
        payload: slot.payload,
        expectedHead: null,
        publishID: 'prepared',
      })),
    saveBuilt: () =>
      host
        .readEvidence()
        .then((evidence) => host.saveBuilt(intent, slot, evidence.source, 'save-built')),
    hold: async (reason: 'fork-halted' | 'spent-set-corrupt' | 'recovery-unavailable') => {
      if (reason === 'spent-set-corrupt')
        throw new Error('Spent condition requires checkpoint storage')
      const key = host.control.key
      await host.control.apply(
        reason === 'fork-halted'
          ? {
              forkHalt: {
                eventID: forkEventID(key),
                detectedAt: 1,
                evidence: {
                  kind: 'unexplained-own-commit',
                  epoch: slot.epoch,
                  position: '1',
                  digest: 'foreign',
                },
              },
            }
          : {
              recoveryUnavailable: {
                ...key,
                id: recoveryUnavailableEventID(key),
                kind: 'group:recovery-unavailable',
                reason: 'trust-unreadable',
              },
            },
        'hold',
      )
    },
    snapshot: () => mls.database().snapshot(did),
    cryptoCalls: () => cryptoCalls,
  }
}

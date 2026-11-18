import type { GroupHandle } from '@kumiai/mls'
import { decodeClientState, restrictCommitAuthoring } from '@kumiai/mls'
import type { ControlAdoptionPort, ControlStore } from '@kumiai/rpc'
import {
  controlOccurrenceCoverage,
  controlOwnConsumptionAllowed,
  controlSafetyHeld,
  EvictionRefused,
  SavedControlCompatibilityError,
} from '@kumiai/rpc'

import type { HandleAccess, UnmanagedControlHandleAccess } from './access.js'
import { controlCompatible } from './control-compat.js'
import { decodeControlJournal } from './control-journal.js'
import { propagateDurableClock } from './durable-clock.js'
import { requireEvictionFencing } from './eviction-fencing.js'
import { handleEvicts } from './eviction-report.js'
import { sameStoredValue } from './memory-incarnation-stores.js'
import { admissionAccess } from './registry/admission-configuration.js'
import { controlCommands } from './registry/source-control-commands.js'
import { trackEvictionAdmission } from './submission-tracker.js'
import { assertNotTerminal } from './terminal-admission.js'

type StandaloneAdoptionParams = {
  access: UnmanagedControlHandleAccess
  control: ControlStore
  /** Accept host journals and the library envelope decoded by decodeAutoRotationCandidate. */
  restoreCandidate: (candidate: Uint8Array) => Promise<GroupHandle>
}
export function createControlAdoptionPort(
  params: StandaloneAdoptionParams | { access: HandleAccess; control: ControlStore },
): ControlAdoptionPort {
  const clocked = propagateDurableClock({}, [params.access, params.control])
  const finish = (port: ControlAdoptionPort) => {
    propagateDurableClock(port.adopt, [clocked])
    return propagateDurableClock(port, [clocked])
  }
  const commands = controlCommands(params.access)
  if (commands !== undefined)
    return finish({
      adopt: (journal, expected, write, admission) =>
        commands.execute('control.adopt', [journal, expected, write], {
          now: Date.now(),
          admission,
        }),
    })
  if (!('restoreCandidate' in params) || !('replace' in params.access))
    throw new TypeError('Standalone adoption requires unmanaged access')
  return finish(createStandaloneAdoptionPort(params as StandaloneAdoptionParams))
}
function createStandaloneAdoptionPort(params: StandaloneAdoptionParams): ControlAdoptionPort {
  return {
    async adopt(bytes, expected, write, admission) {
      requireEvictionFencing(params.access, 'replace')
      const held = await params.access.readControl(async (scope) =>
        controlSafetyHeld(await scope.loadControl(params.control)),
      )
      if (held !== null) return 'moved'
      const journal = decodeControlJournal(bytes)
      const proof = expected.occurrence
      if (
        !sameStoredValue(expected.key, params.control.key) ||
        !sameStoredValue(journal.source.key, expected.key) ||
        !sameStoredValue(proof.source.key, expected.key) ||
        !sameStoredValue(proof.source.identity, journal.source.identity) ||
        (proof.coverage !== 'complete' && proof.coverage !== 'incomplete')
      )
        return 'moved'
      assertNotTerminal(params.access)
      const candidate = restrictCommitAuthoring(await params.restoreCandidate(journal.candidate))
      if (
        candidate.groupID !== expected.key.groupID ||
        (journal.candidateAuthenticator !== undefined &&
          !sameStoredValue(
            candidate.state.keySchedule.epochAuthenticator,
            journal.candidateAuthenticator,
          ))
      )
        return 'moved'
      const captured = await params.access.readControl(async (scope) => ({
        source: scope.source,
        snapshot: await scope.loadControl(params.control),
      }))
      const lastMutation = await params.control.lastMutation()
      let result: 'installed' | 'noop' | 'moved' = 'moved'
      let evicts = false
      const tracker = trackEvictionAdmission(admission)
      try {
        await params.access.replace(
          candidate,
          () => ({ ...write, expected: { ...expected, journal: bytes } }),
          async (current, source) => {
            const sourceState = decodeClientState(journal.sourceState)
            if (
              !sameStoredValue(source.key, expected.key) ||
              !sameStoredValue(source.identity, expected.identity) ||
              !sameStoredValue(source.key, captured.source.key) ||
              !sameStoredValue(source.identity, captured.source.identity)
            )
              return false
            const snapshot = captured.snapshot
            if (
              controlSafetyHeld(snapshot) !== null ||
              snapshot.strand !== null ||
              snapshot.cursor?.stranded === true ||
              snapshot.controlHold !== null
            )
              return false
            const installed =
              current.epoch === candidate.epoch &&
              sameStoredValue(
                current.state.keySchedule.epochAuthenticator,
                candidate.state.keySchedule.epochAuthenticator,
              )
            if (installed) {
              const row = snapshot.applied.find(
                (row) => row.epoch === journal.source.identity?.epoch,
              )
              if (
                (row?.payloadDigest === proof.payloadDigest &&
                  row?.sequenceID === proof.position) ||
                lastMutation === write.mutationID
              )
                result = 'noop'
              return false
            }
            if (sourceState === undefined) return false
            const slot = snapshot.commitOnce
            if (
              !sameStoredValue(source.identity, journal.source.identity) ||
              slot === null ||
              slot.payloadDigest !== proof.payloadDigest ||
              !sameStoredValue(slot.journal, bytes) ||
              slot.head !== journal.checkpoint ||
              proof.coverage !== controlOccurrenceCoverage(snapshot, slot, proof.position) ||
              !controlOwnConsumptionAllowed(snapshot, proof, write.changes)
            )
              return false
            if (!controlCompatible(sourceState, current.state, journal.referencedProposals))
              throw new SavedControlCompatibilityError(
                'Recognised own occurrence has an incompatible saved candidate',
              )
            evicts = handleEvicts(current, candidate, 'own')
            result = 'installed'
            return true
          },
          admissionAccess(params.access).mode === 'portable-obligated'
            ? tracker.admission
            : admission,
        )
        if (evicts && admissionAccess(params.access).mode === 'portable-obligated')
          tracker.assertComplete()
      } catch (error) {
        if (error instanceof EvictionRefused)
          return {
            applied: false,
            advanced: false,
            prerequisite: { kind: 'app-drain', report: error.report },
          }
        if (
          error instanceof Error &&
          ['RevisionConflictError', 'ControlAdoptionMovedError'].includes(error.name)
        )
          return 'moved'
        throw error
      } finally {
        tracker.settle()
      }
      return result
    },
  }
}

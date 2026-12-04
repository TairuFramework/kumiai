import type { DefaultProposal, MlsContext } from 'ts-mls'
import {
  encode,
  type KeyPackage,
  mlsMessageEncoder,
  type PrivateKeyPackage,
  type Welcome,
  wireformats,
} from 'ts-mls'

import type { ClientState } from '../../src/codec.js'
import { decodeEnvelope, encodeEnvelope } from '../../src/engine/codec.js'
import type { EngineProposal } from '../../src/engine/commit.js'
import { encodePrivatePackage, encodePublicPackage } from '../../src/engine/key-package-codec.js'
import type { HandshakeReservation } from '../../src/engine/state.js'
import { type TreeView, treeView } from '../../src/engine/tree.js'
import {
  GroupHandle,
  type GroupHandleParams,
  type RestoreGroupParams,
  restoreGroup,
} from '../../src/group.js'
import type { KeyPackageBundle } from '../../src/types.js'

export type TestCheckpoint = {
  state: ClientState
  reservation: HandshakeReservation | null
}

export function engineState(handle: GroupHandle): ClientState {
  return handle.state
}

export function engineContext(handle: GroupHandle): MlsContext {
  return handle.context
}

function withReservation(checkpoint: TestCheckpoint): ClientState {
  const { handshakeReservation: _reservation, ...state } = checkpoint.state
  return checkpoint.reservation == null
    ? state
    : { ...state, handshakeReservation: checkpoint.reservation }
}

export function restoreFromState(
  params: RestoreGroupParams & { reservation?: HandshakeReservation | null },
): Promise<GroupHandle> {
  return restoreGroup({
    ...params,
    state:
      params.reservation === undefined
        ? params.state
        : withReservation({
            state: params.state,
            reservation: params.reservation,
          }),
  })
}

export function constructFromEngine(
  params: GroupHandleParams & { reservation?: HandshakeReservation | null },
): Promise<GroupHandle> {
  return GroupHandle.create({
    ...params,
    state:
      params.reservation === undefined
        ? params.state
        : withReservation({
            state: params.state,
            reservation: params.reservation,
          }),
  })
}

export function encodeEngine(checkpoint: TestCheckpoint): Uint8Array {
  return encodeEnvelope(withReservation(checkpoint))
}

export function decodeEngine(bytes: Uint8Array): TestCheckpoint | undefined {
  const state = decodeEnvelope(bytes)
  return state === undefined
    ? undefined
    : { state, reservation: state.handshakeReservation ?? null }
}

export function engineCheckpoint(handle: GroupHandle): TestCheckpoint {
  const state = engineState(handle)
  return { state, reservation: state.handshakeReservation ?? null }
}

export {
  decodePrivatePackage as enginePrivatePackage,
  decodePublicPackage as engineKeyPackage,
  encodePublicPackage as publicPackageBytes,
} from '../../src/engine/key-package-codec.js'

export function bundleBytes(bundle: {
  publicPackage: KeyPackage
  privatePackage: PrivateKeyPackage
  ownerDID: string
}): KeyPackageBundle {
  return {
    publicPackage: encodePublicPackage(bundle.publicPackage),
    privatePackage: encodePrivatePackage(bundle.privatePackage),
    ownerDID: bundle.ownerDID,
  }
}

export function welcomeBytes(welcome: Welcome): Uint8Array {
  return encode(mlsMessageEncoder, { version: 1, wireformat: wireformats.mls_welcome, welcome })
}

export function treeSnapshot(tree: ClientState['ratchetTree']): TreeView {
  // The projection reads only the public tree, so synthetic candidate trees need no secrets.
  return treeView({ ratchetTree: tree } as ClientState)
}

export function commitProposals(proposals: Array<DefaultProposal>): Array<EngineProposal> {
  return proposals.map((proposal) => {
    if (proposal.proposalType === 1)
      return { kind: 'add', keyPackage: encodePublicPackage(proposal.add.keyPackage) }
    if (proposal.proposalType === 3) return { kind: 'remove', removed: proposal.remove.removed }
    throw new Error('Unsupported explicit commit proposal')
  })
}

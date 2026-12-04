import type { ClientState, DefaultProposal, MlsContext } from 'ts-mls'
import {
  encode,
  type KeyPackage,
  mlsMessageEncoder,
  type PrivateKeyPackage,
  type Welcome,
  wireformats,
} from 'ts-mls'

import { decodeEnvelope, encodeEnvelope } from '../../src/engine/codec.js'
import type { EngineProposal } from '../../src/engine/commit.js'
import { handleInternals } from '../../src/engine/handle-internals.js'
import { encodePrivatePackage, encodePublicPackage } from '../../src/engine/key-package-codec.js'
import type {
  EngineCheckpoint,
  EngineContext,
  EngineState,
  HandshakeReservation,
} from '../../src/engine/state.js'
import { type TreeView, treeView } from '../../src/engine/tree.js'
import type { GroupHandle } from '../../src/group.js'
import { resolveMlsContext } from '../../src/group-context.js'
import { createGroupHandle, type GroupHandleParams } from '../../src/group-handle.js'
import type { GroupOptions, KeyPackageBundle, YieldOptions } from '../../src/types.js'

export type TestCheckpoint = {
  state: ClientState
  reservation: HandshakeReservation | null
}

export function engineState(handle: GroupHandle): ClientState {
  return handleInternals(handle).checkpoint().state as ClientState
}

export function engineContext(handle: GroupHandle): MlsContext {
  return handleInternals(handle).context() as MlsContext
}

type RestoreGroupParams = YieldOptions & {
  state: ClientState
  credential: GroupHandleParams['credential']
  ledgerEntries?: Array<string>
  options?: GroupOptions
}

export async function restoreFromState(
  params: RestoreGroupParams & { reservation?: HandshakeReservation | null },
): Promise<GroupHandle> {
  const group = await createGroupHandle({
    ...params.options,
    yield: params.yield,
    state: params.state as EngineState,
    reservation: params.reservation,
    credential: params.credential,
    context: await resolveMlsContext(params.options),
  })
  await group.applyLedgerEntries(params.ledgerEntries ?? [], params)
  return group
}

export function constructFromEngine(
  params: Omit<GroupHandleParams, 'state' | 'context'> & {
    state: ClientState
    context: MlsContext
    reservation?: HandshakeReservation | null
  },
): Promise<GroupHandle> {
  return createGroupHandle({
    ...params,
    state: params.state as EngineState,
    context: params.context as EngineContext,
  })
}

export function encodeEngine(checkpoint: TestCheckpoint): Uint8Array {
  return encodeEnvelope(checkpoint as EngineCheckpoint)
}

export function decodeEngine(bytes: Uint8Array): TestCheckpoint | undefined {
  return decodeEnvelope(bytes) as TestCheckpoint | undefined
}

export function engineCheckpoint(handle: GroupHandle): TestCheckpoint {
  return handleInternals(handle).checkpoint() as TestCheckpoint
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
  return treeView({ ratchetTree: tree } as ClientState as EngineState)
}

export function commitProposals(proposals: Array<DefaultProposal>): Array<EngineProposal> {
  return proposals.map((proposal) => {
    if (proposal.proposalType === 1)
      return { kind: 'add', keyPackage: encodePublicPackage(proposal.add.keyPackage) }
    if (proposal.proposalType === 3) return { kind: 'remove', removed: proposal.remove.removed }
    throw new Error('Unsupported explicit commit proposal')
  })
}

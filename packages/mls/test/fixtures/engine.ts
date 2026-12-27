import {
  type ClientState,
  type DefaultProposal,
  encode,
  type KeyPackage,
  type MlsContext,
  mlsMessageEncoder,
  type PrivateKeyPackage,
  type Welcome,
  wireformats,
} from 'ts-mls'

import { advanceTokenSet, citedTokenDigests, type TokenSet } from '../../src/capability-tokens.js'
import { decodeEnvelope, encodeEnvelope } from '../../src/engine/codec.js'
import type { EngineProposal } from '../../src/engine/commit.js'
import { deriveEngineContext } from '../../src/engine/group-context.js'
import { handleInternals } from '../../src/engine/handle-internals.js'
import { encodePrivatePackage, encodePublicPackage } from '../../src/engine/key-package-codec.js'
import {
  type NativeContext as EngineContext,
  type NativeState as EngineState,
  nativeContext,
  nativeState,
} from '../../src/engine/native-state.js'
import type { HandshakeReservation } from '../../src/engine/state.js'
import { type TreeView, treeView } from '../../src/engine/tree.js'
import type { GroupHandle } from '../../src/group.js'
import { deviceDenyHolderFor, resolveMLSContext } from '../../src/group-context.js'
import type { LedgerLogEntry } from '../../src/group-handle.js'
import { createGroupHandle, emitterOf, type GroupHandleParams } from '../../src/group-handle.js'
import { treeBindings } from '../../src/group-tokens.js'
import type { GroupOptions, KeyPackageBundle, YieldOptions } from '../../src/types.js'
import { fixtureLookup } from './capability-tokens.js'
import { fixtureResolveControllerChain } from './controller-head.js'

export type TestCheckpoint = {
  recoveryReceipts: Array<Uint8Array>
  state: EngineState
  reservation: HandshakeReservation | null
}

export function engineState(handle: GroupHandle): ClientState {
  return nativeState(handleInternals(handle).checkpoint().state)
}

export function engineContext(handle: GroupHandle): MlsContext {
  const holder = deviceDenyHolderFor(handleInternals(handle).context())
  if (holder != null) holder.tokens = fixtureLookup
  return nativeContext(handleInternals(handle).context())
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
    resolveControllerChain: fixtureResolveControllerChain,
    ...params.options,
    capabilityTokenHistory: new Map(
      [...params.state.historicalReceiverData.keys()].map((epoch) => [epoch, fixtureLookup().held]),
    ),
    capabilityTokens: fixtureLookup().held,
    yield: params.yield,
    state: params.state as EngineState,
    recoveryReceipts: [],
    reservation: params.reservation,
    credential: params.credential,
    context: nativeContext(
      nativeContext(
        await resolveMLSContext({
          resolveControllerChain: fixtureResolveControllerChain,
          ...params.options,
        }),
      ),
    ),
  })
  await group.applyLedgerEntries(params.ledgerEntries ?? [], params)
  return group
}

export function constructFromEngine(
  params: Omit<GroupHandleParams, 'state' | 'context' | 'recoveryReceipts'> & {
    recoveryReceipts?: Array<Uint8Array>
    state: ClientState
    context: MlsContext
    reservation?: HandshakeReservation | null
  },
): Promise<GroupHandle> {
  return createGroupHandle({
    resolveControllerChain: fixtureResolveControllerChain,
    capabilityTokens: fixtureLookup().held,
    recoveryReceipts: [],
    ...params,
    state: params.state as EngineState,
    context: params.context as EngineContext,
  })
}

export function encodeEngine(checkpoint: {
  state: ClientState
  reservation: HandshakeReservation | null
  recoveryReceipts?: Array<Uint8Array>
}): Uint8Array {
  return encodeEnvelope({
    recoveryReceipts: [],
    ...checkpoint,
    state: checkpoint.state as EngineState,
  })
}

export function decodeEngine(bytes: Uint8Array): TestCheckpoint | undefined {
  const checkpoint = decodeEnvelope(bytes)
  return checkpoint == null ? undefined : { ...checkpoint, state: nativeState(checkpoint.state) }
}

export function engineCheckpoint(handle: GroupHandle): TestCheckpoint {
  const checkpoint = handleInternals(handle).checkpoint()
  return Object.assign(checkpoint, { state: nativeState(checkpoint.state) })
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
  return treeView({ ratchetTree: tree } as EngineState)
}

export function commitProposals(proposals: Array<DefaultProposal>): Array<EngineProposal> {
  return proposals.map((proposal) => {
    if (proposal.proposalType === 1)
      return { kind: 'add', keyPackage: encodePublicPackage(proposal.add.keyPackage) }
    if (proposal.proposalType === 3) return { kind: 'remove', removed: proposal.remove.removed }
    throw new Error('Unsupported explicit commit proposal')
  })
}

export type ReconstructGroupParams = {
  capabilityTokens?: Array<string>
  group: GroupHandle
  state: EngineState
  options?: YieldOptions
}

export type FixtureStateTokensParams = {
  state: ClientState
  ledger: ReadonlyArray<LedgerLogEntry>
  available: TokenSet
}

export function fixtureStateTokens({
  state,
  ledger,
  available,
}: FixtureStateTokensParams): TokenSet {
  return advanceTokenSet({
    held: available,
    carried: new Map(),
    cited: citedTokenDigests({
      leaves: treeBindings(treeView(state as EngineState)),
      ledger: [...ledger],
    }),
  })
}

export async function reconstructGroup({
  group,
  state,
  options,
}: ReconstructGroupParams): Promise<GroupHandle> {
  return createGroupHandle({
    resolveControllerChain: fixtureResolveControllerChain,
    capabilityTokenHistory: group.capabilityTokenHistory,
    capabilityTokens: fixtureStateTokens({
      state,
      ledger: group.ledger,
      available: new Map([...fixtureLookup().held, ...group.capabilityTokens]),
    }),
    state,
    recoveryReceipts: group.recoveryReceipts,
    credential: group.credential,
    context: deriveEngineContext({
      source: handleInternals(group).context(),
      anchor: group.anchor,
      options: {
        crypto: group.crypto,
      },
    }),
    events: emitterOf(group),
    crypto: group.crypto,
    yield: options?.yield,
    ledger: group.ledger,
    commitPolicy: group.commitPolicy,
    resolveLedgerEntries: group.resolveLedgerEntries,
    onLedgerEntries: group.onLedgerEntries,
    speculative: true,
  })
}

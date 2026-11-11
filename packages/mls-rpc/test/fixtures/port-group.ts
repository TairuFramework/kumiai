import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  decodeClientState,
  encodeClientState,
  type GroupHandle,
  ledgerEntryDigest,
  signLedgerEntry,
} from '@kumiai/mls'

import type { UnmanagedHandleAccess } from '../../src/access.js'
import {
  buildRealCommit,
  buildRealExternalCommit,
  buildRealRotation,
  buildRealUnavailableCommit,
  createRealGroup,
  type RealGroup,
} from './real-group.js'
import { registryHandle } from './registry-welcome.js'
import {
  frameMemoryCommit,
  MemoryControlHandle,
  memoryModel,
  restoreMemoryControlHandle,
} from './sealed-memory-mls.js'

const { encodeMemoryCommit, tagMemoryCommit } = (await import(
  new URL('../../../rpc/test/fixtures/memory-group-mls.ts', import.meta.url).href
)) as {
  encodeMemoryCommit(
    epoch: number,
    did: string,
    entries: Array<string>,
    options: Record<string, unknown>,
  ): Uint8Array
  tagMemoryCommit(commit: Uint8Array, authenticator: Uint8Array): Uint8Array
}

export type PortMode = 'real-mls' | 'double'

export async function createPortGroup(
  mode: PortMode,
  size: number,
  id: string,
  identities: Array<OwnIdentity> = [],
) {
  const group = await createRealGroup(size, id, identities)
  for (const member of [group.committer, ...group.members]) {
    member.handle = await registryHandle({
      mode,
      handle: member.handle,
      options: {
        resolveLedgerEntries: member.slot.resolve,
        keyRetention: { retainKeysForEpochs: 4 },
      },
    })
  }
  return group
}

export async function buildPortCommit(
  mode: PortMode,
  group: RealGroup,
  options: { removes?: number; adds?: boolean } = {},
) {
  if (mode === 'real-mls') return buildRealCommit(group, options)
  const state = decodeClientState(encodeClientState(group.committer.handle.state))
  if (state === undefined) throw new Error('Missing memory author state')
  const next = await restoreMemoryControlHandle({
    state,
    credential: group.committer.handle.credential,
    ledgerEntries: group.committer.handle.ledgerTokens,
    options: {
      resolveLedgerEntries: group.resolveLedgerEntries,
      keyRetention: { retainKeysForEpochs: 4 },
    },
  })
  const model = memoryModel(next)
  const bodies =
    options.removes === undefined
      ? [
          await signLedgerEntry({
            identity: group.committer.identity,
            entry: {
              groupID: group.committer.handle.groupID,
              type: 'note',
              subject: group.committer.identity.id,
              value: crypto.randomUUID(),
            },
          }),
        ]
      : []
  for (const body of bodies) group.bodies.set(ledgerEntryDigest(body), body)
  const removed = options.removes === undefined ? undefined : group.members[options.removes]
  if (options.removes !== undefined && removed === undefined)
    throw new Error('Missing removal member')
  const commit = frameMemoryCommit(
    model.buildCommit(bodies, {
      ...(removed === undefined ? {} : { removes: [removed.identity.id] }),
      ...(options.adds === true ? { adds: [randomIdentity().id] } : {}),
    }),
    group.committer.handle.groupID,
  )
  await model.adopt(commit)
  group.committer.handle = next
  return commit
}

export async function buildPortRotation(mode: PortMode, handle: GroupHandle) {
  return mode === 'real-mls'
    ? buildRealRotation(handle)
    : frameMemoryCommit(memoryModel(handle).buildCommit(), handle.groupID)
}

export async function buildPortUnavailableCommit(mode: PortMode, group: RealGroup) {
  if (mode === 'real-mls') return buildRealUnavailableCommit(group)
  const model = memoryModel(group.committer.handle)
  return frameMemoryCommit(
    tagMemoryCommit(
      new TextEncoder().encode(
        JSON.stringify({
          epoch: model.epoch(),
          committerDID: group.committer.identity.id,
          signerDID: group.committer.identity.id,
          entryIDs: [],
          missingProposal: true,
        }),
      ),
      model.authenticator(),
    ),
    group.committer.handle.groupID,
  )
}

export async function buildPortExternalCommit(
  mode: PortMode,
  group: RealGroup,
  params: { rejoining: number; forgeAs: string },
) {
  if (mode === 'real-mls') return buildRealExternalCommit(group, params)
  const member = group.members[params.rejoining]
  if (member === undefined) throw new Error('Missing external member')
  const model = memoryModel(group.committer.handle)
  const options = { external: true, authenticator: model.authenticator() }
  return {
    genuine: frameMemoryCommit(
      encodeMemoryCommit(model.epoch(), member.identity.id, [], options),
      group.committer.handle.groupID,
    ),
    forged: frameMemoryCommit(
      encodeMemoryCommit(model.epoch(), params.forgeAs, [], {
        ...options,
        signerDID: member.identity.id,
      }),
      group.committer.handle.groupID,
    ),
  }
}

export function portAccess(access: UnmanagedHandleAccess, mode: PortMode): UnmanagedHandleAccess {
  if (mode === 'real-mls') return access
  return {
    ...access,
    replace: async (next, adoption, prepare) => {
      const installed =
        next instanceof MemoryControlHandle
          ? next
          : await registryHandle({
              mode,
              handle: next,
              options: {
                keyRetention: next.context.clientConfig?.keyRetentionConfig,
                resolveLedgerEntries: next.resolveLedgerEntries,
              },
            })
      await access.replace(installed, adoption, prepare)
    },
  }
}

// These witnesses require native signed proposal/path artifacts outside the model's closed wire subset.
const nativeArtifactGroups = new Set([
  'recovery-dry-run',
  'confirmation-exporter',
  'roster-leaf-reuse',
  'roster-admission',
])
export function portMode(mode: PortMode, id: string): PortMode {
  return mode === 'double' && nativeArtifactGroups.has(id) ? 'real-mls' : mode
}

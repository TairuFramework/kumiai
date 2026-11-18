import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  createKeyPackageBundle,
  type GroupHandle,
  ledgerEntryDigest,
  signLedgerEntry,
} from '@kumiai/mls'
import { bindDurableClock, durableClockOf } from '@kumiai/rpc'
import { decode, mlsMessageDecoder, wireformats } from 'ts-mls'

import type { UnmanagedHandleAccess } from '../../src/access.js'
import { bindEvictionFencing } from '../../src/eviction-fencing.js'
import type { MemoryLeafCommit } from './memory-leaves.js'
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
  buildMemoryCommit,
  frameMemoryCommit,
  MemoryControlHandle,
  memoryModel,
} from './sealed-memory-mls.js'

const { tagMemoryCommit } = (await import(
  new URL('../../../rpc/test/fixtures/memory-group-mls.ts', import.meta.url).href
)) as {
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
  const newcomer = options.adds === true ? randomIdentity() : undefined
  const bodies =
    options.removes === undefined
      ? [
          await signLedgerEntry({
            identity: group.committer.identity,
            entry: {
              groupID: group.committer.handle.groupID,
              type: newcomer === undefined ? 'note' : 'kumiai.role',
              subject: newcomer?.id ?? group.committer.identity.id,
              value: newcomer === undefined ? crypto.randomUUID() : 'member',
            },
          }),
        ]
      : []
  for (const body of bodies) group.bodies.set(ledgerEntryDigest(body), body)
  const removed = options.removes === undefined ? undefined : group.members[options.removes]
  if (options.removes !== undefined && removed === undefined)
    throw new Error('Missing removal member')
  const { commit, next } = await buildMemoryCommit(group.committer.handle, {
    entries: bodies,
    adds:
      newcomer === undefined
        ? undefined
        : [(await createKeyPackageBundle({ identity: newcomer })).publicPackage],
    removes: removed === undefined ? undefined : [removed.identity.id],
    adopt: true,
  })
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
  const bundle = await createKeyPackageBundle({ identity: member.identity })
  const genuine = (
    await buildMemoryCommit(group.committer.handle, {
      external: { leaf: bundle.publicPackage.leafNode, identity: member.identity },
    })
  ).commit
  const frame = decode(mlsMessageDecoder, genuine)
  if (frame?.wireformat !== wireformats.mls_private_message)
    throw new Error('Missing model external frame')
  const decoded = JSON.parse(
    new TextDecoder().decode(frame.privateMessage.ciphertext),
  ) as MemoryLeafCommit
  decoded.committerDID = params.forgeAs
  const forged = frameMemoryCommit(
    tagMemoryCommit(
      new TextEncoder().encode(JSON.stringify(decoded)),
      memoryModel(group.committer.handle).authenticator(),
    ),
    group.committer.handle.groupID,
  )
  return { genuine, forged }
}

export function portAccess(access: UnmanagedHandleAccess, mode: PortMode): UnmanagedHandleAccess {
  if (mode === 'real-mls') return access
  const port: UnmanagedHandleAccess = {
    ...access,
    replace: async (next, adoption, prepare, admission) => {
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
      await access.replace(installed, adoption, prepare, admission)
    },
  }
  const clock = Reflect.get(access, durableClockOf)
  return bindEvictionFencing(clock === undefined ? port : bindDurableClock(clock, port))
}

// These witnesses require native signed proposal/path artifacts outside the model's closed wire subset.
const nativeArtifactGroups = new Set(['recovery-dry-run', 'confirmation-exporter'])
export function portMode(mode: PortMode, id: string): PortMode {
  return mode === 'double' && nativeArtifactGroups.has(id) ? 'real-mls' : mode
}

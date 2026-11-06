import type { GroupHandle } from '@kumiai/mls'
import { type AdoptionExpected, PeerRemovedError } from '@kumiai/rpc'

import type { GroupReadSnapshot } from '../access.js'
import type { EntryReads, StateMetadata } from '../entry-capability.js'
import { copyStoredValue } from '../memory-incarnation-stores.js'
import { isStoredOpenFailure } from '../persistence-codec.js'
import {
  DisplacedGroupHandleError,
  GroupStateConflictError,
  GroupUnavailableError,
} from '../persistence-errors.js'
import type { GroupKey, GroupLifetime } from '../persistence-types.js'
import { loadValidatedGroup } from './cold.js'
import { restoreRegistryState } from './restore.js'
import { readRetainedTrust } from './safety.js'
import type { SourceCryptoScope } from './source-crypto-commands.js'
import type { RecoveryEnvironment } from './validation.js'

export class SourceProjectionUnavailableError extends GroupUnavailableError {
  constructor() {
    super({ reason: 'invalid' })
  }
}

export type SourceAdmission = {
  lifetime: GroupLifetime
  metadata: StateMetadata
  source: AdoptionExpected
}

function assertSourceLifetime(key: GroupKey, lifetime: GroupLifetime): void {
  if (lifetime.groupID !== key.groupID || lifetime.activeIncarnation !== key.incarnation)
    throw new DisplacedGroupHandleError('Source incarnation is displaced')
  if (lifetime.restorePending) throw new GroupUnavailableError({ reason: 'restore-pending' })
}

export function assertSourceAdmission(
  key: GroupKey,
  admission: Pick<SourceAdmission, 'lifetime' | 'metadata'>,
): void {
  const { lifetime, metadata } = admission
  assertSourceLifetime(key, lifetime)
  if (
    metadata.groupID !== key.groupID ||
    metadata.incarnation !== key.incarnation ||
    metadata.deleted ||
    !Number.isSafeInteger(metadata.version) ||
    metadata.version < 1
  )
    throw new GroupUnavailableError({ reason: 'invalid' })
  if (metadata.terminal) throw new PeerRemovedError()
}

export async function readSourceMetadata(
  reads: EntryReads,
  key: GroupKey,
): Promise<Pick<SourceAdmission, 'lifetime' | 'metadata'>> {
  let lifetime: GroupLifetime | null
  let metadata: StateMetadata | null
  try {
    lifetime = await reads.lifetime()
    if (lifetime === null) throw new GroupUnavailableError({ reason: 'absent' })
    assertSourceLifetime(key, lifetime)
    metadata = await reads.metadata(key.incarnation)
    if (metadata === null) throw new GroupUnavailableError({ reason: 'invalid' })
    assertSourceAdmission(key, { lifetime, metadata })
  } catch (cause) {
    if (
      cause instanceof DisplacedGroupHandleError ||
      cause instanceof PeerRemovedError ||
      cause instanceof GroupUnavailableError
    )
      throw cause
    if (!isStoredOpenFailure(cause) && !(cause instanceof GroupStateConflictError)) throw cause
    // biome-ignore lint/style/useErrorCause: The constructor forwards params.cause to Error.
    throw new GroupUnavailableError({ reason: 'invalid', cause })
  }
  return { lifetime, metadata }
}

export async function readSourceAdmission(
  reads: EntryReads,
  key: GroupKey,
): Promise<SourceAdmission> {
  const { lifetime, metadata } = await readSourceMetadata(reads, key)
  const trust = await readRetainedTrust(reads, key)
  return copyStoredValue({
    lifetime,
    metadata,
    source: { key, stateVersion: metadata.version, identity: trust.installed },
  })
}

type Inspection = (reads: EntryReads, scope: SourceCryptoScope) => Promise<GroupReadSnapshot>
const inspections = new WeakMap<object, Map<string, Inspection>>()
export function registerSourceInspection(
  coordinator: object,
  key: GroupKey,
  inspect: Inspection,
): void {
  let groups = inspections.get(coordinator)
  if (groups === undefined) {
    groups = new Map()
    inspections.set(coordinator, groups)
  }
  groups.set(JSON.stringify([key.groupID, key.incarnation]), inspect)
}
export async function readSourceSnapshot(
  coordinator: object,
  key: GroupKey,
  reads: EntryReads,
  scope: SourceCryptoScope,
  environment: RecoveryEnvironment,
): Promise<GroupReadSnapshot> {
  const inspect = inspections.get(coordinator)?.get(JSON.stringify([key.groupID, key.incarnation]))
  if (inspect !== undefined) return copyStoredValue(await inspect(reads, scope))
  let restored: GroupHandle | undefined
  const { value } = await loadValidatedGroup(
    reads,
    key.groupID,
    null,
    {
      ownerDID: environment.identity.id,
      recovery: environment,
      async restore(record) {
        restored = scope.protect(await scope.call(() => restoreRegistryState(record, environment)))
        return restored
      },
    },
    scope.assertLive,
  )
  scope.assertLive()
  if (restored === undefined) throw new GroupStateConflictError('Missing admitted state projection')
  const handle = restored
  const source = { key, stateVersion: value.record.version, identity: value.trust.installed }
  const roster = scope.call(() =>
    handle.listMembers().map((member) => ({
      did: member.id,
      leafIndex: member.leafIndex,
      longForm: member.longForm,
      ...(member.admission === undefined ? {} : { admission: member.admission }),
    })),
  )
  const ledger = await scope.call(() => handle.getLedger())
  scope.assertLive()
  const ledgerComplete = await scope.call(() => handle.isLedgerComplete())
  scope.assertLive()
  return copyStoredValue({ source, epoch: source.identity.epoch, roster, ledger, ledgerComplete })
}

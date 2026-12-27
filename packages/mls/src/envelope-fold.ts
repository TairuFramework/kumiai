import { type CryptoOptions, normalizeDID } from '@kokuin/token'

import type { GroupAnchor } from './anchor.js'
import type { TokenLookup } from './capability-tokens.js'
import { checkCreatorRule } from './creator-rule.js'
import type { ControllerHeadResolutionOptions } from './embedded-resolver.js'
import { LeaveEntryError, RevokeProofError } from './errors.js'
import type { FoldInput } from './fold.js'
import { checkHubEntry, HUB_ENTRY_TYPE, type HubValue } from './hub-entry.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import {
  authority,
  DEVICE_ENTRY_TYPE,
  type DeviceRegistry,
  type DeviceValue,
  isDeviceValue,
  isLifecycleDeviceValue,
  registryApply,
} from './registry.js'
import { REMOVAL_ENTRY_TYPE } from './removal-entry.js'
import { isRemovedManager } from './removed-manager.js'
import {
  adminCount,
  isRoleValue,
  ROLE_ENTRY_TYPE,
  type RoleValue,
  type RosterState,
  roleReducer,
} from './roster.js'
import type { YieldOptions } from './types.js'

export type EnvelopeFoldResult =
  | {
      ok: true
      roster: RosterState
      registry: DeviceRegistry
      hub: HubValue | null
      removed: ReadonlySet<string>
      surfaced: Array<VerifiedLedgerEntry>
    }
  | { ok: false; reason: string; entryID: string; error?: RevokeProofError | LeaveEntryError }

export const GROUP_TYPE_PREFIX = 'kumiai.'

export type FoldEnvelopeContext = {
  controllerID: string
  memberController: (did: string) => string | undefined
}

export type FoldEnvelopeParams = ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions & {
    tokens: TokenLookup
    anchor: GroupAnchor
    baseRoster: RosterState
    baseRegistry: DeviceRegistry
    baseHub: HubValue | null
    baseRemoved: ReadonlySet<string>
    baseEntryIDs?: ReadonlySet<string>
    entries: Array<FoldInput>
    groupID: string
    context?: FoldEnvelopeContext
  }

export async function foldEnvelope(params: FoldEnvelopeParams): Promise<EnvelopeFoldResult> {
  const { anchor, baseRoster, baseRegistry, entries, groupID, context, crypto } = params
  let workingRoster: RosterState = { roles: new Map(baseRoster.roles) }
  let workingRegistry: DeviceRegistry = {
    leaves: new Map(baseRegistry.leaves),
    devices: new Map(baseRegistry.devices),
    controllers: new Map(baseRegistry.controllers),
  }
  let workingHub = params.baseHub
  const workingRemoved = new Set(params.baseRemoved)
  const surfaced: Array<VerifiedLedgerEntry> = []
  const seen = new Set(params.baseEntryIDs)

  for (const { verified, entryID } of entries) {
    const { entry, issuer } = verified
    if (
      anchor.controller != null &&
      (entry.type === HUB_ENTRY_TYPE ||
        (entry.type === DEVICE_ENTRY_TYPE && (entry.value as DeviceValue)?.op === 'leave'))
    ) {
      if (seen.has(entryID)) continue
      seen.add(entryID)
    }

    if (entry.groupID !== groupID) {
      return { ok: false, reason: 'cross-group entry', entryID }
    }

    if (
      anchor.controller != null &&
      (await isRemovedManager({
        registry: workingRegistry,
        controller: anchor.controller,
        did: issuer,
        crypto,
        yield: params.yield,
        controllerHeadCache: params.controllerHeadCache,
      }))
    )
      return { ok: false, reason: 'member-removed', entryID }
    const rule = checkCreatorRule({
      anchor,
      roster: workingRoster,
      removed: workingRemoved,
      issuer: authority({ registry: workingRegistry, issuer }),
      entry,
    })
    if (!rule.ok) {
      return { ok: false, reason: rule.reason, entryID }
    }

    if (entry.type === REMOVAL_ENTRY_TYPE) {
      workingRemoved.add(normalizeDID(entry.subject))
      continue
    }

    if (entry.type === DEVICE_ENTRY_TYPE) {
      if (!isDeviceValue(entry.value)) {
        const op = (entry.value as DeviceValue | null)?.op
        return {
          ok: false,
          reason: 'malformed kumiai.device value',
          entryID,
          ...(op === 'leave' || op === 'left' ? { error: new LeaveEntryError('malformed') } : {}),
        }
      }
      const value: DeviceValue = entry.value
      if (
        context != null
          ? !isLifecycleDeviceValue(value)
          : value.op === 'leave' ||
            value.op === 'left' ||
            value.op === 'reset' ||
            value.op === 'clock' ||
            value.proof !== undefined
      ) {
        return { ok: false, reason: 'device operation is not allowed in this group', entryID }
      }
      try {
        workingRegistry = await registryApply({
          tokens: params.tokens,
          verified: { issuer, entry: { ...entry, value } },
          state: workingRegistry,
          entryID,
          controllerID: context?.controllerID,
          options: { crypto, yield: params.yield, controllerHeadCache: params.controllerHeadCache },
        })
      } catch (error) {
        return {
          ok: false,
          reason: 'invalid lifecycle proof',
          entryID,
          ...(error instanceof RevokeProofError || error instanceof LeaveEntryError
            ? { error }
            : {}),
        }
      }
      continue
    }

    if (
      context != null &&
      (entry.type === HUB_ENTRY_TYPE || !entry.type.startsWith(GROUP_TYPE_PREFIX))
    ) {
      const bound = context.memberController(normalizeDID(issuer))
      if (bound == null || normalizeDID(bound) !== normalizeDID(context.controllerID)) {
        return { ok: false, reason: 'issuer has no pre-commit controller-bound leaf', entryID }
      }
    }

    if (entry.type === HUB_ENTRY_TYPE) {
      const checked = await checkHubEntry({
        anchor,
        roster: workingRoster,
        registry: workingRegistry,
        removed: workingRemoved,
        verified,
        crypto,
        yield: params.yield,
        controllerHeadCache: params.controllerHeadCache,
      })
      if (!checked.ok) return { ok: false, reason: checked.reason, entryID }
      workingHub = checked.hub
      continue
    }

    if (context != null) {
      if (entry.type.startsWith(GROUP_TYPE_PREFIX)) {
        return { ok: false, reason: 'reserved lifecycle entry type', entryID }
      }
      surfaced.push(verified)
      continue
    }

    if (workingRoster.roles.get(authority({ registry: workingRegistry, issuer })) !== 'admin') {
      return { ok: false, reason: `non-admin issuer '${issuer}'`, entryID }
    }

    if (entry.type === ROLE_ENTRY_TYPE) {
      if (!isRoleValue(entry.value)) {
        return { ok: false, reason: 'invalid role value', entryID }
      }
      const roleEntry: VerifiedLedgerEntry<RoleValue> = {
        issuer,
        entry: { ...entry, value: entry.value },
      }
      workingRoster = roleReducer.apply({ verified: roleEntry, stateSoFar: workingRoster })
      if (adminCount(workingRoster) === 0) {
        return { ok: false, reason: 'would empty the admin set', entryID }
      }
      continue
    }

    if (entry.type.startsWith(GROUP_TYPE_PREFIX)) {
      return { ok: false, reason: 'unknown kumiai.* type', entryID }
    }

    surfaced.push(verified)
  }

  return {
    ok: true,
    roster: workingRoster,
    registry: workingRegistry,
    hub: workingHub,
    removed: workingRemoved,
    surfaced,
  }
}

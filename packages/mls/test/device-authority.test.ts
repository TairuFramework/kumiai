import { describe, expect, test } from 'vitest'

import type { GroupAnchor } from '../src/anchor.js'
import type { FoldInput } from '../src/fold.js'
import { createGroup, type GroupHandle, removeMember } from '../src/group.js'
import { commitLedgerEntries } from '../src/group-commit.js'
import { announceControllerBeacon, registerDevice, revokeDevice } from '../src/group-device.js'
import { buildCommitPolicyContext } from '../src/group-handle.js'
import { signLedgerEntry } from '../src/ledger.js'
import {
  controllerOf,
  DEVICE_ENTRY_TYPE,
  type DeviceValue,
  denySetOf,
  foldControl,
} from '../src/registry.js'
import { ROLE_ENTRY_TYPE } from '../src/roster.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup } from './fixtures/device.js'
import { publishTokens, twoDeviceProfileGroup } from './fixtures/device-harness.js'
import { engineState, restoreFromState } from './fixtures/engine.js'

const GROUP = 'device-authority-group'

async function enactDeviceHistoryThenAuthorLeaves(): Promise<{ live: GroupHandle }> {
  const {
    managerGroup,
    managerIdentity,
    controllerID,
    targetDeviceID,
    capability,
    creatorIdentity,
    creatorGroup: creatorGroup0,
    tokens,
  } = await twoDeviceProfileGroup()
  let creatorGroup = creatorGroup0
  let deviceGroup = managerGroup

  const selfReg = await registerDevice({
    group: deviceGroup,
    identity: managerIdentity,
    device: managerIdentity.id,
    controller: controllerID,
  })
  deviceGroup = selfReg.newGroup
  publishTokens(tokens, deviceGroup)
  await creatorGroup.processMessage({
    resolveCarriedTokens: async () => selfReg.carriedTokens,
    message: selfReg.commitMessage,
  })

  const roleToken = await signLedgerEntry({
    identity: creatorIdentity,
    entry: {
      type: ROLE_ENTRY_TYPE,
      groupID: creatorGroup.groupID,
      subject: controllerID,
      value: 'admin',
    },
  })
  const roleGrant = await commitLedgerEntries({
    identity: identityForGroup(creatorGroup),
    group: creatorGroup,
    tokens: [roleToken],
  })
  creatorGroup = roleGrant.newGroup
  publishTokens(tokens, creatorGroup)
  await deviceGroup.processMessage({
    resolveCarriedTokens: async () => roleGrant.carriedTokens,
    message: roleGrant.commitMessage,
  })

  const revoke = await revokeDevice({
    group: deviceGroup,
    identity: managerIdentity,
    device: targetDeviceID,
    capability,
  })
  deviceGroup = revoke.newGroup
  publishTokens(tokens, deviceGroup)
  await creatorGroup.processMessage({
    resolveCarriedTokens: async () => revoke.carriedTokens,
    message: revoke.commitMessage,
  })

  const dLeaf = creatorGroup.findMemberLeafIndex(managerIdentity.id)
  if (dLeaf === undefined) throw new Error('test setup: D has no leaf to remove')
  const leave = await removeMember({
    identity: identityForGroup(creatorGroup),
    group: creatorGroup,
    leafIndex: dLeaf,
  })
  creatorGroup = leave.newGroup

  return { live: creatorGroup }
}

describe('GroupHandle device registry', () => {
  test('currentDenySet is empty on a fresh group', async () => {
    const creator = await createFixtureIdentity({})
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: creator,
      groupID: GROUP,
    })
    expect(group.currentDenySet().size).toBe(0)
    expect(group.registry.devices.size).toBe(0)
  })

  test('a folded register binding is readable through controllerOf/denySetOf', async () => {
    const anchor: GroupAnchor = { creatorDID: 'did:key:zCreator', version: 1 }
    const input: FoldInput<DeviceValue> = {
      verified: {
        issuer: 'did:key:zDeviceX',
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: 'did:key:zDeviceX',
          value: { op: 'register', controller: 'did:kokuin:profileP' },
        },
      },
      entryID: 'e1',
    }
    const { registry } = await foldControl({
      tokens: fixtureLookup(),
      entries: [input],
      anchor,
      groupID: GROUP,
    })
    expect(controllerOf({ registry, deviceDID: 'did:key:zDeviceX' })).toBe('did:kokuin:profileP')
    expect(denySetOf(registry).size).toBe(0)
  })

  test('denySetOf answers `has` correctly for both a revoked and an active device (matched, never enumerated)', async () => {
    const anchor: GroupAnchor = { creatorDID: 'did:key:zCreator', version: 1 }
    const entries: Array<FoldInput<DeviceValue>> = [
      {
        verified: {
          issuer: 'did:key:zDeviceX',
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: GROUP,
            subject: 'did:key:zDeviceX',
            value: { op: 'register', controller: 'did:kokuin:profileP' },
          },
        },
        entryID: 'e1',
      },
      {
        verified: {
          issuer: 'did:key:zDeviceX',
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: GROUP,
            subject: 'did:key:zDeviceY',
            value: { op: 'register', controller: 'did:kokuin:profileP' },
          },
        },
        entryID: 'e2',
      },
      {
        verified: {
          issuer: 'did:key:zDeviceX',
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: GROUP,
            subject: 'did:key:zDeviceY',
            value: { op: 'revoke' },
          },
        },
        entryID: 'e3',
      },
    ]
    const { registry } = await foldControl({
      tokens: fixtureLookup(),
      entries,
      anchor,
      groupID: GROUP,
    })
    const deny = denySetOf(registry)
    expect(deny.has('did:key:zDeviceY')).toBe(true)
    expect(deny.has('did:key:zDeviceX')).toBe(false)
  })
})

describe('determinism: incremental fold vs bootstrap re-fold', () => {
  test('incremental fold equals bootstrap re-fold, even after the author left', async () => {
    const { live } = await enactDeviceHistoryThenAuthorLeaves()
    const tokens = await live.getLedger()

    const bootstrapped = await restoreFromState({
      state: engineState(live),
      credential: live.credential,
    })
    await bootstrapped.bootstrapLedger({ tokens })

    expect([...bootstrapped.registry.devices.entries()]).toEqual([
      ...live.registry.devices.entries(),
    ])
    expect([...bootstrapped.currentDenySet()]).toEqual([...live.currentDenySet()])
    expect([...bootstrapped.roster.roles.entries()]).toEqual([...live.roster.roles.entries()])

    expect(bootstrapped.registry.devices.size).toBeGreaterThan(0)
    expect(bootstrapped.currentDenySet().size).toBeGreaterThan(0)
  })

  test('incremental fold equals bootstrap re-fold for the controllers projection, after a beacon and a revoke', async () => {
    const { managerGroup, managerIdentity, controllerID, targetDeviceID, capability } =
      await twoDeviceProfileGroup()

    const revoke = await revokeDevice({
      group: managerGroup,
      identity: managerIdentity,
      device: targetDeviceID,
      capability,
    })
    const beacon = await announceControllerBeacon({
      group: revoke.newGroup,
      identity: managerIdentity,
      controller: controllerID,
      logLength: 7,
      headDigest: 'zDet7',
    })
    const live = beacon.newGroup
    const tokens = await live.getLedger()

    const bootstrapped = await restoreFromState({
      state: engineState(live),
      credential: live.credential,
    })
    await bootstrapped.bootstrapLedger({ tokens })

    expect([...bootstrapped.registry.controllers.entries()]).toEqual([
      ...live.registry.controllers.entries(),
    ])
    expect(bootstrapped.revokedDevices()).toEqual(live.revokedDevices())

    expect(bootstrapped.registry.controllers.size).toBeGreaterThan(0)
    expect(bootstrapped.revokedDevices().length).toBeGreaterThan(0)
  })
})

describe('commit-policy admin resolution honors revoked status (Fix 2 residual)', () => {
  function ctxArgs(handle: GroupHandle) {
    return {
      baseRoster: handle.roster,
      candidateRoster: handle.roster,
      entryIDs: [] as Array<string>,
      enactedDeviceEntries: [] as Array<{ subject: string; op: DeviceValue['op'] }>,
      enactedRemovals: [],
    }
  }

  test('active device → controller; revoked device → undefined (raw controllerOf unchanged)', async () => {
    const { managerGroup, managerIdentity, controllerID, targetDeviceID, capability } =
      await twoDeviceProfileGroup()

    const activeCtx = buildCommitPolicyContext(managerGroup, ctxArgs(managerGroup))
    expect(activeCtx.controllerOf(targetDeviceID)).toBe(controllerID)

    const { newGroup: afterRevoke } = await revokeDevice({
      group: managerGroup,
      identity: managerIdentity,
      device: targetDeviceID,
      capability,
    })
    const revokedCtx = buildCommitPolicyContext(afterRevoke, ctxArgs(afterRevoke))
    expect(revokedCtx.controllerOf(targetDeviceID)).toBeUndefined()
    expect(controllerOf({ registry: afterRevoke.registry, deviceDID: targetDeviceID })).toBe(
      controllerID,
    )
  })
})

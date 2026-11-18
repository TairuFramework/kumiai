import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  encodeClientState,
  processWelcome,
} from '@kumiai/mls'
import type { ConfirmedRecoveryHandoff } from '@kumiai/rpc'
import { openedDeliveryBinding, runOpenedDelivery } from '@kumiai/rpc'

import * as api from '../../src/index.js'
import type { PendingAppFrame } from '../../src/persistence-types.js'
import { recoveryTrustFor } from '../../src/registry/trust.js'
import { createAsyncLocalOwnershipContext, openedDeliveryContext } from './ownership-context.js'
import { createPeerDouble as peerDouble } from './peerDouble.js'
import { registerUnmanagedFixtureRequest } from './recovery-request.js'
import {
  createRegistryFixture,
  registryFixtureCapturedRecovery,
  registryFixtureRecoverySource,
} from './registry.js'
import { createRegistryRecovery } from './registry-recovery.js'
import { registryHandle } from './registry-welcome.js'
import type { SourceReplayMode } from './source-replay.js'
export const groupID = 'live-switch-drain'
export const source = { groupID, incarnation: 1 }
export const destination = { groupID, incarnation: 2 }
const target = { targetID: 'registry-recovery-hub', topicID: `commits/${groupID}` }
export async function setupLiveSwitch(
  confirmed = true,
  deliverOpened?: (record: PendingAppFrame) => Promise<void>,
  gated = true,
  fixtureMode: SourceReplayMode = { mode: 'real-mls', context: 'absent' },
) {
  const f = await createRegistryFixture({
    mode: fixtureMode.mode,
    ownershipContext:
      fixtureMode.context === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
    setup: 'empty',
    groupID,
    deliverOpened,
    openedDeliveryContext,
    backgroundMaintenance: gated ? 'gated' : undefined,
  })
  const responderIdentity = randomIdentity()
  const genesis = (await createGroup({ identity: f.identity, groupID, ...f.environment.options }))
    .group
  const bundle = await createKeyPackageBundle({ identity: responderIdentity })
  const { invite } = await createInvite({
    group: genesis,
    identity: f.identity,
    recipientDID: responderIdentity.id,
    permission: 'member',
  })
  const added = await commitInvite({ group: genesis, keyPackage: bundle.publicPackage, invite })
  const responder = (
    await processWelcome({
      identity: responderIdentity,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: f.environment.options,
    })
  ).group
  const own = added.newGroup
  const installed = await registryHandle({
    mode: fixtureMode.mode,
    handle: own,
    options: f.environment.options,
  })
  await f.installRows({
    key: source,
    state: {
      ...source,
      version: 1,
      deleted: false,
      terminal: false,
      epoch: Number(installed.epoch),
      epochAuthenticator: installed.state.keySchedule.epochAuthenticator,
      state: encodeClientState(installed.state),
      credential: installed.credential,
      ledger: installed.ledgerTokens,
      senderHWM: 0,
    },
    trust: recoveryTrustFor(installed, source, null),
  })
  const recovery =
    fixtureMode.mode === 'double'
      ? await registryFixtureCapturedRecovery(f, source, {
          responder: { identity: responderIdentity, group: responder },
        })
      : await createRegistryRecovery({
          format: 'captured',
          recoverySource: await registryFixtureRecoverySource(f, source),
          mode: 'real-mls',
          identity: f.identity,
          options: f.environment.options,
          source: own,
          sourceKey: source,
          sourceTrust: (await f.device.groups.loadTrust(groupID)) ?? undefined,
          responder: { identity: responderIdentity, group: responder },
        })
  if (fixtureMode.mode === 'real-mls')
    await registerUnmanagedFixtureRequest(f.registry, f.device.groups, recovery.record)
  if (confirmed) await f.installRows({ key: source, control: { putRejoin: recovery.record } })
  if (deliverOpened !== undefined) {
    const access = await f.registry.access(groupID)
    const binding = openedDeliveryBinding(access.pending)
    if (binding === undefined) throw new Error('Missing fixture delivery binding')
    binding.attach(openedDeliveryContext, {
      deliver: deliverOpened,
      handoff: async () => {},
      completed: async () => {},
      async prepare() {
        for (const record of await binding.list())
          await binding.claim(record, async () => {
            await runOpenedDelivery(openedDeliveryContext, { key: source }, () =>
              deliverOpened(record),
            )
            await binding.complete(record.frame.id)
          })
        return { remaining: (await binding.list()).length }
      },
    })
  }
  const created: Array<{ key: api.GroupKey; options: api.RegistryPeerOptions }> = []
  let handoff: ((value: ConfirmedRecoveryHandoff) => void) | undefined
  const continuation = api.createRecoveryContinuationPort({
    registry: f.registry,
    persistence: f.device.groups,
  })
  const start = (extra: Partial<Parameters<typeof api.createRegistryPeer>[0]> = {}) =>
    api.createRegistryPeer({
      registry: extra.registry ?? f.registry,
      key: source,
      recovery: f.environment,
      target,
      continuation,
      createMLS: async (key) =>
        api.createRegistryGroupMLS({
          registry: f.registry,
          key,
          recovery: f.environment,
          target,
          identity: f.identity,
          entrySlot: api.createLedgerEntrySlot(),
        }),
      createPeer: async (key, options) => {
        created.push({ key, options })
        handoff = options.onConfirmedRecovery
        return peerDouble()
      },
      ...extra,
    })
  return {
    f,
    recovery,
    responder,
    responderIdentity,
    own,
    created,
    start,
    continuation,
    handoff: () => {
      if (handoff === undefined) throw new Error('Missing sink')
      return handoff
    },
  }
}

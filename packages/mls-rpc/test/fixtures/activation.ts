import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { createHubLike } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import {
  createGroup,
  readHubAnchorKeys,
  restoreGroupState,
  type SerializedGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createHubAnchoredGroup,
  createLedgerEntrySlot,
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { createGroupPeer } from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { createMemoryPeerStoresFixture, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'

import { createMemoryCommitJournal } from './journal.js'
import { createRegistryMember } from './registry-world.js'

export async function localAnchorPeer(params: { anchored: boolean; registry: boolean }) {
  const identity = await randomDeviceIdentity()
  const stores = createMemoryPeerStoresFixture().stores
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(8))
  const creation = { identity, groupID: 'local-anchor', now: Date.now }
  let snapshot: SerializedGroupState | undefined
  const created = params.anchored
    ? await createHubAnchoredGroup({
        ...creation,
        registrationStore: stores.registrationStore,
        controllerSigner: {
          controllerKey: async () => ({ alg: 'Ed25519', bytes: controller.publicKey }),
          signController: async () => null,
        },
        persist: async ({ group }) => {
          snapshot = structuredClone(serializeGroupState(group))
        },
      })
    : await createGroup(creation)
  if (params.anchored && snapshot == null) throw new Error('Missing persisted MLS state')
  const group = snapshot == null ? created.group : await restoreGroupState({ serialized: snapshot })
  const member = params.registry
    ? await createRegistryMember({ groupID: group.groupID, did: identity.id, handle: group })
    : undefined
  const entrySlot = createLedgerEntrySlot()
  const access =
    member == null
      ? simpleHandleAccess({ handle: () => group, adopt: () => {} })
      : createRegistryHandleAccess({
          registry: member.registry,
          entrySlot,
          groupID: group.groupID,
          initialEpoch: Number(group.epoch),
          scope: member.world.scopes.base,
        })
  const crypto =
    member == null
      ? createGroupCrypto({ access })
      : createRegistryGroupCrypto({
          registry: member.registry,
          groupID: group.groupID,
          initialEpoch: Number(group.epoch),
          runtime: createRuntime(),
        })
  const mls = createGroupMLS({ access, identity, entrySlot })
  const serverIdentity = randomIdentity()
  const wire = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const server = createHub({
    identity: serverIdentity,
    store: createMemoryStore(),
    transport: wire.server,
    signReply: true,
    purge: false,
  })
  const hub = createHubLike({
    localDID: identity.id,
    runtime: createRuntime(),
    authenticatedHub: {
      identity,
      getHubDID: () => serverIdentity.id,
      createTransport: () => wire.client,
    },
  })
  const info = await hub.info?.()
  if (info == null) throw new Error('Missing authenticated hub identity')
  const peer = createGroupPeer({
    logSource: `hub:${info.storeID}`,
    hub,
    crypto,
    mls,
    ...stores,
    adoptionObligations: {
      list: async () => [],
      put: async () => {
        throw new Error('No commits in this fixture')
      },
      clear: async () => {},
    },
    journal: createMemoryCommitJournal(),
    recoveryJournal: createMemoryRecoveryJournal(),
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 10,
    adoptJournalled: async () => {
      throw new Error('No journal in this fixture')
    },
    localDID: identity.id,
    protocols: {},
    handlers: {},
  })
  const dispose = async () => {
    await peer.dispose()
    await peer.drained()
    await hub.dispose()
    await server.dispose()
    await wire.dispose()
    await member?.registry.dispose()
  }
  try {
    await peer.resync()
  } catch (error) {
    await dispose()
    throw error
  }
  return { crypto, mls, hub, peer, stores, anchor: readHubAnchorKeys(group.anchor), dispose }
}

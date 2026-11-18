import {
  type AdmissionContext,
  asLogPosition,
  bindDurableClock,
  digestAppliedCommit,
  durableClockOf,
} from '@kumiai/rpc'
import { createPendingDrainDouble } from '@kumiai/rpc-conformance'

import { createGroupCrypto } from '../../src/crypto.js'
import { createGroupMLS } from '../../src/mls.js'
import { portAccess } from './port-group.js'
import { createRealGroup, persistedTestAccess, testGroupMLSDependencies } from './real-group.js'
import { registryHandle } from './registry-welcome.js'
import { createTransactionalAccess, createTransactionalStore } from './transactional-access.js'

export async function replacement(mode: 'real-mls' | 'double' = 'real-mls', custom = false) {
  const group = await createRealGroup(2, crypto.randomUUID())
  const member = group.members[0]
  const responder = group.members[1]
  if (member === undefined || responder === undefined) throw new Error('Missing recovery members')
  for (const current of [member, responder])
    current.handle = await registryHandle({
      mode,
      handle: current.handle,
      options: { resolveLedgerEntries: current.slot.resolve },
    })
  const store = createTransactionalStore(member.handle)
  const access = portAccess(
    custom
      ? (await createTransactionalAccess(member, store, {}, mode)).access
      : persistedTestAccess(
          {
            handle: () => member.handle,
            adopt: (next) => {
              member.handle = next
            },
          },
          store,
        ),
    mode,
  )
  createGroupCrypto({
    access,
    pending: bindDurableClock(Reflect.get(access, durableClockOf), {
      ...createPendingDrainDouble(),
      list: async () => [],
      complete: async () => {},
      persistOpened: async () => {},
    }),
  })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, store.control),
    identity: member.identity,
    entrySlot: member.slot,
  })
  const other = createGroupMLS({
    ...testGroupMLSDependencies(
      persistedTestAccess({
        handle: () => responder.handle,
        adopt: (next) => {
          responder.handle = next
        },
      }),
    ),
    identity: responder.identity,
    entrySlot: responder.slot,
  })
  const requestID = crypto.randomUUID()
  const { request, requestKey } = await mls.createRecoveryRequest({ requestID })
  const pending = await mls.applyRecovery({
    sealed: await other.sealGroupInfo(request),
    requestID,
    requestKey,
  })
  if (pending === null || 'renewalRequired' in pending) throw new Error('Missing recovery')
  const source = (await store.readEvidence()).source
  if (source.identity === null) throw new Error('Missing recovery source')
  await store.control.apply(
    {
      putRejoin: {
        id: requestID,
        stage: 'confirmed',
        publishID: requestID,
        expectedHead: null,
        payload: pending.commit,
        payloadDigest: digestAppliedCommit(pending.commit),
        requestID,
        request,
        requestKey,
        candidate: pending.serialize(),
        candidateIdentity: pending.candidateIdentity,
        source: {
          key: source.key,
          epoch: source.identity.epoch,
          authenticator: source.identity.authenticator,
          head: null,
        },
        digest: digestAppliedCommit(pending.commit),
        epochAfter: pending.epoch,
        ledgerBefore: member.handle.ledgerTokens,
        conflictEpoch: null,
        position: asLogPosition('confirmed-recovery'),
        verdict: new Uint8Array([1]),
      },
    },
    crypto.randomUUID(),
  )
  const readable = [
    ...new Set([
      Number(member.handle.epoch),
      ...[...member.handle.state.historicalReceiverData.keys()].map(Number),
    ]),
  ].sort((a, b) => a - b)
  const install = (admission?: AdmissionContext) =>
    pending.onAccepted(
      () => ({ mutationID: requestID, changes: { deleteRejoin: true } }),
      admission,
    )
  return {
    pending,
    mls,
    store,
    install,
    readable,
    transition: digestAppliedCommit(pending.candidateIdentity.authenticator),
    snapshot: async () => structuredClone(store.snapshot()),
    beforeWrite: (fn: () => void) => {
      store.beforeWrite = fn
    },
  }
}

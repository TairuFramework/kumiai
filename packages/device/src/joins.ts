import { blake3B64U } from '@kokuin/crypto'
import { normalizeDID } from '@kokuin/token'
import {
  createKeyPackageBundle,
  encodeGroupAnchor,
  LeafBindingError,
  processWelcome,
  readGroupStateSummary,
  readHubAnchorKeys,
  readKeyPackageInfo,
  serializeGroupState,
} from '@kumiai/mls'
import { equalBytes } from '@sozai/bytes'
import { fromUTF, toB64U } from '@sozai/codec'

import { createCommitReceipt } from './commit-journal.js'
import { refuseAnchored } from './creator-managed.js'
import type {
  CreateDeviceParams,
  DeviceProtocols,
  InviteDetails,
  PrepareJoinParams,
} from './device-types.js'
import {
  decodePendingBundle,
  encodePendingBundle,
  encodeRequest,
  verifyInvite,
} from './envelope.js'
import { DeviceErrors } from './error-registry.js'
import {
  AnchorMismatchError,
  GroupForgottenError,
  GroupRecordConflictError,
  HubStoreMismatchError,
  UnknownJoinError,
} from './errors.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import { awaitSourceWork } from './hub-source.js'
import { createHubAddresses } from './hub-url.js'
import type { GroupRecord } from './records.js'

export type DeviceJoinsParams<TScope, Protocols extends DeviceProtocols> = {
  signal?: AbortSignal
  device: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  rejoin?(groupID: string, install: () => Promise<GroupRecord>): Promise<GroupRecord>
}
export function createDeviceJoins<TScope, Protocols extends DeviceProtocols>({
  device,
  signal,
  registry,
  rejoin,
}: DeviceJoinsParams<TScope, Protocols>) {
  const { storage } = device
  const verify = (bytes: Uint8Array) =>
    verifyInvite({ bytes, recipient: device.identity.id, crypto: device.crypto })
  return {
    prepare: async (input: PrepareJoinParams = {}) => {
      const controller = input.controller
      if (controller != null && storage.resolveControllerChain == null)
        throw DeviceErrors.create('CONTROLLER_CHAINS_MISSING', {
          message: 'Controller key packages require storage.resolveControllerChain',
        })
      const bundle = await createKeyPackageBundle({
        identity: device.identity,
        now: device.runtime.now,
        crypto: device.crypto,
        controller: controller?.binding,
        capabilityTokens: controller?.capabilityTokens ?? [],
        controllerLog: controller?.controllerLog,
        resolveControllerChain: storage.resolveControllerChain?.(storage.base),
      }).catch((cause: unknown) => {
        if (
          cause instanceof LeafBindingError &&
          cause.detail === 'member-unavailable' &&
          controller?.controllerLog == null
        )
          throw DeviceErrors.create('CONTROLLER_LOG_MISSING', {
            message: 'This controller binding requires a controller log',
            cause,
          })
        throw cause
      })
      const request = encodeRequest(bundle.publicPackage)
      const requestID = toB64U(device.runtime.getRandomValues(new Uint8Array(24)))
      const join = {
        requestID,
        requestDigest: await blake3B64U({ input: request, crypto: device.crypto }),
        keyPackage: encodePendingBundle(bundle),
        expiresAt: Number(readKeyPackageInfo(bundle.publicPackage).notAfter) * 1000,
      }
      const deviceStore = await storage.device(storage.base)
      if (!(await deviceStore.joins.put(join)))
        throw DeviceErrors.create('JOIN_REQUEST_CONFLICT', { message: 'Join request collision' })
      return { requestID, request }
    },
    cancel: async (requestID: string) => {
      const deviceStore = await storage.device(storage.base)
      await deviceStore.joins.cancel(requestID)
    },
    read: async (bytes: Uint8Array): Promise<InviteDetails> => {
      const { body } = await verify(bytes)
      return {
        groupID: body.groupID,
        ...(body.controller === undefined ? {} : { controller: body.controller }),
        inviter: body.inviter,
        anchored: body.anchored,
        hubURL: (device.addresses ?? createHubAddresses()).canonical(body.hubURL),
        appData: body.appData,
      }
    },
    join: async (bytes: Uint8Array): Promise<GroupRecord> => {
      const { body, requestDigest } = await verify(bytes)
      const hubURL = (device.addresses ?? createHubAddresses()).canonical(body.hubURL)
      const inviteDigest = await blake3B64U({ input: bytes, crypto: device.crypto })
      const inspect = async (scope: TScope) => {
        const store = await storage.device(scope)
        const request = await store.joins.find(requestDigest)
        const current = await store.groups.get(body.groupID)
        if (request?.status === 'consumed' && request.inviteDigest === inviteDigest) {
          if (current == null || current.status === 'forgotten') throw new GroupForgottenError()
          return { current, request }
        }
        if (request?.status !== 'pending' || device.runtime.now() >= request.join.expiresAt)
          throw new UnknownJoinError()
        return { current, request }
      }
      const initial = await inspect(storage.base)
      if (initial.request?.status === 'consumed') {
        return await storage.withTransaction(storage.base, async (tx) => {
          const { current } = await inspect(tx)
          if (current == null) throw new GroupForgottenError()
          return current
        })
      }
      const request = initial.request
      if (request?.status !== 'pending') throw new UnknownJoinError()
      const bundle = decodePendingBundle(request.join.keyPackage)
      const info = readKeyPackageInfo(bundle.publicPackage)
      if (BigInt(Math.floor(device.runtime.now() / 1000)) < info.notBefore)
        throw new UnknownJoinError()
      const { group } = await awaitSourceWork({
        signal,
        work: processWelcome({
          identity: device.identity,
          invite: body.invite,
          welcome: body.welcome,
          keyPackageBundle: bundle,
          options: {
            crypto: device.crypto,
            resolveControllerChain: storage.resolveControllerChain?.(storage.base),
          },
        }),
      })
      signal?.throwIfAborted()
      const summary = readGroupStateSummary(serializeGroupState(group))
      const anchored = readHubAnchorKeys(group.anchor) != null
      const controller = group.anchor.controller
      const inviterController = group.bindingOfDID(body.inviter)?.controller
      const inviterAllowed =
        controller == null
          ? group.roster.roles.get(normalizeDID(body.inviter)) === 'admin'
          : inviterController != null &&
            normalizeDID(inviterController) === normalizeDID(controller)
      if (
        !equalBytes(summary.groupID, fromUTF(body.groupID)) ||
        group.groupID !== body.groupID ||
        anchored !== body.anchored ||
        group.findMemberLeafIndex(body.inviter) == null ||
        !inviterAllowed ||
        (body.controller != null &&
          (controller == null || normalizeDID(body.controller) !== normalizeDID(controller)))
      )
        throw DeviceErrors.create('WELCOME_MISMATCH', { message: 'Welcome differs from invite' })
      if (anchored && group.anchor.creatorManaged === true) refuseAnchored()
      const anchor = encodeGroupAnchor(group.anchor)
      const hub = {
        designatedHubURL: hubURL,
        hubServerDIDHint: body.hubServerDID,
        source: { hubURL, hubStoreID: body.hubStoreID, logSource: `hub:${body.hubStoreID}` },
      }
      const savePosition = async (tx: TScope) => {
        const { logPosition: position } = body
        if (position == null || group.anchor.creatorManaged !== true) return
        const { appOutbox } = await storage.group(tx, body.groupID)
        await appOutbox.putCommitCursor({
          source: hub.source.logSource,
          position,
          epoch: Number(group.epoch),
        })
      }
      const install = () =>
        registry.registry.holdGroupWrites({
          groupID: body.groupID,
          fn: () =>
            registry.withTransaction(storage.base, async (tx) => {
              const { current, request: latest } = await inspect(tx)
              if (latest?.status === 'consumed') {
                if (current == null) throw new GroupForgottenError()
                return current
              }
              if (BigInt(Math.floor(device.runtime.now() / 1000)) < info.notBefore)
                throw new UnknownJoinError()
              const store = await storage.device(tx)
              if (
                current != null &&
                (current.anchored !== anchored || !equalBytes(anchor, current.anchor))
              )
                throw new AnchorMismatchError(body.groupID)
              const consume = async () => {
                if (
                  !(await store.joins.consume({
                    requestDigest,
                    inviteDigest,
                    groupID: body.groupID,
                    now: device.runtime.now(),
                  }))
                )
                  throw new UnknownJoinError()
              }
              if (current != null) {
                const handleStore = await storage.store(tx)
                const row = await handleStore.get(body.groupID, { includeDeleted: true })
                if (
                  row != null &&
                  group.epoch <= BigInt(row.deleted ? row.epoch : row.serialized.epoch)
                ) {
                  await consume()
                  return current
                }
                if (anchored && current.hubStoreID !== body.hubStoreID)
                  throw new HubStoreMismatchError(body.groupID)
                const ports = await storage.group(tx, body.groupID)
                const entry = await ports.commitJournal.get()
                const receipts = current.receipts.filter((receipt) => receipt.kind !== 'renew')
                if (
                  entry != null &&
                  entry.refused !== true &&
                  entry.kind !== 'renew' &&
                  !receipts.some((receipt) => receipt.publishID === entry.publishID)
                ) {
                  const receipt = createCommitReceipt({
                    entry,
                    outcome: 'lost',
                    isCovered: current.installedPublishID === entry.publishID,
                  })
                  if (receipt != null) receipts.push(receipt)
                }
                await storage.clearMembership(tx, body.groupID)
                const next: GroupRecord = {
                  ...current,
                  status: 'active',
                  membership: current.membership + 1,
                  installedPublishID: null,
                  receipts,
                  ...hub,
                  hubChange: null,
                }
                if (!(await store.groups.replace(next)))
                  throw new GroupRecordConflictError(body.groupID)
                await registry.seed({
                  groupID: body.groupID,
                  handle: group,
                  scope: tx,
                  cause: 'rejoin',
                  appData: body.appData,
                })
                await savePosition(tx)
                await consume()
                return (await store.groups.get(body.groupID)) ?? next
              }
              const record: GroupRecord = {
                groupID: body.groupID,
                revision: 0,
                status: 'active',
                membership: 0,
                anchored,
                anchor,
                hubStoreID: anchored ? body.hubStoreID : null,
                ...hub,
                hubChange: null,
                installedPublishID: null,
                receipts: [],
              }
              if (!(await store.groups.insert(record)))
                throw new GroupRecordConflictError(body.groupID)
              await registry.seed({
                groupID: body.groupID,
                handle: group,
                scope: tx,
                cause: 'join',
                appData: body.appData,
              })
              await savePosition(tx)
              await consume()
              return (await store.groups.get(body.groupID)) ?? record
            }),
        })
      const isNewer = async () => {
        if (initial.current == null) return true
        const handleStore = await storage.store(storage.base)
        const stored = await handleStore.get(body.groupID, { includeDeleted: true })
        return (
          stored == null ||
          group.epoch > BigInt(stored.deleted ? stored.epoch : stored.serialized.epoch)
        )
      }
      const newer = await isNewer()
      const result =
        initial.current != null && newer && rejoin != null
          ? await rejoin(body.groupID, install)
          : await install()
      if (result.status === 'forgotten') throw new GroupForgottenError()
      return result
    },
  }
}

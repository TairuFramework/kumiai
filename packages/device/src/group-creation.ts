import {
  buildCurrentGroupAnchorExtension,
  type CreateGroupResult,
  commitLedgerEntries,
  createGroup,
  encodeGroupAnchor,
} from '@kumiai/mls'
import { createHubAnchoredGroup } from '@kumiai/mls-rpc'
import { toB64U } from '@sozai/codec'

import { refuseAnchored } from './creator-managed.js'
import type {
  CreateDeviceGroupParams,
  CreateDeviceParams,
  DeviceEventMap,
  DeviceProtocols,
} from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { ControllerSignerMissingError, GroupRecordConflictError } from './errors.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import type { DeviceHubConnections } from './hub-connections.js'
import type { GroupRecord, LogSource } from './records.js'
import { snapshotOf } from './snapshot.js'
import type { TaskScope } from './tasks.js'

export type GroupCreationParams<TScope, Protocols extends DeviceProtocols> = {
  params: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  hubs: DeviceHubConnections
  work: TaskScope
  onStatus: (event: DeviceEventMap['hubStatus']) => void
}
export function createDeviceGroupCreator<TScope, Protocols extends DeviceProtocols>({
  params,
  registry,
  hubs,
  work,
  onStatus,
}: GroupCreationParams<TScope, Protocols>) {
  const { storage } = params
  return async (input: CreateDeviceGroupParams, user: object): Promise<GroupRecord> => {
    const groupID = input.groupID ?? toB64U(params.runtime.getRandomValues(new Uint8Array(24)))
    const hubURL = input.hub == null ? null : hubs.canonical(input.hub)
    const anchored = hubURL != null && input.anchored !== false
    if (anchored && input.creatorManaged === true) refuseAnchored()
    if (anchored && params.controllerSigner == null) throw new ControllerSignerMissingError()
    let source: LogSource | null = null
    if (anchored && hubURL != null) {
      const hub = await hubs.acquire({
        user,
        hubURL,
        resolveDID: true,
        signal: work.signal,
        onStatus: (status) => onStatus({ hubURL, status }),
      })
      source = await hubs.source(hubURL, hub, work.signal)
      await hubs.checkChains(hubURL, hub, work.signal)
      await hubs.confirm(hubURL)
    }
    work.signal.throwIfAborted()
    const localStoreID =
      hubURL == null ? await (await storage.group(storage.base, groupID)).localLog.storeID() : null
    const creation = {
      identity: params.identity,
      groupID,
      now: params.runtime.now,
      crypto: params.crypto,
      runtime: params.runtime,
      anchorApp: input.anchorApp,
    }
    const controller = input.controller
    const controlled =
      controller == null
        ? null
        : await createGroup({
            ...creation,
            controller: controller.binding,
            controllerLog: controller.log,
            capabilityTokens: controller.capabilityTokens ?? [],
            leafLifetime: controller.leafLifetime,
            trustedGrantLifetime: controller.trustedGrantLifetime,
            ...(controller.directGrantsOnly === false ? {} : { directGrantsOnly: true }),
            resolveControllerChain: storage.resolveControllerChain?.(storage.base),
          })
    const record = await registry.withTransaction(storage.base, async (tx) => {
      const persist = async (created: CreateGroupResult) => {
        if (input.ledgerEntries != null && !anchored) {
          const tokens = await input.ledgerEntries(snapshotOf(created.group))
          if (tokens.length > 0)
            created.group = (
              await commitLedgerEntries({
                group: created.group,
                identity: params.identity,
                tokens,
              })
            ).newGroup
        }
        const value: GroupRecord = {
          groupID,
          revision: 0,
          status: 'active',
          membership: 0,
          anchored,
          anchor: encodeGroupAnchor(created.group.anchor),
          hubStoreID: anchored ? (source?.hubStoreID ?? null) : null,
          designatedHubURL: hubURL,
          source:
            hubURL == null
              ? { logSource: `loopback:${localStoreID}`, hubURL: null, hubStoreID: null }
              : source,
          hubChange: null,
          installedPublishID: null,
          receipts: [],
        }
        if (!(await (await storage.device(tx)).groups.insert(value)))
          throw new GroupRecordConflictError(groupID)
        await registry.seed({
          groupID,
          handle: created.group,
          scope: tx,
          cause: 'create',
          appData: input.appData,
        })
        return (await (await storage.device(tx)).groups.get(groupID)) ?? value
      }
      if (anchored) {
        if (params.controllerSigner == null) throw new ControllerSignerMissingError()
        let saved: GroupRecord | undefined
        await createHubAnchoredGroup({
          ...creation,
          controllerSigner: params.controllerSigner,
          prepare: async (created) => {
            const tokens = (await input.ledgerEntries?.(snapshotOf(created.group))) ?? []
            if (tokens.length === 0) return created
            return {
              ...created,
              group: (
                await commitLedgerEntries({
                  group: created.group,
                  identity: params.identity,
                  tokens,
                })
              ).newGroup,
            }
          },
          registrationStore: (await storage.group(tx, groupID)).registration,
          persist: async (result) => {
            saved = await persist(result)
          },
        })
        if (saved == null)
          throw DeviceErrors.create('GROUP_CREATION_INCOMPLETE', {
            message: 'Anchored creation did not persist',
          })
        return saved
      }
      if (controlled != null)
        return await persist({ ...controlled, group: controlled.group.clone() })
      return await persist(
        await createGroup({
          ...creation,
          ...(input.creatorManaged === true
            ? {
                extensions: [
                  buildCurrentGroupAnchorExtension({
                    creatorDID: params.identity.id,
                    creatorManaged: true,
                    runtime: params.runtime,
                  }),
                ],
              }
            : {}),
        }),
      )
    })

    return record
  }
}

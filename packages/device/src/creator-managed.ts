import { decodeGroupAnchor } from '@kumiai/mls'

import { DeviceErrors } from './error-registry.js'
import type { GroupRecord } from './records.js'

export function isCreatorManaged({ anchor }: Pick<GroupRecord, 'anchor'>): boolean {
  return decodeGroupAnchor(anchor)?.creatorManaged === true
}

export function refuseAnchored(): never {
  throw DeviceErrors.create('CREATOR_MANAGED_ANCHORED', {
    message: 'A group managed by its creator cannot be anchored to its hub; use anchored: false',
  })
}

export function isControlled({ anchor }: Pick<GroupRecord, 'anchor'>): boolean {
  return decodeGroupAnchor(anchor)?.controller != null
}

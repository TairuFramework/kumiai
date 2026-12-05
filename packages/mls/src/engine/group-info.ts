import {
  contentTypes,
  createGroupInfoWithExternalPubAndRatchetTree,
  decode,
  encode,
  type MlsGroupInfo,
  makeCustomExtension,
  mlsMessageDecoder,
  mlsMessageEncoder,
  protocolVersions,
  wireformats,
} from 'ts-mls'

import { CAPABILITY_TOKENS_EXTENSION_TYPE, GROUP_ANCHOR_EXTENSION_TYPE } from '../anchor.js'
import { decodeControlEnvelope } from '../envelope.js'
import { nativeContext, nativeState } from './native-state.js'
import type { EngineContext, EngineState } from './state.js'

export function readMessageEpoch(bytes: Uint8Array): bigint | undefined {
  const message = (() => {
    try {
      return decode(mlsMessageDecoder, bytes)
    } catch {
      return undefined
    }
  })()
  if (message == null) return undefined
  if (message.wireformat === wireformats.mls_private_message) {
    return message.privateMessage.epoch
  }
  if (message.wireformat === wireformats.mls_public_message) {
    return message.publicMessage.content.epoch
  }
  return undefined
}

export function readMessageAAD(bytes: Uint8Array): Uint8Array | null {
  try {
    const message = decode(mlsMessageDecoder, bytes)
    if (message?.wireformat !== wireformats.mls_private_message) return null
    const frame = message.privateMessage
    if (frame.contentType !== contentTypes.application) return null
    return frame.authenticatedData instanceof Uint8Array ? frame.authenticatedData : null
  } catch {
    return null
  }
}

export function readCommitEntryIDs(bytes: Uint8Array): Array<string> {
  try {
    const message = decode(mlsMessageDecoder, bytes)
    if (message?.wireformat !== wireformats.mls_private_message) return []
    const frame = message.privateMessage
    if (frame.contentType !== contentTypes.commit) return []
    const envelope = decodeControlEnvelope(frame.authenticatedData)
    return envelope.ok ? (envelope.envelope.entries ?? []) : []
  } catch {
    return []
  }
}

export type InspectGroupInfoResult = {
  epoch: bigint
  treeHash: Uint8Array
}

export function inspectGroupInfo(groupInfoBytes: Uint8Array): InspectGroupInfoResult {
  const message = decode(mlsMessageDecoder, groupInfoBytes)
  if (message == null) {
    throw new Error('Invalid groupInfo: failed to decode MLSMessage')
  }
  if (message.wireformat !== wireformats.mls_group_info) {
    throw new Error(
      `Invalid groupInfo: expected wireformat mls_group_info, got ${String(message.wireformat)}`,
    )
  }
  const { groupContext } = message.groupInfo
  return { epoch: groupContext.epoch, treeHash: groupContext.treeHash }
}

export type GroupInfoBinding = {
  groupID: string
  anchorExtensionData: Uint8Array | null
}

export function readGroupInfoBinding(groupInfoBytes: Uint8Array): GroupInfoBinding {
  const message = decode(mlsMessageDecoder, groupInfoBytes)
  if (message == null) {
    throw new Error('Invalid groupInfo: failed to decode MLSMessage')
  }
  if (message.wireformat !== wireformats.mls_group_info) {
    throw new Error(
      `Invalid groupInfo: expected wireformat mls_group_info, got ${String(message.wireformat)}`,
    )
  }
  const { groupContext } = message.groupInfo
  const anchor = groupContext.extensions.find(
    (ext) => ext.extensionType === GROUP_ANCHOR_EXTENSION_TYPE,
  )
  return {
    groupID: new TextDecoder().decode(groupContext.groupId),
    anchorExtensionData: anchor?.extensionData instanceof Uint8Array ? anchor.extensionData : null,
  }
}

export async function exportEngineGroupInfo(
  state: EngineState,
  context: EngineContext,
  capabilityTokens: Uint8Array,
): Promise<{ groupInfo: Uint8Array }> {
  const groupInfo = await createGroupInfoWithExternalPubAndRatchetTree(
    nativeState(state),
    [
      makeCustomExtension({
        extensionType: CAPABILITY_TOKENS_EXTENSION_TYPE,
        extensionData: capabilityTokens,
      }),
    ],
    nativeContext(context).cipherSuite,
  )
  const framed: MlsGroupInfo = {
    version: protocolVersions.mls10,
    wireformat: wireformats.mls_group_info,
    groupInfo,
  }
  return { groupInfo: encode(mlsMessageEncoder, framed) }
}

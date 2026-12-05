import { encodeCapabilityTokens } from './capability-tokens.js'
import { exportEngineGroupInfo } from './engine/group-info.js'
import { engineContextFor, engineStateFor, type GroupHandle } from './group-handle.js'

export {
  type GroupInfoBinding,
  type InspectGroupInfoResult,
  inspectGroupInfo,
  readCommitEntryIDs,
  readGroupInfoBinding,
  readMessageAAD,
  readMessageEpoch,
} from './engine/group-info.js'
export type ExportGroupInfoParams = { group: GroupHandle }
export type ExportGroupInfoResult = { groupInfo: Uint8Array }
export async function exportGroupInfo(
  params: ExportGroupInfoParams,
): Promise<ExportGroupInfoResult> {
  return exportEngineGroupInfo(
    engineStateFor(params.group),
    engineContextFor(params.group),
    encodeCapabilityTokens([...params.group.capabilityTokens.values()]),
  )
}

import type { CreateDeviceGroupParams } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import type { DeviceStorage } from './storage.js'

export function assertControllerCreation<TScope>(
  input: CreateDeviceGroupParams,
  storage: DeviceStorage<TScope>,
): void {
  if (input.controller == null) return
  if (input.creatorManaged === true || (input.hub != null && input.anchored !== false))
    throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', {
      message: 'Controller groups require anchored: false and exclude creatorManaged',
    })
  if (storage.resolveControllerChain == null)
    throw DeviceErrors.create('CONTROLLER_CHAINS_MISSING', {
      message: 'Controller groups require storage.resolveControllerChain',
    })
  if (input.controller.log == null)
    throw DeviceErrors.create('CONTROLLER_LOG_MISSING', {
      message: 'Controller groups require a controller log',
    })
}

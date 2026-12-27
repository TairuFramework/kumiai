import { isJSONValue, type JSONValue } from '@sozai/json'

import { MLSErrors } from './error-registry.js'

export function assertAnchorApp(value: unknown): asserts value is JSONValue {
  if (!isJSONValue(value))
    throw MLSErrors.create('ANCHOR_APP_INVALID', {
      message: 'Anchor application data must be JSON',
    })
}

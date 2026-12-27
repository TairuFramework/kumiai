import { getReporter } from '@sozai/log'
import { createLazyValidator, isType, type Schema } from '@sozai/schema'

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

export type ValueCheck = (value: unknown) => boolean

export type ValueCheckParams = {
  schema: Schema | undefined
  subject: string
}

export function createValueCheck({ schema, subject }: ValueCheckParams): ValueCheck {
  if (schema == null) return () => true
  const validator = createLazyValidator(schema, {})
  return (value) => {
    try {
      return isType(validator, value)
    } catch {
      report(`Could not check the ${subject}`)
      return false
    }
  }
}

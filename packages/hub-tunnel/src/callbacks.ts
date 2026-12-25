import { getReporter } from '@sozai/log'

type GuardCallbackParams<TArgs extends Array<unknown>> = {
  name: string
  callback: ((...args: TArgs) => void) | undefined
}

const report = getReporter(['kumiai', 'hub-tunnel'], '@kumiai/hub-tunnel')

export function guardCallback<TArgs extends Array<unknown>>({
  name,
  callback,
}: GuardCallbackParams<TArgs>): ((...args: TArgs) => void) | undefined {
  if (callback == null) return undefined
  const reportFailure = (error: unknown): void => {
    report(`${name} callback failed`, error)
  }
  return (...args) => {
    try {
      const result: unknown = callback(...args)
      if (result instanceof Promise) result.catch(reportFailure)
    } catch (error) {
      reportFailure(error)
    }
  }
}

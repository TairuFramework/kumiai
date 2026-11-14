import type { SubmitContext, SubmitHook } from '@kumiai/rpc'
import { getReporter } from '@sozai/log'

const report = getReporter(['kumiai', 'mls-rpc'], '@kumiai/mls-rpc')

export function runSubmitHooks(hooks: Array<SubmitHook>, context: SubmitContext): void {
  for (const hook of hooks) hook.validate?.(context)
  for (const hook of hooks) {
    try {
      hook.close?.()
    } catch (error) {
      try {
        report('Submission closure failed', error)
      } catch {
        /* Reporting cannot veto a submitted closure. */
      }
    }
  }
}

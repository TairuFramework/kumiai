import { defer, getRetryDelay } from '@sozai/async'
import { getReporter } from '@sozai/log'

import type { GroupKey } from '../persistence-types.js'

type Step = () => void | Promise<void>
export type TeardownPeer = { dispose(): void | Promise<void> }
export type TeardownCapture = {
  key: GroupKey
  buildToken: object
  handoff: () => Promise<void>
  stopOpening: () => void
  hooks: Array<() => Promise<void>>
  peer: TeardownPeer | Promise<TeardownPeer> | null
}
export type TeardownLedger = {
  run(step: Step): Promise<void>
  finish(options?: { hooks?: boolean }): Promise<void>
  done(): boolean
}
const report = getReporter(['kumiai', 'mls-rpc'], '@kumiai/mls-rpc')

export function createTeardownLedger(capture: TeardownCapture): TeardownLedger {
  const steps = new Map<Step, Promise<void> | 'done'>()
  const stopPeer = async () => {
    await (await capture.peer)?.dispose()
  }
  const opening = capture.stopOpening
  const handoff = capture.handoff
  const hooks = [...capture.hooks]
  const all = [opening, handoff, ...hooks, stopPeer]
  function run(step: Step): Promise<void> {
    const state = steps.get(step)
    if (state === 'done') return Promise.resolve()
    if (state !== undefined) return state
    const pending = defer<void>()
    steps.set(step, pending.promise)
    const failed = (error: unknown) => {
      steps.delete(step)
      try {
        report('Source cleanup failed', error)
      } catch {
        /* Diagnostics cannot veto teardown. */
      }
      pending.reject(error)
    }
    try {
      Promise.resolve(step()).then(() => {
        steps.set(step, 'done')
        pending.resolve()
      }, failed)
    } catch (error) {
      failed(error)
    }
    return pending.promise
  }
  return {
    run,
    done: () => all.every((step) => steps.get(step) === 'done'),
    async finish(options) {
      if (options?.hooks === false)
        for (const hook of hooks) if (!steps.has(hook)) steps.set(hook, 'done')
      const results = await Promise.allSettled([run(opening), run(handoff)])
      results.push(...(await Promise.allSettled(hooks.map(run))))
      results.push(...(await Promise.allSettled([run(stopPeer)])))
      const rejected = results.filter((result) => result.status === 'rejected')
      if (rejected.length === 1) throw rejected[0]?.reason
      if (rejected.length !== 0)
        throw new AggregateError(
          rejected.map((result) => result.reason),
          'Source cleanup failed',
        )
    },
  }
}

/** Scheduling is registry-wide; stopping joins work without retrying it. */
export class SourceCleanup {
  #stopped = false
  #running = new Map<TeardownLedger, Promise<void>>()
  #timers = new Map<TeardownLedger, ReturnType<typeof setTimeout>>()
  schedule(ledger: TeardownLedger): void {
    if (this.#stopped || ledger.done() || this.#running.has(ledger) || this.#timers.has(ledger))
      return
    this.#run(ledger, 100)
  }
  #run(ledger: TeardownLedger, delay: number): void {
    const pending = ledger
      .finish()
      .then(
        () => {},
        () => {
          if (this.#stopped) return
          this.#timers.set(
            ledger,
            setTimeout(() => {
              this.#timers.delete(ledger)
              this.#run(
                ledger,
                getRetryDelay(
                  {
                    maxAttempts: 1,
                    backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
                  },
                  2,
                ),
              )
            }, delay),
          )
        },
      )
      .finally(() => {
        this.#running.delete(ledger)
      })
    this.#running.set(ledger, pending)
  }
  async stop(): Promise<void> {
    this.#stopped = true
    for (const timer of this.#timers.values()) clearTimeout(timer)
    this.#timers.clear()
    await Promise.allSettled(this.#running.values())
  }
}

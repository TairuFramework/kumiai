import { GroupHandle } from '@kumiai/mls'
import { vi } from 'vitest'

export type SendGate = {
  entered: Promise<void>
  release(): void
}
export type SentFrame = { frame: Uint8Array; generation: number; epoch: number; leaf: number }
export type SendStage = 'admit' | 'advance' | 'encrypt'
export type SendProbe = {
  sent: Array<SentFrame>
  failed: Record<SendStage, number>
  hold(stage: SendStage): SendGate
  fail(stage: SendStage, error: Error): void
  failAfterEncrypt(error: Error): void
  skipAdvance(): void
  disarm(): void
}

type Step = () => Promise<void>

export function probeSends(steers: (handle: GroupHandle) => boolean = () => true): SendProbe {
  const steps: Record<SendStage, Array<Step>> = { admit: [], advance: [], encrypt: [] }
  const failed: Record<SendStage, number> = { admit: 0, advance: 0, encrypt: 0 }
  const failures: Array<Error> = []
  const sent: Array<SentFrame> = []
  let skipped = 0
  const { advanceSenderGeneration, encrypt } = GroupHandle.prototype
  vi.spyOn(GroupHandle.prototype, 'advanceSenderGeneration').mockImplementation(async function (
    this: GroupHandle,
    params,
  ) {
    if (params.target === 0 && steers(this)) await steps.admit.shift()?.()
    if (params.target > 0 && steers(this)) {
      if (skipped > 0) {
        skipped--
        return
      }
      await steps.advance.shift()?.()
    }
    return advanceSenderGeneration.call(this, params)
  })
  vi.spyOn(GroupHandle.prototype, 'encrypt').mockImplementation(async function (
    this: GroupHandle,
    params,
  ) {
    const steered = steers(this)
    if (steered) await steps.encrypt.shift()?.()
    const frame = await encrypt.call(this, params)
    sent.push({
      frame,
      generation: this.senderGeneration() - 1,
      epoch: Number(this.epoch),
      leaf: this.ownLeafIndex,
    })
    const failure = steered ? failures.shift() : undefined
    if (failure != null) throw failure
    return frame
  })
  return {
    sent,
    failed,
    hold: (stage) => {
      const entered = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      steps[stage].push(async () => {
        entered.resolve()
        await released.promise
      })
      return { entered: entered.promise, release: released.resolve }
    },
    fail: (stage, error) => {
      steps[stage].push(async () => {
        failed[stage]++
        throw error
      })
    },
    failAfterEncrypt: (error) => {
      failures.push(error)
    },
    skipAdvance: () => {
      skipped++
    },
    disarm: () => {
      for (const queued of Object.values(steps)) queued.length = 0
      failures.length = 0
      skipped = 0
    },
  }
}

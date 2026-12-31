import { normalizeDID } from '@kokuin/token'
import type { GroupHandle } from '@kumiai/mls'
import type { ReceiveFn } from '@kumiai/mls-rpc'
import { createMutex, type Mutex } from '@sozai/async'

import type { DecryptFailure, MLSEncryptorRegistry } from '../../src/encryptor.js'

type EpochListener = (params: {
  groupID: string
  epoch: number
  members?: ReadonlySet<string>
}) => void

export class EncryptorTestRegistry implements MLSEncryptorRegistry {
  #handles = new Map<string, GroupHandle>()
  #mutexes = new Map<string, Mutex>()
  #epochs = new Map<string, number>()
  #listeners = new Set<EpochListener>()
  #failures: Array<DecryptFailure> = []
  #receives: Array<number> = []

  get receives(): ReadonlyArray<number> {
    return this.#receives
  }

  get failures(): ReadonlyArray<DecryptFailure> {
    return this.#failures
  }

  track(handle: GroupHandle): void {
    if (this.#handles.has(handle.groupID)) throw new Error(`already tracking ${handle.groupID}`)
    this.#handles.set(handle.groupID, handle)
    this.#publish(handle)
  }

  async applyCommits(groupID: string, commits: Array<Uint8Array>): Promise<void> {
    await this.#mutex(groupID).run(async () => {
      const handle = this.#handle(groupID)
      for (const commit of commits) await handle.processMessage({ message: commit })
      this.#publish(handle)
    })
  }

  encrypt({ groupID, plaintext }: { groupID: string; plaintext: Uint8Array }): Promise<Uint8Array> {
    return this.#mutex(groupID).run(() => this.#handle(groupID).encrypt({ plaintext }))
  }

  withReceiveHandle<T>(groupID: string, fn: ReceiveFn<T>): Promise<T> {
    return this.#mutex(groupID).run(async () => {
      const outcome = await fn(this.#handle(groupID))
      const { result, accepted } = 'finish' in outcome ? outcome.finish() : outcome
      this.#receives.push(accepted)
      return result
    })
  }

  groupEpoch(groupID: string): number | null {
    return this.#epochs.get(groupID) ?? null
  }

  onEpochChanged(listener: EpochListener): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  reportDecryptFailure(failure: DecryptFailure): void {
    this.#failures.push(failure)
  }

  #publish(handle: GroupHandle): void {
    const epoch = Number(handle.epoch)
    const previous = this.#epochs.get(handle.groupID)
    this.#epochs.set(handle.groupID, epoch)
    if (previous === undefined || previous === epoch) return
    const members = new Set(handle.listMembers().map((member) => normalizeDID(member.id)))
    for (const listener of this.#listeners) listener({ groupID: handle.groupID, epoch, members })
  }

  #handle(groupID: string): GroupHandle {
    const handle = this.#handles.get(groupID)
    if (handle == null) throw new Error(`no handle for ${groupID}`)
    return handle
  }

  #mutex(groupID: string): Mutex {
    let mutex = this.#mutexes.get(groupID)
    if (mutex == null) {
      mutex = createMutex()
      this.#mutexes.set(groupID, mutex)
    }
    return mutex
  }
}

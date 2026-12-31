export class PendingWork {
  #pending = new Map<string, Set<Promise<void>>>()

  has(key: string): boolean {
    return this.#pending.has(key)
  }

  add(key: string): () => void {
    const { promise, resolve } = Promise.withResolvers<void>()
    const pending = this.#pending.get(key) ?? new Set()
    this.#pending.set(key, pending.add(promise))
    return () => {
      resolve()
      pending.delete(promise)
      if (pending.size === 0 && this.#pending.get(key) === pending) this.#pending.delete(key)
    }
  }

  async settled(key: string): Promise<void> {
    await Promise.all(this.#pending.get(key) ?? [])
  }
}

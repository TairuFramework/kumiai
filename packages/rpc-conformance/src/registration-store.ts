import { describe, expect, test } from 'vitest'

export type ConformanceRegistrationStore = {
  get(): Promise<Uint8Array | null>
  put(signedGenesis: Uint8Array): Promise<void>
  clear(): Promise<void>
}

export type RegistrationStoreConformanceParams = {
  label: string
  createFixture(): Promise<{
    store: ConformanceRegistrationStore
    reopen(): Promise<ConformanceRegistrationStore>
    rejectNext(params: { method: 'put' | 'clear'; landed: boolean }): void
  }>
}

export function testRegistrationStoreConformance(params: RegistrationStoreConformanceParams): void {
  describe(`RegistrationStore conformance — ${params.label}`, () => {
    test('registration is empty idempotent exclusive and byte isolated', async () => {
      const fixture = await params.createFixture()
      const { store } = fixture
      const originalGenesis = new Uint8Array([1, 2, 3])
      expect(await store.get()).toBeNull()
      const input = originalGenesis.slice()
      await store.put(input)
      input.fill(9)
      await store.put(originalGenesis.slice())
      await expect(store.put(new Uint8Array([4]))).rejects.toThrow()
      const result = await store.get()
      result?.fill(8)
      const reopened = await fixture.reopen()
      expect(await reopened.get()).toEqual(originalGenesis)
      for (const landed of [false, true]) {
        fixture.rejectNext({ method: 'clear', landed })
        await expect(store.clear()).rejects.toThrow()
        const afterClear = await fixture.reopen()
        expect(await afterClear.get()).toEqual(landed ? null : originalGenesis)
        await store.clear()
        fixture.rejectNext({ method: 'put', landed })
        await expect(store.put(originalGenesis)).rejects.toThrow()
        const afterPut = await fixture.reopen()
        expect(await afterPut.get()).toEqual(landed ? originalGenesis : null)
        await store.put(originalGenesis)
      }
      await store.clear()
      await store.clear()
      const reopenedEmpty = await fixture.reopen()
      expect(await reopenedEmpty.get()).toBeNull()
    })
  })
}

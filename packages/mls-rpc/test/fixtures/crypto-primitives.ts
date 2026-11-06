import { nobleCryptoProvider } from '@kumiai/mls'
import { vi } from 'vitest'

export function observeKDF() {
  let observer: () => void | Promise<void> = () => {}
  const original = nobleCryptoProvider.getCiphersuiteImpl.bind(nobleCryptoProvider)
  vi.spyOn(nobleCryptoProvider, 'getCiphersuiteImpl').mockImplementation(async (id) => {
    const suite = await original(id)
    return {
      ...suite,
      kdf: {
        ...suite.kdf,
        async expand(...args) {
          const pending = observer()
          if (pending !== undefined) await pending
          return await suite.kdf.expand(...args)
        },
      },
    }
  })
  return {
    observe(fn: () => void | Promise<void>) {
      observer = fn
    },
  }
}

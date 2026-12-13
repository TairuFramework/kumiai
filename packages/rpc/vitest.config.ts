import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    maxWorkers: 2,
    execArgv: [
      '--import',
      new URL('../../scripts/vitest-native-crypto.mjs', import.meta.url).pathname,
    ],
    experimental: { diagnostics: false },
    testTimeout: 30_000,
  },
})

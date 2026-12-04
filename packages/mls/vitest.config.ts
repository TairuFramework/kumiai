import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    execArgv: [
      '--import',
      new URL('../../scripts/vitest-native-crypto.mjs', import.meta.url).pathname,
    ],
    globalSetup: ['./test/global-setup.ts'],
    server: { deps: { inline: [/@kokuin\/(?!crypto)/, /@sozai\/async/] } },
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})

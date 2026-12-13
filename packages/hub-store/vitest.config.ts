import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    maxWorkers: 2,
    hookTimeout: 120_000,
    testTimeout: 10_000,
  },
})

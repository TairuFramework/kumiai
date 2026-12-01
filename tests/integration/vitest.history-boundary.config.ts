import { defineConfig } from 'vitest/config'

import base from './vitest.config.js'

function rejectPrivateMeasurementSource(id: string) {
  if (/\/packages\/(?:(?:rpc|mls-rpc)\/src\/|mls\/test\/)/.test(id)) {
    throw new Error(`History measurements cannot load private package sources: ${id}`)
  }
}

export default defineConfig({
  ...base,
  plugins: [
    {
      name: 'history-package-boundary',
      enforce: 'pre',
      resolveId(source) {
        rejectPrivateMeasurementSource(source)
        return null
      },
      load(id) {
        rejectPrivateMeasurementSource(id)
        return null
      },
    },
  ],
  test: {
    ...base.test,
    globalSetup: [],
    include: ['test/history-frame-size.test.ts', 'test/history-measurement-boundary.test.ts'],
  },
})

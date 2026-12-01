import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'

// Measurement must remain executable using only declared package entry points.
test('history measurement uses static package imports throughout its orchestration', async () => {
  const paths = [
    '../../../packages/mls/test/fixtures/history-probe.ts',
    './history-frame-size.test.ts',
    './fixtures/history-probe.ts',
    './fixtures/controller-chain.ts',
  ]
  const scenario = new URL('./fixtures/history-frames.ts', import.meta.url)
  const sources = await Promise.all(
    paths.map((path) => readFile(new URL(path, import.meta.url), 'utf8')),
  )
  try {
    sources.push(await readFile(scenario, 'utf8'))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  for (const source of sources) {
    expect(source).not.toMatch(/\bimport\s*\(/)
    expect(source).not.toMatch(/(?:rpc|mls-rpc)\/src\//)
    expect(source).not.toMatch(/packages\/mls\/test\//)
    expect(source).not.toMatch(/type (?:RpcCodecs|EntrySeal)\b/)
  }
})

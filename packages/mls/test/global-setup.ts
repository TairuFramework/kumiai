import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serialize } from 'node:v8'
import { didFromInception, type InceptionEvent } from '@kokuin/controller'
import { createNapiCrypto } from '@kokuin/crypto-napi'

import { registryForLog } from '../src/registry.js'
import { buildSaturatedLog } from './fixtures/controller-epoch.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'

export default async function setup(): Promise<() => Promise<void>> {
  const log = await buildSaturatedLog()
  const inception = log.chain[0]
  if (inception?.event.t !== 'icp') throw new Error('Missing saturated inception')
  const registry = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: didFromInception(inception.event as InceptionEvent),
    log,
    crypto: createNapiCrypto(),
  })
  const directory = await mkdtemp(join(tmpdir(), 'kumiai-mls-saturated-'))
  const path = join(directory, 'fixture.bin')
  try {
    await writeFile(path, serialize({ log, registry }))
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  process.env.KUMIAI_MLS_SATURATED_FIXTURE_PATH = path
  return async () => {
    delete process.env.KUMIAI_MLS_SATURATED_FIXTURE_PATH
    await rm(directory, { recursive: true, force: true })
  }
}

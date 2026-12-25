import { hubProtocol } from '@kumiai/hub-protocol'
import { keyPackageBytes, readKeyPackageInfo } from '@kumiai/mls'
import { fromB64 } from '@sozai/codec'
import { expect, test } from 'vitest'

import { createKeyPackagePool } from '../src/pool.js'
import { createMemoryKeyPackagePoolStore } from '../src/pool-store.js'
import { createTestHub } from './fixtures/hub.js'

test('poolProvisionsXWingPackages', async () => {
  const hub = await createTestHub()
  const store = createMemoryKeyPackagePoolStore()
  const pool = createKeyPackagePool({
    now: Date.now,
    identity: hub.identity,
    client: hub.client,
    store,
  })

  try {
    expect(await pool.ensureStocked().orThrow()).toEqual({ minted: 20, depth: 20 })

    const packages = await hub.hubStore.fetchKeyPackages({ ownerDID: hub.identity.id, count: 20 })
    expect(packages).toHaveLength(20)

    for (const keyPackage of packages) {
      expect(keyPackage.length).toBeLessThanOrEqual(
        hubProtocol['hub/v1/keypackage/upload'].param.properties.keyPackages.items.maxLength,
      )
      expect(readKeyPackageInfo(keyPackageBytes(fromB64(keyPackage))).ciphersuite).toBe(0xf00d)
    }
  } finally {
    await hub.dispose()
  }
})

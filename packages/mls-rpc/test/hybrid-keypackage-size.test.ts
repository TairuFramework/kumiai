import { createRotate, snapshotOf } from '@kokuin/controller'
import { MAX_KEY_PACKAGE_LENGTH } from '@kumiai/hub-protocol'
import { createKeyPackageBundle } from '@kumiai/mls'
import { toB64 } from '@sozai/codec'
import { expect, test } from 'vitest'

import { fixtureOptions } from './fixtures/capability-tokens.js'
import { agent, bindingFor, buildEpoch, trustedGrant } from './fixtures/controller.js'

test('measures holder-grant KeyPackage uploads against the upload limit', async () => {
  const epoch = await buildEpoch({
    members: 10,
    renewEvery: Math.floor(Date.now() / 1000) + 10_000,
  })
  const snapshot = snapshotOf({ state: epoch.head })
  const holder = await agent(41)
  const device = await agent(62)
  for (let count = 1; count <= 50; count++) {
    const prior = epoch.log.chain.at(-1)
    if (prior == null) throw new Error('Missing prior')
    epoch.log.chain.push(
      await createRotate({
        seed: epoch.seed,
        profile: 0,
        did: epoch.did,
        prior: prior.event,
        snapshot,
      }),
    )
    if (count !== 1 && count !== 10 && count !== 50) continue
    const parent = await trustedGrant(holder, epoch.log.chain)
    const controller = await bindingFor({
      identity: device,
      prefix: epoch.log.chain,
      issuer: { identity: holder, parent },
    })
    const bundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: device, controller }),
    )
    const item = toB64(bundle.publicPackage)
    console.info(
      JSON.stringify({
        members: 10,
        rotations: count,
        bytes: bundle.publicPackage.length,
        characters: item.length,
        prefixBytes: epoch.log.chain.reduce(
          (total, entry) => total + new TextEncoder().encode(JSON.stringify(entry)).length,
          0,
        ),
        limit: MAX_KEY_PACKAGE_LENGTH,
        fitsWithMargin: item.length * 1.25 <= MAX_KEY_PACKAGE_LENGTH,
      }),
    )
    expect(item.length * 1.25).toBeLessThanOrEqual(MAX_KEY_PACKAGE_LENGTH)
  }
}, 120_000)

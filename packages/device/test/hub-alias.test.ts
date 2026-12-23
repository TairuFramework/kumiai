import { createHash } from 'node:crypto'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { toB32 } from '@sozai/codec'
import { expect, test } from 'vitest'

import { HubAddressMissingError } from '../src/errors.js'
import { hubAliasURL } from '../src/hub-alias.js'
import { createHubAddresses } from '../src/hub-url.js'

test.each([
  ['did:key:z6Mkexample', 'frsaexzf25f26apvecd4c46qdqnilnygp5cwwbndgnzkigppxsia'],
  ['did:example:hub', '5mn4gshuth6xc4yourvw6tskxcped2kgc5klosltguwsrlcjeowq'],
])('aliases match SHA-256 vectors for %s', (did, label) => {
  expect(hubAliasURL(did)).toBe(`https://${label}.kumiai-hub.invalid/`)
  expect(hubAliasURL(did)).toBe(
    `https://${toB32(createHash('sha256').update(did).digest())}.kumiai-hub.invalid/`,
  )
  expect(new URL(hubAliasURL(did)).hostname.split('.')[0]).toHaveLength(52)
})

test('equivalent peer DID forms have the same alias', async () => {
  const identity = await randomDeviceIdentity()
  expect(hubAliasURL(identity.longForm)).toBe(hubAliasURL(identity.id))
})

test.each([
  'https://hub.invalid/',
  'https://INVALID./',
  'https://invalid/',
  'https://hub.invalid../',
])('canonical accepts an alias but dial refuses %s', async (alias) => {
  const addresses = createHubAddresses()
  expect(addresses.canonical(alias)).toBe(new URL(alias).toString())
  await expect(addresses.dial(alias)).rejects.toBeInstanceOf(HubAddressMissingError)
})

test('lists filter invalid names and accept explicit alias mappings', async () => {
  const alias = hubAliasURL('did:example:hub')
  const addresses = createHubAddresses({
    resolveHubURL: () => [alias, 'https://work.example/', 'https://invalid./'],
  })
  expect(await addresses.dialAll(alias)).toEqual(['https://work.example/'])
  await expect(
    createHubAddresses({ resolveHubURL: () => [alias] }).dial(alias),
  ).rejects.toBeInstanceOf(HubAddressMissingError)
})

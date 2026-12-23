import { expect, test, vi } from 'vitest'

import { canonicalHubURL, createHubAddresses } from '../src/hub-url.js'

const privateHosts = [
  '10.0.0.0',
  '10.255.255.255',
  '172.16.0.0',
  '172.31.255.255',
  '192.168.0.0',
  '192.168.255.255',
  '169.254.0.0',
  '169.254.255.255',
  '[fc00::]',
  '[fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]',
  '[fe80::]',
  '[febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff]',
  'hub.local',
  'HUB.LOCAL',
  '[::ffff:10.0.0.0]',
  '[::ffff:10.255.255.255]',
  '[::ffff:172.16.0.0]',
  '[::ffff:172.31.255.255]',
  '[::ffff:192.168.0.0]',
  '[::ffff:192.168.255.255]',
  '[::ffff:169.254.0.0]',
  '[::ffff:169.254.255.255]',
]
const publicHosts = [
  '9.255.255.255',
  '11.0.0.0',
  '172.15.255.255',
  '172.32.0.0',
  '192.167.255.255',
  '192.169.0.0',
  '169.253.255.255',
  '169.255.0.0',
  '[fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]',
  '[fe00::]',
  '[fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff]',
  '[fec0::]',
  '10.example.com',
  '192.168.1.1.example.com',
  '172.32.0.1',
  '[::ffff:8.8.8.8]',
  '[::ffff:172.32.0.1]',
  '[::ffff:9.255.255.255]',
  '[::ffff:11.0.0.0]',
  '[::ffff:172.15.255.255]',
  '[::ffff:172.32.0.0]',
  '[::ffff:192.167.255.255]',
  '[::ffff:192.169.0.0]',
  '[::ffff:169.253.255.255]',
  '[::ffff:169.255.0.0]',
  'example.com',
  'local',
  'notlocal',
  'hub.local.example.com',
]

test.each(privateHosts)('private HTTP is opt-in for %s', (host) => {
  const url = `http://${host}/hub#fragment`
  expect(() => canonicalHubURL(url)).toThrow('HTTPS')
  expect(() => createHubAddresses().canonical(url)).toThrow('HTTPS')
  expect(createHubAddresses({ allowPrivateHTTP: true }).canonical(url)).toBe(
    new URL(`http://${host}/hub`).toString(),
  )
})

test.each(publicHosts)('private HTTP refuses public hosts and name traps: %s', (host) => {
  expect(() => createHubAddresses({ allowPrivateHTTP: true }).canonical(`http://${host}`)).toThrow(
    'HTTPS',
  )
})

test.each([
  'http://localhost',
  'http://127.0.0.1',
  'http://127.255.255.255',
  'http://[::1]',
  'https://example.com',
])('default address rules still accept %s', (url) => {
  expect(createHubAddresses().canonical(url)).toBe(canonicalHubURL(url))
})

test.each(['https://user@hub.local', 'http://user:pass@10.0.0.1', 'ftp://10.0.0.1'])(
  'private HTTP preserves other restrictions for %s',
  (url) => {
    expect(() => createHubAddresses({ allowPrivateHTTP: true }).canonical(url)).toThrow()
  },
)

test('dial canonicalises both stored and mapped URLs', async () => {
  const resolveHubURL = vi.fn(async () => 'http://192.168.1.2:7439/relay#discard')
  const addresses = createHubAddresses({ allowPrivateHTTP: true, resolveHubURL })
  expect(await addresses.dial('http://127.0.0.1:7439#discard')).toBe(
    'http://192.168.1.2:7439/relay',
  )
  expect(resolveHubURL).toHaveBeenCalledWith('http://127.0.0.1:7439/')
  expect(addresses.canonical('http://127.0.0.1:7439')).toBe('http://127.0.0.1:7439/')
  expect(await createHubAddresses().dial('https://hub.example#discard')).toBe(
    'https://hub.example/',
  )
})

test.each([
  'http://public.example',
  'http://10.example.com',
  'https://user@hub.example',
  'ftp://localhost',
])('dial refuses invalid mapped URL %s', async (mapped) => {
  const addresses = createHubAddresses({ allowPrivateHTTP: true, resolveHubURL: () => mapped })
  await expect(addresses.dial('https://hub.example')).rejects.toThrow()
})

test('default mapping stays strict and validates stored URL before mapping', async () => {
  await expect(
    createHubAddresses({ resolveHubURL: () => 'http://10.0.0.1' }).dial('https://hub.example'),
  ).rejects.toThrow('HTTPS')
  const resolveHubURL = vi.fn(() => 'https://hub.example')
  await expect(createHubAddresses({ resolveHubURL }).dial('http://10.0.0.1')).rejects.toThrow(
    'HTTPS',
  )
  expect(resolveHubURL).not.toHaveBeenCalled()
})

test('address lists canonicalise, deduplicate and preserve preference order', async () => {
  const addresses = createHubAddresses({
    resolveHubURL: () => [
      'https://home.example#one',
      'https://work.example/',
      'https://home.example/',
    ],
  })
  expect(await addresses.dialAll('https://stored.example')).toEqual([
    'https://home.example/',
    'https://work.example/',
  ])
  expect(await addresses.dial('https://stored.example')).toBe('https://home.example/')
})

test('empty address lists fail before dialling', async () => {
  await expect(
    createHubAddresses({ resolveHubURL: () => [] }).dialAll('https://stored.example'),
  ).rejects.toThrow('No address')
})

test.each(['[::ffff:127.0.0.1]', '[::ffff:7fff:ffff]'])(
  'mapped IPv4 loopback accepts HTTP for %s',
  (host) => {
    expect(canonicalHubURL(`http://${host}`)).toBe(new URL(`http://${host}`).toString())
  },
)

test.each(['localhost.', 'hub.local.', 'localhost..'])(
  'trailing dots preserve HTTP refusal for %s',
  (host) => {
    expect(() => canonicalHubURL(`http://${host}`)).toThrow('HTTPS')
    expect(() =>
      createHubAddresses({ allowPrivateHTTP: true }).canonical(`http://${host}`),
    ).toThrow('HTTPS')
  },
)

test.each([
  '100.64.0.1',
  '[::127.0.0.1]',
  '[64:ff9b::127.0.0.1]',
  '[::ffff:1:a00:1]',
  '[::ffff:1:7f00:1]',
])('other address ranges preserve HTTP refusal for %s', (host) => {
  expect(() => createHubAddresses({ allowPrivateHTTP: true }).canonical(`http://${host}`)).toThrow(
    'HTTPS',
  )
})

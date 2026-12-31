import { describe, expect, test } from 'vitest'

import type { ConformanceGroupRecord } from './records.js'
import type { ConformanceDeviceStorage } from './storage.js'
import type { DeviceStorageConformanceParams } from './suite.js'

export const groupRecord = (groupID = 'g'): ConformanceGroupRecord => ({
  groupID,
  revision: 0,
  status: 'active',
  membership: 1,
  anchored: false,
  anchor: new Uint8Array([1]),
  hubStoreID: null,
  designatedHubURL: null,
  source: { logSource: 'hub:old', hubURL: 'https://hub.example', hubStoreID: 'old' },
  hubChange: null,
  installedPublishID: null,
  receipts: [],
})

export function testRecords<TScope>(
  params: DeviceStorageConformanceParams<TScope>,
  open: () => Promise<ConformanceDeviceStorage<TScope>>,
): void {
  describe(`Device records - ${params.label}`, () => {
    test('owner and server identity use first writer and compare-and-set', async () => {
      const s = await open()
      const d = await s.device(s.base)
      expect(await d.claimOwner('did:key:alice')).toBe('did:key:alice')
      expect(await d.claimOwner('did:key:bob')).toBe('did:key:alice')
      expect(
        await d.hubs.setServerDID({
          hubURL: 'https://hub.example',
          expected: null,
          serverDID: 'did:key:hub',
        }),
      ).toBe(true)
      expect(
        await d.hubs.setServerDID({
          hubURL: 'https://hub.example',
          expected: null,
          serverDID: 'did:key:other',
        }),
      ).toBe(false)
      expect(await d.hubs.getServerDID('https://hub.example')).toBe('did:key:hub')
      expect(
        await d.hubs.setServerDID({
          hubURL: 'https://hub.example',
          expected: 'did:key:hub',
          serverDID: 'did:key:rotated',
        }),
      ).toBe(true)
      expect(
        await d.hubs.setServerDID({
          hubURL: 'https://second.example',
          expected: null,
          serverDID: 'did:key:second',
        }),
      ).toBe(true)
      expect(await d.hubs.getServerDID('https://hub.example')).toBe('did:key:rotated')
      expect(await d.hubs.getServerDID('https://second.example')).toBe('did:key:second')
    })
    test.each([true, false])(
      'address hints survive reopening independently of identity: address first %s',
      async (addressFirst) => {
        const world = await params.createWorld()
        const s = await world.open()
        const hubURL = 'https://hub.example'
        const hubs = (await s.device(s.base)).hubs
        expect(await hubs.getAddress(hubURL)).toBeNull()
        const address = 'https://home.example/'
        const set = async (tx: TScope) => {
          const h = (await s.device(tx)).hubs
          const saveAddress = () => h.setAddress({ hubURL, address })
          const saveDID = () => h.setServerDID({ hubURL, expected: null, serverDID: 'did:key:hub' })
          if (addressFirst) {
            await saveAddress()
            await saveDID()
          } else {
            await saveDID()
            await saveAddress()
          }
        }
        await s.withTransaction(s.base, set)
        await expect(
          s.withTransaction(s.base, async (tx) => {
            const device = await s.device(tx)
            await device.hubs.setAddress({
              hubURL,
              address: 'https://rollback.example/',
            })
            throw new Error('Rollback')
          }),
        ).rejects.toThrow('Rollback')
        expect(await hubs.getAddress(hubURL)).toBe(address)
        const other = 'https://second.example'
        expect(await hubs.getAddress(other)).toBeNull()
        await hubs.setAddress({ hubURL: other, address: 'https://other.example/' })
        expect(await hubs.getAddress(hubURL)).toBe(address)
        expect(await hubs.getAddress(other)).toBe('https://other.example/')
        await s.withTransaction(s.base, async (tx) => {
          const device = await s.device(tx)
          await device.hubs.setAddress({ hubURL, address: 'https://work.example/' })
        })
        await s.withTransaction(s.base, async (tx) => {
          const device = await s.device(tx)
          await device.hubs.setServerDID({
            hubURL,
            expected: 'did:key:hub',
            serverDID: 'did:key:new',
          })
        })
        const reopened = await world.open()
        const h = (await reopened.device(reopened.base)).hubs
        expect(await h.getAddress(hubURL)).toBe('https://work.example/')
        expect(await h.getServerDID(hubURL)).toBe('did:key:new')
        await world.close?.()
      },
    )
    test.each([true, false])(
      'address and identity writes in separate transactions remain independent: address first %s',
      async (addressFirst) => {
        const s = await open()
        const hubURL = 'https://hub.example'
        const saveAddress = () =>
          s.withTransaction(s.base, async (tx) => {
            const device = await s.device(tx)
            await device.hubs.setAddress({ hubURL, address: 'https://home.example/' })
          })
        const saveDID = () =>
          s.withTransaction(s.base, async (tx) => {
            const device = await s.device(tx)
            await device.hubs.setServerDID({
              hubURL,
              expected: null,
              serverDID: 'did:key:hub',
            })
          })
        if (addressFirst) {
          await saveAddress()
          await saveDID()
        } else {
          await saveDID()
          await saveAddress()
        }
        const hubs = (await s.device(s.base)).hubs
        expect(await hubs.getAddress(hubURL)).toBe('https://home.example/')
        expect(await hubs.getServerDID(hubURL)).toBe('did:key:hub')
      },
    )
    test('lists all groups including inactive records', async () => {
      const s = await open()
      const { groups } = await s.device(s.base)
      await groups.insert(groupRecord('active'))
      await groups.insert({ ...groupRecord('removed'), status: 'removed' })
      expect((await groups.list()).map((g) => g.groupID).sort()).toEqual(['active', 'removed'])
    })
    test('detachSource refuses a group with no source', async () => {
      const s = await open()
      const { groups } = await s.device(s.base)
      await groups.insert({ ...groupRecord(), source: null })
      for (const id of ['g', 'missing'])
        await expect(
          s.withTransaction(s.base, async (tx) => s.detachSource(tx, id)),
        ).rejects.toThrow()
    })
    test('insert and revision replacement isolate nested input and output', async () => {
      const s = await open()
      const d = await s.device(s.base)
      const record = groupRecord()
      expect(await d.groups.insert(record)).toBe(true)
      expect(await d.groups.insert(record)).toBe(false)
      record.anchor.fill(9)
      const read = await d.groups.get('g')
      expect(read?.anchor).toEqual(new Uint8Array([1]))
      read?.anchor.fill(8)
      expect((await d.groups.get('g'))?.anchor).toEqual(new Uint8Array([1]))
      expect(await d.groups.replace(groupRecord())).toBe(true)
      expect(await d.groups.replace(groupRecord())).toBe(false)
      expect((await d.groups.get('g'))?.revision).toBe(1)
    })
    test('a hub change survives a write and a transaction', async () => {
      const s = await open()
      const { groups } = await s.device(s.base)
      const hubChange = {
        hubURL: 'https://next.example',
        hubStoreID: 'next',
        serverDID: 'did:key:next',
        readOwed: true,
      }
      await groups.insert(groupRecord())
      expect(await groups.replace({ ...groupRecord(), hubChange })).toBe(true)
      expect((await groups.get('g'))?.hubChange).toEqual(hubChange)
      const read = { ...hubChange, readOwed: false }
      await s.withTransaction(s.base, async (tx) => {
        const port = (await s.device(tx)).groups
        expect(await port.replace({ ...groupRecord(), revision: 1, hubChange: read })).toBe(true)
        expect((await port.get('g'))?.hubChange).toEqual(read)
      })
      expect((await groups.get('g'))?.hubChange).toEqual(read)
      expect(await groups.replace({ ...groupRecord(), revision: 2, hubChange: null })).toBe(true)
      expect((await groups.get('g'))?.hubChange).toBeNull()
    })
    test('group records keep receipts of every kind and outcome', async () => {
      const s = await open()
      const { groups } = await s.device(s.base)
      const receipts = (['ledger', 'invite', 'remove', 'renew'] as const).flatMap((kind) =>
        (['rebuilding', 'lost', 'recovered', 'refused'] as const).map((outcome) => ({
          publishID: `${kind}-${outcome}`,
          outcome,
          kind,
          bodies: [`${kind}-body`],
          journal: new Uint8Array([1, 2]),
        })),
      )
      await groups.insert(groupRecord())
      expect(await groups.replace({ ...groupRecord(), receipts })).toBe(true)
      expect((await groups.get('g'))?.receipts).toEqual(receipts)
    })
    test('joins retain consumed identities and enforce expiry boundaries', async () => {
      const s = await open()
      const { joins } = await s.device(s.base)
      const join = {
        requestID: 'request',
        requestDigest: 'digest',
        keyPackage: new Uint8Array([1]),
        expiresAt: 10,
      }
      expect(await joins.put(join)).toBe(true)
      expect(await joins.put({ ...join, requestDigest: 'other' })).toBe(false)
      expect(await joins.put({ ...join, requestID: 'other' })).toBe(false)
      expect(
        await joins.consume({
          requestDigest: 'digest',
          inviteDigest: 'invite',
          groupID: 'g',
          now: 10,
        }),
      ).toBe(false)
      expect(
        await joins.consume({
          requestDigest: 'digest',
          inviteDigest: 'invite',
          groupID: 'g',
          now: 9,
        }),
      ).toBe(true)
      expect(await joins.find('digest')).toEqual({
        status: 'consumed',
        inviteDigest: 'invite',
        groupID: 'g',
      })
      expect(await joins.put(join)).toBe(false)
      expect(await joins.put({ ...join, requestDigest: 'new-digest' })).toBe(false)
      expect(await joins.put({ ...join, requestID: 'new-request' })).toBe(false)
      expect(await joins.cancel('request')).toBe(false)
      expect(await joins.expire(20)).toBe(0)
      expect(await joins.find('digest')).toEqual({
        status: 'consumed',
        inviteDigest: 'invite',
        groupID: 'g',
      })
      expect(await joins.put({ ...join, requestID: 'cancel', requestDigest: 'cancel' })).toBe(true)
      expect(await joins.cancel('cancel')).toBe(true)
      expect(
        await joins.consume({
          requestDigest: 'cancel',
          inviteDigest: 'invite',
          groupID: 'g',
          now: 9,
        }),
      ).toBe(false)
      await joins.put({ ...join, requestID: 'expire', requestDigest: 'expire' })
      expect(await joins.expire(9)).toBe(0)
      expect(await joins.expire(10)).toBe(1)
    })
    test('presence compares clocks as strings and isolates nested values', async () => {
      const s = await open()
      const { presence } = await s.device(s.base)
      const profile = {
        label: 'Alice',
        availability: 'mobile' as const,
        capabilities: [{ protocol: 'chat', version: 1, transports: ['hub'] }],
      }
      await presence.putLocal({ profile, clock: '2' })
      const a = { groupID: 'g', memberDID: 'did:key:alice', clock: '2', profile }
      expect(await presence.putAnnouncement(a)).toBe(true)
      expect(await presence.putAnnouncement(a)).toBe(false)
      expect(await presence.putAnnouncement({ ...a, groupID: 'other' })).toBe(true)
      expect(await presence.listAnnouncements('other')).toHaveLength(1)
      expect(await presence.putAnnouncement({ ...a, clock: '10' })).toBe(false)
      profile.capabilities[0]?.transports.push('changed')
      expect((await presence.getLocal()).profile?.capabilities[0]?.transports).toEqual(['hub'])
      expect(
        (await presence.listAnnouncements('g'))[0]?.profile.capabilities[0]?.transports,
      ).toEqual(['hub'])
      await presence.deleteAnnouncement(a)
      expect(await presence.listAnnouncements('g')).toEqual([])
    })
  })
}

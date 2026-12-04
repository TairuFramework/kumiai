import { normalizeDID } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import { twoDeviceProfileGroup } from './fixtures/device-harness.js'

describe('GroupMember controller surfacing', () => {
  test('a bound leaf surfaces the controller DID; a floating leaf surfaces none', async () => {
    const g = await twoDeviceProfileGroup()
    const members = g.managerGroup.listMembers()

    const manager = members.find((m) => normalizeDID(m.id) === normalizeDID(g.managerIdentity.id))
    expect(manager?.controller).toBeDefined()
    expect(normalizeDID(manager?.controller as string)).toBe(normalizeDID(g.controllerID))

    const creator = members.find((m) => normalizeDID(m.id) === normalizeDID(g.creatorIdentity.id))
    expect(creator).toBeDefined()
    expect(creator).not.toHaveProperty('controller')
  })
})

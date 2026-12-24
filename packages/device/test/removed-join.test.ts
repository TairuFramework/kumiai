import type * as Mls from '@kumiai/mls'
import { RemovedMemberError } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import { active, createTeam } from './fixtures/team.js'

const welcome = vi.hoisted(() => ({ refuse: null as null | (() => Error) }))
vi.mock('@kumiai/mls', async (importOriginal) => {
  const mls = await importOriginal<typeof Mls>()
  return {
    ...mls,
    processWelcome: async (params: Mls.ProcessWelcomeParams) => {
      if (welcome.refuse != null) throw welcome.refuse()
      return await mls.processWelcome(params)
    },
  }
})

test('a join refused for a removed device reaches the app and keeps the request', async () => {
  const f = await createTeam()
  const newcomer = await f.addMember()
  const device = await newcomer.open()
  const { request } = await device.prepareJoin()
  const invite = await f.creator.group.invite(request)
  const refusal = new RemovedMemberError({ groupID: f.groupID, memberDID: newcomer.did })
  welcome.refuse = () => refusal
  await expect(device.join(invite)).rejects.toBe(refusal)
  expect(device.groups()).toEqual([])
  welcome.refuse = null
  await active(await device.join(invite))
}, 60_000)

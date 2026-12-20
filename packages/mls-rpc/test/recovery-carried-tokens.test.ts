import { capabilityDigest } from '@kokuin/capability'
import { CAPABILITY_TOKENS_EXTENSION_TYPE, createGroup, exportGroupInfo } from '@kumiai/mls'
import { decode, mlsMessageDecoder, wireformats } from 'ts-mls'
import { expect, test } from 'vitest'

import { agent, buildEpoch, trustedGrant } from './fixtures/controller.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'

test('recovery GroupInfo carries the source tree capability token closure', async () => {
  const identity = await agent(41)
  const epoch = await buildEpoch({ members: 0 })
  const capability = await trustedGrant(identity, epoch.log.chain)
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity,
    groupID: 'recovery-carried-tokens',
    controller: {
      id: epoch.did,
      head: fixtureHead(epoch.log.chain),
      capabilityDigest: capabilityDigest(capability),
    },
    capabilityTokens: [capability],
    controllerLog: epoch.log,
  })
  const { groupInfo } = await exportGroupInfo({ group })
  const message = decode(mlsMessageDecoder, groupInfo)
  if (message?.wireformat !== wireformats.mls_group_info) throw new Error('Missing GroupInfo')
  const extension = message.groupInfo.extensions.find(
    (item) => item.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE,
  )
  expect(extension, 'GroupInfo must include capability token extension 0xf103').toBeDefined()
  expect(extension?.extensionData).toEqual(
    new TextEncoder().encode(JSON.stringify([...group.capabilityTokens.values()])),
  )
})

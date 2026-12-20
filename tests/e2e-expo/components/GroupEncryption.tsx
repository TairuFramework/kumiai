import { randomPrivateKey } from '@kokuin/expo'
import { createMultiKeyIdentity } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '@kumiai/mls'
import { useState } from 'react'
import { Button, Text } from 'react-native'

async function createGroupMessage(): Promise<string> {
  const device = () =>
    createMultiKeyIdentity({
      writeSeed: randomPrivateKey(),
      authoritySeed: randomPrivateKey(),
      agreementSeed: randomPrivateKey(),
    })
  const alice = await device()
  const bob = await device()

  const { group: aliceGroup } = await createGroup({
    now: Date.now,
    identity: alice,
    groupID: 'e2e-test',
  })

  const { invite } = await createInvite({
    group: aliceGroup,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })

  const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })

  const { welcomeMessage, newGroup } = await commitInvite({
    now: Date.now,
    group: aliceGroup,
    identity: alice,
    keyPackage: bobKP.publicPackage,
    invite,
  })

  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bobKP,
  })

  const msg = new TextEncoder().encode('hello from expo')
  const message = await newGroup.encrypt({ plaintext: msg })
  const decrypted = await bobGroup.processMessage({ message })
  if (decrypted == null) {
    throw new Error('expected an application message, got a handshake')
  }
  return new TextDecoder().decode(decrypted)
}

export default function GroupEncryption() {
  const [groupResult, setGroupResult] = useState<string | null>(null)

  return groupResult ? (
    <Text>Group E2EE: {groupResult}</Text>
  ) : (
    <Button
      title="Group E2EE"
      onPress={() => {
        createGroupMessage().then(
          (text) => {
            setGroupResult(text === 'hello from expo' ? 'OK' : `FAIL: ${text}`)
          },
          (error) => {
            setGroupResult(`ERROR: ${error}`)
          },
        )
      }}
    />
  )
}

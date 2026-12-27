import type { MultiKeyIdentity } from '@kokuin/token'

import { commitInvite, createInvite } from '../../src/group-commit.js'
import { createKeyPackageBundle } from '../../src/group-credential.js'
import type { GroupHandle } from '../../src/group-handle.js'
import { processWelcome } from '../../src/group-welcome.js'
import { signLedgerEntry } from '../../src/ledger.js'
import { fixtureOptions } from './capability-tokens.js'
import { addMember, agent, bindingFor, lifecycleGroup } from './lifecycle-ledger.js'

export async function leaveWorld({ observer = false }: { observer?: boolean } = {}) {
  const f = await lifecycleGroup()
  const bob = await agent(62)
  const carol = await agent(63)
  const first = await addMember({
    group: f.group,
    identity: bob,
    binding: await bindingFor({ identity: bob }),
  })
  const second = await addMember({
    group: first.group,
    identity: carol,
    binding: await bindingFor({ identity: carol }),
  })
  await first.joined.processMessage({ message: second.message })
  if (observer) {
    const identity = await agent(64)
    const third = await addMember({
      group: second.group,
      identity,
      binding: await bindingFor({ identity }),
    })
    await first.joined.processMessage({ message: third.message })
    await second.joined.processMessage({ message: third.message })
    return {
      ...f,
      group: third.group,
      bob,
      carol,
      receivers: [first.joined, second.joined, third.joined],
    }
  }
  return { ...f, group: second.group, bob, carol, receivers: [first.joined, second.joined] }
}

export async function leaveToken({
  group,
  identity,
  subject = identity.id,
  value = { op: 'leave' },
}: {
  group: GroupHandle
  identity: MultiKeyIdentity
  subject?: string
  value?: unknown
}) {
  return signLedgerEntry({
    identity,
    entry: { type: 'kumiai.device', groupID: group.groupID, subject, value },
  })
}

export async function inviteLeaver({
  group,
  identity,
  recipient,
  binding,
}: {
  group: GroupHandle
  identity: MultiKeyIdentity
  recipient: MultiKeyIdentity
  binding?: Awaited<ReturnType<typeof bindingFor>>
}) {
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: recipient,
      controller: binding ?? (await bindingFor({ identity: recipient })),
    }),
  )
  const { invite } = await createInvite({ group, identity, recipientDID: recipient.id })
  const added = await commitInvite({
    group,
    identity,
    now: Date.now,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const joined = await processWelcome({
    identity: recipient,
    invite: added.invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveLedgerEntries: group.resolveLedgerEntries },
  })
  return { ...added, joined: joined.group }
}

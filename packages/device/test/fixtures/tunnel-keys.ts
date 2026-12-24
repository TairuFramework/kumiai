import {
  type GroupHandle,
  openTunnel,
  readTunnelEpoch,
  readTunnelOpen,
  type TunnelSession,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'

export const TUNNEL_PROTOCOL = 'test/tunnel'

export type TunnelKeyPair = { opener: TunnelSession; acceptor: TunnelSession }

export async function createTunnelHandles(size = 1): Promise<Array<GroupHandle>> {
  const group = await createRealGroupFactory(createLedgerEntrySlot)(size, 'tunnels')
  return [group.committer.handle, ...group.members.map((member) => member.handle)]
}

export async function agreeTunnelKeys(
  opener: GroupHandle,
  acceptor: GroupHandle,
): Promise<TunnelKeyPair> {
  const opening = await openTunnel({
    group: opener,
    epoch: await readTunnelEpoch({ group: opener }),
    peerDID: acceptor.credential.id,
    protocol: TUNNEL_PROTOCOL,
  })
  const request = await readTunnelOpen({
    group: acceptor,
    epoch: await readTunnelEpoch({ group: acceptor }),
    message: opening.message,
    senderDID: opener.credential.id,
  })
  await request.verify()
  const accepted = await request.accept()
  const answer = await opening.readAnswer(accepted.message)
  if (answer.kind !== 'accept') throw new Error('Expected an accepted opening')
  return { opener: answer.session, acceptor: accepted.session }
}

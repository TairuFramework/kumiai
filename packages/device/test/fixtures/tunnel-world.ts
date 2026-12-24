import {
  commitLedgerEntries,
  type GroupHandle,
  type LeafChanges,
  signLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { buildRealCommit, createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import type { Logger } from '@sozai/log'
import { createRuntime } from '@sozai/runtime'

import { createTunnelTopicOpener, type TunnelContext } from '../../src/tunnel-context.js'
import { createDeviceTunnelSlots } from '../../src/tunnel-limits.js'
import { createTunnelHub } from './tunnel-hub.js'

export type TunnelListener = { epochChanged(changes: LeafChanges | null): void }

export async function createTunnelWorld({ size = 1, logger }: { size?: number; logger?: Logger }) {
  const group = await createRealGroupFactory(createLedgerEntrySlot)(size, 'tunnels')
  const hub = createTunnelHub()
  const members = [group.committer, ...group.members].map((member) => {
    const { id: did } = member.identity
    const listeners = new Set<TunnelListener>()
    const slots = createDeviceTunnelSlots({ now: () => performance.now() })
    const link = hub.connect(did)
    const topics = createTunnelTopicOpener({ hub: () => link, localDID: did, logger })
    const state = {
      did,
      link,
      slots,
      topics,
      listeners,
      connected: true,
      epochAhead: 0,
      beforeRead: async (): Promise<void> => {},
      handle: (): GroupHandle => member.handle,
    }
    const context: TunnelContext = {
      localDID: did,
      runtime: createRuntime(),
      logger,
      slots,
      hub: () => link,
      isConnected: () => state.connected,
      groupEpoch: () => Number(member.handle.epoch) + state.epochAhead,
      openTopic: topics.open,
      readHandle: async (fn) => {
        await state.beforeRead()
        return fn(member.handle.clone())
      },
    }
    return { ...state, state, context, member }
  })
  const at = (index: number) => {
    const member = members[index]
    if (member == null) throw new Error(`Missing member ${index}`)
    return member
  }
  const announce = (index: number, changes?: LeafChanges | null) => {
    const { member, listeners } = at(index)
    const applied =
      changes === undefined ? (member.handle.lastTransition?.changes ?? null) : changes
    for (const listener of listeners) listener.epochChanged(applied)
  }
  return {
    group,
    hub,
    at,
    announce,
    rotate: async () => {
      const { committer } = group
      const { newGroup } = await commitLedgerEntries({
        group: committer.handle,
        identity: committer.identity,
        tokens: [
          await signLedgerEntry({
            identity: committer.identity,
            entry: {
              type: 'test.value',
              groupID: committer.handle.groupID,
              subject: committer.identity.id,
              value: crypto.randomUUID(),
            },
          }),
        ],
      })
      committer.handle = newGroup
      announce(0)
    },
    commit: async (options: { removes?: number; without?: Array<number> } = {}) => {
      const message = await buildRealCommit(group, options)
      announce(0)
      for (const [index, member] of group.members.entries()) {
        if (index === options.removes || options.without?.includes(index + 1)) continue
        await member.handle.processMessage({ message, resolveCarriedTokens: async () => [] })
        announce(index + 1)
      }
      return message
    },
  }
}
export type TunnelWorld = Awaited<ReturnType<typeof createTunnelWorld>>

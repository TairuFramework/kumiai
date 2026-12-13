import { digestOf, type SignedEvent } from '@kokuin/controller'

import type { ControllerHeadRef, ResolveControllerChain } from '../../src/credential.js'

const chains = new Map<string, Array<SignedEvent>>()

export function fixtureHead(chain: Array<SignedEvent>): ControllerHeadRef {
  const event = chain.at(-1)?.event
  const head = { sequence: event?.s ?? 0, digest: digestOf(event ?? {}) }
  chains.set(JSON.stringify(head), structuredClone(chain))
  return head
}

export function fixtureChain(head: ControllerHeadRef | undefined): Array<SignedEvent> {
  if (head == null) return []
  const chain = chains.get(JSON.stringify(head))
  if (chain == null) throw new Error('Missing fixture chain')
  return structuredClone(chain)
}

export const fixtureResolveControllerChain: ResolveControllerChain = async ({ head }) =>
  structuredClone(chains.get(JSON.stringify(head)) ?? null)

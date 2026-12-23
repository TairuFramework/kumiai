import { normalizeDID } from '@kokuin/token'
import { HLC } from '@sozai/hlc'

export function nextPresenceClock({
  did,
  stored,
  now,
}: {
  did: string
  stored: string | null
  now: number
}): string {
  const clock = new HLC({ nodeID: normalizeDID(did), now: () => now })
  const previous = stored == null ? null : HLC.tryParse(stored)
  return HLC.serialize(previous == null ? clock.now() : clock.receive(previous))
}

export function acceptsPresenceClock({
  clock,
  memberDID,
  now,
}: {
  clock: string
  memberDID: string
  now: number
}): boolean {
  if (clock.length > 512 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z:\d{8}:/.test(clock))
    return false
  const parsed = HLC.tryParse(clock)
  return (
    parsed != null &&
    HLC.serialize(parsed) === clock &&
    parsed.nodeID === normalizeDID(memberDID) &&
    parsed.wallTime <= now + 300_000
  )
}

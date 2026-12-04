export type DetectRosterChangeParams = {
  before: Array<string>
  after: Array<string>
}

export function detectRosterChange({ before, after }: DetectRosterChangeParams): boolean {
  const held = new Set(before)
  const present = new Set(after)
  if (held.size !== present.size) return true
  for (const did of held) {
    if (!present.has(did)) return true
  }
  return false
}

export type DetectLeafAdmissionParams = {
  before: Array<string>
  after: Array<string>
}

export function detectLeafAdmission({ before, after }: DetectLeafAdmissionParams): boolean {
  const held = new Set(before)
  for (const admission of after) {
    if (!held.has(admission)) return true
  }
  return false
}

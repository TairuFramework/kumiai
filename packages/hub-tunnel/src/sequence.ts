export function precedesSequenceID(a: string, b: string): boolean {
  if (a.length !== b.length && /^\d+$/.test(a) && /^\d+$/.test(b)) return BigInt(a) < BigInt(b)
  return a < b
}

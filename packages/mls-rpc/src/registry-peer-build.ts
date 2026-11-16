// Only registry internals can mark a build after submission validation succeeds.
export const registryPeerExpectedClosure = new WeakMap<object, (transition: string) => void>()

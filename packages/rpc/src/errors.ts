export class PeerDisposedError extends Error {
  override name = 'PeerDisposedError'
}

export class LogClosedError extends Error {
  override name = 'LogClosedError'
}

export class PeerRemovedError extends Error {
  override name = 'PeerRemovedError'
}

export class CommitBuildHooksError extends Error {
  constructor() {
    super('GroupMLS must implement prepareCommitBuild and commitBuildFramed together')
    this.name = 'CommitBuildHooksError'
  }
}

export class AppOutboxFullError extends Error {
  override name = 'AppOutboxFullError'
}

export class AppEntryTooLargeError extends Error {
  override name = 'AppEntryTooLargeError'
}

export class SendNotAdmissibleError extends Error {
  override name = 'SendNotAdmissibleError'
  #reason: 'lapsed'

  constructor(reason: 'lapsed') {
    super(`Send is not admissible: ${reason}`)
    this.#reason = reason
  }

  get reason(): 'lapsed' {
    return this.#reason
  }
}

export type HubActivationErrorParams = {
  phase: 'configuration' | 'registration' | 'genesis' | 'proof' | 'binding'
  cause: unknown
}

export class HubActivationError extends Error {
  override name = 'HubActivationError'
  #phase: HubActivationErrorParams['phase']

  constructor(params: HubActivationErrorParams) {
    super(`Hub activation failed during ${params.phase}: ${String(params.cause)}`, {
      cause: params.cause,
    })
    this.#phase = params.phase
  }

  get phase(): HubActivationErrorParams['phase'] {
    return this.#phase
  }
}

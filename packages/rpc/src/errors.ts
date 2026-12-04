export class PeerDisposedError extends Error {
  override name = 'PeerDisposedError'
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

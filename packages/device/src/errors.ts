export class DeviceDisposedError extends Error {
  constructor() {
    super('Device is disposed')
    this.name = 'DeviceDisposedError'
  }
}

export class AnchorMismatchError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Group anchor differs: ${groupID}`)
    this.name = 'AnchorMismatchError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class HubStoreMismatchError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Group hub store differs: ${groupID}`)
    this.name = 'HubStoreMismatchError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class GroupRecordConflictError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Group record conflict: ${groupID}`)
    this.name = 'GroupRecordConflictError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

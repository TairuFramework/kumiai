export type AppCursorStoreSaveParams = {
  topicID: string
  position: string
}

export type AppCursorStore = {
  load(topicID: string): Promise<string | null>
  save(params: AppCursorStoreSaveParams): Promise<void>
}

export type AppWindowPruned = {
  groupID: string
  protocol: string
  cursor: string
  oldest: string | null
}

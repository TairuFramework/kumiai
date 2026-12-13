export type AppCursorKey = {
  source: string
  topicID: string
  authority?: { audience: string; chainID: string; nodeID: string }
}

export type AppCursorStoreSaveParams = AppCursorKey & { position: string }

export type AppCursorStore = {
  load(key: AppCursorKey): Promise<string | null>
  save(params: AppCursorStoreSaveParams): Promise<void>
}

export type AppWindowPruned = {
  groupID: string
  protocol: string
  cursor: string
  oldest: string | null
}

export type ClaudeTranscriptMcpApp = {
  assistantUuid: string
  resultUuid: string
  toolUseId: string
  serverName: string
  toolName: string
}

export type ClaudeMcpAppInitial = {
  arguments: Record<string, unknown>
  result: { content?: unknown[]; structuredContent?: unknown; _meta?: Record<string, unknown> }
}

export type ClaudePrintMcpRequest = { threadId: string; panelId: string; terminal?: boolean } & (
  | { kind: 'status' }
  | { kind: 'begin'; serverName: string }
  | { kind: 'complete'; attemptId: string; callbackUrl: string }
  | { kind: 'reconnect'; serverName: string }
  | { kind: 'watchApp'; appId: string }
  | { kind: 'openApp'; serverName: string; toolName: string; source?: ClaudeTranscriptMcpApp }
  | { kind: 'callAppTool'; appId: string; toolName: string; arguments: Record<string, unknown> }
  | { kind: 'readAppResource'; appId: string; uri: string }
  | { kind: 'closeApp'; appId: string }
  | { kind: 'close' }
)

export type ClaudePrintMcpAuthentication = {
  attemptId: string
  serverName: string
  authUrl: string
  callbackExpected: boolean
}

export type ClaudePrintMcpReply = {
  servers: { name: string; status: string; apps?: { name: string; description?: string }[] }[]
  app?: { id: string; name: string; url: string; initial?: ClaudeMcpAppInitial }
  appResult?: unknown
  appRetirement?: string
  authentication?: ClaudePrintMcpAuthentication
  ownerUnavailable?: true
}

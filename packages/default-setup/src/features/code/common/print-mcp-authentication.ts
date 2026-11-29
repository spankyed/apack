export type ClaudePrintMcpRequest = { threadId: string; panelId: string } & (
  | { kind: 'status' }
  | { kind: 'begin'; serverName: string }
  | { kind: 'complete'; attemptId: string; callbackUrl: string }
  | { kind: 'close' }
)

export type ClaudePrintMcpAuthentication = {
  attemptId: string
  serverName: string
  authUrl: string
  callbackExpected: boolean
}

export type ClaudePrintMcpReply = {
  servers: { name: string; status: string }[]
  authentication?: ClaudePrintMcpAuthentication
}

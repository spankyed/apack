import type { ClaudeMcpAppInitial } from '../../../common/print-mcp-authentication.ts'

/** One Claude-owned MCP connection for one guest. Closing a view cancels its work. */
export interface ClaudeMcpAppConnection {
  readonly signal: AbortSignal
  readonly resourceUri?: string
  readonly initial?: ClaudeMcpAppInitial
  read(uri: string, signal: AbortSignal): Promise<unknown>
  call(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
}

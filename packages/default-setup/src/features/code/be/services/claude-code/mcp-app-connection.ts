/** One Claude-owned MCP connection for one guest. Closing a view cancels its work. */
export interface ClaudeMcpAppConnection {
  readonly signal: AbortSignal
  read(uri: string, signal: AbortSignal): Promise<unknown>
  call(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
}

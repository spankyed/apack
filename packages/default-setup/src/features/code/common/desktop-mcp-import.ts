import { parseCommandArguments } from './command-arguments.ts'
import type { ClaudeNativeTerminalSession, ClaudeNativeTerminalSize } from './native-terminal.ts'

export type DesktopMcpImportScope = 'local' | 'project' | 'user'

export type DesktopMcpImportView = { id: string; scope: DesktopMcpImportScope } & (
  | { status: 'opening' }
  | { status: 'closing' }
  | { status: 'live'; terminal: ClaudeNativeTerminalSession }
  | { status: 'exited' | 'error'; message: string }
)

export type DesktopMcpImportOperation =
  | { type: 'CLAUDE_DESKTOP_MCP_IMPORT'; scope: DesktopMcpImportScope }
  | { type: 'CLAUDE_DESKTOP_MCP_IMPORT_CLOSE'; importId: string }
  | ({ type: 'CLAUDE_DESKTOP_MCP_IMPORT_RESIZE'; importId: string } & ClaudeNativeTerminalSize)

export function isDesktopMcpImportScope(value: unknown): value is DesktopMcpImportScope {
  return value === 'local' || value === 'project' || value === 'user'
}

export function desktopMcpImportRequest(text: string): { scope: DesktopMcpImportScope } | { error: string } | undefined {
  let args: string[]
  try { args = parseCommandArguments(text) } catch {
    return /^\s*add-from-claude-desktop(?:\s|$)/.test(text) ? { error: 'Check the quotes in the import command.' } : undefined
  }
  if (args.shift() !== 'add-from-claude-desktop') return
  const end = args.indexOf('--')
  if (args.slice(0, end === -1 ? undefined : end).some(option => option === '--help' || option === '-h')) return
  if (!args.length) return { scope: 'local' }
  const [flag, value] = args
  if (args.length === 2 && (flag === '--scope' || flag === '-s') && isDesktopMcpImportScope(value)) return { scope: value }
  const inline = args.length === 1 ? /^(?:--scope|-s)=(.+)$/.exec(flag!)?.[1] : undefined
  if (isDesktopMcpImportScope(inline)) return { scope: inline }
  return { error: 'Use /cc-mcp add-from-claude-desktop with optional --scope local, project, or user.' }
}

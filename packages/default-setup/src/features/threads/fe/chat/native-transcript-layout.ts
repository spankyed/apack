import type { InjectionKey } from 'vue'
import type { ClaudeUiTranscriptLayout } from '#features/code/be/services/claude-code/ui-presentation.ts'
export const claudeTranscriptLayout: InjectionKey<(layout: ClaudeUiTranscriptLayout) => void> = Symbol('claude-transcript-layout')

import type { ClaudeTranscriptMcpApp } from '#features/code/common/print-mcp-authentication.ts'
export const openClaudeTranscriptMcpApp: InjectionKey<(link: ClaudeTranscriptMcpApp & { sessionId: string }) => void> = Symbol('open-claude-transcript-mcp-app')

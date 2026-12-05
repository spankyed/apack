import { ClaudeNativeMcpTaskInfoSchema } from '../../../common/native-mcp-task.ts'
import { z } from 'zod'
import type { ClaudeNativeTaskDetails } from '../../../common/native-terminal.ts'
import { nativeBashOutputFile } from '../../../common/native-bash-output.ts'
export const ClaudeNativeTaskResultSchema = z.object({
  view: z.object({ taskId: z.string().min(1).max(256).nullable() }).optional(),
  sent: z.boolean().optional(),
  input: z.object({ messageId: z.string().uuid(), mode: z.enum(['queued', 'resumed']) }).optional(),
  stopped: z.boolean().optional(),
  paused: z.boolean().optional(),
  resume:z.object({taskId:z.string().min(1).max(256),runId:z.string().min(1).max(256),requested:z.literal(true)}).optional(),
  worker: z.object({ agentId:z.string().min(1).max(256),operation:z.enum(['skip_worker','retry_worker']),accepted:z.literal(true) }).optional(),
  details: z.object({ mcp: ClaudeNativeMcpTaskInfoSchema.optional(), shell:z.object({command:z.string().max(16384),commandTruncated:z.boolean(),cwd:z.string().max(4096).optional(),output:z.string().max(8192),totalBytes:z.number().int().nonnegative(),truncated:z.boolean()}).optional(), handback:z.object({taskId:z.string().min(1).max(256),text:z.string(),warning:z.string().optional()}).optional(), workflow: z.object({settled:z.boolean(),canPause:z.boolean(),canResume:z.boolean(),canStop:z.boolean(), progress: z.array(z.object({ type: z.enum(['workflow_phase','workflow_agent','workflow_log']), index: z.number().int().nonnegative().optional(), phaseIndex: z.number().int().nonnegative().optional(), tokens: z.number().int().nonnegative().optional(), toolCalls: z.number().int().nonnegative().optional(), title:z.string().max(4096).optional(),kind:z.string().max(4096).optional(),label:z.string().max(4096).optional(),state:z.string().max(4096).optional(),phaseTitle:z.string().max(4096).optional(),agentId:z.string().max(4096).optional(),model:z.string().max(4096).optional(),error:z.string().max(4096).optional(),resultPreview:z.string().max(4096).optional(),message:z.string().max(4096).optional(), cached:z.boolean().optional(),skipped:z.boolean().optional(),controlToken:z.string().regex(/^[a-f0-9]{64}$/).optional() })).max(100), logs:z.array(z.string().max(4096)).max(100),output:z.string().max(32768).optional(),outputUnavailable:z.boolean(),truncated:z.boolean(), name: z.string().max(256).optional(), runId: z.string().max(256).optional(), agentCount: z.number().finite().nonnegative(), phaseCount: z.number().int().nonnegative() }).optional(), taskId: z.string().max(256), name: z.string(), teammateName: z.string().min(1).max(256).optional(), ancestors: z.array(z.object({ taskId: z.string().min(1).max(256), name: z.string().min(1).max(256) })).max(32).optional(), status: z.string(), canMessage: z.boolean(), canInput: z.boolean(), canFocusInput: z.boolean().optional(), externalPane: z.literal(true).optional(), canAttach: z.literal(true).optional(), metadata: z.object({ prompt: z.string().max(16384).optional(), promptTruncated: z.boolean(), model: z.string().optional(), effort: z.string().optional(), elapsedMs: z.number().finite().nonnegative().optional(), tokenCount: z.number().finite().nonnegative().optional(), toolUseCount: z.number().finite().nonnegative().optional(), error: z.string().max(16384).optional(), errorTruncated: z.boolean() }).optional(), messages: z.array(z.discriminatedUnion('role', [
    z.object({ uuid: z.string().min(1).max(256), role: z.enum(['user', 'assistant']), text: z.string().max(131072), renderText: z.string().max(131072).optional(), apiMessageId: z.string().max(256).optional(), toolUse: z.object({ id: z.string().min(1).max(256), running: z.boolean(), resultUuid: z.string().min(1).max(256).optional() }).optional(), assistantBlocks: z.array(z.discriminatedUnion('kind', [z.object({ kind: z.literal('text'), text: z.string().max(131072) }), z.object({ kind: z.literal('tool'), id: z.string().min(1).max(256), tool: z.string().min(1).max(256), running: z.boolean(), resultUuid: z.string().min(1).max(256).optional() })])).min(2).max(100).optional(), toolResult: z.object({ toolUseId: z.string().min(1).max(256), assistantUuid: z.string().min(1).max(256), tool: z.string().min(1).max(256), isErrored: z.boolean(), persistedOutput: z.object({ persistedOutputPath: z.string().max(4096), persistedOutputSize: z.number().int().positive() }).optional() }).optional(), origin: z.object({ kind: z.string().max(64), name: z.string().max(256).optional(), asUser: z.boolean().optional(), server: z.string().max(256).optional() }).optional() }),
    z.object({ uuid: z.string().min(1).max(256), role: z.literal('system'), text: z.string().max(131072), compaction: z.enum(['boundary', 'summary']) }),
  ])).max(100), truncated: z.boolean(), olderBefore: z.string().min(1).max(256).optional(), textTruncated: z.literal(true).optional() }).refine(details=>!details.handback||details.handback.taskId===details.taskId,'Handback belongs to a different native Agent').optional(),
})

export function parseClaudeNativeTaskResult(value: unknown, sessionId: string) {
  const result = ClaudeNativeTaskResultSchema.parse(value)
  const details: ClaudeNativeTaskDetails | undefined = result.details && {
    ...result.details,
    messages: result.details.messages.map(message => {
      if (message.role === 'system' || !message.toolResult) return message
      const { persistedOutput, ...toolResult } = message.toolResult
      const outputFile = toolResult.tool === 'Bash' && !toolResult.isErrored
        ? nativeBashOutputFile(sessionId, persistedOutput, message.text)
        : undefined
      return { ...message, toolResult: { ...toolResult, ...(outputFile ? { outputFile } : {}) } }
    }),
  }
  return { ...result, details }
}

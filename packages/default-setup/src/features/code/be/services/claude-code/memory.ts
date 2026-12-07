import { z } from 'zod'
import { ClaudeProtocolError } from './errors.ts'
import { execOnce } from './runner.ts'

const ClaudeMemoryWriteSchema = z.object({
  ok: z.literal(true),
  written: z.object({ autoMemoryEnabled: z.boolean().optional(), autoDreamEnabled: z.boolean().optional() }),
})

/** Native persistence and effective availability have separate receipts. */
export async function setClaudeMemoryPreference(
  preference: 'autoMemoryEnabled' | 'autoDreamEnabled',
  enabled: boolean,
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<void> {
  const result = await execOnce(['edit-memory-settings', '--json'], {
    ...options, input: JSON.stringify({ [preference]: enabled }) + '\n', timeoutMs: 15_000,
  })
  const receipt = ClaudeMemoryWriteSchema.parse(JSON.parse(result.stdout))
  if (receipt.written[preference] !== enabled) {
    const label = preference === 'autoDreamEnabled' ? 'Auto-dream' : 'Auto-memory'
    throw new ClaudeProtocolError(`Native ${label} acknowledgement does not match the request`)
  }
}

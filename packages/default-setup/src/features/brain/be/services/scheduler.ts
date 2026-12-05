import { Cron } from 'croner';
import { createLogger } from '@apackdev/sdk/logger';
import { errorMessage } from '@apackdev/sdk/utils/pure';

const logger = createLogger('scheduler');

/**
 * Maximum delay passed to a single timer arm (Node.js 32-bit signed `setTimeout` cap, ~24.8 days).
 * Longer waits are chunked across consecutive arms until `now >= targetAt`.
 */
export const MAX_ARM_DELAY_MS = 0x7fffffff;

/**
 * Pure cron calculation: returns the next timestamp (epoch ms) strictly after `afterMs` matching
 * `cronExpression`, or `null` if the expression is invalid or has no future occurrence.
 */
export function nextScheduleAt(cronExpression: string, afterMs: number): number | null {
  try {
    const job = new Cron(cronExpression, { paused: true });
    const next = job.nextRun(new Date(afterMs));
    return next ? next.getTime() : null;
  } catch (err) {
    logger.error(`Invalid schedule expression "${cronExpression}": ${errorMessage(err)}`);
    return null;
  }
}

/**
 * Returns the clamped positive millisecond delay for arming a timer toward `targetAt` from `now`.
 */
export function armDelayFor(targetAt: number, now: number): number {
  return Math.max(1, Math.min(targetAt - now, MAX_ARM_DELAY_MS));
}

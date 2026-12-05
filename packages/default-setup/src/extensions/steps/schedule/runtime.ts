import type { TriggerRuntimeNode, TriggerRuntimeContext } from '@apackdev/sdk/steps';

export function register(node: TriggerRuntimeNode, ctx: TriggerRuntimeContext): void {
  ctx.schedule(node.id, node.cronExpression as string);
}

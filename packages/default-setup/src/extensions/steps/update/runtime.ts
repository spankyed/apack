import type { ExecutionContext, StepInput } from '@apackdev/sdk/steps';
import { createLogger } from '@apackdev/sdk/logger';
import { extractValueByPath } from '@apackdev/sdk/utils';
import { query, transact, write, type EARS } from '#generated/ears.ts';
import { assertEntityType, createEntityRow, reportStepError, stepFields } from '../create/runtime.ts';
import type { UpdateNode } from './types.ts';

const brainLogger = createLogger('brain', { debug: true });

type StepActor = { send: (event: { type: 'COMPLETE'; result: unknown } | { type: 'ERROR'; error: unknown }) => void };

/** The target's id: a `$.` path resolved against the execution context, or the literal id */
function resolveTarget(target: string, ctx: ExecutionContext): unknown {
  return target.startsWith('$.') ? extractValueByPath(ctx, target) : target;
}

export async function handler(input: StepInput, node: unknown, ctx: ExecutionContext, actor: unknown) {
  const n = node as UpdateNode;
  const a = actor as StepActor;
  try {
    const resolved = resolveTarget(n.target, ctx);
    if (resolved !== undefined && resolved !== null && resolved !== '' && typeof resolved !== 'string') {
      throw new Error(`Update step "${n.label}": target "${n.target}" resolved to ${JSON.stringify(resolved)}, not an entity id`);
    }
    const id = (resolved || undefined) as EARS.EntityId | undefined;
    const fields = stepFields(input);

    if (id && query.ids(id).pickOne()) {
      const updated = transact(() => {
        write(id).setMany(fields);
        return query.ids(id).pickOne();
      });
      brainLogger.debug(`Updated ${id} in node: ${n.label}`, { fields });
      a.send({ type: 'COMPLETE', result: { ...updated, updated: true } });
      return;
    }

    const missing = id ? `No entity has id "${id}"` : `Target "${n.target}" resolved to no id`;
    switch (n.onMissing ?? 'fail') {
      case 'ignore':
        brainLogger.debug(`${missing}; update node "${n.label}" ignores it`);
        a.send({ type: 'COMPLETE', result: { updated: false } });
        return;
      case 'create': {
        assertEntityType(n.entityTypeTarget, n.label);
        const row = createEntityRow(n.entityTypeTarget, fields, undefined);
        brainLogger.debug(`${missing}; update node "${n.label}" created ${row.id}`, { row });
        a.send({ type: 'COMPLETE', result: { ...row, updated: false, created: true } });
        return;
      }
      default:
        throw new Error(`Update step "${n.label}": ${missing}`);
    }
  } catch (error) {
    a.send({ type: 'ERROR', error: reportStepError(error, input, n, ctx) });
  }
}

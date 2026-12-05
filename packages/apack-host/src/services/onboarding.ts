import type { Ears } from '@elmdb/ears';
import type { PortOutcome } from '@apackdev/state';
import type { RootEvents } from '@apackdev/sdk/runtime';
import type { OnboardingService } from '@apackdev/sdk/services';
import { createAppState } from '../app-state/index.ts';
import { _observeIncomingAsk } from '../bus/bus.ts';
import { HOST } from '../refs.ts';

type OnboardingEars = Pick<Ears, 'query' | 'upsert' | 'transact'>;

/**
 * Onboarding belongs to this app's engine, including after another runtime is bound in a test.
 * When a host bus with `applicationSystem` is running on `rootEvents`, `complete()` routes through
 * `applicationSystem`'s `COMPLETE_ONBOARDING` ask so the `AppState` write runs inside the owning
 * system's step transaction; headless runtimes without a bus commit in an explicit `transact()`.
 */
export function createOnboarding(
  ears: OnboardingEars | (() => OnboardingEars),
  rootEvents?: Pick<RootEvents, 'emitIncoming'>,
): OnboardingService {
  const resolveEars = typeof ears === 'function' ? ears : () => ears;
  const state = () => createAppState(resolveEars());
  return {
    isComplete: () => state().get().hasOnboarded,
    complete: () => {
      if (rootEvents) {
        let outcome: PortOutcome | undefined;
        const event = { type: 'COMPLETE_ONBOARDING' as const };
        const observed = _observeIncomingAsk(event, (result) => { outcome = result; });
        try {
          rootEvents.emitIncoming({ to: HOST.application, event });
        } finally {
          observed.done();
        }
        if (observed.accepted) {
          if (!outcome) throw new Error('COMPLETE_ONBOARDING did not settle synchronously');
          if (!outcome.ok) throw new Error(outcome.failure.message);
          return;
        }
      }
      const engine = resolveEars();
      engine.transact(() => createAppState(engine).update({ hasOnboarded: true }));
    },
  };
}

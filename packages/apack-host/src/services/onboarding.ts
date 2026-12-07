import type { Ears } from '@elmdb/ears';
import type { OnboardingService } from '@apackdev/sdk/services';
import { createAppState } from '../app-state/index.ts';

type OnboardingEars = Pick<Ears, 'query' | 'upsert' | 'transact'>;

/**
 * Onboarding belongs to this app's engine, including after another runtime is bound in a test. `complete()` commits
 * its `AppState` write as a unit of its own, which nests in the step that called it when there is one: the row is
 * the host's, and no system holds anything about it that the write would have to go through.
 */
export function createOnboarding(ears: OnboardingEars | (() => OnboardingEars)): OnboardingService {
  const resolveEars = typeof ears === 'function' ? ears : () => ears;
  const state = () => createAppState(resolveEars());
  return {
    isComplete: () => state().get().hasOnboarded,
    complete: () => {
      const engine = resolveEars();
      engine.transact(() => createAppState(engine).update({ hasOnboarded: true }));
    },
  };
}

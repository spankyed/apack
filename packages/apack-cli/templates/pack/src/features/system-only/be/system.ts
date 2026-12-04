import { state } from '#generated/state.ts';
import type { ContractAsks, NormalizeAsks } from '@apackdev/sdk/events';
import type { StateMatchesContract } from '@apackdev/sdk/framework';
import type { Contract } from './contract.ts';

// Headless backend system (no `surface` in apack.json).
// Sibling surfaces read from it with `loads` and mutate it with `calls`; if it needs to push news to a
// surface, declare that event in the surface's `inbox` (`SurfaceInbox<{ pack: ... }>`) and call
// `scope.broadcast(...)` from a handler (or `broadcast` from `#generated/events.ts` in non-machine services).
export const __CAMEL__System = state<{}, never, NormalizeAsks<ContractAsks<Contract>>>()({
  answers: {
    __STATUS_ASK__: () => ({ ready: true }),
  },
});

const _contractMatches: StateMatchesContract<typeof __CAMEL__System, Contract> = true;
void _contractMatches;

// The manifest loads this default export. The generated pack entry checks that this state matches the
// contract apack.json names.
export default __CAMEL__System;

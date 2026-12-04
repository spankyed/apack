import type { __PASCAL__Asks } from './types.ts';

// Headless system-only feature contract (no `surface` in apack.json).
// Codegen adds this feature to `PackNet['systems']` so sibling surfaces and systems address it
// directly (`load`, `call`, `ask`, `tell`) instead of forwarding asks through a parent router system.
export type Contract = {
  incoming: never;
  outgoing: never;
  asks: __PASCAL__Asks;
};

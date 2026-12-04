import type { Incoming__PASCAL__Events, Outgoing__PASCAL__Events } from './types.ts';

// This system's contract, which apack.json names at features[].system.contract. Codegen reads it as a declared
// type, without running anything, so it lives here rather than on the spec: a type has no declared-versus-inferred
// gap, and nothing an annotation can widen away.
//
// Add `asks` for request/response operations answered by this system's `answers` handlers, and `internal` for
// private events from child states that dependent packs must not see.
// For independent backend domains that do not own a sidebar tab, register a separate headless feature in
// apack.json (`apack pack add feature <name> --description "..." --system-only`, omitting `surface`) so sibling
// surfaces ask it directly over PackNet instead of forwarding asks through one parent router system.
export type Contract = {
  incoming: Incoming__PASCAL__Events;
  outgoing: Outgoing__PASCAL__Events;
};

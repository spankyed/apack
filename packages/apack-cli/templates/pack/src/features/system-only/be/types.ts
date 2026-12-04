export interface __PASCAL__Status {
  ready: boolean;
}

// Request/response operations answered by this headless system.
// Any surface or sibling system in this pack addresses them directly over PackNet (`load`, `call`, `ask`).
export type __PASCAL__Asks = {
  __STATUS_ASK__: {
    args: {};
    answer: __PASCAL__Status;
  };
};

import { state } from '#generated/state.ts';
import type { Outgoing__PASCAL__Events } from '../be/types.ts';
import type { __PASCAL__Context, __PASCAL__Inbox } from './contract.ts';

// The feature's name, which this pack's code sends to and opens the surface by (`openSurface` from #generated/fe)
export const id = '__NAME__';

type __PASCAL__SurfaceEvent = Outgoing__PASCAL__Events | __PASCAL__Inbox;

const __CAMEL__State = state<{ data: __PASCAL__Context }, __PASCAL__SurfaceEvent>()({
  data: { ready: false },
  on: {
    __CONNECTED_EVENT__: () => ({ data: { ready: true } }),
    SOMETHING: () => {},
  },
});

export default __CAMEL__State;

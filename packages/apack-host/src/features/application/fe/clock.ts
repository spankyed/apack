import type { Clock } from '@apackdev/state';

/** Default browser wall-clock adapter used by the window shell when no host clock is bound. */
export const wallClock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

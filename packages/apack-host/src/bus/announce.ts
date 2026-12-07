// What the backend's systems are told about the app rather than asked: a client connected, a pack's frontend loaded
// in one, a pack changed, the data was replaced or changed elsewhere, systems were started while a client is here. Each
// fact reaches every running system it concerns, and once a client has connected those systems are asked to publish
// (`SEND_STATE`) — except a pack whose frontend the client is still loading, whose systems are told and asked once it
// says it has (`PACK_CLIENT_CONNECTED`). It keeps that and nothing else: whoever runs the systems says which run.
import type { Message } from '@apackdev/sdk/events';
import type { PackRegistry } from '../packs/registry.ts';
import type { BusFact } from './routing.ts';

type StateEvent = { type: string; [key: string]: unknown };

export interface AnnouncerOptions {
  readonly registry: Pick<PackRegistry, 'getRegisteredPackSystemIds'>;
  /** The ids of every system the backend runs */
  systemIds(): Iterable<string>;
  /** Packs whose frontend code a client loads after connecting */
  clientLoadedPacks(): ReadonlySet<string>;
  isRunning(ref: string): boolean;
  /** Delivers an event to a running system */
  tell(ref: string, event: StateEvent): void;
  /** Messages for the clients once each connection's `CLIENT_CONNECTED` has reached the systems */
  connectedEvents?(): Message[];
  /** Sends one of those messages out */
  sendOutgoing(message: Message): void;
}

export interface Announcer {
  /** Whether a client has connected since the systems started */
  readonly clientSeen: boolean;
  /** Starts over, with no client seen and every client-loaded pack's frontend awaited */
  reset(): void;
  clientConnected(): void;
  packClientConnected(packId: string): void;
  fact(fact: BusFact): void;
  /** Systems started while a client is here are told it is and asked to publish */
  systemsSpawned(systemIds: readonly string[]): void;
  /** A pack's systems are starting again: its frontend is awaited when a client loads it */
  packStarting(packId: string): void;
  /** A pack's systems stopped: its frontend is no longer awaited */
  packStopped(packId: string | undefined): void;
}

export function createAnnouncer(options: AnnouncerOptions): Announcer {
  const { registry, isRunning, tell } = options;
  let clientSeen = false;
  let awaitingFrontends = new Set<string>();

  const tellRunning = (systemIds: Iterable<string>, event: StateEvent) => {
    for (const id of systemIds) if (isRunning(id)) tell(id, event);
  };

  const askToPublish = (systemIds: Iterable<string>) => {
    for (const id of systemIds) {
      if (isRunning(id)) tell(id, { type: 'SEND_STATE' });
      else console.warn(`[bus] SEND_STATE: system "${id}" isn't running`);
    }
  };

  /** The systems not waiting on a pack's frontend */
  const publishable = (ids: readonly string[]): string[] => {
    const pending = new Set([...awaitingFrontends].flatMap((id) => registry.getRegisteredPackSystemIds(id)));
    return ids.filter((id) => !pending.has(id));
  };

  return {
    get clientSeen() {
      return clientSeen;
    },
    reset() {
      clientSeen = false;
      awaitingFrontends = new Set(options.clientLoadedPacks());
    },
    clientConnected() {
      clientSeen = true;
      const clientLoaded = new Set<string>();
      for (const packId of options.clientLoadedPacks()) {
        for (const id of registry.getRegisteredPackSystemIds(packId)) clientLoaded.add(id);
      }
      const targets = [...options.systemIds()].filter((id) => !clientLoaded.has(id));
      tellRunning(targets, { type: 'CLIENT_CONNECTED' });
      askToPublish(targets);
      for (const message of options.connectedEvents?.() ?? []) options.sendOutgoing(message);
    },
    packClientConnected(packId) {
      awaitingFrontends.delete(packId);
      const running = new Set(options.systemIds());
      const targets = registry.getRegisteredPackSystemIds(packId).filter((id) => running.has(id));
      tellRunning(targets, { type: 'CLIENT_CONNECTED' });
      if (clientSeen) askToPublish(targets);
    },
    fact(fact) {
      const running = [...options.systemIds()];
      tellRunning(running, fact);
      if (clientSeen) askToPublish(publishable(running));
    },
    systemsSpawned(systemIds) {
      if (!clientSeen) return;
      tellRunning(systemIds, { type: 'CLIENT_CONNECTED' });
      askToPublish(systemIds);
    },
    packStarting(packId) {
      if (options.clientLoadedPacks().has(packId)) awaitingFrontends.add(packId);
      else awaitingFrontends.delete(packId);
    },
    packStopped(packId) {
      const current = options.clientLoadedPacks();
      awaitingFrontends = new Set([...awaitingFrontends].filter((id) => current.has(id) && id !== packId));
    },
  };
}

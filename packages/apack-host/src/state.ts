// The host's `@apackdev/state` network: flat, concrete `HostNet` and `hostState = forNet<HostNet>(resolve)`.
//
// Mirrors `events.ts` for `@apackdev/state` systems and surfaces: bare own feature names (`bus`, `application`,
// `packs`, `help`, `settings`) resolved against `HOST_PACK_ID`, pre-normalized asks, tell events disjoint from asks,
// and role-addressed peers for cross-pack signals (`role:brain`, `role:code`).
import { forNet } from '@apackdev/state';
import type {
  ContractAsks,
  HostSurfaceEvents,
  HostSystemEvents,
  IncomingOnlyEventsOf,
  Message,
  NormalizeAsks,
  _Asker,
} from '@apackdev/sdk/events';
import type { Surface, SurfaceEvent } from '@apackdev/sdk/fe';
import { HOST_PACK_ID, resolveName, type FeatureRef } from '@apackdev/sdk/ids';
import type { ActivatePackEvent, PackChangedEvent, ReloadPackEvent, TeardownPackEvent } from './bus/bus.ts';
import type { ShellFailure } from './fe/client.ts';
import type { Contract as ApplicationContract } from './features/application/be/contract.ts';
import type { ApplicationSurfaceEvents } from './features/application/events.ts';
import type {
  HelpOutgoing,
  OutgoingPacksEvents,
  SettingsSurfaceEvents,
} from './features/event-contracts.ts';
import type { Contract as HelpContract } from './features/help/be/system.ts';
import type { Contract as PacksContract } from './features/packs/be/contract.ts';
import type { Contract as SettingsContract } from './features/settings/be/contract.ts';

type __host_asks_application = NormalizeAsks<ContractAsks<ApplicationContract>>;
type __host_asks_packs = NormalizeAsks<ContractAsks<PacksContract>>;
type __host_asks_settings = NormalizeAsks<ContractAsks<SettingsContract>>;

/** Flat, concrete network for host states — zero mapped-type intersections for O(1) TS lookup. */
export interface HostNet {
  systems: {
    bus: {
      events: HostSystemEvents['host/bus'];
      asks: {};
    };
    application: {
      events: IncomingOnlyEventsOf<ApplicationContract>;
      asks: __host_asks_application;
    };
    packs: {
      events: IncomingOnlyEventsOf<PacksContract>;
      asks: __host_asks_packs;
    };
    help: {
      events: IncomingOnlyEventsOf<HelpContract>;
      asks: {};
    };
    settings: {
      events: IncomingOnlyEventsOf<SettingsContract>;
      asks: __host_asks_settings;
    };
  };
  surfaces: {
    application: {
      events: HostSurfaceEvents['host/application'] | ApplicationSurfaceEvents;
    };
    packs: {
      events: OutgoingPacksEvents;
    };
    settings: {
      events: HelpOutgoing | SettingsSurfaceEvents | HostSurfaceEvents['host/settings'];
    };
  };
  views: {};
  peers: {
    bus: {
      events: ReloadPackEvent | TeardownPackEvent | ActivatePackEvent | PackChangedEvent;
    };
    /** Dynamic `FeatureRef` fanout for host systems addressing arbitrary installed pack features (e.g. `settings`). */
    feature: {
      events:
        | { type: 'TELL'; to: FeatureRef; event: { type: string; [key: string]: unknown } }
        | { type: 'BROADCAST'; to: FeatureRef; event: { type: string; [key: string]: unknown } };
    };
    'role:brain': {
      events: { type: 'RESTART_BRAIN' };
    };
    'role:code': {
      events: { type: 'TEST_CLI_PROVIDER'; provider: string };
    };
    shell: {
      events:
        | { type: 'LOAD_PACK_FRONTENDS' }
        | { type: 'PACK_SURFACES_UNLOADED'; packId: string };
    };
    shellNotify: {
      events:
        | { type: 'ERROR'; title: string; detail?: string; warn?: readonly unknown[] }
        | { type: 'ERROR_PAGE'; title: string; detail: ShellFailure }
        | { type: 'WARN'; args: readonly unknown[] };
    };
    shellHost: {
      events:
        | { type: 'ANNOUNCE_PACK_READY'; packId: string; registrationId: string }
        | { type: 'UNLOAD_PACK'; packId: string };
    };
    shellDeliver: {
      events: {
        type: 'DELIVER';
        ref: string;
        event: SurfaceEvent;
        asker?: _Asker;
        call?: Pick<Message, 'call' | 'answering' | 'diagnostics'>;
      };
    };
    shellLifecycle: {
      events:
        | { type: 'STOP_FOR_RELOAD'; stopIds: string[]; packId: string; registrationId: string; surfaces: Surface[] | null }
        | { type: 'START_PACK_SURFACES'; surfaces: Surface[]; packId: string; registrationId: string; packSurfaces: Surface[] | null }
        | { type: 'UNLOAD_PACK_SURFACES'; surfaceIds: string[]; packId: string; activateId?: string };
    };
  };
}

export const hostState: ReturnType<typeof forNet<HostNet>> = /*#__PURE__*/ forNet<HostNet>((name) => resolveName(name, HOST_PACK_ID));

// Static host endpoint contracts; importing these constructs no systems or services.
import { eventTypes, HOST_SURFACE_EVENT_TYPES, type DeclaredFailureKind } from '@apackdev/sdk/events';
import type { PackEventContracts, HelpCatalog } from '@apackdev/sdk/framework';
import type { AppPackSourceSummary, InstalledPackSummary } from '../packs/registry.ts';
import type { IncomingPacksEvents, PacksAsks } from './packs/be/types.ts';
import type { IncomingSettingsEvents, IncomingSecretsEvents, OutgoingSettingsEvents, SettingsAsks } from './settings/be/types.ts';
import { APPLICATION_SURFACE_EVENT_TYPES } from './application/events.ts';

export type ApplicationClientEvent =
  | { type: 'SET_SURFACE_VISIBILITY'; surface: string; visible: boolean }
  | { type: 'SET_LAST_ACTIVE_SURFACE'; surface: string }
  // The feature playing the `commands` designation wrote; the system reads the list again and publishes it
  | { type: 'COMMANDS_CHANGED' };

/** The asks the host `application` system answers. */
export type ApplicationAsks = {
  ENTITY_EXISTS: { args: { id: string }; answer: { exists: boolean } };
  COMPLETE_ONBOARDING: { answer: {} };
};

export const applicationAsks = {
  ENTITY_EXISTS: [],
  COMPLETE_ONBOARDING: [],
} as const satisfies { readonly [K in keyof ApplicationAsks]: readonly DeclaredFailureKind<ApplicationAsks[K]>[] };

export const APPLICATION_SYSTEM_EVENTS = [
  ...eventTypes<ApplicationClientEvent>()('SET_SURFACE_VISIBILITY', 'SET_LAST_ACTIVE_SURFACE', 'COMMANDS_CHANGED'),
  ...Object.keys(applicationAsks) as (keyof typeof applicationAsks)[],
];
export type HelpOutgoing = { type: 'HELP_CATALOG'; catalog: HelpCatalog };
export const helpEvents = ['GET_HELP', 'CLIENT_CONNECTED'] as const;

/** What the host `packs` system broadcasts to every window's Packs surface */
export type OutgoingPacksEvents =
  | { type: 'PACKS_LIST'; packs: InstalledPackSummary[]; appPackSources: AppPackSourceSummary[]; appPackSourceProblems: { id: string; message: string }[] }
  | { type: 'PACK_ENABLED_CHANGED'; packId: string; enabled: boolean }
  | { type: 'PACK_ACTIVATED'; packId: string }
  | { type: 'PACK_DEACTIVATED'; packId: string };

/**
 * The event types the `packs` surface receives. Not part of `HostSurfaceEvents`, which is the host's published
 * inbox — what any pack may send it, as a pack's surface publishes its own in its `Contract`. These are the
 * host's to send itself, and no pack's.
 */
export const PACKS_SURFACE_EVENT_TYPES = eventTypes<OutgoingPacksEvents>()(
  'PACKS_LIST',
  'PACK_ENABLED_CHANGED',
  'PACK_ACTIVATED',
  'PACK_DEACTIVATED',
);

/** The packs system's asks, each with the kinds it declares it may refuse as */
export const packsAsks = {
  INSTALL_PACK: ['busy', 'refused'],
  REPLACE_PACK: ['busy', 'refused'],
  RESTORE_PACK: ['busy', 'refused'],
  UNINSTALL_PACK: ['busy', 'refused'],
  UPDATE_APP_PACK: ['busy', 'refused'],
  UPDATE_PACK: ['busy', 'refused'],
  TOGGLE_PACK_ENABLED: ['busy', 'refused'],
  DEV_RELOAD: ['busy', 'forbidden', 'refused'],
  DEV_INSTALL: ['busy', 'forbidden', 'refused'],
} as const satisfies { readonly [K in keyof PacksAsks]: readonly DeclaredFailureKind<PacksAsks[K]>[] };

/** Everything the packs system receives: its events, and its asks */
export const packsEvents = [
  ...eventTypes<IncomingPacksEvents>()(
    'GET_INSTALLED_PACKS',
    'CHECK_FOR_UPDATES',
    'PREVIEW_PACK_CONTENT',
    'IMPORT_PACK_CONTENT',
    'RESTORE_CONTENT_ITEM',
    'DISMISS_CONTENT_OFFER',
    'DELETE_CONTENT_ITEM',
  ),
  ...Object.keys(packsAsks) as (keyof typeof packsAsks)[],
];


/** The settings system's asks, each with the kinds it declares it may fail as */
export const settingsAsks = {
  GET_SETTINGS: [],
  RECOVER_SETTINGS: ['refused'],
  UPDATE_SETTINGS: ['refused'],
  RESET_SETTINGS: ['refused'],
  RESET_ALL_SETTINGS: ['refused'],
  REPLACE_SETTINGS: ['refused'],
} as const satisfies { readonly [K in keyof SettingsAsks]: readonly DeclaredFailureKind<SettingsAsks[K]>[] };

/** Everything the settings system receives: its events, and its asks */
export const settingsEvents = [
  ...eventTypes<IncomingSettingsEvents | IncomingSecretsEvents>()('RESET_APP', 'SECRETS_CHANGED'),
  ...Object.keys(settingsAsks) as (keyof typeof settingsAsks)[],
];

/** What the settings system sends its own surface: everything outgoing but the shell's hotkeys */
export type SettingsSurfaceEvents = Exclude<OutgoingSettingsEvents, { type: 'APPLICATION_HOTKEYS' }>;

/** The event types the `settings` surface receives; the host's to send, and no pack's */
export const SETTINGS_SURFACE_EVENT_TYPES = eventTypes<SettingsSurfaceEvents>()(
  'SETTINGS_RECOVERY',
  'SETTINGS_LOADED',
  'SETTINGS_UPDATED',
  'SETTINGS_RESET',
  'PACK_CONTENT_IMPORTED',
  'PACK_CONTENT_IMPORT_FAILED',
  'PACK_CONTENT_PREVIEW',
  'PACK_CONTENT_PREVIEW_FAILED',
  'APP_RESET_COMPLETE',
  'APP_RESET_FAILED',
  'SECRETS_UPDATED',
);

/** Native endpoint metadata includes the shell inbox without advertising it as a sidebar pane. */
export const hostEventContracts = {
  application: {
    system: {
      incoming: APPLICATION_SYSTEM_EVENTS,
      outgoing: ['PACK_RUNTIMES_UPDATED', 'SURFACE_VISIBILITY_UPDATED'],
      asks: applicationAsks,
    },
    surface: { receives: [...HOST_SURFACE_EVENT_TYPES['host/application'], ...APPLICATION_SURFACE_EVENT_TYPES] },
  },
  help: { system: { incoming: helpEvents, outgoing: ['HELP_CATALOG'] } },
  packs: {
    system: { incoming: packsEvents, outgoing: PACKS_SURFACE_EVENT_TYPES, asks: packsAsks },
    surface: { receives: PACKS_SURFACE_EVENT_TYPES },
  },
  settings: {
    system: {
      incoming: settingsEvents,
      outgoing: [...SETTINGS_SURFACE_EVENT_TYPES, 'APPLICATION_HOTKEYS'],
      asks: settingsAsks,
    },
    surface: { receives: ['HELP_CATALOG', ...SETTINGS_SURFACE_EVENT_TYPES, ...HOST_SURFACE_EVENT_TYPES['host/settings']] },
  },
} satisfies PackEventContracts;

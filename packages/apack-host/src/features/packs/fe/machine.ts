// The Packs surface's state: what the Packs view shows and what it asks the `host/packs` system for. It runs in
// the renderer, which pairs it with the view's components, and lives here beside that system and the shell for the
// same reason the system doesn't live in the API — it decides things, and deciding isn't rendering.
import type { Value } from '@apackdev/state';
import type { SurfaceChrome } from '@apackdev/sdk/fe';
import { hostState } from '../../../state.ts';
import type { AppPackSourceSummary, InstalledPackSummary } from '../../../packs/registry.ts';
import type { OutgoingPacksEvents } from '../../event-contracts.ts';
import type { PacksAsks } from '../be/types.ts';

export type { AppPackSourceSummary, InstalledPackSummary };

export interface PacksContext {
  packs: InstalledPackSummary[];
  appPackSources: AppPackSourceSummary[];
  appPackSourceProblems: { id: string; message: string }[];
  selectedPackId: string | null;
  installing: string | null;
  confirmingUninstall: string | null;
  updatingPackId: string | null;
  error: string | null;
}

type PacksEvent = OutgoingPacksEvents
  | { type: 'CLIENT_CONNECTED' }
  | { type: 'UI.INSTALL'; packSlug: string; sourceKind?: string }
  | { type: 'UI.REPLACE'; packId: string; packSlug: string; sourceKind?: string }
  | { type: 'UI.RESTORE'; packId: string; sourceRevision: string }
  | { type: 'UI.UNINSTALL'; packId: string }
  | { type: 'UI.CONFIRM_UNINSTALL'; packId: string }
  | { type: 'UI.CANCEL_UNINSTALL' }
  | { type: 'UI.TOGGLE_ENABLED'; packId: string }
  | { type: 'UI.SELECT_PACK'; packId: string }
  | { type: 'UI.BACK' }
  | { type: 'UI.DISMISS_ERROR' }
  | { type: 'UI.REFRESH' }
  | { type: 'UI.UPDATE'; packId: string }
  | { type: 'UI.UPDATE_APP'; packId: string; sourceRevision: string }
  | { type: 'UI.CHECK_UPDATES' }
  /**
   * The three ways the view resolves one content offer, each passed straight to the `packs` system: the view
   * decides nothing about them, and the system is where the user's data is written.
   */
  | { type: 'UI.RESTORE_CONTENT'; packId: string; key: string }
  | { type: 'UI.DISMISS_OFFER'; packId: string; key: string }
  | { type: 'UI.DELETE_CONTENT'; packId: string; key: string };

type PacksShape = {
  data: PacksContext;
  calls: {
    install: { readonly single: PacksAsks['INSTALL_PACK']['args'] };
    replace: { readonly single: PacksAsks['REPLACE_PACK']['args'] };
    restore: { readonly single: PacksAsks['RESTORE_PACK']['args'] };
    uninstall: { readonly single: PacksAsks['UNINSTALL_PACK']['args'] };
    update: { readonly single: PacksAsks['UPDATE_PACK']['args'] };
    updateApp: { readonly single: PacksAsks['UPDATE_APP_PACK']['args'] };
    toggleEnabled: { readonly many: PacksAsks['TOGGLE_PACK_ENABLED']['args'] };
  };
};

export const packsChrome: SurfaceChrome<Value<PacksShape>> = {
  default: { label: 'Packs', target: 'idle' },
};

const packsState = hostState<PacksShape, PacksEvent>()({
  data: {
    packs: [],
    appPackSources: [],
    appPackSourceProblems: [],
    selectedPackId: null,
    installing: null,
    confirmingUninstall: null,
    updatingPackId: null,
    error: null,
  },
  calls: ({ single, many }) => ({
    install: single('packs', 'INSTALL_PACK', {
      args: (input) => input,
      done: (outcome) => ({
        data: outcome.ok ? { installing: null } : { installing: null, error: outcome.failure.message },
      }),
    }),
    replace: single('packs', 'REPLACE_PACK', {
      args: (input) => input,
      done: (outcome) => ({
        data: outcome.ok ? { installing: null } : { installing: null, error: outcome.failure.message },
      }),
    }),
    restore: single('packs', 'RESTORE_PACK', {
      args: (input) => input,
      done: (outcome) => ({
        data: outcome.ok ? { installing: null } : { installing: null, error: outcome.failure.message },
      }),
    }),
    uninstall: single('packs', 'UNINSTALL_PACK', {
      args: (input) => input,
      done: (outcome) => ({
        data: outcome.ok ? { confirmingUninstall: null } : { confirmingUninstall: null, error: outcome.failure.message },
      }),
    }),
    update: single('packs', 'UPDATE_PACK', {
      args: (input) => input,
      done: (outcome) => ({
        data: outcome.ok ? { updatingPackId: null } : { updatingPackId: null, error: outcome.failure.message },
      }),
    }),
    updateApp: single('packs', 'UPDATE_APP_PACK', {
      args: (input) => input,
      done: (outcome) => ({
        data: outcome.ok ? { updatingPackId: null } : { updatingPackId: null, error: outcome.failure.message },
      }),
    }),
    toggleEnabled: many('packs', 'TOGGLE_PACK_ENABLED', {
      args: (input) => input,
      done: () => {},
    }),
  }),
  on: {
    CLIENT_CONNECTED: () => {},
    PACKS_LIST: (event) => ({
      data: {
        packs: event.packs,
        appPackSources: event.appPackSources,
        appPackSourceProblems: event.appPackSourceProblems,
      },
    }),
    PACK_ENABLED_CHANGED: (event, { data }) => ({
      data: {
        packs: data.packs.map(p =>
          p.id === event.packId ? { ...p, enabled: event.enabled } : p,
        ),
      },
    }),
    // The application actor owns pack frontend loading — it loads the packs it hasn't yet, this one
    // included, and reports a failure the same way wherever the load was asked for
    PACK_ACTIVATED: (_event, { tell }) => {
      tell({ peer: 'shell' }, { type: 'LOAD_PACK_FRONTENDS' });
    },
    // The shell owns pack frontends: it unloads this one's and drops its surfaces, as it loads them on activation
    PACK_DEACTIVATED: (event, { tell }) => {
      tell({ peer: 'shell' }, { type: 'PACK_SURFACES_UNLOADED', packId: event.packId });
    },
    'UI.INSTALL': (event, { call, snapshot }) => {
      if (snapshot.pending.install || snapshot.pending.replace || snapshot.pending.restore) return;
      call('install', { packSlug: event.packSlug, sourceKind: event.sourceKind });
      return { data: { installing: event.packSlug, error: null } };
    },
    'UI.REPLACE': (event, { call, snapshot }) => {
      if (snapshot.pending.install || snapshot.pending.replace || snapshot.pending.restore) return;
      call('replace', { packId: event.packId, packSlug: event.packSlug, sourceKind: event.sourceKind });
      return { data: { installing: event.packSlug, error: null } };
    },
    'UI.RESTORE': (event, { call, snapshot }) => {
      if (snapshot.pending.install || snapshot.pending.replace || snapshot.pending.restore) return;
      call('restore', { packId: event.packId, sourceRevision: event.sourceRevision });
      return { data: { installing: event.packId, error: null } };
    },
    'UI.CONFIRM_UNINSTALL': (event) => ({
      data: { confirmingUninstall: event.packId },
    }),
    'UI.CANCEL_UNINSTALL': () => ({
      data: { confirmingUninstall: null },
    }),
    'UI.UNINSTALL': (event, { call }) => {
      call('uninstall', { packId: event.packId });
    },
    'UI.TOGGLE_ENABLED': (event, { call }) => {
      call('toggleEnabled', { packId: event.packId });
    },
    'UI.SELECT_PACK': (event) => ({
      data: { selectedPackId: event.packId },
    }),
    'UI.BACK': () => ({
      data: { selectedPackId: null },
    }),
    'UI.DISMISS_ERROR': () => ({
      data: { error: null },
    }),
    'UI.REFRESH': (_event, { tell }) => {
      tell('packs', { type: 'GET_INSTALLED_PACKS' });
    },
    'UI.UPDATE_APP': (event, { call, snapshot }) => {
      if (snapshot.pending.update || snapshot.pending.updateApp) return;
      call('updateApp', { packId: event.packId, sourceRevision: event.sourceRevision });
      return { data: { updatingPackId: event.packId, error: null } };
    },
    'UI.UPDATE': (event, { call, snapshot }) => {
      if (snapshot.pending.update || snapshot.pending.updateApp) return;
      call('update', { packId: event.packId });
      return { data: { updatingPackId: event.packId, error: null } };
    },
    'UI.CHECK_UPDATES': (_event, { tell }) => {
      tell('packs', { type: 'CHECK_FOR_UPDATES' });
    },
    'UI.RESTORE_CONTENT': (event, { tell }) => {
      tell('packs', { type: 'RESTORE_CONTENT_ITEM', packId: event.packId, key: event.key });
    },
    'UI.DISMISS_OFFER': (event, { tell }) => {
      tell('packs', { type: 'DISMISS_CONTENT_OFFER', packId: event.packId, key: event.key });
    },
    'UI.DELETE_CONTENT': (event, { tell }) => {
      tell('packs', { type: 'DELETE_CONTENT_ITEM', packId: event.packId, key: event.key });
    },
  },
});

export type PacksState = typeof packsState;
export default packsState;

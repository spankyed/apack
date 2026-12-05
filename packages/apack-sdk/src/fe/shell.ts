// The app shell as frontend code reaches it: what it may read and what it may ask. The shell is the host
// `application` feature's surface, running on the window's `@apackdev/state` `System` under `host/application`.
import { getCurrentScope, onScopeDispose, shallowReadonly, shallowRef, type Ref } from 'vue';
import type { PerformanceCarrier } from '../runtime/performance.ts';
import type { Surface } from './surface.ts';
import type { PackCommand } from '../commands/index.ts';
import { boundFeHost } from '../runtime/fe-host.ts';
import type { _Asker } from '../events/delivery.ts';

const HOST_APPLICATION_REF = 'host/application';

/** An event for a surface's actor */
export type SurfaceEvent = { type: string; [key: string]: unknown };

/** How the window's panels are laid out */
export interface ShellPanelSizes {
  /** The canvas's share of the main area's height, in percent */
  canvasHeight: number;
  /** The inspection panel's width in pixels; 0 while it's collapsed */
  inspectionWidth: number;
  /** The width to restore the inspection panel to after it was collapsed */
  previousInspectionWidth?: number;
  /** Whether the chat fills the main area, the canvas hidden */
  chatMaximized?: boolean;
}

/** The shell's state frontend code may read */
export interface HostShellState {
  /** Every registered surface, in the order the tabs show them */
  surfaces: readonly Surface[];
  /** The surface open in this window */
  activeSurface: Surface;
  /** Which surfaces' tabs show, by ref; a surface absent from it shows */
  surfaceVisibility: Readonly<Record<string, boolean>>;
  /**
   * The chat's slash commands, as the app last published them. The shell holds them because every editor in the
   * window needs them and no surface owns them: the feature playing the `commands` designation serves them on the
   * backend, and this is where the window keeps its copy. Empty until the first connection, and when no pack
   * plays the role.
   */
  commands: readonly PackCommand[];
  panelSizes: ShellPanelSizes;
}

/** The events frontend code may send the shell */
export type HostShellEvent =
  | import('../events/index.ts').OpenEntity
  /**
   * Opens the surface at a ref and hands its actor `events`. The shell waits for a surface whose pack's frontend is
   * still loading, and reports a ref no pack provides once loading has settled.
   */
  | { type: 'OPEN_SURFACE'; surface: string; events: SurfaceEvent[] }
  /**
   * Hands a surface's actor `events` without opening it. The same wait as `OPEN_SURFACE` — a surface whose pack's
   * frontend is still loading is waited for, and one no pack provides is reported once loading settles — but the
   * surface the user has open doesn't change: a send is not a navigation.
   */
  | { type: 'SEND_TO_SURFACE'; diagnostics?: PerformanceCarrier; surface: string; events: SurfaceEvent[]; from?: string; via?: string; asker?: _Asker; answering?: string; call?: string }
  | { type: 'RESIZE_PANEL'; panel: 'canvas' | 'inspection'; size: number }
  | { type: 'RESTORE_CHAT' }
  | { type: 'SET_SURFACE_VISIBILITY'; surface: string; visible: boolean }
  | { type: 'CLOSE_DEV_LETTER' }
  | { type: 'HOTKEYS_RECORDING_START' }
  | { type: 'HOTKEYS_RECORDING_END' };

/** The shell, for a component or composable: its state as read-only refs, kept current, and what it may ask of it */
export interface Shell {
  surfaces: Readonly<Ref<readonly Surface[]>>;
  activeSurface: Readonly<Ref<Surface>>;
  surfaceVisibility: Readonly<Ref<Readonly<Record<string, boolean>>>>;
  /** The chat's slash commands, as the app last published them */
  commands: Readonly<Ref<readonly PackCommand[]>>;
  panelSizes: Readonly<Ref<ShellPanelSizes>>;
  isOnboarding: Readonly<Ref<boolean>>;
  /** Shows the canvas again when the chat is maximized */
  restoreChat(): void;
  /** Sets the canvas's share of the main area's height, in percent (kept within 20–95) */
  resizeCanvas(size: number): void;
  /** Shows or hides the tab of the surface at `ref`, in every window */
  setSurfaceVisible(ref: string, visible: boolean): void;
  /** Stops the app's hotkeys while a shortcut is being recorded, and starts them again */
  startHotkeyRecording(): void;
  endHotkeyRecording(): void;
  /** Closes the welcome letter and goes on with onboarding */
  closeDevLetter(): void;
}

interface ShellSystemValue {
  readonly at: string;
  readonly data: HostShellState;
}

function readShellValue(sys: { read(of: { ref: string }): unknown }): ShellSystemValue | undefined {
  return sys.read({ ref: HOST_APPLICATION_REF }) as ShellSystemValue | undefined;
}

/**
 * The app shell. Its refs follow `host/application` on the window's `@apackdev/state` system for as long as the
 * calling scope lives (a component's setup, or an effect scope), and stop following it when that scope is disposed.
 * Outside a scope it throws: nothing would ever stop the refs following the shell.
 */
export function useShell(): Shell {
  if (!getCurrentScope()) {
    throw new Error("useShell() runs in a component's setup or an effect scope (effectScope().run(() => useShell())): its refs follow the shell until that scope is disposed");
  }
  const sys = boundFeHost().stateSystem;
  const extract = (snap: ShellSystemValue) => ({
    surfaces: snap.data.surfaces,
    activeSurface: snap.data.activeSurface,
    surfaceVisibility: snap.data.surfaceVisibility,
    commands: snap.data.commands,
    panelSizes: snap.data.panelSizes,
    isOnboarding: snap.at === 'onboarding' || snap.at.startsWith('onboarding.'),
  });
  const initialSnap = readShellValue(sys);
  if (!initialSnap) {
    throw new Error('The app shell has not been started yet: host/application is not running in stateSystem');
  }
  const initial = extract(initialSnap);
  const refs = {
    surfaces: shallowRef(initial.surfaces),
    activeSurface: shallowRef(initial.activeSurface),
    surfaceVisibility: shallowRef(initial.surfaceVisibility),
    commands: shallowRef(initial.commands),
    panelSizes: shallowRef(initial.panelSizes),
    isOnboarding: shallowRef(initial.isOnboarding),
  };
  const stop = sys.subscribe((changed) => {
    if (!changed.includes(HOST_APPLICATION_REF)) return;
    const snap = readShellValue(sys);
    if (!snap) return;
    const next = extract(snap);
    // A ref changes only when its value does, so a component reading one field isn't re-rendered for another
    for (const key of Object.keys(refs) as Array<keyof typeof refs>) {
      if (refs[key].value !== next[key]) (refs[key] as Ref<unknown>).value = next[key];
    }
  });
  onScopeDispose(stop);

  const send = (event: HostShellEvent) => sys.send({ ref: HOST_APPLICATION_REF }, event);

  return {
    surfaces: shallowReadonly(refs.surfaces),
    activeSurface: shallowReadonly(refs.activeSurface),
    surfaceVisibility: shallowReadonly(refs.surfaceVisibility),
    commands: shallowReadonly(refs.commands),
    panelSizes: shallowReadonly(refs.panelSizes),
    isOnboarding: shallowReadonly(refs.isOnboarding),
    restoreChat: () => send({ type: 'RESTORE_CHAT' }),
    resizeCanvas: (size) => send({ type: 'RESIZE_PANEL', panel: 'canvas', size }),
    setSurfaceVisible: (ref, visible) => send({ type: 'SET_SURFACE_VISIBILITY', surface: ref, visible }),
    startHotkeyRecording: () => send({ type: 'HOTKEYS_RECORDING_START' }),
    endHotkeyRecording: () => send({ type: 'HOTKEYS_RECORDING_END' }),
    closeDevLetter: () => send({ type: 'CLOSE_DEV_LETTER' }),
  };
}

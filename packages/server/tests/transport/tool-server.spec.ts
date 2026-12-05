import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { port as wrapMessagePort } from '@apackdev/link';
import { createBus, createParticipantClaims, HOST } from '@apackdev/host/bus';
import { createPacksSystem, hostDeclaration, hostRegistration, packsEvents } from '@apackdev/host/features';
import { createPackRegistry, type PackCatalogFrame } from '@apackdev/host/packs';
import { createSettingsAccess, settingsRequestAccess, SettingsRefusedError } from '@apackdev/host/settings';
import { ControlRpcError, muxTransport } from '@apackdev/host/transport/mux';
import { createHostControlClient } from '@apackdev/host/transport/control-contract';
import { connectToolClient, inspectApiRuntime, readApiRuntime } from '@apackdev/host/transport/tool-client';
import { runtimeFilePath } from '@apackdev/host/transport/tool-socket';
import type { Message } from '@apackdev/sdk/events';
import { bindHost } from '@apackdev/sdk/runtime';
import {
  createLifecycleBridge,
  type LifecycleProcess,
  type UtilityMessagePort,
  type UtilityParentPort,
} from '../../src/boot/lifecycle.ts';
import type { HostControlServerDeps } from '../../src/transport/control-rpc.ts';
import { RootEventEmitter } from '../../src/transport/emitter.ts';
import {
  createRuntimeDevControlDeps,
  createRuntimeSettingsControlDeps,
  startHostTransport,
  type HostTransport,
} from '../../src/transport/tool-server.ts';

const isPosix = process.platform !== 'win32';
const cleanupDirs: string[] = [];
const activeTransports: HostTransport[] = [];

function makeTempDir(prefix = 'host-transport-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeShortTmpDir(): string {
  const base = isPosix ? '/tmp' : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, 'apack-ht-'));
  cleanupDirs.push(dir);
  return dir;
}

function trackTransport(transport: HostTransport): HostTransport {
  activeTransports.push(transport);
  return transport;
}

/** Creates an in-memory paired `UtilityMessagePort` (simulating Electron `MessageChannelMain`). */
function createMessagePortPair(): [UtilityMessagePort, UtilityMessagePort] {
  const emitterA = new EventEmitter();
  const emitterB = new EventEmitter();
  let closedA = false;
  let closedB = false;

  const portA: UtilityMessagePort = {
    on(event, listener) { emitterA.on(event, listener); },
    postMessage(data) {
      if (closedA || closedB) return;
      queueMicrotask(() => {
        if (!closedB) emitterB.emit('message', { data });
      });
    },
    start() {},
    close() {
      if (closedA) return;
      closedA = true;
      emitterA.emit('close');
    },
  };

  const portB: UtilityMessagePort = {
    on(event, listener) { emitterB.on(event, listener); },
    postMessage(data) {
      if (closedA || closedB) return;
      queueMicrotask(() => {
        if (!closedA) emitterA.emit('message', { data });
      });
    },
    start() {},
    close() {
      if (closedB) return;
      closedB = true;
      emitterB.emit('close');
    },
  };

  return [portA, portB];
}

function createFakeLifecycle() {
  const procEmitter = new EventEmitter();
  const portEmitter = new EventEmitter();
  const parentPort: UtilityParentPort = {
    on(event, listener) { portEmitter.on(event, listener); },
    postMessage() {},
  };
  const proc: LifecycleProcess = {
    on(event, listener) { procEmitter.on(event, listener); },
    parentPort,
  };
  const bridge = createLifecycleBridge(proc);
  bridge.installShutdownBridge();
  return { bridge, portEmitter };
}

function createHarnessDeps(options: { enableDev?: boolean } = {}) {
  let catalogVersion = 1;
  const catalogListeners = new Set<() => void>();
  const leases = new Map<string, string>(); // credential -> connectionId
  let nextLease = 1;
  const releasedConnections: string[] = [];
  const mutations: Array<{ connectionId: string; credential: string; event: unknown }> = [];
  const reloads: string[] = [];
  const installs: string[] = [];
  let busyPackId: string | undefined;

  const factory = (connectionId: string): HostControlServerDeps => ({
    connectionId,
    secrets: {
      snapshot: () => ({ status: { protection: 'unprotected', backend: 'file' }, secrets: [] }),
      add: () => {},
      replaceValue: () => {},
      select: () => {},
      rename: () => {},
      delete: () => {},
      allowUnprotected: () => {},
    },
    settings: {
      openHost: (conn) => {
        const credential = `host-cred-${nextLease++}`;
        leases.set(credential, conn);
        return credential;
      },
      openPack: (conn, expected) => {
        const credential = `pack-cred-${expected.id}-${nextLease++}`;
        leases.set(credential, conn);
        return credential;
      },
      close: (conn, credential) => {
        if (leases.get(credential) === conn) leases.delete(credential);
      },
      mutate: (conn, credential, event) => {
        if (leases.get(credential) !== conn) {
          throw new SettingsRefusedError(['Settings access is unavailable.']);
        }
        mutations.push({ connectionId: conn, credential, event });
      },
      releaseConnection: (conn) => {
        releasedConnections.push(conn);
        for (const [cred, owner] of Array.from(leases.entries())) {
          if (owner === conn) leases.delete(cred);
        }
      },
    },
    packs: {
      getCatalogFrame: (): PackCatalogFrame => ({
        runId: 'test-run',
        snapshot: {
          revision: catalogVersion,
          packs: [],
          problems: [],
          settings: { host: { groups: [] }, packs: {} },
          commands: [],
          appOffers: [],
        } as unknown as PackCatalogFrame['snapshot'],
      }),
      onCatalogChanged: (listener) => {
        catalogListeners.add(listener);
        return () => { catalogListeners.delete(listener); };
      },
      loaded: () => [
        {
          id: 'default-setup',
          name: 'Default Setup',
          version: '1.0.0',
          registrationId: 'reg-1',
          declarationRevision: 'decl-1',
          buildRevision: 'build-1',
          feEntry: 'runtime/fe.js',
        },
      ],
      getRegistrationId: (packId) => (packId === 'default-setup' ? 'reg-1' : undefined),
      onClientReady: () => {},
    },
    ...(options.enableDev !== false
      ? {
          dev: {
            reload: (packId) => {
              if (busyPackId === packId) {
                throw new ControlRpcError('CONFLICT', 'another operation on this pack is in progress');
              }
              reloads.push(packId);
            },
            install: (root) => {
              installs.push(root);
              return { packId: path.basename(root) };
            },
          },
        }
      : {}),
  });

  const emitCatalogChange = () => {
    catalogVersion += 1;
    for (const listener of catalogListeners) listener();
  };

  return {
    factory,
    leases,
    releasedConnections,
    mutations,
    reloads,
    installs,
    setBusyPack: (packId: string | undefined) => { busyPackId = packId; },
    emitCatalogChange,
  };
}

afterEach(async () => {
  for (const transport of activeTransports.splice(0)) {
    await transport.close();
  }
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('startHostTransport end-to-end wiring', () => {
  it('writes 0600 { pid } api-runtime.json without opening a socket in production, beta, and preview, and removes it on shutdown', async () => {
    for (const appEnv of ['production', 'beta', 'preview'] as const) {
      const appDir = makeTempDir(`prod-${appEnv}-`);
      const { bridge } = createFakeLifecycle();
      const harness = createHarnessDeps({ enableDev: false });

      const transport = trackTransport(await startHostTransport({
        appDir,
        appEnv,
        env: {},
        token: 'unused-prod-token',
        lifecycle: bridge,
        createControlDeps: harness.factory,
      }));

      expect(transport.socket).toBeUndefined();
      expect(transport.runtimeFile).toBe(runtimeFilePath(appDir));
      expect(readApiRuntime(appDir)).toEqual({ pid: process.pid });
      if (isPosix) {
        expect(fs.statSync(transport.runtimeFile).mode & 0o777).toBe(0o600);
      }

      await expect(connectToolClient({ appDir })).rejects.toThrow(/exposes no local tool socket/i);

      await transport.close();
      expect(fs.existsSync(transport.runtimeFile)).toBe(false);
      expect(inspectApiRuntime(appDir)).toEqual({ status: 'missing' });
    }
  });

  it('serves Control RPC round-trips (packs, settings, dev) over authenticated tool socket, cleans up leases on disconnect, and removes api-runtime.json on shutdown', async () => {
    const appDir = makeTempDir('dev-app-');
    const shortTmp = makeShortTmpDir();
    const { bridge } = createFakeLifecycle();
    const harness = createHarnessDeps({ enableDev: true });

    const transport = trackTransport(await startHostTransport({
      appDir,
      appEnv: 'development',
      env: {},
      tmpDir: shortTmp,
      token: 'dev-secret-token',
      lifecycle: bridge,
      createControlDeps: harness.factory,
    }));

    expect(transport.socket).toBeTruthy();
    expect(readApiRuntime(appDir)).toEqual({
      pid: process.pid,
      socket: transport.socket,
      token: 'dev-secret-token',
    });
    if (isPosix) {
      expect(fs.statSync(transport.runtimeFile).mode & 0o777).toBe(0o600);
      expect(fs.statSync(transport.socket!).mode & 0o777).toBe(0o600);
    }

    const client = await connectToolClient({ appDir });
    try {
      // packs.loaded round-trip
      const loaded = await client.control.call('packs.loaded');
      expect(loaded).toHaveLength(1);
      expect(loaded[0]!.id).toBe('default-setup');

      // packs.catalog subscription: initial snapshot + live FIFO updates
      const frames: PackCatalogFrame[] = [];
      let resolveLatest!: () => void;
      const gotLatest = new Promise<void>((resolve) => { resolveLatest = resolve; });
      const sub = client.control.subscribe('packs.catalog', undefined, {
        onData: (frame) => {
          frames.push(frame);
          if (frame.snapshot.revision >= 3) resolveLatest();
        },
      });

      await vi.waitFor(() => expect(frames).toHaveLength(1));
      expect(frames[0]!.snapshot.revision).toBe(1);

      // Rapid updates deliver latest revision in order
      harness.emitCatalogChange();
      harness.emitCatalogChange();
      await gotLatest;
      expect(frames.at(-1)!.snapshot.revision).toBe(3);
      sub.unsubscribe();

      // dev.reload & conflict guard
      expect(await client.control.call('dev.reload', { packId: 'default-setup' })).toEqual({ ok: true });
      expect(harness.reloads).toEqual(['default-setup']);

      harness.setBusyPack('default-setup');
      await expect(client.control.call('dev.reload', { packId: 'default-setup' })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      harness.setBusyPack(undefined);

      // dev.install
      const absRoot = path.resolve(appDir, 'my-pack');
      expect(await client.control.call('dev.install', { root: absRoot })).toEqual({
        ok: true,
        packId: 'my-pack',
      });
      expect(harness.installs).toEqual([absRoot]);
      await expect(client.control.call('dev.install', { root: 'relative/pack' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });

      // settings.* openHost + mutate + explicit close + second lease held until disconnect
      const { credential: cred1 } = await client.control.call('settings.openHost');
      await client.control.call('settings.mutate', {
        credential: cred1,
        event: { type: 'UPDATE_SETTINGS', patch: { theme: 'dark' } },
      });
      expect(harness.mutations).toHaveLength(1);
      await client.control.call('settings.close', { credential: cred1 });
      await expect(client.control.call('settings.mutate', {
        credential: cred1,
        event: { type: 'UPDATE_SETTINGS' },
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const { credential: leakedCred } = await client.control.call('settings.openHost');
      expect(harness.leases.has(leakedCred)).toBe(true);
    } finally {
      await client.close();
    }

    // Disconnecting the tool socket automatically releases all leases owned by that connection
    await vi.waitFor(() => {
      expect(harness.leases.size).toBe(0);
      expect(harness.releasedConnections.length).toBeGreaterThanOrEqual(1);
      expect(transport.activeToolConnectionCount).toBe(0);
    });

    // Shutting down host transport removes both the socket file and api-runtime.json
    const socketPath = transport.socket!;
    await transport.close();
    if (isPosix) {
      expect(fs.existsSync(socketPath)).toBe(false);
    }
    expect(fs.existsSync(transport.runtimeFile)).toBe(false);
  });

  it('wires window-port into HostControlServer and releases per-window leases when window-gone arrives', async () => {
    const appDir = makeTempDir('window-lifecycle-');
    const { bridge, portEmitter } = createFakeLifecycle();
    const harness = createHarnessDeps({ enableDev: false });
    const goneWindows: number[] = [];

    const transport = trackTransport(await startHostTransport({
      appDir,
      appEnv: 'production',
      env: {},
      token: 'tok',
      lifecycle: bridge,
      createControlDeps: harness.factory,
      onWindowGone: (windowId) => goneWindows.push(windowId),
    }));

    const [serverPort, rendererPort] = createMessagePortPair();
    portEmitter.emit('message', {
      data: { type: 'window-port', windowId: 42, generation: 1 },
      ports: [serverPort],
    });
    expect(transport.activeWindowCount).toBe(1);

    const rendererMux = muxTransport(wrapMessagePort(rendererPort));
    const rendererControl = createHostControlClient(rendererMux.control);

    const { credential } = await rendererControl.call('settings.openHost');
    const connId = harness.leases.get(credential);
    expect(connId).toMatch(/^window:42:1:/);

    // Window destruction triggers window-gone -> disposes control server, releases leases, closes port
    portEmitter.emit('message', {
      data: { type: 'window-gone', windowId: 42 },
    });

    expect(goneWindows).toEqual([42]);
    expect(transport.activeWindowCount).toBe(0);
    expect(harness.leases.size).toBe(0);
    expect(harness.releasedConnections).toContain(connId);

    await vi.waitFor(() => {
      expect(rendererMux.control.closed).toBe(true);
    });
    rendererControl.dispose();
  });

  it('replaces a window session cleanly on soft reload (new window-port generation) and releases prior leases', async () => {
    const appDir = makeTempDir('window-reload-');
    const { bridge, portEmitter } = createFakeLifecycle();
    const harness = createHarnessDeps({ enableDev: false });

    const transport = trackTransport(await startHostTransport({
      appDir,
      appEnv: 'production',
      env: {},
      token: 'tok',
      lifecycle: bridge,
      createControlDeps: harness.factory,
    }));

    const [serverPort1, rendererPort1] = createMessagePortPair();
    portEmitter.emit('message', {
      data: { type: 'window-port', windowId: 7, generation: 1 },
      ports: [serverPort1],
    });
    const mux1 = muxTransport(wrapMessagePort(rendererPort1));
    const ctrl1 = createHostControlClient(mux1.control);
    const { credential: cred1 } = await ctrl1.call('settings.openHost');
    const connId1 = harness.leases.get(cred1);
    expect(connId1).toMatch(/^window:7:1:/);

    // Soft reload hands over a fresh port for the same windowId with generation 2
    const [serverPort2, rendererPort2] = createMessagePortPair();
    portEmitter.emit('message', {
      data: { type: 'window-port', windowId: 7, generation: 2 },
      ports: [serverPort2],
    });
    expect(transport.activeWindowCount).toBe(1);
    expect(harness.leases.has(cred1)).toBe(false);
    expect(harness.releasedConnections).toContain(connId1);

    const mux2 = muxTransport(wrapMessagePort(rendererPort2));
    const ctrl2 = createHostControlClient(mux2.control);
    const { credential: cred2 } = await ctrl2.call('settings.openHost');
    const connId2 = harness.leases.get(cred2);
    expect(connId2).toMatch(/^window:7:2:/);
    expect(connId2).not.toBe(connId1);

    await vi.waitFor(() => expect(mux1.control.closed).toBe(true));
    ctrl1.dispose();
    ctrl2.dispose();
    mux2.close();
  });

  it('mints distinct connectionIds when the same (windowId, generation) reattaches on soft reload', async () => {
    const appDir = makeTempDir('window-same-gen-');
    const { bridge, portEmitter } = createFakeLifecycle();
    const harness = createHarnessDeps({ enableDev: false });

    const transport = trackTransport(await startHostTransport({
      appDir,
      appEnv: 'production',
      env: {},
      token: 'tok',
      lifecycle: bridge,
      createControlDeps: harness.factory,
    }));

    const [serverPort1, rendererPort1] = createMessagePortPair();
    portEmitter.emit('message', {
      data: { type: 'window-port', windowId: 9, generation: 1 },
      ports: [serverPort1],
    });
    const mux1 = muxTransport(wrapMessagePort(rendererPort1));
    const ctrl1 = createHostControlClient(mux1.control);
    const { credential: cred1 } = await ctrl1.call('settings.openHost');
    const connId1 = harness.leases.get(cred1);
    expect(connId1).toMatch(/^window:9:1:/);

    // Same (windowId, generation) reattaches (renderer soft-reload without backend restart)
    const [serverPort2, rendererPort2] = createMessagePortPair();
    portEmitter.emit('message', {
      data: { type: 'window-port', windowId: 9, generation: 1 },
      ports: [serverPort2],
    });
    expect(transport.activeWindowCount).toBe(1);
    expect(harness.leases.has(cred1)).toBe(false);
    expect(harness.releasedConnections).toContain(connId1);

    const mux2 = muxTransport(wrapMessagePort(rendererPort2));
    const ctrl2 = createHostControlClient(mux2.control);
    const { credential: cred2 } = await ctrl2.call('settings.openHost');
    const connId2 = harness.leases.get(cred2);
    expect(connId2).toMatch(/^window:9:1:/);
    expect(connId2).not.toBe(connId1);

    await vi.waitFor(() => expect(mux1.control.closed).toBe(true));
    ctrl1.dispose();
    ctrl2.dispose();
    mux2.close();
  });

  it('enforces live settings.mutate allowlist, sender validation, credential refusal, and request binding', async () => {
    const appDir = makeTempDir('live-settings-mutate-');
    const shortTmp = makeShortTmpDir();
    const { bridge } = createFakeLifecycle();
    const emitter = new RootEventEmitter();
    const incoming: Message[] = [];
    emitter.onIncoming((msg) => incoming.push(msg));
    bindHost({ transport: { rootEvents: emitter } } as never);

    const claims = createParticipantClaims();
    const packs = {
      getEventValidationMap: () => new Map([
        [HOST.settings, new Set(['GET_SETTINGS', 'UPDATE_SETTINGS', 'RESET_SETTINGS', 'RESET_APP'])],
      ]),
      getSurfaceEventValidationMap: () => new Map([
        [HOST.settings, new Set(['SETTINGS_LOADED'])],
      ]),
      askKinds: () => undefined,
    };
    const fakeService = {
      get: () => undefined,
      set: () => {},
      reset: () => {},
      resetAll: () => {},
      replaceAll: () => {},
      recover: () => {},
    };
    const access = createSettingsAccess(fakeService as never, () => null);
    const harness = createHarnessDeps({ enableDev: false });
    const liveSettings = createRuntimeSettingsControlDeps({ packs, claims, access });

    trackTransport(await startHostTransport({
      appDir,
      appEnv: 'development',
      env: {},
      tmpDir: shortTmp,
      token: 'settings-token',
      lifecycle: bridge,
      createControlDeps: (connectionId) => ({
        ...harness.factory(connectionId),
        settings: liveSettings,
      }),
    }));

    await using client = await connectToolClient({ appDir });
    const { credential } = await client.control.call('settings.openHost');

    // Allowlist rejection (GET_SETTINGS is not in SETTINGS_MUTATIONS)
    await expect(client.control.call('settings.mutate', {
      credential,
      event: { type: 'GET_SETTINGS' },
    })).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    // Invalid meta.sender rejection
    await expect(client.control.call('settings.mutate', {
      credential,
      event: { type: 'UPDATE_SETTINGS', target: { kind: 'app' }, path: ['personal', 'name'], value: 'Ada' },
      sender: 'no-pack/ghost',
    })).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    // Invalid credential refusal
    await expect(client.control.call('settings.mutate', {
      credential: 'forged-credential',
      event: { type: 'UPDATE_SETTINGS', target: { kind: 'app' }, path: ['personal', 'name'], value: 'Ada' },
      sender: HOST.settings,
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Valid mutation binds settings request authority onto the delivered event and routes to HOST.settings
    await client.control.call('settings.mutate', {
      credential,
      event: { type: 'UPDATE_SETTINGS', target: { kind: 'app' }, path: ['personal', 'name'], value: 'Ada' },
      sender: HOST.settings,
      call: 'call-live-1',
    });

    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({
      to: HOST.settings,
      sender: HOST.settings,
      call: 'call-live-1',
      event: { type: 'UPDATE_SETTINGS', target: { kind: 'app' }, path: ['personal', 'name'], value: 'Ada' },
    });
    expect(incoming[0]!.client).toMatch(/^tool:/);
    // Verify the live request binding resolves to host admin service
    expect(settingsRequestAccess(incoming[0]!.event)).toEqual({ kind: 'host', service: fakeService });
  });

  it('exposes the local tool socket when APACK_TOOL_SOCKET=1 in production while still refusing dev.* operations', async () => {
    const appDir = makeTempDir('prod-optin-');
    const shortTmp = makeShortTmpDir();
    const { bridge } = createFakeLifecycle();
    const harness = createHarnessDeps({ enableDev: false });

    const transport = trackTransport(await startHostTransport({
      appDir,
      appEnv: 'production',
      env: { APACK_TOOL_SOCKET: '1' },
      tmpDir: shortTmp,
      token: 'optin-token',
      lifecycle: bridge,
      createControlDeps: harness.factory,
    }));

    expect(transport.socket).toBeTruthy();
    expect(readApiRuntime(appDir)).toEqual({
      pid: process.pid,
      socket: transport.socket,
      token: 'optin-token',
    });

    await using client = await connectToolClient({ appDir });
    expect(await client.control.call('packs.loaded')).toHaveLength(1);
    await expect(client.control.call('dev.reload', { packId: 'default-setup' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(client.control.call('dev.install', { root: appDir })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('routes dev.reload and dev.install through HOST.packs asks and maps busy/forbidden outcomes', async () => {
    const appDir = makeTempDir('live-dev-packs-');
    const shortTmp = makeShortTmpDir();
    const { bridge } = createFakeLifecycle();
    const harness = createHarnessDeps({ enableDev: false });

    const asked: Array<{ to: string; name: string; args: unknown; client?: string }> = [];
    let nextOutcome:
      | { ok: true; value: unknown }
      | { ok: false; failure: { kind: string; message: string } } = { ok: true, value: { ok: true } };

    const fakeBus = {
      ask(opts: {
        to: string;
        name: string;
        args: unknown;
        client?: string;
        onDone: (outcome: { ok: true; value: unknown } | { ok: false; failure: { kind: string; message: string } }) => void;
      }) {
        asked.push({ to: opts.to, name: opts.name, args: opts.args, client: opts.client });
        opts.onDone(nextOutcome);
        return () => {};
      },
    };

    trackTransport(await startHostTransport({
      appDir,
      appEnv: 'development',
      env: {},
      tmpDir: shortTmp,
      token: 'dev-packs-token',
      lifecycle: bridge,
      createControlDeps: (connectionId) => ({
        ...harness.factory(connectionId),
        dev: createRuntimeDevControlDeps({ bus: fakeBus as never, connectionId }),
      }),
    }));

    await using client = await connectToolClient({ appDir });

    // dev.reload routes to HOST.packs DEV_RELOAD
    nextOutcome = { ok: true, value: { ok: true } };
    await expect(client.control.call('dev.reload', { packId: 'my-pack' })).resolves.toEqual({ ok: true });
    expect(asked.at(-1)).toMatchObject({
      to: HOST.packs,
      name: 'DEV_RELOAD',
      args: { packId: 'my-pack' },
    });
    expect(asked.at(-1)!.client).toMatch(/^tool:/);

    // dev.install routes to HOST.packs DEV_INSTALL and returns { ok: true, packId }
    nextOutcome = { ok: true, value: { packId: 'installed-pack' } };
    await expect(client.control.call('dev.install', { root: '/tmp/my-pack' })).resolves.toEqual({
      ok: true,
      packId: 'installed-pack',
    });
    expect(asked.at(-1)).toMatchObject({
      to: HOST.packs,
      name: 'DEV_INSTALL',
      args: { root: '/tmp/my-pack' },
    });

    // busy maps to CONFLICT
    nextOutcome = { ok: false, failure: { kind: 'busy', message: 'pack is busy' } };
    await expect(client.control.call('dev.reload', { packId: 'my-pack' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'pack is busy',
    });

    // forbidden maps to FORBIDDEN
    nextOutcome = { ok: false, failure: { kind: 'forbidden', message: 'dev only' } };
    await expect(client.control.call('dev.install', { root: '/tmp/my-pack' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'dev only',
    });

    // refused maps to an error preserving the message
    nextOutcome = { ok: false, failure: { kind: 'refused', message: 'pack manifest invalid' } };
    await expect(client.control.call('dev.reload', { packId: 'my-pack' })).rejects.toMatchObject({
      message: expect.stringContaining('pack manifest invalid'),
    });
  });

  it('preserves authorizeDevPackRequest WeakSet authorization across createBackendBus -> real packsSystem', async () => {
    const appDir = makeTempDir('real-dev-packs-');
    const shortTmp = makeShortTmpDir();
    const { bridge } = createFakeLifecycle();
    const harness = createHarnessDeps({ enableDev: false });

    const prevEnv = process.env.APACK_ENV;
    const prevUserDataDir = process.env.APACK_USER_DATA_DIR;
    process.env.APACK_ENV = 'test';
    process.env.APACK_USER_DATA_DIR = appDir;

    const packs = createPackRegistry({ nativeDeclarations: [hostDeclaration] });
    const packsDef = createPacksSystem(packs);
    packs.registerPack(hostRegistration({
      packs: { machine: packsDef, receives: packsEvents },
    }));
    const bus = createBus({
      registry: packs,
      listen: () => () => {},
      onOutgoing: () => {},
      onDefect: (defect) => { throw new Error(`Unexpected state defect: ${defect.message}`); },
    });

    try {
      bus.start();
      trackTransport(await startHostTransport({
        appDir,
        appEnv: 'development',
        env: {},
        tmpDir: shortTmp,
        token: 'real-dev-token',
        lifecycle: bridge,
        createControlDeps: (connectionId) => ({
          ...harness.factory(connectionId),
          dev: createRuntimeDevControlDeps({ bus, connectionId }),
        }),
      }));

      await using client = await connectToolClient({ appDir });

      // Unauthorized direct ask on the bus (without createRuntimeDevControlDeps) is refused with 'forbidden'
      const unauth = await new Promise<{ ok: boolean; failure?: { kind: string } }>((resolve) => {
        bus.ask({
          to: HOST.packs,
          name: 'DEV_RELOAD',
          args: { packId: 'missing-pack' },
          onProgress: () => {},
          onDone: (outcome) => resolve(outcome as { ok: boolean; failure?: { kind: string } }),
        });
      });
      expect(unauth).toMatchObject({ ok: false, failure: { kind: 'forbidden' } });

      // Authorized Control RPC passes WeakSet check inside real packsSystem (reaches pack-not-found, NOT FORBIDDEN!)
      await expect(client.control.call('dev.reload', { packId: 'missing-pack' })).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      // Busy claim on real registry surfaces as CONFLICT through real packsSystem
      using claim = packs.claimPackOperation('busy-pack');
      expect(claim).not.toBeNull();
      await expect(client.control.call('dev.reload', { packId: 'busy-pack' })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    } finally {
      bus.stop();
      if (prevEnv === undefined) delete process.env.APACK_ENV;
      else process.env.APACK_ENV = prevEnv;
      if (prevUserDataDir === undefined) delete process.env.APACK_USER_DATA_DIR;
      else process.env.APACK_USER_DATA_DIR = prevUserDataDir;
    }
  });
});

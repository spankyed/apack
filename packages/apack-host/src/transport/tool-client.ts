/**
 * Local-tool client helper composing `api-runtime.json` discovery, authenticated local-socket connect,
 * `@apackdev/link` length-prefixed `stream()` framing, `muxTransport`, and the typed Host Control RPC client.
 */
import type * as net from 'node:net';
import { accept, dial, join, stream, type Port, type StreamOptions } from '@apackdev/link';
import {
  muxTransport,
  type ControlClient,
  type MuxedTransport,
  type MuxTransportOptions,
  type RawTransport,
} from './mux.ts';
import {
  createHostControlClient,
  type HostControlContract,
} from './control-contract.ts';
import {
  connectToolSocket,
  inspectApiRuntimeFile,
  readApiRuntimeFile,
  runtimeFilePath,
  takeToolSocketHandoff,
  type ApiRuntimeReadResult,
  type ApiRuntimeRecord,
} from './tool-socket.ts';

export type { ApiRuntimeReadResult, ApiRuntimeRecord };

/** Reads the live `<appDir>/api-runtime.json` record, or returns `undefined` when absent, corrupt, or stale. */
export function readApiRuntime(appDir: string): ApiRuntimeRecord | undefined {
  return readApiRuntimeFile(appDir);
}

/** Inspects `<appDir>/api-runtime.json`, distinguishing `live`, `missing`, `corrupt`, and `stale` states. */
export function inspectApiRuntime(appDir: string): ApiRuntimeReadResult {
  return inspectApiRuntimeFile(appDir);
}

/**
 * Adapts an authenticated `net.Socket` (plus any pipelined bytes buffered during the handshake) into
 * a `@apackdev/link` length-prefixed `RawTransport`.
 */
export function toolSocketTransport(
  socket: net.Socket,
  initialBytes: Buffer = Buffer.alloc(0),
  options?: StreamOptions,
): RawTransport {
  const handoff = takeToolSocketHandoff(socket);
  const canReadSocket = !socket.destroyed && !socket.readableAborted && socket.errored == null;
  if (initialBytes.length > 0 && canReadSocket) {
    socket.unshift(initialBytes);
  }
  const transport = stream(socket, options);
  handoff.release();
  if (handoff.closedDuringHandoff || socket.destroyed || socket.readableAborted || socket.errored != null) {
    if (initialBytes.length > 0) {
      queueMicrotask(() => {
        if (!canReadSocket) {
          socket.emit('data', initialBytes);
        }
        transport.close();
      });
    } else {
      transport.close();
    }
  }
  return transport;
}

export type ConnectToolClientOptions = (
  | { readonly appDir: string; readonly socket?: undefined; readonly token?: undefined }
  | { readonly socket: string; readonly token: string; readonly appDir?: undefined }
) & {
  readonly timeoutMs?: number;
  readonly maxHandshakeBytes?: number;
  readonly streamOptions?: StreamOptions;
  readonly muxOptions?: MuxTransportOptions;
};

export interface ToolClient extends Disposable, AsyncDisposable {
  readonly control: ControlClient<HostControlContract>;
  readonly link: RawTransport;
  readonly mux: MuxedTransport;
  readonly socket: net.Socket;
  readonly address: string;
  readonly record: ApiRuntimeRecord | undefined;
  readonly closed: boolean;
  close(): Promise<void>;
}

/**
 * Connects to a running app's local tool socket, authenticates, wraps the stream in `muxTransport`,
 * and returns a typed `HostControlContract` client alongside the Link lane transport.
 */
export async function connectToolClient(options: ConnectToolClientOptions): Promise<ToolClient> {
  let address: string;
  let token: string;
  let record: ApiRuntimeRecord | undefined;

  if (options.appDir !== undefined) {
    const inspected = inspectApiRuntimeFile(options.appDir);
    if (inspected.status !== 'live') {
      throw new Error(
        `No live API runtime in ${runtimeFilePath(options.appDir)} (${inspected.status})`,
      );
    }
    if (!inspected.record.socket || !inspected.record.token) {
      throw new Error(
        `Running API (pid ${inspected.record.pid}) in ${runtimeFilePath(options.appDir)} exposes no local tool socket`,
      );
    }
    record = inspected.record;
    address = inspected.record.socket;
    token = inspected.record.token;
  } else {
    address = options.socket;
    token = options.token;
  }

  const { socket, initialBytes } = await connectToolSocket({
    socket: address,
    token,
    timeoutMs: options.timeoutMs,
    maxHandshakeBytes: options.maxHandshakeBytes,
  });

  const raw = toolSocketTransport(socket, initialBytes, options.streamOptions);
  const mux = muxTransport(raw, options.muxOptions);
  const control = createHostControlClient(mux.control);

  let closed = false;
  let closePromise: Promise<void> | undefined;

  mux.control.onClose(() => {
    closed = true;
  });

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    control.dispose();
    const waitSocketClosed = socket.destroyed
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          socket.once('close', () => resolve());
        });
    mux.close();
    closePromise = waitSocketClosed;
    return closePromise;
  };

  return {
    control,
    link: mux.link,
    mux,
    socket,
    address,
    record,
    get closed() {
      return closed || mux.control.closed;
    },
    close,
    [Symbol.dispose]: () => {
      void close();
    },
    [Symbol.asyncDispose]: () => close(),
  };
}

/** A minimal `@apackdev/link` ask client over a `ToolClient`'s `mux.link` lane. */
export interface ToolLinkClient {
  ask<T = unknown>(to: string, name: string, args: unknown): Promise<T>;
}

/**
 * Dials the `@apackdev/link` lane on an authenticated `ToolClient` so a local tool (such as `apack db`)
 * can send typed asks (for example `EXECUTE_TRANSACTION`) to the running app's backend bus.
 */
export function createToolLinkClient(client: ToolClient): ToolLinkClient {
  let closedReason: string | null = null;
  const pending = new Set<(reason: string) => void>();
  const failAll = (reason: string): void => {
    if (closedReason !== null) return;
    closedReason = reason;
    for (const rejectPending of pending) rejectPending(reason);
    pending.clear();
  };

  const localPort: Port = {
    tell: () => {},
    ask: (_to, _name, _args, _heard, ended) => {
      ended({ ok: false, failure: { kind: 'UNSUPPORTED', message: 'Tool client does not serve asks' } });
      return () => {};
    },
    follow: (_to, _view, _args, _shown, over) => {
      over({ kind: 'UNSUPPORTED', message: 'Tool client does not serve views' });
      return { stop: () => {}, change: () => {} };
    },
  };

  const link = dial(client.link);
  const remotePort = join(link, localPort);
  link.onEnd((reason) => {
    failAll(reason ? `connection to the running app closed (${reason})` : 'connection to the running app closed');
  });
  client.mux.control.onClose(() => {
    failAll('connection to the running app closed');
  });

  return {
    ask: <T = unknown>(to: string, name: string, args: unknown): Promise<T> => {
      if (closedReason !== null) return Promise.reject(new Error(closedReason));
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onClose = (reason: string): void => {
          if (settled) return;
          settled = true;
          pending.delete(onClose);
          reject(new Error(reason));
        };
        pending.add(onClose);
        remotePort.ask(
          to,
          name,
          args,
          () => {},
          (outcome) => {
            if (settled) return;
            settled = true;
            pending.delete(onClose);
            if (outcome.ok) {
              resolve(outcome.value as T);
            } else {
              reject(new Error(outcome.failure.message || `The running app refused ${name} (${outcome.failure.kind})`));
            }
          },
        );
      });
    },
  };
}

/**
 * Accepts a `@apackdev/link` client on `transport` and serves incoming `ask` calls with `onAsk`.
 * Used by tool-socket integration tests without requiring callers outside `@apackdev/host` to depend on `@apackdev/link`.
 */
export function serveToolLinkAsks(
  transport: RawTransport,
  onAsk: (to: string, name: string, args: unknown) => Promise<unknown> | unknown,
): void {
  const accepting = accept<string>((link) => {
    join(link, {
      tell: () => {},
      ask: (to, name, args, _heard, ended) => {
        void Promise.resolve()
          .then(() => onAsk(to, name, args))
          .then(
            (value) => ended({ ok: true, value }),
            (error) => ended({
              ok: false,
              failure: { kind: 'failed', message: error instanceof Error ? error.message : String(error) },
            }),
          );
        return () => {};
      },
      follow: (_to, _view, _args, _shown, over) => {
        over({ kind: 'UNSUPPORTED', message: 'Test link server does not serve views' });
        return { stop: () => {}, change: () => {} };
      },
    });
  });
  accepting.take(transport, 'tool');
}

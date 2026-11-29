import { app } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {getAppEnvironment, shippedPacksDir} from '../../app-environment.ts';
import type {AppProcessEnv} from '@apackdev/sdk/env';

// API Server Configuration
export const API_CONFIG = {
  DEFAULT_PORT: 3001,
  MAX_RESTART_ATTEMPTS: 3,
  RESTART_DELAY: 2000,
  SHUTDOWN_TIMEOUT: 5000,
  SUCCESS_CHECK_DELAY: 5000,
} as const;

// API Server Events
export const API_EVENTS = {
  STARTING: 'api:starting',
  STARTED: 'api:started',
  STOPPED: 'api:stopped',
  ERROR: 'api:error',
  RESTARTING: 'api:restarting',
  LOG: 'api:log',
} as const;

// Direct MessagePort channels brokered between app windows and the API UtilityProcess
export const API_PORT_CHANNELS = {
  REQUEST: 'api:request-port',
  PORT: 'api:port',
  CLOSED: 'api:port-closed',
} as const;

// Path Configuration
export const getApiPaths = () => {
  const isDev = !app.isPackaged;
  
  if (isDev) {
    // Development: Use app.getAppPath() to get the project root
    const appPath = app.getAppPath();
    return {
      apiPath: path.join(appPath, 'packages', 'server'),
      serverFile: 'dist/server.js',
    };
  }
  
  // Production: ASAR disabled for API compatibility
  return {
    apiPath: path.join(process.resourcesPath, 'app', 'packages', 'server'),
    serverFile: 'dist/server.js',
  };
};

// Environment Configuration
export const getEnvironment = (
  port: number,
  options: { apiToken: string; startupId?: string; logDir?: string },
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }

  // Production Electron inherits a minimal PATH missing common binary locations.
  // Windows uses "Path" not "PATH"; spread produces a case-sensitive object.
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  if (app.isPackaged && env[pathKey]) {
    const home = os.homedir();
    const extraPaths: string[] = [];

    if (process.platform === 'win32') {
      // Windows: npm global, Program Files, nvm-windows
      const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      extraPaths.push(path.join(appData, 'npm'));
      extraPaths.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'));
      const nvmSymlink = process.env.NVM_SYMLINK;
      if (nvmSymlink) extraPaths.unshift(nvmSymlink);
    } else {
      // macOS / Linux
      extraPaths.push('/opt/homebrew/bin', '/usr/local/bin', '/opt/homebrew/sbin', '/usr/local/sbin');

      // CLI tools like `claude` use `#!/usr/bin/env node` shebangs, so `node`
      // must be on PATH. When installed via nvm, node lives under
      // ~/.nvm/versions/node/vX.Y.Z/bin/ which isn't in the packaged app's PATH.
      const nvmBin = process.env.NVM_BIN;
      if (nvmBin) {
        extraPaths.unshift(nvmBin);
      } else {
        const nvmNodeDir = path.join(home, '.nvm', 'versions', 'node');
        try {
          const versions = fs.readdirSync(nvmNodeDir)
            .filter(e => e.startsWith('v'))
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
          if (versions.length > 0) {
            extraPaths.unshift(path.join(nvmNodeDir, versions[0], 'bin'));
          }
        } catch { /* nvm not installed — skip */ }
      }
    }

    const existing = env[pathKey]!.split(path.delimiter);
    for (const p of extraPaths) {
      if (!existing.includes(p)) existing.push(p);
    }
    env[pathKey] = existing.join(path.delimiter);
  }

  // Typed by AppProcessEnv, which is derived from APP_PROCESS_ENV_VARS: a variable added here without being
  // named there, or named there and not set here, fails the typecheck. Everything the API starts inherits
  // these, and both the shell a terminal spawns and the strip applied to an agent child read that same
  // declaration — so this record is also the list of what a process started for the user must not inherit.
  const appProcessEnv: AppProcessEnv = {
    NODE_ENV: app.isPackaged ? 'production' : 'development',
    API_PORT: port.toString(),
    // Clients must present it: the API refuses connections and requests without it. The API captures it at boot
    // and deletes it from its own environment, so nothing it spawns inherits it.
    APACK_API_TOKEN: options.apiToken,
    APACK_STARTUP_ID: options.startupId,
    APACK_LOG_DIR: options.logDir,
    SHIPPED_PACKS_DIR: shippedPacksDir(),
    // Identity for the API process; resolveAppEnvironment() there reads these
    APACK_ENV: getAppEnvironment().env,
    APACK_APP_MANIFEST: app.isPackaged ? path.join(app.getAppPath(), 'build-manifest.json') : undefined,
    APACK_USER_DATA_DIR: getAppEnvironment().userDataDir,
    // `utilityProcess.fork` runs Electron's built-in Node directly; it does not need `ELECTRON_RUN_AS_NODE=1`.
    ELECTRON_RUN_AS_NODE: undefined,
  };

  for (const [key, value] of Object.entries(appProcessEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  // From source, packs' imports of workspace `@apackdev/*` packages resolve to workspace source and stacks map to
  // source files. Electron's `utilityProcess.fork` ignores `--conditions` in `execArgv` (verified on Electron 44),
  // so pass both via `NODE_OPTIONS` (which `withoutAppProcessEnv` strips from user shells and agent children).
  if (!app.isPackaged) {
    const tokens = (env.NODE_OPTIONS ?? '').trim().split(/\s+/).filter(Boolean);
    for (const flag of ['--conditions=@apackdev/source', '--enable-source-maps']) {
      if (!tokens.includes(flag)) tokens.push(flag);
    }
    env.NODE_OPTIONS = tokens.join(' ');
  }

  return env;
};

// Exec arguments passed to `utilityProcess.fork`.
// Note: custom `--conditions` must go through `NODE_OPTIONS` in `getEnvironment()` because Electron's
// `utilityProcess.fork` does not forward `--conditions` from `execArgv`; `--inspect` is supported here.
export const getUtilityExecArgv = (): string[] => {
  if (!app.isPackaged && process.env.ELECTRON_INSPECT === 'true') {
    return ['--inspect=127.0.0.1:0'];
  }
  return [];
};

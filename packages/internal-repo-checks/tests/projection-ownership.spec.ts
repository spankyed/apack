// Single-consumer ownership for projection cursors (elmdb v3 §14): only `createHostRuntime` in
// `packages/apack-host/src/services/index.ts` installs projections in production code. Paired with single-instance
// process locking (`packages/apack-host/src/database/running.ts`) and `_installProjections`'s duplicate-engine guard,
// this ensures no CLI command or secondary service silently starts a competing projection consumer.
//
// Here rather than in `@apackdev/sdk` or `@apackdev/host`, because its subject is every tracked file across the repo.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '@apackdev/host/build/packages-built';
import { repoFiles } from './_support/repo-files.ts';

/** Every tracked code file allowed to name `_installProjections`, and why */
const PROJECTION_INSTALL_OWNERS: Record<string, string> = {
  'packages/apack-sdk/src/runtime/projections.ts': 'defines `_installProjections`',
  'packages/apack-sdk/src/runtime/index.ts': 're-exports `_installProjections` for `@apackdev/host`',
  'packages/apack-host/src/services/index.ts': 'the sole production caller (`createHostRuntime`)',
  'packages/apack-sdk/src/testing/index.ts': 'test runtime helper over isolated temporary databases',
  'packages/apack-sdk/tests/runtime/projections.spec.ts': 'unit specs for `_installProjections`',
  'packages/apack-sdk/tests/runtime/projections-converge.spec.ts': 'convergence specs for `_installProjections`',
  'packages/internal-repo-checks/tests/projection-ownership.spec.ts': 'this boundary check',
};

const INSTALLER = '_installProjections';
const CODE = /\.(?:[cm]?[jt]s|tsx|vue)$/;

function namingInstaller(files: ReadonlyArray<{ readonly file: string; readonly text: string }>): string[] {
  return files.filter(({ text }) => text.includes(INSTALLER)).map(({ file }) => file).sort();
}

describe('projection cursor single-consumer ownership', () => {
  it('installs projections in production only from createHostRuntime', () => {
    const files = repoFiles()
      .filter((file) => CODE.test(file) && !file.startsWith('docs/archive/'))
      .map((file) => ({ file, text: fs.readFileSync(path.join(REPO_ROOT, file), 'utf8') }));
    expect(
      namingInstaller(files),
      `only createHostRuntime (packages/apack-host/src/services/index.ts) may install projections in production; `
      + `allowed files: ${Object.keys(PROJECTION_INSTALL_OWNERS).join(', ')}`,
    ).toEqual(Object.keys(PROJECTION_INSTALL_OWNERS).sort());

    const servicesIndex = fs.readFileSync(path.join(REPO_ROOT, 'packages/apack-host/src/services/index.ts'), 'utf8');
    const calls = [...servicesIndex.matchAll(/_installProjections\s*\(/g)];
    expect(calls, 'createHostRuntime calls _installProjections exactly once').toHaveLength(1);
    const fnStart = servicesIndex.indexOf('export function createHostRuntime');
    expect(fnStart).toBeGreaterThan(-1);
    expect(calls[0]!.index).toBeGreaterThan(fnStart);
  });

  it('catches an unauthorized caller and passes ordinary code', () => {
    expect(namingInstaller([
      { file: 'packages/apack-cli/src/commands/db/code.ts', text: 'const runner = _installProjections(db.ears);' },
      { file: 'packages/apack-cli/src/commands/db/query.ts', text: 'return runQueryCode(code, scope);' },
    ])).toEqual(['packages/apack-cli/src/commands/db/code.ts']);
  });
});

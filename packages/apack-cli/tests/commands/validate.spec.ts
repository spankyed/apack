import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _declarationRevision } from '@apackdev/pack-format';
import { generatePackFiles } from '@apackdev/pack-build';
import { inspectDependencies } from '../../src/build/dependency-inspection.ts';
import { validate, validatePack } from '../../src/commands/validate';

vi.mock('../../src/build/dependency-inspection.ts', () => ({ inspectDependencies: vi.fn() }));
vi.mock('@apackdev/pack-build', async importOriginal => ({
  ...await importOriginal<typeof import('@apackdev/pack-build')>(), generatePackFiles: vi.fn(),
}));

let root: string;
const manifest = { id: 'demo', name: 'Demo', version: '1.0.0' };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-validation-'));
  fs.writeFileSync(path.join(root, 'apack.json'), JSON.stringify(manifest));
  vi.mocked(inspectDependencies).mockResolvedValue({ entries: [], files: new Map() });
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('pack authoring validation', () => {
  it('reports failed dependency resolution as incomplete, without running codegen or creating output', async () => {
    vi.mocked(inspectDependencies).mockResolvedValue({ entries: [{ id: 'base', spec: '*', status: 'unavailable', problem: 'Unresolved dependency base' }], files: new Map() });
    const before = fs.readdirSync(root);
    const report = await validatePack(root);
    expect(report).toMatchObject({
      status: 'incomplete', diagnostics: [{ code: 'dependency.unresolved', severity: 'warning', packId: 'demo', path: ['dependencies'] }],
      skippedChecks: [{ check: 'dependencies' }, { check: 'codegen' }],
    });
    expect(generatePackFiles).not.toHaveBeenCalled();
    expect(inspectDependencies).toHaveBeenCalledWith(root, undefined);
    expect(fs.readdirSync(root)).toEqual(before);
  });

  it('checks consumed service ownership even when own sources are missing and another dependency is unavailable', async () => {
    const declaration = { ...manifest, dependencies: { provider: '*', other: '*' },
      consumes: { services: ['provider/search'] }, extensions: { services: { own: 'missing.ts#own' } } };
    fs.writeFileSync(path.join(root, 'apack.json'), JSON.stringify(declaration));
    const provider = { id: 'provider', name: 'Provider', version: '1.0.0' };
    vi.mocked(inspectDependencies).mockResolvedValue({ entries: [
      { id: 'provider', spec: '*', status: 'resolved' }, { id: 'other', spec: '*', status: 'unavailable', problem: 'Offline' },
    ], files: new Map([['provider', { directory: '/missing', kind: 'type-data', revision: 'test', snapshot: {
      manifest: provider, declarationRevision: _declarationRevision(provider),
      types: { entities: {}, relKinds: {}, roles: {} }, entityDestinations: {}, facades: {},
    } }]]) });
    const report = await validatePack(root);
    expect(report.status).toBe('invalid');
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: 'consumed-services.invalid',
      message: 'Pack "demo" consumes "provider/search", but provider "provider" does not declare service "search"' }));
    expect(generatePackFiles).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual(['apack.json']);
  });

  it('reports unavailable consumed declarations as incomplete rather than an invalid API', async () => {
    fs.writeFileSync(path.join(root, 'apack.json'), JSON.stringify({ ...manifest,
      dependencies: { provider: '*' }, consumes: { services: ['provider/search'] } }));
    vi.mocked(inspectDependencies).mockResolvedValue({ entries: [
      { id: 'provider', spec: '*', status: 'unavailable', problem: 'Offline' },
    ], files: new Map() });
    const report = await validatePack(root);
    expect(report.status).toBe('incomplete');
    expect(report.skippedChecks).toContainEqual(expect.objectContaining({ check: 'consumed-services' }));
    expect(report.diagnostics.some(issue => issue.code === 'consumed-services.invalid')).toBe(false);
  });

  it('reports a malformed manifest as invalid and skips dependent checks', async () => {
    fs.writeFileSync(path.join(root, 'apack.json'), '{');
    expect(await validatePack(root)).toMatchObject({
      status: 'invalid', diagnostics: [expect.objectContaining({ code: 'manifest.json' })],
      skippedChecks: [{ check: 'declared-sources' }, { check: 'dependencies' }, { check: 'codegen' }, { check: 'state-graph' }, { check: 'source-rules' }],
    });
    expect(inspectDependencies).not.toHaveBeenCalled();
    expect(generatePackFiles).not.toHaveBeenCalled();
  });

  it('distinguishes complete validation from codegen failure', async () => {
    expect(await validatePack(root)).toMatchObject({ status: 'valid', diagnostics: [], skippedChecks: [] });
    vi.mocked(generatePackFiles).mockImplementation(() => { throw new Error('Missing export'); });
    expect(await validatePack(root)).toMatchObject({
      status: 'invalid', diagnostics: [{ code: 'codegen.failed', severity: 'error', message: 'Missing export' }],
      skippedChecks: [{ check: 'remaining-codegen' }],
    });
  });

  it.each(['text', 'json'])('renders an incomplete %s report and exits 2 without claiming validity', async format => {
    vi.mocked(inspectDependencies).mockResolvedValue({ entries: [{ id: 'base', spec: '*', status: 'unavailable', problem: 'Offline' }], files: new Map() });
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(validate(format === 'json' ? ['--json'] : [])).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(2);
    const text = output.mock.calls.map(args => args.join(' ')).join('\n');
    expect(text).not.toContain('Pack is valid');
    if (format === 'json') {
      expect(output).toHaveBeenCalledTimes(1);
      expect(JSON.parse(text)).toEqual(await validatePack(root));
    } else {
      expect(text).toContain('Validation incomplete');
      expect(text).toContain('codegen');
    }
  });

  it('surfaces state-graph advisories as warnings while valid, and fails on state-graph defects', async () => {
    fs.symlinkSync(path.resolve(import.meta.dirname, '../../../../node_modules'), path.join(root, 'node_modules'), 'dir');
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ESNext', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, allowImportingTsExtensions: true },
    }));
    fs.mkdirSync(path.join(root, 'src/features/notes/fe'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/features/notes/fe/canvas.vue'), '<template><div /></template>');
    fs.writeFileSync(path.join(root, 'src/features/notes/fe/child.ts'), `
      import { state } from '@apackdev/state';
      export type ChildEv = { type: 'A' } | { type: 'B' } | { type: 'C' };
      export const childState = state<{ data: { n: number } }, ChildEv>()({
        data: { n: 0 },
        on: {
          A: (_e, { data }) => ({ data: { n: data.n + 1 } }),
          B: (_e, { data }) => ({ data: { n: data.n + 2 } }),
          C: (_e, { data }) => ({ data: { n: data.n + 3 } }),
        },
      });
    `);
    fs.writeFileSync(path.join(root, 'src/features/notes/fe/state.ts'), `
      import { state } from '@apackdev/state';
      import { childState, type ChildEv } from './child.ts';
      export default state<{ starts: { child: typeof childState } }, ChildEv>()({
        starts: () => ({ child: childState }),
        on: {
          A: (e, { tell, child }) => { tell(child('child'), e); },
          B: (e, { tell, child }) => { tell(child('child'), e); },
          C: (e, { tell, child }) => { tell(child('child'), e); },
        },
      });
    `);
    fs.writeFileSync(path.join(root, 'apack.json'), JSON.stringify({
      ...manifest,
      features: {
        notes: {
          description: 'Notes',
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts', canvas: 'src/features/notes/fe/canvas.vue' },
        },
      },
    }));

    const advisoryReport = await validatePack(root);
    expect(advisoryReport.status).toBe('valid');
    expect(advisoryReport.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.advisory',
      severity: 'warning',
    }));

    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await validate([]);
    const text = output.mock.calls.map(args => args.join(' ')).join('\n');
    expect(text).toContain('Warnings:');
    expect(text).toContain('forward directly to child');
    expect(text).toContain('+ Pack is valid');
    expect(fs.existsSync(path.join(root, '.apack'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'src/__generated__'))).toBe(false);

    // Introducing an unreachable state defect invalidates the pack
    fs.writeFileSync(path.join(root, 'src/features/notes/fe/state.ts'), `
      import { state } from '@apackdev/state';
      export default state<{ states: { idle: {}; dead: {} } }, never>()({
        initial: 'idle',
        states: { idle: {}, dead: {} },
      });
    `);
    const defectReport = await validatePack(root);
    expect(defectReport.status).toBe('invalid');
    expect(defectReport.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      severity: 'error',
    }));

    // Malformed tsconfig fails state-graph isolation cleanly without misreporting codegen.failed
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{ broken');
    const graphErrorReport = await validatePack(root);
    expect(graphErrorReport.status).toBe('invalid');
    expect(graphErrorReport.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.failed',
      severity: 'error',
    }));
    expect(graphErrorReport.diagnostics.some(d => d.code === 'codegen.failed')).toBe(false);

    // When codegen fails on a pack with declared states, state-graph is explicitly listed in skippedChecks
    vi.mocked(generatePackFiles).mockImplementationOnce(() => { throw new Error('Bad export'); });
    const codegenErrorReport = await validatePack(root);
    expect(codegenErrorReport.status).toBe('invalid');
    expect(codegenErrorReport.skippedChecks).toContainEqual(expect.objectContaining({ check: 'state-graph' }));
  });
});

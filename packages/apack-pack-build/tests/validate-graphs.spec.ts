import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validatePackGraphs } from '../src/validate-graphs.ts';

const dirs: string[] = [];
const repoNodeModules = path.resolve(import.meta.dirname, '../../../node_modules');

function makePack(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-validate-graphs-'));
  dirs.push(dir);
  fs.symlinkSync(repoNodeModules, path.join(dir, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ESNext',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
    },
  }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('validatePackGraphs', () => {
  it('passes a clean composed system and surface pair without writing any files', () => {
    const root = makePack({
      'src/features/notes/be/system.ts': `
        import { state } from '@apackdev/state';
        type Shape = { data: { count: number } };
        type Asks = { PING: { args: {}; answer: { ok: true } } };
        export default state<Shape, never, Asks>()({
          data: { count: 0 },
          answers: { PING: () => ({ ok: true as const }) },
        });
      `,
      'src/features/notes/fe/state.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: { notes: { events: never; asks: { PING: { args: {}; answer: { ok: true } } } } }; surfaces: {}; views: {} };
        const netState = forNet<Net>();
        type Shape = { data: { ok: boolean }; calls: { ping: { readonly single: void } } };
        type Ev = { type: 'GO' };
        export default netState<Shape, Ev>()({
          data: { ok: false },
          calls: ({ single }) => ({
            ping: single('notes', 'PING', {
              args: () => ({}),
              done: (out) => (out.ok ? { data: { ok: true } } : undefined),
            }),
          }),
          on: { GO: (_ev, { call }) => { call('ping'); } },
        });
      `,
    });
    const before = fs.readdirSync(root).sort();
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        notes: {
          description: 'Notes',
          system: { entry: 'src/features/notes/be/system.ts' },
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts', canvas: 'src/features/notes/fe/canvas.vue' },
        },
      },
    });
    expect(result).toEqual({ status: 'valid', diagnostics: [], skippedChecks: [] });
    expect(fs.readdirSync(root).sort()).toEqual(before);
  });

  it('reports unreachable states as blocking state-graph.defect errors', () => {
    const root = makePack({
      'src/features/notes/fe/state.ts': `
        import { state } from '@apackdev/state';
        type Shape = { states: { idle: {}; orphan: {} } };
        export default state<Shape, never>()({
          initial: 'idle',
          states: { idle: {}, orphan: {} },
        });
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        notes: {
          description: 'Notes',
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts', canvas: 'src/features/notes/fe/canvas.vue' },
        },
      },
    });
    expect(result.status).toBe('invalid');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      severity: 'error',
      packId: 'demo',
      path: ['features', 'notes', 'surface', 'state'],
    }));
    expect(result.diagnostics[0]?.message).toContain('orphan');
  });

  it('reports cross-system composed ask cycles across feature systems', () => {
    const root = makePack({
      'src/features/alpha/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = {
          systems: {
            alpha: { events: never; asks: { PING: { args: {}; answer: { ok: true } } } };
            beta: { events: never; asks: { PONG: { args: {}; answer: { ok: true } } } };
          };
          surfaces: {};
          views: {};
        };
        const netState = forNet<Net>();
        export default netState<{}, never, Net['systems']['alpha']['asks']>()({
          answers: {
            PING: async (_args, { ask }) => {
              await ask('beta', 'PONG', {});
              return { ok: true as const };
            },
          },
        });
      `,
      'src/features/beta/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = {
          systems: {
            alpha: { events: never; asks: { PING: { args: {}; answer: { ok: true } } } };
            beta: { events: never; asks: { PONG: { args: {}; answer: { ok: true } } } };
          };
          surfaces: {};
          views: {};
        };
        const netState = forNet<Net>();
        export default netState<{}, never, Net['systems']['beta']['asks']>()({
          answers: {
            PONG: async (_args, { ask }) => {
              await ask('alpha', 'PING', {});
              return { ok: true as const };
            },
          },
        });
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        alpha: { description: 'Alpha', system: { entry: 'src/features/alpha/be/system.ts' } },
        beta: { description: 'Beta', system: { entry: 'src/features/beta/be/system.ts' } },
      },
    });
    expect(result.status).toBe('invalid');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      severity: 'error',
      packId: 'demo',
    }));
    expect(result.diagnostics.some(d => d.message.includes('ask cycle'))).toBe(true);
  });

  it('surfaces structural advisories as non-blocking warnings and discovers imported child state defects', () => {
    const root = makePack({
      'src/features/notes/fe/child.ts': `
        import { state } from '@apackdev/state';
        type ChildShape = { data: { n: number }; states: { active: {}; dead: {} } };
        export type ChildEv = { type: 'A' } | { type: 'B' } | { type: 'C' };
        export const childState = state<ChildShape, ChildEv>()({
          initial: 'active',
          data: { n: 0 },
          states: { active: {}, dead: {} },
          on: {
            A: (_e, { data }) => ({ data: { n: data.n + 1 } }),
            B: (_e, { data }) => ({ data: { n: data.n + 2 } }),
            C: (_e, { data }) => ({ data: { n: data.n + 3 } }),
          },
        });
      `,
      'src/features/notes/fe/state.ts': `
        import { state } from '@apackdev/state';
        import { childState, type ChildEv } from './child.ts';
        type RootShape = { starts: { child: typeof childState } };
        export default state<RootShape, ChildEv>()({
          starts: () => ({ child: childState }),
          on: {
            A: (e, { tell, child }) => { tell(child('child'), e); },
            B: (e, { tell, child }) => { tell(child('child'), e); },
            C: (e, { tell, child }) => { tell(child('child'), e); },
          },
        });
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        notes: {
          description: 'Notes',
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts', canvas: 'src/features/notes/fe/canvas.vue' },
        },
      },
    });
    expect(result.status).toBe('invalid');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.advisory',
      severity: 'warning',
    }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      severity: 'error',
    }));
    expect(result.diagnostics.some(d => d.code === 'state-graph.defect' && d.source?.startsWith('src/features/notes/fe/child.ts:'))).toBe(true);
  });

  it('keeps pack valid when only structural advisories are emitted', () => {
    const root = makePack({
      'src/features/notes/fe/child.ts': `
        import { state } from '@apackdev/state';
        type ChildShape = { data: { n: number } };
        export type ChildEv = { type: 'A' } | { type: 'B' } | { type: 'C' };
        export const childState = state<ChildShape, ChildEv>()({
          data: { n: 0 },
          on: {
            A: (_e, { data }) => ({ data: { n: data.n + 1 } }),
            B: (_e, { data }) => ({ data: { n: data.n + 2 } }),
            C: (_e, { data }) => ({ data: { n: data.n + 3 } }),
          },
        });
      `,
      'src/features/notes/fe/state.ts': `
        import { state } from '@apackdev/state';
        import { childState, type ChildEv } from './child.ts';
        type RootShape = { starts: { child: typeof childState } };
        export default state<RootShape, ChildEv>()({
          starts: () => ({ child: childState }),
          on: {
            A: (e, { tell, child }) => { tell(child('child'), e); },
            B: (e, { tell, child }) => { tell(child('child'), e); },
            C: (e, { tell, child }) => { tell(child('child'), e); },
          },
        });
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        notes: {
          description: 'Notes',
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts', canvas: 'src/features/notes/fe/canvas.vue' },
        },
      },
    });
    expect(result.status).toBe('valid');
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: 'state-graph.advisory',
      severity: 'warning',
      path: ['features', 'notes', 'surface', 'state'],
    });
  });
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validatePackGraphs } from '../src/validate-graphs.ts';

const dirs: string[] = [];
const repoNodeModules = path.resolve(import.meta.dirname, '../../../node_modules');

function listFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    out.push(rel);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
  }
  return out.sort();
}

function makePack(
  files: Record<string, string>,
  options: { tsconfig?: string | false; packageJson?: Record<string, unknown> } = {},
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-validate-graphs-'));
  dirs.push(dir);
  fs.symlinkSync(repoNodeModules, path.join(dir, 'node_modules'), 'dir');
  if (options.tsconfig !== false) {
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      options.tsconfig ?? JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          allowImportingTsExtensions: true,
        },
      }),
    );
  }
  if (options.packageJson) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(options.packageJson));
  }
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
    const before = listFilesRecursive(root);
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
    expect(listFilesRecursive(root)).toEqual(before);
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

  it('reports cross-system composed ask cycles across feature systems with duplicate shape titles', () => {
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
        type SharedShape = {};
        export default netState<SharedShape, never, Net['systems']['alpha']['asks']>()({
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
        type SharedShape = {};
        export default netState<SharedShape, never, Net['systems']['beta']['asks']>()({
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

  it('checks broadcast from backend system to surface:<id> reachability', () => {
    const root = makePack({
      'src/features/notes/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = {
          systems: {};
          surfaces: { notes: { type: 'NOTIFIED' } };
          views: {};
        };
        const netState = forNet<Net>();
        export default netState<{}, { type: 'GO' }>()({
          on: {
            GO: (_ev, { broadcast }) => { broadcast('notes', { type: 'NOTIFIED' }); },
          },
        });
      `,
      'src/features/notes/fe/state.ts': `
        import { state } from '@apackdev/state';
        type Shape = { states: { idle: {}; neverEntered: {} } };
        export default state<Shape, { type: 'NOTIFIED' }>()({
          initial: 'idle',
          states: {
            idle: {},
            neverEntered: {
              on: { NOTIFIED: () => {} },
            },
          },
        });
      `,
    });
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
    expect(result.status).toBe('invalid');
    expect(result.diagnostics.some(d => d.code === 'state-graph.defect' && d.message.includes("only handles event 'NOTIFIED'"))).toBe(true);
  });

  it('resolves #exportName selectors for multiple named-shape states in one file with accurate manifest paths', () => {
    const root = makePack({
      'src/features/shared/states.ts': `
        import { state } from '@apackdev/state';
        type FirstShape = { states: { ok: {}; orphanA: {} } };
        type SecondShape = { states: { ok: {}; orphanB: {} } };
        export const firstSurface = state<FirstShape, never>()({
          initial: 'ok',
          states: { ok: {}, orphanA: {} },
        });
        export const secondSurface = state<SecondShape, never>()({
          initial: 'ok',
          states: { ok: {}, orphanB: {} },
        });
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        first: {
          description: 'First',
          surface: { label: 'First', state: 'src/features/shared/states.ts#firstSurface', canvas: 'src/features/shared/a.vue' },
        },
        second: {
          description: 'Second',
          surface: { label: 'Second', state: 'src/features/shared/states.ts#secondSurface', canvas: 'src/features/shared/b.vue' },
        },
      },
    });
    expect(result.status).toBe('invalid');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'first', 'surface', 'state'],
      message: expect.stringContaining('orphanA'),
    }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'second', 'surface', 'state'],
      message: expect.stringContaining('orphanB'),
    }));
  });

  it('resolves aliased local exports, wrapped default exports, and cross-file re-exported feature entries', () => {
    const root = makePack({
      'src/features/shared/aliased.ts': `
        import { state } from '@apackdev/state';
        type ShapeA = { states: { ok: {}; deadA: {} } };
        type ShapeB = { states: { ok: {}; deadB: {} } };
        const implA = state<ShapeA, never>()({ initial: 'ok', states: { ok: {}, deadA: {} } });
        const implB = state<ShapeB, never>()({ initial: 'ok', states: { ok: {}, deadB: {} } });
        export const firstAlias = implA;
        export const secondAlias = implB;
      `,
      'src/features/alpha/be/impl.ts': `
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
        type AlphaMachineShape = {};
        export const alphaMachine = netState<AlphaMachineShape, never, Net['systems']['alpha']['asks']>()({
          answers: {
            PING: async (_args, { ask }) => {
              await ask('beta', 'PONG', {});
              return { ok: true as const };
            },
          },
        });
      `,
      'src/features/alpha/be/system.ts': `export { alphaMachine as default } from './impl.ts';`,
      'src/features/beta/be/impl.ts': `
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
        type BetaMachineShape = {};
        const betaMachine = netState<BetaMachineShape, never, Net['systems']['beta']['asks']>()({
          answers: {
            PONG: async (_args, { ask }) => {
              await ask('alpha', 'PING', {});
              return { ok: true as const };
            },
          },
        });
        export default (betaMachine satisfies unknown);
      `,
      'src/features/beta/be/system.ts': `import betaMachine from './impl.ts'; export default betaMachine;`,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        first: {
          description: 'First',
          surface: { label: 'First', state: 'src/features/shared/aliased.ts#firstAlias', canvas: 'src/features/shared/a.vue' },
        },
        second: {
          description: 'Second',
          surface: { label: 'Second', state: 'src/features/shared/aliased.ts#secondAlias', canvas: 'src/features/shared/b.vue' },
        },
        alpha: { description: 'Alpha', system: { entry: 'src/features/alpha/be/system.ts' } },
        beta: { description: 'Beta', system: { entry: 'src/features/beta/be/system.ts' } },
      },
    });
    expect(result.status).toBe('invalid');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'first', 'surface', 'state'],
      message: expect.stringContaining('deadA'),
    }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'second', 'surface', 'state'],
      message: expect.stringContaining('deadB'),
    }));
    expect(result.diagnostics.some(
      d => d.code === 'state-graph.defect'
        && d.message.includes('ask cycle')
        && (
          JSON.stringify(d.path) === JSON.stringify(['features', 'alpha', 'system', 'entry'])
          || JSON.stringify(d.path) === JSON.stringify(['features', 'beta', 'system', 'entry'])
        ),
    )).toBe(true);
  });

  it('ignores type-only imports and exports when resolving same-named value exports and disambiguates same-line declarations', () => {
    const root = makePack({
      'src/features/notes/fe/types.ts': `
        export type notesSurface = { readonly tag: 'notes' };
        export type alphaSurface = { readonly tag: 'alpha' };
      `,
      'src/features/notes/fe/state.ts': `
        import { state } from '@apackdev/state';
        import type { notesSurface as NotesSurfaceType } from './types.ts';
        export type { notesSurface } from './types.ts';
        export { type alphaSurface } from './types.ts';
        export type * from './types.ts';
        type ShapeA = { data: { marker?: NotesSurfaceType }; states: { ok: {}; deadTypeCollision: {} } };
        type ShapeB = { states: { ok: {}; deadSecond: {} } };
        export const notesSurface = state<ShapeA, never>()({ initial: 'ok', data: {}, states: { ok: {}, deadTypeCollision: {} } }), alphaSurface = state<ShapeB, never>()({ initial: 'ok', states: { ok: {}, deadSecond: {} } });
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        notes: {
          description: 'Notes',
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts#notesSurface', canvas: 'src/features/notes/fe/a.vue' },
        },
        alpha: {
          description: 'Alpha',
          surface: { label: 'Alpha', state: 'src/features/notes/fe/state.ts#alphaSurface', canvas: 'src/features/notes/fe/b.vue' },
        },
      },
    });
    expect(result.status).toBe('invalid');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'notes', 'surface', 'state'],
      message: expect.stringContaining('deadTypeCollision'),
    }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'alpha', 'surface', 'state'],
      message: expect.stringContaining('deadSecond'),
    }));
  });

  it('surfaces structural advisories as warnings and discovers re-exported and #features/* child state defects', () => {
    const root = makePack(
      {
        'src/features/notes/fe/leaf.ts': `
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
        'src/features/notes/fe/barrel.ts': `export * from './leaf.ts';`,
        'src/features/notes/fe/state.ts': `
          import { state } from '@apackdev/state';
          import { childState, type ChildEv } from '#features/notes/fe/barrel.ts';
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
      },
      { packageJson: { name: 'demo', type: 'module', imports: { '#features/*': './src/features/*' } } },
    );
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
    expect(result.diagnostics.some(d => d.code === 'state-graph.defect' && d.source?.startsWith('src/features/notes/fe/leaf.ts:'))).toBe(true);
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

  it('surfaces @ts-expect-error suppressed states as state-graph.uncertain warnings via onSkipped', () => {
    const root = makePack({
      'src/features/notes/fe/state.ts': `
        import { state } from '@apackdev/state';
        type Shape = { data: { n: number } };
        // @ts-expect-error deliberate suppression
        export default state<Shape, never>()({ data: { n: 0 } });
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
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.uncertain',
      severity: 'warning',
      path: ['features', 'notes', 'surface', 'state'],
    }));
  });

  it('marks state-graph skipped (incomplete) when #generated/state.ts is imported but absent on disk, and analyses it once present', () => {
    const root = makePack(
      {
        'src/features/notes/fe/state.ts': `
          import { state } from '#generated/state.ts';
          type Shape = { states: { idle: {}; orphan: {} } };
          export default state<Shape, never>()({
            initial: 'idle',
            states: { idle: {}, orphan: {} },
          });
        `,
      },
      { packageJson: { name: 'demo', type: 'module', imports: { '#generated/*': './src/__generated__/*' } } },
    );
    const manifest = {
      id: 'demo',
      features: {
        notes: {
          description: 'Notes',
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts', canvas: 'src/features/notes/fe/canvas.vue' },
        },
      },
    };
    const withoutGenerated = validatePackGraphs(root, manifest);
    expect(withoutGenerated.status).toBe('incomplete');
    expect(withoutGenerated.skippedChecks).toContainEqual(expect.objectContaining({ check: 'state-graph' }));

    fs.mkdirSync(path.join(root, 'src', '__generated__'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', '__generated__', 'state.ts'), `export { state } from '@apackdev/state';\n`);
    const withGenerated = validatePackGraphs(root, manifest);
    expect(withGenerated.status).toBe('invalid');
    expect(withGenerated.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      severity: 'error',
    }));
  });

  it('marks state-graph skipped when tsconfig.json is missing, and fails with state-graph.failed when malformed', () => {
    const missingTsconfig = makePack(
      {
        'src/features/notes/fe/state.ts': `
          import { state } from '@apackdev/state';
          export default state<{}, never>()({});
        `,
      },
      { tsconfig: false },
    );
    const manifest = {
      id: 'demo',
      features: {
        notes: {
          description: 'Notes',
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts', canvas: 'src/features/notes/fe/canvas.vue' },
        },
      },
    };
    const skipped = validatePackGraphs(missingTsconfig, manifest);
    expect(skipped.status).toBe('incomplete');
    expect(skipped.skippedChecks).toContainEqual(expect.objectContaining({ check: 'state-graph' }));

    fs.writeFileSync(path.join(missingTsconfig, 'tsconfig.json'), '{ invalid json');
    const failed = validatePackGraphs(missingTsconfig, manifest);
    expect(failed.status).toBe('invalid');
    expect(failed.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.failed',
      severity: 'error',
    }));
  });
});

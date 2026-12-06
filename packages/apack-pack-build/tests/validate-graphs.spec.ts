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

  it('does not let a suppressed export steal another feature graph in a shared 2-export or 3-export file', () => {
    const root = makePack({
      'src/features/first/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: {}; surfaces: { first: { type: 'NOTIFIED' } }; views: {} };
        const netState = forNet<Net>();
        export default netState<{}, { type: 'GO' }>()({
          on: { GO: (_ev, { broadcast }) => { broadcast('first', { type: 'NOTIFIED' }); } },
        });
      `,
      'src/features/second/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: {}; surfaces: { second: { type: 'NOTIFIED' } }; views: {} };
        const netState = forNet<Net>();
        export default netState<{}, { type: 'GO' }>()({
          on: { GO: (_ev, { broadcast }) => { broadcast('second', { type: 'NOTIFIED' }); } },
        });
      `,
      'src/features/shared/two.ts': `
        import { state } from '@apackdev/state';
        type ShapeA = { data: { n: number } };
        type ShapeB = { states: { idle: {}; orphanB: {} } };
        // @ts-expect-error deliberate suppression
        export const firstSurface = state<ShapeA, never>()({ data: { n: 0 } });
        export const secondSurface = state<ShapeB, { type: 'NOTIFIED' }>()({
          initial: 'idle',
          states: { idle: {}, orphanB: { on: { NOTIFIED: () => {} } } },
        });
      `,
      'src/features/shared/three.ts': `
        import { state } from '@apackdev/state';
        type Shape1 = { data: { n: number } };
        type Shape2 = { states: { idle: {}; orphan2: {} } };
        type Shape3 = { states: { idle: {}; orphan3: {} } };
        // @ts-expect-error deliberate suppression
        export const s1 = state<Shape1, never>()({ data: { n: 0 } });
        export const s2 = state<Shape2, never>()({ initial: 'idle', states: { idle: {}, orphan2: {} } });
        export const s3 = state<Shape3, never>()({ initial: 'idle', states: { idle: {}, orphan3: {} } });
      `,
    });
    const twoResult = validatePackGraphs(root, {
      id: 'demo',
      features: {
        first: {
          description: 'First',
          system: { entry: 'src/features/first/be/system.ts' },
          surface: { label: 'First', state: 'src/features/shared/two.ts#firstSurface', canvas: 'src/features/shared/a.vue' },
        },
        second: {
          description: 'Second',
          system: { entry: 'src/features/second/be/system.ts' },
          surface: { label: 'Second', state: 'src/features/shared/two.ts#secondSurface', canvas: 'src/features/shared/b.vue' },
        },
      },
    });
    expect(twoResult.status).toBe('invalid');
    expect(twoResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.uncertain',
      severity: 'warning',
      path: ['features', 'first', 'surface', 'state'],
    }));
    expect(twoResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'second', 'surface', 'state'],
      message: expect.stringContaining('orphanB'),
    }));
    expect(twoResult.diagnostics.filter(d => d.message.includes("only handles event 'NOTIFIED'"))).toEqual([
      expect.objectContaining({
        code: 'state-graph.defect',
        path: ['features', 'second', 'system', 'entry'],
      }),
    ]);

    const threeResult = validatePackGraphs(root, {
      id: 'demo',
      features: {
        one: { description: 'One', surface: { label: 'One', state: 'src/features/shared/three.ts#s1', canvas: 'a.vue' } },
        two: { description: 'Two', surface: { label: 'Two', state: 'src/features/shared/three.ts#s2', canvas: 'b.vue' } },
        three: { description: 'Three', surface: { label: 'Three', state: 'src/features/shared/three.ts#s3', canvas: 'c.vue' } },
      },
    });
    expect(threeResult.status).toBe('invalid');
    expect(threeResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.uncertain',
      path: ['features', 'one', 'surface', 'state'],
    }));
    expect(threeResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'two', 'surface', 'state'],
      message: expect.stringContaining('orphan2'),
    }));
    expect(threeResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.defect',
      path: ['features', 'three', 'surface', 'state'],
      message: expect.stringContaining('orphan3'),
    }));
  });

  it('does not bind a suppressed root or suppressed cross-file re-export to an unrelated local helper state', () => {
    const root = makePack({
      'src/features/notes/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: {}; surfaces: { notes: { type: 'NOTIFIED' } }; views: {} };
        const netState = forNet<Net>();
        export default netState<{}, { type: 'GO' }>()({
          on: { GO: (_ev, { broadcast }) => { broadcast('notes', { type: 'NOTIFIED' }); } },
        });
      `,
      'src/features/notes/fe/state.ts': `
        import { state } from '@apackdev/state';
        type ChildShape = { states: { idle: {}; neverEntered: {} } };
        const child = state<ChildShape, { type: 'NOTIFIED' }>()({
          initial: 'idle',
          states: { idle: {}, neverEntered: { on: { NOTIFIED: () => {} } } },
        });
        type RootShape = { starts: { child: typeof child } };
        // @ts-expect-error deliberate suppression
        export default state<RootShape, never>()({ starts: () => ({ child }) });
      `,
      'src/features/reexp/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: {}; surfaces: { reexp: { type: 'NOTIFIED' } }; views: {} };
        const netState = forNet<Net>();
        export default netState<{}, { type: 'GO' }>()({
          on: { GO: (_ev, { broadcast }) => { broadcast('reexp', { type: 'NOTIFIED' }); } },
        });
      `,
      'src/features/reexp/fe/impl.ts': `
        import { state } from '@apackdev/state';
        type ImplShape = { data: { n: number } };
        // @ts-expect-error deliberate suppression
        export const implSurface = state<ImplShape, never>()({ data: { n: 0 } });
      `,
      'src/features/reexp/fe/state.ts': `
        import { state } from '@apackdev/state';
        type HelperShape = { states: { idle: {}; neverEntered: {} } };
        export const helperChild = state<HelperShape, { type: 'NOTIFIED' }>()({
          initial: 'idle',
          states: { idle: {}, neverEntered: { on: { NOTIFIED: () => {} } } },
        });
        export { implSurface as default } from './impl.ts';
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        notes: {
          description: 'Notes',
          system: { entry: 'src/features/notes/be/system.ts' },
          surface: { label: 'Notes', state: 'src/features/notes/fe/state.ts', canvas: 'a.vue' },
        },
        reexp: {
          description: 'Reexp',
          system: { entry: 'src/features/reexp/be/system.ts' },
          surface: { label: 'Reexp', state: 'src/features/reexp/fe/state.ts', canvas: 'b.vue' },
        },
      },
    });
    expect(result.diagnostics.some(d => d.message.includes("only handles event 'NOTIFIED'"))).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.uncertain',
      path: ['features', 'notes', 'surface', 'state'],
    }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.uncertain',
      path: ['features', 'reexp', 'surface', 'state'],
    }));
  });

  it('does not bind external re-exports, external imports, or local aliases to external targets onto a local helper state', () => {
    const helperBlock = `
      import { state } from '@apackdev/state';
      type HelperShape = { states: { idle: {}; neverEntered: {} } };
      export const helperChild = state<HelperShape, { type: 'NOTIFIED' }>()({
        initial: 'idle',
        states: { idle: {}, neverEntered: { on: { NOTIFIED: () => {} } } },
      });
    `;
    const root = makePack({
      'src/features/extDirect/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: {}; surfaces: { extDirect: { type: 'NOTIFIED' } }; views: {} };
        export default forNet<Net>()<{}, { type: 'GO' }>()({
          on: { GO: (_ev, { broadcast }) => { broadcast('extDirect', { type: 'NOTIFIED' }); } },
        });
      `,
      'src/features/extDirect/fe/state.ts': `
        ${helperBlock}
        export { externalSurface as default } from '@some-dep/shared';
      `,
      'src/features/extImport/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: {}; surfaces: { extImport: { type: 'NOTIFIED' } }; views: {} };
        export default forNet<Net>()<{}, { type: 'GO' }>()({
          on: { GO: (_ev, { broadcast }) => { broadcast('extImport', { type: 'NOTIFIED' }); } },
        });
      `,
      'src/features/extImport/fe/state.ts': `
        import { externalSurface } from '@some-dep/shared';
        ${helperBlock}
        export default externalSurface;
      `,
      'src/features/extAlias/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: {}; surfaces: { extAlias: { type: 'NOTIFIED' } }; views: {} };
        export default forNet<Net>()<{}, { type: 'GO' }>()({
          on: { GO: (_ev, { broadcast }) => { broadcast('extAlias', { type: 'NOTIFIED' }); } },
        });
      `,
      'src/features/extAlias/fe/impl.ts': `export { externalSurface as implSurface } from '@some-dep/shared';`,
      'src/features/extAlias/fe/state.ts': `
        import { implSurface } from './impl.ts';
        ${helperBlock}
        const localAlias = implSurface;
        export default localAlias;
      `,
      'src/features/extStar/be/system.ts': `
        import { forNet } from '@apackdev/state';
        type Net = { systems: {}; surfaces: { extStar: { type: 'NOTIFIED' } }; views: {} };
        export default forNet<Net>()<{}, { type: 'GO' }>()({
          on: { GO: (_ev, { broadcast }) => { broadcast('extStar', { type: 'NOTIFIED' }); } },
        });
      `,
      'src/features/extStar/fe/state.ts': `
        ${helperBlock}
        export * from '@some-dep/shared';
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        extDirect: {
          description: 'Direct',
          system: { entry: 'src/features/extDirect/be/system.ts' },
          surface: { label: 'Direct', state: 'src/features/extDirect/fe/state.ts', canvas: 'a.vue' },
        },
        extImport: {
          description: 'Import',
          system: { entry: 'src/features/extImport/be/system.ts' },
          surface: { label: 'Import', state: 'src/features/extImport/fe/state.ts', canvas: 'b.vue' },
        },
        extAlias: {
          description: 'Alias',
          system: { entry: 'src/features/extAlias/be/system.ts' },
          surface: { label: 'Alias', state: 'src/features/extAlias/fe/state.ts', canvas: 'c.vue' },
        },
        extStar: {
          description: 'Star',
          system: { entry: 'src/features/extStar/be/system.ts' },
          surface: { label: 'Star', state: 'src/features/extStar/fe/state.ts#externalSurface', canvas: 'd.vue' },
        },
      },
    });
    expect(result.diagnostics.some(d => d.message.includes("only handles event 'NOTIFIED'"))).toBe(false);
  });

  it('does not misbind external namespace/member/factory or suppressed local factory exports onto a local helper state', () => {
    const helperBlock = `
      import { state } from '@apackdev/state';
      type HelperShape = { states: { idle: {}; neverEntered: {} } };
      export const helperChild = state<HelperShape, { type: 'NOTIFIED' }>()({
        initial: 'idle',
        states: { idle: {}, neverEntered: { on: { NOTIFIED: () => {} } } },
      });
    `;
    const makeSys = (id: string) => `
      import { forNet } from '@apackdev/state';
      type Net = { systems: {}; surfaces: { ${id}: { type: 'NOTIFIED' } }; views: {} };
      export default forNet<Net>()<{}, { type: 'GO' }>()({
        on: { GO: (_ev, { broadcast }) => { broadcast('${id}', { type: 'NOTIFIED' }); } },
      });
    `;
    const root = makePack({
      'src/features/extNs/be/system.ts': makeSys('extNs'),
      'src/features/extNs/fe/state.ts': `
        import * as shared from '@some-dep/shared';
        ${helperBlock}
        export default shared.externalSurface;
      `,
      'src/features/extMember/be/system.ts': makeSys('extMember'),
      'src/features/extMember/fe/state.ts': `
        import { shared } from '@some-dep/shared';
        ${helperBlock}
        export default shared.externalSurface;
      `,
      'src/features/extFactory/be/system.ts': makeSys('extFactory'),
      'src/features/extFactory/fe/state.ts': `
        import { makeSurface } from '@some-dep/shared';
        ${helperBlock}
        export default makeSurface();
      `,
      'src/features/suppressedFactory/be/system.ts': makeSys('suppressedFactory'),
      'src/features/suppressedFactory/fe/state.ts': `
        ${helperBlock}
        type RootShape = { data: { n: number } };
        function buildSurface() {
          // @ts-expect-error deliberate suppression
          return state<RootShape, never>()({ data: { n: 0 } });
        }
        export default buildSurface();
      `,
    });
    const result = validatePackGraphs(root, {
      id: 'demo',
      features: {
        extNs: {
          description: 'ExtNs',
          system: { entry: 'src/features/extNs/be/system.ts' },
          surface: { label: 'ExtNs', state: 'src/features/extNs/fe/state.ts', canvas: 'a.vue' },
        },
        extMember: {
          description: 'ExtMember',
          system: { entry: 'src/features/extMember/be/system.ts' },
          surface: { label: 'ExtMember', state: 'src/features/extMember/fe/state.ts', canvas: 'b.vue' },
        },
        extFactory: {
          description: 'ExtFactory',
          system: { entry: 'src/features/extFactory/be/system.ts' },
          surface: { label: 'ExtFactory', state: 'src/features/extFactory/fe/state.ts', canvas: 'c.vue' },
        },
        suppressedFactory: {
          description: 'SuppressedFactory',
          system: { entry: 'src/features/suppressedFactory/be/system.ts' },
          surface: { label: 'SuppressedFactory', state: 'src/features/suppressedFactory/fe/state.ts', canvas: 'd.vue' },
        },
      },
    });
    expect(result.diagnostics.some(d => d.message.includes("only handles event 'NOTIFIED'"))).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'state-graph.uncertain',
      path: ['features', 'suppressedFactory', 'surface', 'state'],
    }));
  });

  it('wires local namespace imports and local/cross-file factory exports into composeGraphs', () => {
    const netBlock = `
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
    `;
    const root = makePack({
      'src/features/alpha/be/impl.ts': `
        ${netBlock}
        type AlphaMachine = {};
        export const alphaMachine = netState<AlphaMachine, never, Net['systems']['alpha']['asks']>()({
          answers: {
            PING: async (_args, { ask }) => {
              await ask('beta', 'PONG', {});
              return { ok: true as const };
            },
          },
        });
      `,
      'src/features/alpha/be/system.ts': `
        import * as impl from './impl.ts';
        export default impl.alphaMachine;
      `,
      'src/features/beta/be/factory.ts': `
        ${netBlock}
        type BetaMachine = {};
        export function makeBeta(mode: 'a'): unknown;
        export function makeBeta(mode: 'b'): unknown;
        export function makeBeta(_mode: 'a' | 'b') {
          return netState<BetaMachine, never, Net['systems']['beta']['asks']>()({
            answers: {
              PONG: async (_args, { ask }) => {
                await ask('alpha', 'PING', {});
                return { ok: true as const };
              },
            },
          });
        }
      `,
      'src/features/beta/be/system.ts': `
        import { makeBeta } from './factory.ts';
        export default makeBeta('a');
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
    expect(result.diagnostics.some(d => d.code === 'state-graph.defect' && d.message.includes('ask cycle'))).toBe(true);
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

  it('catches handler-discipline defects across extracted handler modules, shorthands, spreads, calls, and failed', () => {
    const root = makePack({
      'src/features/notes/be/events.ts': `
        export function tell(_to: string, _event: unknown) {}
        export function broadcast(_to: string, _event: unknown) {}
      `,
      'src/features/notes/be/ears.ts': `
        export interface Ears { transact<T>(fn: () => T): T; }
        export function transact<T>(fn: () => T): T { return fn(); }
        export function getEars(): Ears | undefined { return undefined; }
      `,
      'src/features/notes/be/handlers/extracted.ts': `
        import * as ev from '../events.ts';
        import { tell } from '../events.ts';
        import { getEars, transact as tx } from '../ears.ts';

        const send = tell;

        export function SAVE() {
          const ts = Date.now();
          const str = Date(ts);
          tx(() => str);
          getEars()?.transact(() => ts);
          send('notes', { type: 'SAVED', ts });
        }

        export function onJobDone() {
          ev['tell']('notes', { type: 'JOB_DONE' });
        }

        export function makeFactoryCall<S extends (opts: {
          args: () => Record<string, never>;
          work: () => Promise<number>;
          done: () => void;
        }) => unknown>(single: S) {
          return single({
            args: () => ({}),
            work: async () => 1,
            done: () => {
              ev['broadcast']('notes', { type: 'FACTORY_DONE' });
            },
          });
        }

        export function onFailed() {
          const t = new Date();
          return t;
        }

        export function pickInitial(): 'idle' | 'active' {
          return Date.now() > 0 ? 'idle' : 'active';
        }

        export const extraStates = {
          active: {
            on: {
              CONFIRM_DELETE: () => {
                if (window.confirm('delete?')) return;
              },
              UPDATE_STATE: () => {},
            },
          },
        };
      `,
      'src/features/notes/be/system.ts': `
        import { state } from '@apackdev/state';
        import { extraStates, makeFactoryCall, onFailed, onJobDone, pickInitial, SAVE } from './handlers/extracted.ts';
        type Shape = {
          states: { idle: {}; active: {} };
          calls: { job: { single: {} }; factoryJob: { single: {} } };
        };
        type Ev = { type: 'SAVE' } | { type: 'CONFIRM_DELETE' } | { type: 'UPDATE_STATE' };
        export default state<Shape, Ev>()({
          initial: pickInitial,
          on: { SAVE },
          failed: onFailed,
          calls: ({ single }) => {
            const job = single({
              args: () => ({}),
              work: async () => 1,
              done: onJobDone,
            });
            return {
              job,
              factoryJob: makeFactoryCall(single) as typeof job,
            };
          },
          states: {
            idle: {},
            ...extraStates,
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
        },
      },
    });
    expect(result.status).toBe('invalid');
    const extracted = result.diagnostics.filter(
      d => d.code === 'state-graph.defect' && d.source?.startsWith('src/features/notes/be/handlers/extracted.ts:'),
    );
    expect(extracted.length).toBeGreaterThanOrEqual(10);
    for (const diag of extracted) {
      expect(diag.path).toEqual(['features', 'notes', 'system', 'entry']);
    }
    const messages = extracted.map(d => d.message);
    expect(messages.filter(m => m.includes('Date.now()')).length).toBeGreaterThanOrEqual(2);
    expect(messages.some(m => m.includes('Date()'))).toBe(true);
    expect(messages.some(m => m.includes('new Date()'))).toBe(true);
    expect(messages.some(m => m.includes('transact() (tx())'))).toBe(true);
    expect(messages.some(m => m.includes('getEars()?.transact()'))).toBe(true);
    expect(messages.filter(m => m.includes('module-level tell()')).length).toBeGreaterThanOrEqual(2);
    expect(messages.some(m => m.includes('module-level broadcast()'))).toBe(true);
    expect(messages.some(m => m.includes('window.confirm()'))).toBe(true);
    expect(result.diagnostics.some(d => d.code === 'state-graph.defect' && d.message.includes('UPDATE_STATE'))).toBe(true);
  });

  it('allows handler-factory DI args, point-free async calls.work services, cyclic handler tables, and non-EARS transact()', () => {
    const root = makePack({
      'src/features/notes/be/ears.ts': `
        export function transact<T>(fn: () => T): T { return fn(); }
        export function savepoint<T>(fn: () => T): T { return fn(); }
      `,
      'src/features/notes/be/services/repo.ts': `
        import { transact } from '../ears.ts';
        export function saveNote(title: string) {
          return transact(() => ({ title, createdAt: Date.now() }));
        }
        export async function runAsyncSync() {
          return transact(() => Date.now());
        }
        export const ledger = {
          transact(amount: number) { return amount * 2; },
        };
      `,
      'src/features/notes/be/handlers/factory.ts': `
        export function makeSaveHandler(deps: { persist: (title: string) => unknown }) {
          return (ev: { type: 'SAVE'; title: string }, { now }: { now: number }) => {
            const iso = new Date(now).toISOString();
            void iso;
            deps.persist(ev.title);
          };
        }
        function wrapTable(ref: unknown) {
          return () => { void ref; };
        }
        export const cyclicHandlers: { PING: () => void } = {
          PING: wrapTable(() => cyclicHandlers),
        };
      `,
      'src/features/notes/be/system.ts': `
        import { forNet } from '@apackdev/state';
        import { savepoint } from './ears.ts';
        import { ledger, runAsyncSync, saveNote } from './services/repo.ts';
        import { cyclicHandlers, makeSaveHandler } from './handlers/factory.ts';
        type Net = { systems: {}; surfaces: { notes: { type: 'SAVED'; iso: string } }; views: {} };
        type Shape = { calls: { sync: { single: {} } } };
        const netState = forNet<Net>();
        function transact(x: number) { return x + 1; }
        export default netState<Shape, { type: 'SAVE'; title: string } | { type: 'RUN' } | { type: 'PING' }>()({
          calls: ({ single }) => ({
            sync: single({
              args: () => ({}),
              work: runAsyncSync,
              done: (_out, { broadcast, now }) => {
                broadcast('notes', { type: 'SAVED', iso: new Date(now).toISOString() });
              },
            }),
          }),
          on: {
            ...cyclicHandlers,
            SAVE: makeSaveHandler({ persist: saveNote }),
            RUN: (_ev, { call }) => {
              const n = transact(ledger.transact(1));
              void n;
              savepoint(() => saveNote('run'));
              call('sync');
            },
          },
        });
      `,
      'src/features/notes/fe/state.ts': `
        import { state } from '@apackdev/state';
        export default state<{ data: { iso: string } }, { type: 'SAVED'; iso: string }>()({
          data: { iso: '' },
          on: {
            SAVED: (ev) => ({ data: { iso: ev.iso } }),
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
    expect(result.status).toBe('valid');
    expect(result.diagnostics.filter(d => d.code === 'state-graph.defect')).toEqual([]);
  });
});

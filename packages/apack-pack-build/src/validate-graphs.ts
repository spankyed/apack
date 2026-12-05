import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { analyseGraphs, composeGraphs, type GraphFinding, type StateGraph } from '@apackdev/state/graph';
import {
  packFeatures,
  packValidation,
  type PackDiagnostic,
  type PackManifest,
  type PackValidation,
} from '@apackdev/pack-format';
import { _parseModulePath, _parseModuleReference } from '@apackdev/sdk/framework';
import { errorMessage } from '@apackdev/sdk/utils/pure';
import { findSourceModule, SCRIPT_MODULE_EXTENSIONS } from './source-module.ts';

interface GraphEntry {
  readonly file: string;
  readonly ref: string;
  readonly exportName?: string;
  readonly manifestPath: readonly string[];
}

const TS_SOURCE_EXT = /\.(?:ts|mts|cts)$/;

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function relativeLocation(packRoot: string, finding: GraphFinding): string {
  const rel = path.relative(packRoot, finding.file);
  const display = rel && !rel.startsWith('..') ? toPosix(rel) : toPosix(finding.file);
  return `${display}:${finding.line}:${finding.column}`;
}

function collectDeclaredEntries(packRoot: string, manifest: Partial<PackManifest>): GraphEntry[] {
  const entries: GraphEntry[] = [];
  for (const feature of packFeatures(manifest)) {
    if (feature.system?.entry) {
      const source = _parseModulePath(feature.system.entry, `Feature "${feature.id}": system.entry`);
      const resolved = findSourceModule(packRoot, source, SCRIPT_MODULE_EXTENSIONS, `Feature "${feature.id}": system.entry`);
      if (resolved && TS_SOURCE_EXT.test(resolved)) {
        entries.push({
          file: path.resolve(resolved),
          ref: feature.id,
          manifestPath: ['features', feature.id, 'system', 'entry'],
        });
      }
    }
    if (feature.surface?.state) {
      const parsed = _parseModuleReference(feature.surface.state, `Feature "${feature.id}": surface.state`, 'default');
      const resolved = findSourceModule(packRoot, parsed.source, SCRIPT_MODULE_EXTENSIONS, `Feature "${feature.id}": surface.state`);
      if (resolved && TS_SOURCE_EXT.test(resolved)) {
        entries.push({
          file: path.resolve(resolved),
          ref: `surface:${feature.id}`,
          exportName: parsed.exportName === 'default' ? undefined : parsed.exportName,
          manifestPath: ['features', feature.id, 'surface', 'state'],
        });
      }
    }
  }
  return entries;
}

function loadCompilerOptions(packRoot: string, tsconfigPath: string | undefined): ts.CompilerOptions {
  if (tsconfigPath) {
    const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (!read.error) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(tsconfigPath));
      return parsed.options;
    }
  }
  return {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
  };
}

/**
 * Walks local TypeScript imports reachable from declared system/surface entry files within `packRoot`
 * (excluding `src/__generated__` and `node_modules`) so orthogonal child state files are analysed and
 * composed alongside their parent entries.
 */
function discoverReachableStateFiles(
  packRoot: string,
  entryFiles: readonly string[],
  tsconfigPath: string | undefined,
): string[] {
  const options = loadCompilerOptions(packRoot, tsconfigPath);
  const host = ts.createCompilerHost(options);
  const rootPrefix = path.resolve(packRoot) + path.sep;
  const generatedPrefix = path.resolve(packRoot, 'src', '__generated__') + path.sep;
  const nodeModulesSegment = `${path.sep}node_modules${path.sep}`;
  const visited = new Set<string>();
  const queue = [...entryFiles];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const text = ts.sys.readFile(file);
    if (!text) continue;
    const info = ts.preProcessFile(text, true, true);
    for (const imported of info.importedFiles) {
      const resolved = ts.resolveModuleName(imported.fileName, file, options, host).resolvedModule;
      if (!resolved) continue;
      const target = path.resolve(resolved.resolvedFileName);
      if (
        !target.startsWith(rootPrefix)
        || target.startsWith(generatedPrefix)
        || target.includes(nodeModulesSegment)
        || target.endsWith('.d.ts')
        || !TS_SOURCE_EXT.test(target)
      ) {
        continue;
      }
      if (!visited.has(target)) queue.push(target);
    }
  }

  return [...visited];
}

/**
 * Assigns canonical titles matching `composeGraphs`'s `bindStates` numbering (`Title`, `Title (2)`, ...)
 * and picks the root state of each declared feature entry file for `wiring`.
 */
function buildWiring(
  entries: readonly GraphEntry[],
  byFile: ReadonlyMap<string, readonly StateGraph[]>,
): Record<string, string> {
  const used = new Set<string>();
  const canonicalTitle = new Map<StateGraph, string>();
  for (const graphs of byFile.values()) {
    for (const graph of graphs) {
      let name = graph.title;
      if (used.has(name)) {
        let suffix = 2;
        while (used.has(`${graph.title} (${suffix})`)) suffix++;
        name = `${graph.title} (${suffix})`;
      }
      used.add(name);
      canonicalTitle.set(graph, name);
    }
  }

  const wiring: Record<string, string> = {};
  for (const entry of entries) {
    const graphs = byFile.get(entry.file);
    if (!graphs || graphs.length === 0) continue;
    let chosen: StateGraph | undefined;
    if (graphs.length === 1) {
      chosen = graphs[0];
    } else {
      if (entry.exportName) {
        chosen = graphs.find(graph => graph.title === entry.exportName);
      }
      if (!chosen) {
        const started = new Set(graphs.flatMap(graph => graph.startedChildren ?? []));
        const roots = graphs.filter(graph => !started.has(graph.title));
        chosen = (roots.length > 0 ? roots : graphs).at(-1);
      }
    }
    if (chosen) {
      const title = canonicalTitle.get(chosen);
      if (title) wiring[entry.ref] = title;
    }
  }
  return wiring;
}

function diagnosticFromFinding(
  packRoot: string,
  packId: string | undefined,
  manifestPath: readonly string[],
  finding: GraphFinding,
  graphTitle?: string,
): PackDiagnostic {
  const location = relativeLocation(packRoot, finding);
  const code = finding.kind === 'defect'
    ? 'state-graph.defect'
    : finding.kind === 'uncertain'
      ? 'state-graph.uncertain'
      : 'state-graph.advisory';
  const severity: PackDiagnostic['severity'] = finding.kind === 'defect' ? 'error' : 'warning';
  const prefix = graphTitle ? `[${graphTitle}] ` : '';
  return {
    code,
    severity,
    packId,
    path: manifestPath,
    source: location,
    message: `${prefix}${location}: ${finding.message}`,
  };
}

/**
 * Read-only static state-graph analysis and whole-pack composition (`analyseGraphs` + `composeGraphs`).
 * Defects invalidate the pack; uncertain readings and structural advisories surface as warnings.
 */
export function validatePackGraphs(packRoot: string, manifest: Partial<PackManifest>): PackValidation {
  const entries = collectDeclaredEntries(packRoot, manifest);
  if (entries.length === 0) return packValidation([]);

  const tsconfigCandidate = path.resolve(packRoot, 'tsconfig.json');
  const tsconfig = fs.existsSync(tsconfigCandidate) ? tsconfigCandidate : undefined;
  const entryFileSet = [...new Set(entries.map(entry => entry.file))];
  const manifestPathByFile = new Map<string, readonly string[]>();
  for (const entry of entries) {
    if (!manifestPathByFile.has(entry.file)) manifestPathByFile.set(entry.file, entry.manifestPath);
  }

  let byFile: ReadonlyMap<string, readonly StateGraph[]>;
  try {
    const files = discoverReachableStateFiles(packRoot, entryFileSet, tsconfig);
    byFile = analyseGraphs(files, { tsconfig });
  } catch (error) {
    return packValidation([{
      code: 'state-graph.failed',
      severity: 'error',
      packId: manifest.id,
      path: [],
      message: `State graph analysis failed: ${errorMessage(error)}`,
    }]);
  }

  const diagnostics: PackDiagnostic[] = [];
  for (const [file, graphs] of byFile) {
    const manifestPath = manifestPathByFile.get(file) ?? [];
    for (const graph of graphs) {
      for (const finding of graph.findings) {
        diagnostics.push(diagnosticFromFinding(packRoot, manifest.id, manifestPath, finding, graph.title));
      }
    }
  }

  const wiring = buildWiring(entries, byFile);
  const composed = composeGraphs(byFile, { wiring });
  for (const finding of composed.findings) {
    const manifestPath = manifestPathByFile.get(path.resolve(finding.file)) ?? [];
    diagnostics.push(diagnosticFromFinding(packRoot, manifest.id, manifestPath, finding));
  }

  return packValidation(diagnostics);
}

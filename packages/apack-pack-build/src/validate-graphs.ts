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
  readonly exportName: string;
  readonly manifestPath: readonly string[];
}

const TS_SOURCE_EXT = /\.(?:ts|mts|cts)$/;
const TS_DECL_EXT = /\.d\.(?:ts|mts|cts)$/;
const GENERATED_STATE_SPECIFIER = /^#generated\/state(?:\.[cm]?[jt]s)?$/;

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function canonicalPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function relativeLocation(realPackRoot: string, finding: GraphFinding): string {
  const rel = path.relative(realPackRoot, canonicalPath(finding.file));
  const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  const display = inside ? toPosix(rel) : toPosix(finding.file);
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
          file: canonicalPath(resolved),
          ref: feature.id,
          exportName: 'default',
          manifestPath: ['features', feature.id, 'system', 'entry'],
        });
      }
    }
    if (feature.surface?.state) {
      const parsed = _parseModuleReference(feature.surface.state, `Feature "${feature.id}": surface.state`, 'default');
      const resolved = findSourceModule(packRoot, parsed.source, SCRIPT_MODULE_EXTENSIONS, `Feature "${feature.id}": surface.state`);
      if (resolved && TS_SOURCE_EXT.test(resolved)) {
        entries.push({
          file: canonicalPath(resolved),
          ref: `surface:${feature.id}`,
          exportName: parsed.exportName,
          manifestPath: ['features', feature.id, 'surface', 'state'],
        });
      }
    }
  }
  return entries;
}

function loadCompilerOptions(tsconfigPath: string): ts.CompilerOptions {
  const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(`Invalid tsconfig.json: ${ts.flattenDiagnosticMessageText(read.error.messageText, '\n')}`);
  }
  const parseHost: ts.ParseConfigHost = { ...ts.sys, readDirectory: () => [] };
  const parsed = ts.parseJsonConfigFileContent(read.config, parseHost, path.dirname(tsconfigPath));
  return parsed.options;
}

interface DiscoveredFiles {
  readonly files: string[];
  readonly usesGeneratedState: boolean;
}

/**
 * Walks local TypeScript imports reachable from declared system/surface entry files within `realPackRoot`
 * (enforcing symlink containment and excluding `src/__generated__` and `node_modules`) so orthogonal child
 * state files are analysed and composed alongside their parent entries.
 */
function discoverReachableStateFiles(
  realPackRoot: string,
  entryFiles: readonly string[],
  tsconfigPath: string,
): DiscoveredFiles {
  const options = loadCompilerOptions(tsconfigPath);
  const host = ts.createCompilerHost(options);
  const rootPrefix = realPackRoot + path.sep;
  const generatedPrefix = path.join(realPackRoot, 'src', '__generated__') + path.sep;
  const generatedStateFile = path.join(realPackRoot, 'src', '__generated__', 'state.ts');
  const nodeModulesSegment = `${path.sep}node_modules${path.sep}`;
  const visited = new Set<string>();
  const queue = [...entryFiles];
  let usesGeneratedState = false;

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const text = ts.sys.readFile(file);
    if (!text) continue;
    const info = ts.preProcessFile(text, true, true);
    for (const imported of info.importedFiles) {
      if (GENERATED_STATE_SPECIFIER.test(imported.fileName)) {
        usesGeneratedState = true;
        continue;
      }
      const resolved = ts.resolveModuleName(imported.fileName, file, options, host).resolvedModule;
      if (!resolved) {
        if (imported.fileName.includes('__generated__/state')) usesGeneratedState = true;
        continue;
      }
      const target = canonicalPath(resolved.resolvedFileName);
      if (target === generatedStateFile) {
        usesGeneratedState = true;
        continue;
      }
      if (
        !target.startsWith(rootPrefix)
        || target.startsWith(generatedPrefix)
        || target.includes(nodeModulesSegment)
        || TS_DECL_EXT.test(target)
        || !TS_SOURCE_EXT.test(target)
      ) {
        continue;
      }
      if (!visited.has(target)) queue.push(target);
    }
  }

  return { files: [...visited], usesGeneratedState };
}

interface LineSpan {
  readonly start: number;
  readonly end: number;
}

function lineSpanOf(sf: ts.SourceFile, node: ts.Node): LineSpan {
  return {
    start: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
    end: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
  };
}

function findExportLineSpan(file: string, exportName: string): LineSpan | undefined {
  const text = ts.sys.readFile(file);
  if (!text) return undefined;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const localDecls = new Map<string, LineSpan>();
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) localDecls.set(decl.name.text, lineSpanOf(sf, decl));
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      localDecls.set(stmt.name.text, lineSpanOf(sf, stmt));
    }
  }

  for (const stmt of sf.statements) {
    if (exportName === 'default' && ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      if (ts.isIdentifier(stmt.expression) && localDecls.has(stmt.expression.text)) {
        return localDecls.get(stmt.expression.text);
      }
      return lineSpanOf(sf, stmt.expression);
    }
    if (
      exportName !== 'default'
      && ts.isVariableStatement(stmt)
      && stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === exportName) {
          return lineSpanOf(sf, decl);
        }
      }
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.name.text === exportName) {
          const local = (spec.propertyName ?? spec.name).text;
          return localDecls.get(local);
        }
      }
    }
  }
  return undefined;
}

function selectGraphForEntry(entry: GraphEntry, graphs: readonly StateGraph[]): StateGraph | undefined {
  if (graphs.length === 0) return undefined;
  if (graphs.length === 1) return graphs[0];

  const span = findExportLineSpan(entry.file, entry.exportName);
  if (span) {
    const inSpan = graphs.find(
      graph => graph.location !== undefined && graph.location.line >= span.start && graph.location.line <= span.end,
    );
    if (inSpan) return inSpan;
  }
  if (entry.exportName !== 'default') {
    const byTitle = graphs.find(graph => graph.title === entry.exportName);
    if (byTitle) return byTitle;
  }
  const started = new Set(graphs.flatMap(graph => graph.startedChildren ?? []));
  const roots = graphs.filter(graph => !started.has(graph.title));
  return (roots.length > 0 ? roots : graphs).at(-1);
}

/**
 * Assigns canonical titles matching `composeGraphs`'s `bindStates` numbering (`Title`, `Title (2)`, ...),
 * wires each declared feature entry ref to its resolved root graph, and maps each resolved root graph
 * back to its declaring manifest path.
 */
function buildWiring(
  entries: readonly GraphEntry[],
  byFile: ReadonlyMap<string, readonly StateGraph[]>,
): { wiring: Record<string, string>; manifestPathByGraph: Map<StateGraph, readonly string[]> } {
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
  const manifestPathByGraph = new Map<StateGraph, readonly string[]>();
  for (const entry of entries) {
    const graphs = byFile.get(entry.file);
    if (!graphs || graphs.length === 0) continue;
    const chosen = selectGraphForEntry(entry, graphs);
    if (chosen) {
      const title = canonicalTitle.get(chosen);
      if (title) wiring[entry.ref] = title;
      if (!manifestPathByGraph.has(chosen)) manifestPathByGraph.set(chosen, entry.manifestPath);
    }
  }
  return { wiring, manifestPathByGraph };
}

function diagnosticFromFinding(
  realPackRoot: string,
  packId: string | undefined,
  manifestPath: readonly string[],
  finding: GraphFinding,
  graphTitle?: string,
): PackDiagnostic {
  const location = relativeLocation(realPackRoot, finding);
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

/** Whether the manifest declares at least one feature system or surface state entry. */
export function hasDeclaredStateEntries(manifest: Partial<PackManifest>): boolean {
  return packFeatures(manifest).some(feature => Boolean(feature.system?.entry || feature.surface?.state));
}

/**
 * Read-only static state-graph analysis and whole-pack composition (`analyseGraphs` + `composeGraphs`).
 * Defects invalidate the pack; uncertain readings and structural advisories surface as warnings;
 * missing `tsconfig.json` or absent `src/__generated__/state.ts` (when imported) is reported as skipped.
 */
export function validatePackGraphs(packRoot: string, manifest: Partial<PackManifest>): PackValidation {
  try {
    const entries = collectDeclaredEntries(packRoot, manifest);
    if (entries.length === 0) return packValidation([]);

    const realPackRoot = canonicalPath(packRoot);
    const tsconfigPath = path.join(realPackRoot, 'tsconfig.json');
    if (!fs.existsSync(tsconfigPath)) {
      return packValidation([], [{
        check: 'state-graph',
        reason: 'Missing tsconfig.json; cannot resolve state-graph types for declared features.',
      }]);
    }

    const entryFileSet = [...new Set(entries.map(entry => entry.file))];
    const { files, usesGeneratedState } = discoverReachableStateFiles(realPackRoot, entryFileSet, tsconfigPath);
    if (usesGeneratedState && !fs.existsSync(path.join(realPackRoot, 'src', '__generated__', 'state.ts'))) {
      return packValidation([], [{
        check: 'state-graph',
        reason: 'Generated state bindings (src/__generated__/state.ts) are absent; run "apack pack generate-entries" first.',
      }]);
    }

    const skippedFindings: GraphFinding[] = [];
    const byFile = analyseGraphs(files, {
      tsconfig: tsconfigPath,
      onSkipped: (finding) => { skippedFindings.push(finding); },
    });

    const entriesByFile = new Map<string, GraphEntry[]>();
    for (const entry of entries) {
      const list = entriesByFile.get(entry.file);
      if (list) list.push(entry);
      else entriesByFile.set(entry.file, [entry]);
    }
    const uniqueFilePath = (file: string): readonly string[] => {
      const list = entriesByFile.get(canonicalPath(file));
      return list && list.length === 1 ? list[0].manifestPath : [];
    };

    const { wiring, manifestPathByGraph } = buildWiring(entries, byFile);
    const diagnostics: PackDiagnostic[] = [];

    for (const finding of skippedFindings) {
      diagnostics.push(diagnosticFromFinding(realPackRoot, manifest.id, uniqueFilePath(finding.file), finding));
    }

    for (const [file, graphs] of byFile) {
      for (const graph of graphs) {
        const manifestPath = manifestPathByGraph.get(graph) ?? uniqueFilePath(file);
        for (const finding of graph.findings) {
          diagnostics.push(diagnosticFromFinding(realPackRoot, manifest.id, manifestPath, finding, graph.title));
        }
      }
    }

    const composed = composeGraphs(byFile, { wiring });
    for (const finding of composed.findings) {
      diagnostics.push(diagnosticFromFinding(realPackRoot, manifest.id, uniqueFilePath(finding.file), finding));
    }

    return packValidation(diagnostics);
  } catch (error) {
    return packValidation([{
      code: 'state-graph.failed',
      severity: 'error',
      packId: manifest.id,
      path: [],
      message: `State graph analysis failed: ${errorMessage(error)}`,
    }]);
  }
}

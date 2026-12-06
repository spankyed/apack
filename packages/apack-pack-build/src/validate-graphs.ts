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
import { checkMachineHandlerDiscipline } from './validate-machine-handlers.ts';

interface GraphEntry {
  readonly file: string;
  readonly ref: string;
  readonly exportName: string;
  readonly manifestPath: readonly string[];
}

const TS_SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;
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

function isTsSourceFile(filePath: string): boolean {
  return TS_SOURCE_EXT.test(filePath) && !TS_DECL_EXT.test(filePath);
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
      if (resolved && isTsSourceFile(resolved)) {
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
      if (resolved && isTsSourceFile(resolved)) {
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
  readonly options: ts.CompilerOptions;
  readonly host: ts.CompilerHost;
}

function isLocalSourcePath(target: string, realPackRoot: string): boolean {
  const rootPrefix = realPackRoot + path.sep;
  if (!target.startsWith(rootPrefix)) return false;
  const rel = target.slice(rootPrefix.length);
  const generatedPrefix = path.join('src', '__generated__') + path.sep;
  return (
    !rel.startsWith(generatedPrefix)
    && !rel.split(path.sep).includes('node_modules')
    && isTsSourceFile(target)
  );
}

function resolveLocalModule(
  specifier: string,
  containingFile: string,
  realPackRoot: string,
  options: ts.CompilerOptions,
  host: ts.CompilerHost,
): string | undefined {
  const resolved = ts.resolveModuleName(specifier, containingFile, options, host).resolvedModule;
  if (!resolved) return undefined;
  const target = canonicalPath(resolved.resolvedFileName);
  return isLocalSourcePath(target, realPackRoot) ? target : undefined;
}

/**
 * Walks local TypeScript imports reachable from declared system/surface entry files within `realPackRoot`
 * (enforcing canonical path containment and excluding `src/__generated__` and `node_modules`) so orthogonal child
 * state files are analysed and composed alongside their parent entries.
 */
function discoverReachableStateFiles(
  realPackRoot: string,
  entryFiles: readonly string[],
  tsconfigPath: string,
): DiscoveredFiles {
  const options = loadCompilerOptions(tsconfigPath);
  const host = ts.createCompilerHost(options);
  const generatedStateFile = path.join(realPackRoot, 'src', '__generated__', 'state.ts');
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
      if (isLocalSourcePath(target, realPackRoot) && !visited.has(target)) queue.push(target);
    }
  }

  return { files: [...visited], usesGeneratedState, options, host };
}

interface SourceSpan {
  readonly startLine: number;
  readonly startCol: number;
  readonly endLine: number;
  readonly endCol: number;
}

interface ResolvedExportTarget {
  readonly file: string;
  readonly exportName: string;
  readonly span?: SourceSpan;
  readonly external?: boolean;
  readonly isFunction?: boolean;
  readonly callee?: ResolvedExportTarget;
}

function sourceSpanOf(sf: ts.SourceFile, node: ts.Node): SourceSpan {
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const end = sf.getLineAndCharacterOfPosition(node.getEnd());
  return {
    startLine: start.line + 1,
    startCol: start.character + 1,
    endLine: end.line + 1,
    endCol: end.character + 1,
  };
}

function isInSpan(line: number, column: number, span: SourceSpan): boolean {
  if (line < span.startLine || line > span.endLine) return false;
  if (line === span.startLine && column < span.startCol) return false;
  if (line === span.endLine && column > span.endCol) return false;
  return true;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isNonNullExpression(current)
    ) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function isFunctionExpr(expr: ts.Expression): boolean {
  return ts.isArrowFunction(expr) || ts.isFunctionExpression(expr);
}

/**
 * Resolves an exported state declaration `(file, exportName)` through local aliases, expression
 * wrappers (`satisfies`/`as`/parens), namespace member accesses, factory calls, imported bindings,
 * and `export ... from` re-exports within `realPackRoot` to the defining file and source span.
 */
function resolveExportTarget(
  file: string,
  exportName: string,
  realPackRoot: string,
  options: ts.CompilerOptions,
  host: ts.CompilerHost,
  seen = new Set<string>(),
): ResolvedExportTarget {
  const visitKey = `${file}\0${exportName}`;
  if (seen.has(visitKey)) return { file, exportName };
  seen.add(visitKey);

  const text = ts.sys.readFile(file);
  if (!text) return { file, exportName };
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

  const localDecls = new Map<string, { span: SourceSpan; init?: ts.Expression; isFunction?: boolean }>();
  const importedBindings = new Map<string, { specifier: string; importedName: string }>();
  const namespaceImports = new Map<string, string>();

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      if (stmt.importClause.isTypeOnly) continue;
      const specifier = stmt.moduleSpecifier.text;
      if (stmt.importClause.name) {
        importedBindings.set(stmt.importClause.name.text, { specifier, importedName: 'default' });
      }
      if (stmt.importClause.namedBindings) {
        if (ts.isNamedImports(stmt.importClause.namedBindings)) {
          for (const spec of stmt.importClause.namedBindings.elements) {
            if (spec.isTypeOnly) continue;
            importedBindings.set(spec.name.text, {
              specifier,
              importedName: (spec.propertyName ?? spec.name).text,
            });
          }
        } else if (ts.isNamespaceImport(stmt.importClause.namedBindings)) {
          namespaceImports.set(stmt.importClause.namedBindings.name.text, specifier);
        }
      }
    } else if (ts.isVariableStatement(stmt) && !stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          const isFunction = Boolean(decl.initializer && isFunctionExpr(unwrapExpr(decl.initializer)));
          localDecls.set(decl.name.text, { span: sourceSpanOf(sf, decl), init: decl.initializer, isFunction });
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.body && stmt.name) {
      localDecls.set(stmt.name.text, { span: sourceSpanOf(sf, stmt), isFunction: true });
    }
  }

  const resolveLocalName = (name: string, localSeen = new Set<string>()): ResolvedExportTarget => {
    if (localSeen.has(name)) return { file, exportName };
    localSeen.add(name);
    const local = localDecls.get(name);
    if (local) {
      if (local.isFunction) return { file, exportName: name, span: local.span, isFunction: true };
      if (local.init) {
        const next = resolveExpr(local.init, localSeen);
        if (next.span || next.external || next.file !== file) return next;
      }
      return { file, exportName: name, span: local.span };
    }
    const imp = importedBindings.get(name);
    if (imp) {
      const targetFile = resolveLocalModule(imp.specifier, file, realPackRoot, options, host);
      if (targetFile) {
        return resolveExportTarget(targetFile, imp.importedName, realPackRoot, options, host, seen);
      }
      return { file, exportName, external: true };
    }
    return { file, exportName };
  };

  const resolveExpr = (expr: ts.Expression, localSeen = new Set<string>()): ResolvedExportTarget => {
    const inner = unwrapExpr(expr);
    if (ts.isIdentifier(inner)) {
      const resolved = resolveLocalName(inner.text, localSeen);
      if (resolved.span || resolved.external || resolved.file !== file) return resolved;
    }
    if (ts.isPropertyAccessExpression(inner)) {
      let rootBase = unwrapExpr(inner.expression);
      let direct = true;
      while (ts.isPropertyAccessExpression(rootBase)) {
        direct = false;
        rootBase = unwrapExpr(rootBase.expression);
      }
      if (ts.isIdentifier(rootBase)) {
        const nsSpecifier = namespaceImports.get(rootBase.text);
        if (nsSpecifier) {
          const targetFile = resolveLocalModule(nsSpecifier, file, realPackRoot, options, host);
          if (!targetFile) return { file, exportName, external: true };
          if (direct) return resolveExportTarget(targetFile, inner.name.text, realPackRoot, options, host, seen);
        } else {
          const baseResolved = resolveLocalName(rootBase.text, localSeen);
          if (baseResolved.external) return { file, exportName, external: true };
        }
      }
    }
    if (ts.isCallExpression(inner)) {
      const callee = resolveExpr(inner.expression, localSeen);
      return {
        file,
        exportName,
        span: sourceSpanOf(sf, inner),
        callee: callee.isFunction && callee.span && !callee.external ? callee : undefined,
      };
    }
    if (isFunctionExpr(inner)) {
      return { file, exportName, span: sourceSpanOf(sf, inner), isFunction: true };
    }
    return { file, exportName, span: sourceSpanOf(sf, inner) };
  };

  const starReexports: string[] = [];
  for (const stmt of sf.statements) {
    if (exportName === 'default' && ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      return resolveExpr(stmt.expression);
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.body && stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      const isDefault = stmt.modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
      if ((exportName === 'default' && isDefault) || (exportName !== 'default' && !isDefault && stmt.name?.text === exportName)) {
        return { file, exportName, span: sourceSpanOf(sf, stmt), isFunction: true };
      }
    }
    if (
      exportName !== 'default'
      && ts.isVariableStatement(stmt)
      && stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
      && !stmt.modifiers.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === exportName) {
          return decl.initializer ? resolveExpr(decl.initializer) : { file, exportName, span: sourceSpanOf(sf, decl) };
        }
      }
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.isTypeOnly || spec.name.text !== exportName) continue;
          const sourceName = (spec.propertyName ?? spec.name).text;
          if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
            const targetFile = resolveLocalModule(stmt.moduleSpecifier.text, file, realPackRoot, options, host);
            if (targetFile) {
              return resolveExportTarget(targetFile, sourceName, realPackRoot, options, host, seen);
            }
            return { file, exportName, external: true };
          }
          return resolveLocalName(sourceName);
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        starReexports.push(stmt.moduleSpecifier.text);
      }
    }
  }

  if (exportName !== 'default') {
    let sawExternalStar = false;
    for (const specifier of starReexports) {
      const targetFile = resolveLocalModule(specifier, file, realPackRoot, options, host);
      if (!targetFile) {
        sawExternalStar = true;
        continue;
      }
      const found = resolveExportTarget(targetFile, exportName, realPackRoot, options, host, seen);
      if (found.span) return found;
      if (found.external) sawExternalStar = true;
    }
    if (sawExternalStar) return { file, exportName, external: true };
  }

  return { file, exportName };
}

function pickRootGraph(candidates: readonly StateGraph[], preferFirst: boolean): StateGraph | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const started = new Set(candidates.flatMap(graph => graph.startedChildren ?? []));
  const roots = candidates.filter(graph => !started.has(graph.title));
  const pool = roots.length > 0 ? roots : candidates;
  return preferFirst ? pool[0] : pool.at(-1);
}

/**
 * Assigns canonical titles matching `composeGraphs`'s `bindStates` numbering (`Title`, `Title (2)`, ...),
 * wires each declared feature entry ref to its resolved root graph (exact span matches first, falling
 * back across unclaimed graphs only when the export's AST span could not be located), and maps
 * graphs/findings back to their declaring manifest path.
 */
function buildWiring(
  entries: readonly GraphEntry[],
  byFile: ReadonlyMap<string, readonly StateGraph[]>,
  realPackRoot: string,
  options: ts.CompilerOptions,
  host: ts.CompilerHost,
): {
  wiring: Record<string, string>;
  manifestPathByGraph: Map<StateGraph, readonly string[]>;
  uniqueFilePath: (file: string) => readonly string[];
  pathForFinding: (finding: GraphFinding) => readonly string[];
} {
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

  const entriesByFile = new Map<string, Set<GraphEntry>>();
  const targetsByFile = new Map<string, Set<GraphEntry>>();
  const addToMapSet = (map: Map<string, Set<GraphEntry>>, file: string, entry: GraphEntry): void => {
    let set = map.get(file);
    if (!set) {
      set = new Set();
      map.set(file, set);
    }
    set.add(entry);
  };

  const resolved = entries.map((entry) => {
    const target = resolveExportTarget(entry.file, entry.exportName, realPackRoot, options, host);
    addToMapSet(entriesByFile, entry.file, entry);
    if (!target.external) {
      addToMapSet(entriesByFile, target.file, entry);
      addToMapSet(targetsByFile, target.file, entry);
      if (target.callee) addToMapSet(entriesByFile, target.callee.file, entry);
    }
    return { entry, target };
  });

  const wiring: Record<string, string> = {};
  const manifestPathByGraph = new Map<StateGraph, readonly string[]>();
  const claimed = new Set<StateGraph>();
  const matched = new Set<GraphEntry>();

  const bind = (entry: GraphEntry, chosen: StateGraph): void => {
    claimed.add(chosen);
    matched.add(entry);
    const title = canonicalTitle.get(chosen);
    if (title) wiring[entry.ref] = title;
    if (!manifestPathByGraph.has(chosen)) manifestPathByGraph.set(chosen, entry.manifestPath);
  };

  const matchInSpan = (targetFile: string, span: SourceSpan): StateGraph | undefined => {
    const graphs = byFile.get(targetFile);
    if (!graphs || graphs.length === 0) return undefined;
    const inSpan = graphs.filter(
      graph => !claimed.has(graph) && graph.location !== undefined && isInSpan(graph.location.line, graph.location.column, span),
    );
    return pickRootGraph(inSpan, true);
  };

  for (const { entry, target } of resolved) {
    if (target.external || !target.span) continue;
    const chosen = matchInSpan(target.file, target.span)
      ?? (target.callee?.span ? matchInSpan(target.callee.file, target.callee.span) : undefined);
    if (chosen) bind(entry, chosen);
  }

  for (const { entry, target } of resolved) {
    if (target.external || target.span || matched.has(entry)) continue;
    const graphs = byFile.get(target.file);
    if (!graphs || graphs.length === 0) continue;
    const unclaimed = graphs.filter(graph => !claimed.has(graph));
    if (unclaimed.length === 0) continue;

    let chosen: StateGraph | undefined;
    if (target.exportName !== 'default') {
      chosen = unclaimed.find(graph => graph.title === target.exportName);
    }
    if (!chosen && (targetsByFile.get(target.file)?.size ?? 0) === 1) {
      chosen = pickRootGraph(unclaimed, false);
    }
    if (chosen) bind(entry, chosen);
  }

  const uniqueFilePath = (file: string): readonly string[] => {
    const owners = entriesByFile.get(canonicalPath(file));
    if (!owners || owners.size !== 1) return [];
    const [only] = owners;
    return only.manifestPath;
  };

  const targetContains = (target: ResolvedExportTarget, file: string, line: number, column: number): boolean => (
    (target.file === file && target.span !== undefined && isInSpan(line, column, target.span))
    || (target.callee !== undefined && targetContains(target.callee, file, line, column))
  );

  const pathForFinding = (finding: GraphFinding): readonly string[] => {
    const file = canonicalPath(finding.file);
    const spanMatches = resolved.filter(
      ({ target }) => !target.external && targetContains(target, file, finding.line, finding.column),
    );
    if (spanMatches.length === 1) return spanMatches[0].entry.manifestPath;
    return uniqueFilePath(file);
  };

  return { wiring, manifestPathByGraph, uniqueFilePath, pathForFinding };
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
    const { files, usesGeneratedState, options, host } = discoverReachableStateFiles(realPackRoot, entryFileSet, tsconfigPath);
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

    const { wiring, manifestPathByGraph, uniqueFilePath, pathForFinding } = buildWiring(
      entries,
      byFile,
      realPackRoot,
      options,
      host,
    );
    const diagnostics: PackDiagnostic[] = [];

    for (const finding of skippedFindings) {
      diagnostics.push(diagnosticFromFinding(realPackRoot, manifest.id, pathForFinding(finding), finding));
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
      diagnostics.push(diagnosticFromFinding(realPackRoot, manifest.id, pathForFinding(finding), finding));
    }

    diagnostics.push(...checkMachineHandlerDiscipline({
      realPackRoot,
      packId: manifest.id,
      files,
      options,
      host,
      byFile,
      manifestPathByGraph,
      pathForFinding: (finding) => pathForFinding({ ...finding, kind: 'defect', message: '' }),
    }));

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

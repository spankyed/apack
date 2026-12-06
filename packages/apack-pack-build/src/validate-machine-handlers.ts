import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import type { StateGraph } from '@apackdev/state/graph';
import type { PackDiagnostic } from '@apackdev/pack-format';

const DIALOG_GLOBALS: ReadonlySet<string> = new Set(['confirm', 'alert', 'prompt']);
const WINDOW_GLOBALS: ReadonlySet<string> = new Set(['window', 'globalThis', 'self']);
const EVENTS_MODULE_PATH = /(?:^|[\\/])(?:__generated__[\\/])?events(?:\.[cm]?[jt]s)?$/;
const STATE_PKG_MARKER = /@apackdev[\\/]state[\\/]/;

function canonicalPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function isInsideLocalPack(filePath: string, realPackRoot: string): boolean {
  const canonical = canonicalPath(filePath);
  const prefix = realPackRoot + path.sep;
  if (!canonical.startsWith(prefix)) return false;
  const rel = canonical.slice(prefix.length);
  const parts = rel.split(path.sep);
  return !parts.includes('node_modules') && !parts.includes('__generated__');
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

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  return undefined;
}

function isWindowGlobalChain(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) return WINDOW_GLOBALS.has(inner.text);
  if (ts.isPropertyAccessExpression(inner) && WINDOW_GLOBALS.has(inner.name.text)) {
    return isWindowGlobalChain(inner.expression);
  }
  if (
    ts.isElementAccessExpression(inner)
    && ts.isStringLiteralLike(inner.argumentExpression)
    && WINDOW_GLOBALS.has(inner.argumentExpression.text)
  ) {
    return isWindowGlobalChain(inner.expression);
  }
  return false;
}

function isDateGlobal(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) return inner.text === 'Date';
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === 'Date') {
    return isWindowGlobalChain(inner.expression);
  }
  if (
    ts.isElementAccessExpression(inner)
    && ts.isStringLiteralLike(inner.argumentExpression)
    && inner.argumentExpression.text === 'Date'
  ) {
    return isWindowGlobalChain(inner.expression);
  }
  return false;
}

function isStateType(type: ts.Type): boolean {
  const symbol = type.getSymbol();
  if (!symbol || symbol.name !== 'State') return false;
  return Boolean(symbol.declarations?.some(d => STATE_PKG_MARKER.test(d.getSourceFile().fileName)));
}

function isStateDefinitionCall(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  if (call.arguments.length !== 1) return false;
  const returnType = checker.getTypeAtLocation(call);
  if (!isStateType(returnType)) return false;
  const sig = checker.getResolvedSignature(call);
  const sigDecl = sig?.getDeclaration();
  if (!sigDecl) return false;
  return STATE_PKG_MARKER.test(sigDecl.getSourceFile().fileName);
}

function resolveAliasedSymbol(symbol: ts.Symbol | undefined, checker: ts.TypeChecker): ts.Symbol | undefined {
  if (!symbol) return undefined;
  if (symbol.flags & ts.SymbolFlags.Alias) {
    try {
      return checker.getAliasedSymbol(symbol);
    } catch {
      return symbol;
    }
  }
  return symbol;
}

/** Resolves a local expression (identifier, property access, or factory call) to its defining AST node(s) inside `realPackRoot`. */
function resolveToLocalDeclarations(
  expr: ts.Expression,
  checker: ts.TypeChecker,
  realPackRoot: string,
  seen = new Set<ts.Node>(),
): ts.Node[] {
  const inner = unwrapExpr(expr);
  if (seen.has(inner)) return [];
  seen.add(inner);

  if (
    ts.isObjectLiteralExpression(inner)
    || ts.isArrowFunction(inner)
    || ts.isFunctionExpression(inner)
  ) {
    return [inner];
  }

  if (ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner)) {
    const sym = resolveAliasedSymbol(checker.getSymbolAtLocation(inner), checker);
    const decls = sym?.declarations ?? [];
    const results: ts.Node[] = [];
    for (const decl of decls) {
      if (!isInsideLocalPack(decl.getSourceFile().fileName, realPackRoot)) continue;
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        results.push(...resolveToLocalDeclarations(decl.initializer, checker, realPackRoot, seen));
      } else if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) {
        results.push(decl);
      } else if (ts.isPropertyAssignment(decl)) {
        results.push(...resolveToLocalDeclarations(decl.initializer, checker, realPackRoot, seen));
      } else if (ts.isShorthandPropertyAssignment(decl)) {
        results.push(...resolveToLocalDeclarations(decl.name, checker, realPackRoot, seen));
      } else if (ts.isExportAssignment(decl)) {
        results.push(...resolveToLocalDeclarations(decl.expression, checker, realPackRoot, seen));
      }
    }
    return results;
  }

  // Factory call wired directly into a handler slot (e.g. `on: buildHandlers(deps)` or `ON_SAVE: makeHandler(...)`):
  // inspect the factory's returned expression(s) inside `realPackRoot`.
  if (ts.isCallExpression(inner)) {
    const sig = checker.getResolvedSignature(inner);
    const decl = sig?.getDeclaration();
    if (!decl || !isInsideLocalPack(decl.getSourceFile().fileName, realPackRoot)) return [];
    if (
      (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl) || ts.isArrowFunction(decl) || ts.isMethodDeclaration(decl))
      && decl.body
    ) {
      if (!ts.isBlock(decl.body)) {
        return resolveToLocalDeclarations(decl.body, checker, realPackRoot, seen);
      }
      const returned: ts.Node[] = [];
      const collectReturns = (node: ts.Node): void => {
        if (node !== decl.body && ts.isFunctionLike(node)) return;
        if (ts.isReturnStatement(node) && node.expression) {
          returned.push(...resolveToLocalDeclarations(node.expression, checker, realPackRoot, seen));
          return;
        }
        ts.forEachChild(node, collectReturns);
      };
      collectReturns(decl.body);
      return returned;
    }
  }

  return [];
}

/** Collects all handler AST roots (functions and handler tables) wired directly into a `state(...)` config object. */
function collectMachineHandlers(
  configExpr: ts.Expression,
  checker: ts.TypeChecker,
  realPackRoot: string,
  out: Set<ts.Node>,
  visitedConfigs = new Set<ts.Node>(),
): void {
  const collectTableEntries = (tableExpr: ts.Expression, seenTables = new Set<ts.Node>()): void => {
    for (const node of resolveToLocalDeclarations(tableExpr, checker, realPackRoot)) {
      if (seenTables.has(node)) continue;
      seenTables.add(node);
      if (ts.isObjectLiteralExpression(node)) {
        out.add(node);
        for (const prop of node.properties) {
          if (ts.isSpreadAssignment(prop)) {
            collectTableEntries(prop.expression, seenTables);
          } else if (ts.isPropertyAssignment(prop)) {
            for (const target of resolveToLocalDeclarations(prop.initializer, checker, realPackRoot)) {
              out.add(target);
            }
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            for (const target of resolveToLocalDeclarations(prop.name, checker, realPackRoot)) {
              out.add(target);
            }
          } else if (ts.isMethodDeclaration(prop)) {
            out.add(prop);
          }
        }
      } else {
        out.add(node);
      }
    }
  };

  const collectBuilderTable = (builderExpr: ts.Expression): void => {
    for (const fn of resolveToLocalDeclarations(builderExpr, checker, realPackRoot)) {
      if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) {
        out.add(fn);
        if (!fn.body) continue;
        if (!ts.isBlock(fn.body)) {
          collectTableEntries(fn.body);
          continue;
        }
        const walkReturns = (node: ts.Node): void => {
          if (node !== fn.body && ts.isFunctionLike(node)) return;
          if (ts.isReturnStatement(node) && node.expression) {
            collectTableEntries(node.expression);
            return;
          }
          ts.forEachChild(node, walkReturns);
        };
        walkReturns(fn.body);
      }
    }
  };

  const walkConfigObject = (expr: ts.Expression): void => {
    for (const node of resolveToLocalDeclarations(expr, checker, realPackRoot)) {
      if (visitedConfigs.has(node) || !ts.isObjectLiteralExpression(node)) continue;
      visitedConfigs.add(node);
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) {
          walkConfigObject(prop.expression);
          continue;
        }
        if (ts.isMethodDeclaration(prop)) {
          const name = propertyNameText(prop.name);
          if (name === 'setup' || name === 'run') out.add(prop);
          continue;
        }
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
        const name = propertyNameText(prop.name);
        if (!name) continue;
        const valueExpr = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
        if (name === 'on' || name === 'internal' || name === 'answers') {
          collectTableEntries(valueExpr);
        } else if (name === 'setup' || name === 'run') {
          for (const target of resolveToLocalDeclarations(valueExpr, checker, realPackRoot)) {
            out.add(target);
          }
        } else if (name === 'calls' || name === 'follows' || name === 'loads' || name === 'arms') {
          collectBuilderTable(valueExpr);
        } else if (name === 'states') {
          for (const statesObj of resolveToLocalDeclarations(valueExpr, checker, realPackRoot)) {
            if (!ts.isObjectLiteralExpression(statesObj)) continue;
            for (const stateProp of statesObj.properties) {
              if (ts.isSpreadAssignment(stateProp)) {
                walkConfigObject(stateProp.expression);
              } else if (ts.isPropertyAssignment(stateProp)) {
                walkConfigObject(stateProp.initializer);
              } else if (ts.isShorthandPropertyAssignment(stateProp)) {
                walkConfigObject(stateProp.name);
              }
            }
          }
        }
      }
    }
  };

  walkConfigObject(configExpr);
}

interface HandlerViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

/** True when an identifier's symbol originates from an import of an `events` facade (`#generated/events` / `./events.ts`). */
function isImportedAmbientEventSend(
  ident: ts.Identifier,
  checker: ts.TypeChecker,
): 'tell' | 'broadcast' | undefined {
  const rawSym = checker.getSymbolAtLocation(ident);
  if (!rawSym) return undefined;
  // Local parameters/variables (such as `({ tell, broadcast })` from handler scope) are NOT alias/import symbols.
  const decls = rawSym.declarations ?? [];
  for (const decl of decls) {
    if (ts.isImportSpecifier(decl)) {
      const importedName = (decl.propertyName ?? decl.name).text;
      if (importedName !== 'tell' && importedName !== 'broadcast') continue;
      const importDecl = decl.parent.parent.parent;
      if (ts.isImportDeclaration(importDecl) && ts.isStringLiteral(importDecl.moduleSpecifier)) {
        const mod = importDecl.moduleSpecifier.text;
        if (/^(?:#generated\/events(?:\.[cm]?[jt]s)?|.*\/events(?:\.[cm]?[jt]s)?)$/.test(mod)) {
          return importedName;
        }
      }
    }
  }
  // Also handle namespace member access or re-exported aliases resolved via TypeChecker.
  const aliased = resolveAliasedSymbol(rawSym, checker);
  if (aliased && aliased !== rawSym) {
    const targetName = aliased.name;
    if (
      (targetName === 'tell' || targetName === 'broadcast')
      && aliased.declarations?.some(d => EVENTS_MODULE_PATH.test(d.getSourceFile().fileName))
    ) {
      return targetName;
    }
  }
  return undefined;
}

function scanHandlerNode(
  root: ts.Node,
  checker: ts.TypeChecker,
  realPackRoot: string,
  violations: HandlerViolation[],
): void {
  const sf = root.getSourceFile();
  const file = canonicalPath(sf.fileName);

  const report = (node: ts.Node, message: string): void => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({
      file,
      line: pos.line + 1,
      column: pos.character + 1,
      message,
    });
  };

  const walk = (node: ts.Node): void => {
    // 1. UPDATE_STATE handler property
    if (
      (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node) || ts.isShorthandPropertyAssignment(node))
      && propertyNameText(node.name) === 'UPDATE_STATE'
    ) {
      report(
        node,
        'Do not handle UPDATE_STATE partial-context backdoor in a state machine: model explicit domain events instead.',
      );
    }

    // 2. Call expressions: transact(), ambient tell/broadcast, Date.now()/Date(), blocking browser dialogs
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);

      // 2a. transact(...)
      if (ts.isIdentifier(callee) && callee.text === 'transact') {
        report(
          node,
          'Do not call transact() inside a state machine handler: synchronous steps already run inside host.transact (use savepoint() for nested rollback inside a step, or raise an internal commit event for post-await writes).',
        );
      } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'transact') {
        report(
          node,
          `Do not call ${callee.getText(sf)}() inside a state machine handler: synchronous steps already run inside host.transact (use savepoint() for nested rollback inside a step, or raise an internal commit event for post-await writes).`,
        );
      } else if (
        ts.isElementAccessExpression(callee)
        && ts.isStringLiteralLike(callee.argumentExpression)
        && callee.argumentExpression.text === 'transact'
      ) {
        report(
          node,
          `Do not call ${callee.getText(sf)}() inside a state machine handler: synchronous steps already run inside host.transact (use savepoint() for nested rollback inside a step, or raise an internal commit event for post-await writes).`,
        );
      }

      // 2b. Ambient module-level tell() / broadcast()
      if (ts.isIdentifier(callee)) {
        const ambient = isImportedAmbientEventSend(callee, checker);
        if (ambient) {
          report(
            node,
            `Do not call module-level ${ambient}() inside a state machine handler: use scope.${ambient} so sends stay step-scoped and testable.`,
          );
        }
      } else if (
        ts.isPropertyAccessExpression(callee)
        && (callee.name.text === 'tell' || callee.name.text === 'broadcast')
      ) {
        const sym = resolveAliasedSymbol(checker.getSymbolAtLocation(callee.name), checker);
        if (sym?.declarations?.some(d => EVENTS_MODULE_PATH.test(d.getSourceFile().fileName))) {
          report(
            node,
            `Do not call module-level ${callee.name.text}() inside a state machine handler: use scope.${callee.name.text} so sends stay step-scoped and testable.`,
          );
        }
      }

      // 2c. Wall clock: Date.now(), Date['now'](), Date()
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'now' && isDateGlobal(callee.expression)) {
        report(
          node,
          'Do not read wall-clock time (Date.now()) inside a state machine handler: read scope.now so steps remain deterministic.',
        );
      } else if (
        ts.isElementAccessExpression(callee)
        && ts.isStringLiteralLike(callee.argumentExpression)
        && callee.argumentExpression.text === 'now'
        && isDateGlobal(callee.expression)
      ) {
        report(
          node,
          "Do not read wall-clock time (Date['now']()) inside a state machine handler: read scope.now so steps remain deterministic.",
        );
      } else if (isDateGlobal(callee) && node.arguments.length === 0) {
        report(
          node,
          'Do not read wall-clock time (Date()) inside a state machine handler: read scope.now so steps remain deterministic.',
        );
      }

      // 2d. Blocking browser dialogs: confirm/alert/prompt (flag global DOM calls, ignore local shadowed bindings)
      if (ts.isIdentifier(callee) && DIALOG_GLOBALS.has(callee.text)) {
        const sym = checker.getSymbolAtLocation(callee);
        const isLocalBinding = Boolean(
          sym?.declarations?.some(d => isInsideLocalPack(d.getSourceFile().fileName, realPackRoot)),
        );
        if (!isLocalBinding) {
          report(
            node,
            `Do not call blocking browser dialog ${callee.text}() inside a state machine handler: model confirmation state explicitly.`,
          );
        }
      } else if (
        ts.isPropertyAccessExpression(callee)
        && DIALOG_GLOBALS.has(callee.name.text)
        && isWindowGlobalChain(callee.expression)
      ) {
        report(
          node,
          `Do not call blocking browser dialog ${callee.getText(sf)}() inside a state machine handler: model confirmation state explicitly.`,
        );
      } else if (
        ts.isElementAccessExpression(callee)
        && ts.isStringLiteralLike(callee.argumentExpression)
        && DIALOG_GLOBALS.has(callee.argumentExpression.text)
        && isWindowGlobalChain(callee.expression)
      ) {
        report(
          node,
          `Do not call blocking browser dialog ${callee.getText(sf)}() inside a state machine handler: model confirmation state explicitly.`,
        );
      }
    }

    // 3. Zero-argument `new Date()`
    if (ts.isNewExpression(node) && isDateGlobal(node.expression) && (!node.arguments || node.arguments.length === 0)) {
      report(
        node,
        'Do not read wall-clock time (new Date()) inside a state machine handler: read scope.now so steps remain deterministic.',
      );
    }

    ts.forEachChild(node, walk);
  };

  walk(root);
}

export interface MachineHandlerCheckInput {
  readonly realPackRoot: string;
  readonly packId: string | undefined;
  readonly files: readonly string[];
  readonly options: ts.CompilerOptions;
  readonly host: ts.CompilerHost;
  readonly byFile: ReadonlyMap<string, readonly StateGraph[]>;
  readonly manifestPathByGraph: ReadonlyMap<StateGraph, readonly string[]>;
  readonly pathForFinding: (finding: { readonly file: string; readonly line: number; readonly column: number }) => readonly string[];
}

/**
 * Semantic TypeScript-checker verification of `@apackdev/state` machines discovered from `apack.json`.
 * Complements fast per-file `pack-rules.ts` checks by resolving handler tables and handler functions
 * across module boundaries (even when extracted into helper files that do not import `state`) and
 * inspecting every graph's resolved event list for `UPDATE_STATE`.
 */
export function checkMachineHandlerDiscipline(input: MachineHandlerCheckInput): PackDiagnostic[] {
  const { realPackRoot, packId, files, options, host, byFile, manifestPathByGraph, pathForFinding } = input;
  const diagnostics: PackDiagnostic[] = [];
  const seenDiag = new Set<string>();

  const pushDiagnostic = (
    file: string,
    line: number,
    column: number,
    manifestPath: readonly string[],
    message: string,
    graphTitle?: string,
  ): void => {
    const rel = path.relative(realPackRoot, canonicalPath(file));
    const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    const location = `${inside ? toPosix(rel) : toPosix(file)}:${line}:${column}`;
    const key = `${location}\0${message}`;
    if (seenDiag.has(key)) return;
    seenDiag.add(key);
    const prefix = graphTitle ? `[${graphTitle}] ` : '';
    diagnostics.push({
      code: 'state-graph.defect',
      severity: 'error',
      packId,
      path: manifestPath,
      source: location,
      message: `${prefix}${location}: ${message}`,
    });
  };

  // 1. Check resolved StateGraph.events for UPDATE_STATE (catches spread/generated event unions too).
  for (const [file, graphs] of byFile) {
    for (const graph of graphs) {
      if ((graph.events ?? []).some(ev => ev.name === 'UPDATE_STATE')) {
        const manifestPath = manifestPathByGraph.get(graph) ?? pathForFinding({ file, line: 1, column: 1 });
        pushDiagnostic(
          file,
          1,
          1,
          manifestPath,
          'Machine declares an UPDATE_STATE partial-context backdoor event: model explicit domain events instead.',
          graph.title,
        );
      }
    }
  }

  // 2. TypeChecker-resolved handler inspection across all state(...) definitions in discovered files.
  const program = ts.createProgram([...files], options, host);
  const checker = program.getTypeChecker();
  const handlerRoots = new Set<ts.Node>();

  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const findMachines = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isStateDefinitionCall(node, checker)) {
        collectMachineHandlers(node.arguments[0]!, checker, realPackRoot, handlerRoots);
      }
      ts.forEachChild(node, findMachines);
    };
    findMachines(sf);
  }

  const violations: HandlerViolation[] = [];
  for (const root of handlerRoots) {
    scanHandlerNode(root, checker, realPackRoot, violations);
  }

  for (const v of violations) {
    pushDiagnostic(v.file, v.line, v.column, pathForFinding(v), v.message);
  }

  return diagnostics;
}

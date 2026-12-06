import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import type { StateGraph } from '@apackdev/state/graph';
import type { PackDiagnostic } from '@apackdev/pack-format';

const DIALOG_GLOBALS: ReadonlySet<string> = new Set(['confirm', 'alert', 'prompt']);
const WINDOW_GLOBALS: ReadonlySet<string> = new Set(['window', 'globalThis', 'self']);
const EVENTS_SPECIFIER = /^(?:#generated\/events(?:\.[cm]?[jt]s)?|.*\/events(?:\.[cm]?[jt]s)?)$/;
const EVENTS_FILE_PATH = /(?:^|[\\/])(?:__generated__[\\/])?events(?:\.d)?(?:\.[cm]?[jt]s)?$/;
const EARS_SPECIFIER = /^(?:@apackdev\/sdk\/ears|@elmdb\/ears(?:\.[cm]?[jt]s)?|#generated\/ears(?:\.[cm]?[jt]s)?|.*\/ears(?:\.[cm]?[jt]s)?)$/;
const EARS_FILE_PATH = /(?:(?:@elmdb|elmdb[\\/]packages)[\\/]ears[\\/]|(?:@apackdev[\\/]sdk|apack-sdk)[\\/](?:src|dist)[\\/]ears[\\/]|(?:^|[\\/])(?:__generated__[\\/])?ears(?:\.d)?(?:\.[cm]?[jt]s)?$)/;
const EARS_RECEIVER_TYPES: ReadonlySet<string> = new Set(['Ears', 'EarsEngine', 'TypedEars']);
/** Synchronous step-callback keys on `@apackdev/state` builder options (`calls`/`follows`/`loads`/`arms`/`starts`); explicitly excludes async `work`. */
const BUILDER_STEP_CALLBACK_KEYS: ReadonlySet<string> = new Set([
  'args', 'done', 'progress', 'updated', 'failed', 'expired', 'given',
]);

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function createCanonicalizer(): (filePath: string) => string {
  const cache = new Map<string, string>();
  return (filePath: string): string => {
    const hit = cache.get(filePath);
    if (hit !== undefined) return hit;
    let resolved: string;
    try {
      resolved = fs.realpathSync(filePath);
    } catch {
      resolved = path.resolve(filePath);
    }
    cache.set(filePath, resolved);
    return resolved;
  };
}

function isInsideLocalPack(
  filePath: string,
  realPackRoot: string,
  canonicalOf: (filePath: string) => string,
): boolean {
  const canonical = canonicalOf(filePath);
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

/**
 * Structurally identifies `@apackdev/state`'s `State<S, E, A, G>` return type without relying on a
 * `node_modules/@apackdev/state/` path regex (so linked checkouts and compiled `.d.ts` facades work).
 */
function stateTypeDeclFile(type: ts.Type): string | undefined {
  const symbol = type.getSymbol();
  if (!symbol || symbol.name !== 'State') return undefined;
  if (!type.getProperty('def') || !type.getProperty('_')) return undefined;
  return symbol.declarations?.[0]?.getSourceFile().fileName;
}

function isStateDefinitionCall(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  if (call.arguments.length !== 1 || ts.isSpreadElement(call.arguments[0]!)) return false;
  const stateFile = stateTypeDeclFile(checker.getTypeAtLocation(call));
  if (!stateFile) return false;
  const sig = checker.getResolvedSignature(call);
  const sigDecl = sig?.getDeclaration();
  if (!sigDecl) return false;
  const sigFile = sigDecl.getSourceFile();
  // Accept calls whose signature is declared in @apackdev/state's types file OR in a compiled .d.ts
  // facade (where tsc inlined the FunctionTypeNode), while rejecting user .ts factory wrappers.
  return sigFile.fileName === stateFile || sigFile.isDeclarationFile;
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

function symbolAtExpr(expr: ts.Expression, checker: ts.TypeChecker): ts.Symbol | undefined {
  if (
    ts.isIdentifier(expr)
    && expr.parent
    && ts.isShorthandPropertyAssignment(expr.parent)
    && expr.parent.name === expr
  ) {
    return checker.getShorthandAssignmentValueSymbol(expr.parent);
  }
  return checker.getSymbolAtLocation(expr);
}

/** Resolves a local expression (identifier, shorthand property, property access, or factory call) to its defining AST node(s) inside `realPackRoot`. */
function resolveToLocalDeclarations(
  expr: ts.Expression,
  checker: ts.TypeChecker,
  realPackRoot: string,
  canonicalOf: (filePath: string) => string,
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
    const sym = resolveAliasedSymbol(symbolAtExpr(inner, checker), checker);
    const decls = sym?.declarations ?? [];
    const results: ts.Node[] = [];
    for (const decl of decls) {
      if (!isInsideLocalPack(decl.getSourceFile().fileName, realPackRoot, canonicalOf)) continue;
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        results.push(...resolveToLocalDeclarations(decl.initializer, checker, realPackRoot, canonicalOf, seen));
      } else if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) {
        results.push(decl);
      } else if (ts.isPropertyAssignment(decl)) {
        results.push(...resolveToLocalDeclarations(decl.initializer, checker, realPackRoot, canonicalOf, seen));
      } else if (ts.isShorthandPropertyAssignment(decl)) {
        results.push(...resolveToLocalDeclarations(decl.name, checker, realPackRoot, canonicalOf, seen));
      } else if (ts.isExportAssignment(decl)) {
        results.push(...resolveToLocalDeclarations(decl.expression, checker, realPackRoot, canonicalOf, seen));
      }
    }
    return results;
  }

  // Factory call wired directly into a handler slot (e.g. `on: buildHandlers(deps)` or `ON_SAVE: makeHandler(...)`):
  // inspect the factory's returned expression(s) inside `realPackRoot`.
  if (ts.isCallExpression(inner)) {
    const sig = checker.getResolvedSignature(inner);
    const decl = sig?.getDeclaration();
    if (!decl || !isInsideLocalPack(decl.getSourceFile().fileName, realPackRoot, canonicalOf)) return [];
    if (
      (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl) || ts.isArrowFunction(decl) || ts.isMethodDeclaration(decl))
      && decl.body
    ) {
      if (!ts.isBlock(decl.body)) {
        return resolveToLocalDeclarations(decl.body, checker, realPackRoot, canonicalOf, seen);
      }
      const returned: ts.Node[] = [];
      const collectReturns = (node: ts.Node): void => {
        if (node !== decl.body && ts.isFunctionLike(node)) return;
        if (ts.isReturnStatement(node) && node.expression) {
          returned.push(...resolveToLocalDeclarations(node.expression, checker, realPackRoot, canonicalOf, seen));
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
  canonicalOf: (filePath: string) => string,
  recordRoot: (node: ts.Node) => void,
  visitedConfigs = new Set<ts.Node>(),
): void {
  const resolveLocal = (expr: ts.Expression): ts.Node[] =>
    resolveToLocalDeclarations(expr, checker, realPackRoot, canonicalOf);

  const seenTables = new Set<ts.Node>();

  /** Collects handler functions from a plain table (`on`, `internal`, `answers`, `invariants`) without scraping DI arguments of factory calls. */
  const collectTableEntries = (tableExpr: ts.Expression): void => {
    for (const node of resolveLocal(tableExpr)) {
      if (seenTables.has(node)) continue;
      seenTables.add(node);
      if (ts.isObjectLiteralExpression(node)) {
        recordRoot(node);
        for (const prop of node.properties) {
          if (ts.isSpreadAssignment(prop)) {
            collectTableEntries(prop.expression);
          } else if (ts.isPropertyAssignment(prop)) {
            for (const target of resolveLocal(prop.initializer)) recordRoot(target);
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            for (const target of resolveLocal(prop.name)) recordRoot(target);
          } else if (ts.isMethodDeclaration(prop)) {
            recordRoot(prop);
          }
        }
      } else {
        recordRoot(node);
      }
    }
  };

  /** Collects synchronous step callbacks (`args`, `done`, `progress`, `updated`, `failed`, `expired`, `given`, `after`) from builder option objects while excluding async `work`. */
  const collectBuilderOptions = (optExpr: ts.Expression): void => {
    for (const node of resolveLocal(optExpr)) {
      if (seenTables.has(node)) continue;
      seenTables.add(node);
      if (!ts.isObjectLiteralExpression(node)) continue;
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) {
          collectBuilderOptions(prop.expression);
          continue;
        }
        if (ts.isMethodDeclaration(prop)) {
          const name = propertyNameText(prop.name);
          if (name && BUILDER_STEP_CALLBACK_KEYS.has(name)) recordRoot(prop);
          continue;
        }
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
        const name = propertyNameText(prop.name);
        if (!name || !BUILDER_STEP_CALLBACK_KEYS.has(name)) continue;
        const valueExpr = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
        for (const target of resolveLocal(valueExpr)) recordRoot(target);
      }
    }
  };

  /** Resolves a single builder entry (`single(...)`, local variable holding `single(...)`, or local factory returning `single(...)`). */
  const collectBuilderEntry = (entryExpr: ts.Expression, seenEntries = new Set<ts.Node>()): void => {
    const inner = unwrapExpr(entryExpr);
    if (seenEntries.has(inner)) return;
    seenEntries.add(inner);

    if (ts.isObjectLiteralExpression(inner)) {
      collectBuilderOptions(inner);
      return;
    }

    if (ts.isCallExpression(inner)) {
      const sig = checker.getResolvedSignature(inner);
      const decl = sig?.getDeclaration();
      if (
        decl
        && isInsideLocalPack(decl.getSourceFile().fileName, realPackRoot, canonicalOf)
        && (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl) || ts.isArrowFunction(decl) || ts.isMethodDeclaration(decl))
        && decl.body
      ) {
        // Local user builder factory (e.g. `makeSyncCall(single)`): inspect its returned expression(s), never its DI arguments.
        if (!ts.isBlock(decl.body)) {
          collectBuilderEntry(decl.body, seenEntries);
        } else {
          const walkReturns = (node: ts.Node): void => {
            if (node !== decl.body && ts.isFunctionLike(node)) return;
            if (ts.isReturnStatement(node) && node.expression) {
              collectBuilderEntry(node.expression, seenEntries);
              return;
            }
            ts.forEachChild(node, walkReturns);
          };
          walkReturns(decl.body);
        }
        return;
      }
      // External `@apackdev/state` builder or builder callback parameter (`single`, `each`, `many`, `follow`, `load`, `start`):
      // inspect its options object arguments.
      for (const arg of inner.arguments) {
        if (!ts.isSpreadElement(arg)) collectBuilderOptions(arg);
      }
      return;
    }

    if (ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner)) {
      const sym = resolveAliasedSymbol(symbolAtExpr(inner, checker), checker);
      for (const decl of sym?.declarations ?? []) {
        if (!isInsideLocalPack(decl.getSourceFile().fileName, realPackRoot, canonicalOf)) continue;
        if (ts.isVariableDeclaration(decl) && decl.initializer) {
          collectBuilderEntry(decl.initializer, seenEntries);
        } else if (ts.isPropertyAssignment(decl)) {
          collectBuilderEntry(decl.initializer, seenEntries);
        } else if (ts.isShorthandPropertyAssignment(decl)) {
          collectBuilderEntry(decl.name, seenEntries);
        } else if (ts.isExportAssignment(decl)) {
          collectBuilderEntry(decl.expression, seenEntries);
        }
      }
    }
  };

  /** Collects entries of a `@apackdev/state` builder table (`calls`, `follows`, `loads`, `arms`, `starts`). */
  const collectBuilderEntries = (tableExpr: ts.Expression): void => {
    for (const node of resolveLocal(tableExpr)) {
      if (seenTables.has(node)) continue;
      seenTables.add(node);
      if (!ts.isObjectLiteralExpression(node)) continue;
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) {
          collectBuilderEntries(prop.expression);
          continue;
        }
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
        const valueExpr = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
        collectBuilderEntry(valueExpr);
      }
    }
  };

  const collectFunctionReturnedBuilderTable = (fn: ts.FunctionLikeDeclarationBase): void => {
    if (!fn.body) return;
    if (!ts.isBlock(fn.body)) {
      collectBuilderEntries(fn.body);
      return;
    }
    const walkReturns = (node: ts.Node): void => {
      if (node !== fn.body && ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) {
        collectBuilderEntries(node.expression);
        return;
      }
      ts.forEachChild(node, walkReturns);
    };
    walkReturns(fn.body);
  };

  const collectBuilderTable = (builderExpr: ts.Expression): void => {
    for (const node of resolveLocal(builderExpr)) {
      if (ts.isObjectLiteralExpression(node)) {
        collectBuilderEntries(builderExpr);
      } else if (
        ts.isArrowFunction(node)
        || ts.isFunctionExpression(node)
        || ts.isFunctionDeclaration(node)
        || ts.isMethodDeclaration(node)
      ) {
        collectFunctionReturnedBuilderTable(node);
      }
    }
  };

  const walkStatesMap = (expr: ts.Expression, seenMaps = new Set<ts.Node>()): void => {
    for (const statesObj of resolveLocal(expr)) {
      if (seenMaps.has(statesObj) || !ts.isObjectLiteralExpression(statesObj)) continue;
      seenMaps.add(statesObj);
      for (const stateProp of statesObj.properties) {
        if (ts.isSpreadAssignment(stateProp)) {
          walkStatesMap(stateProp.expression, seenMaps);
        } else if (ts.isPropertyAssignment(stateProp)) {
          walkConfigObject(stateProp.initializer);
        } else if (ts.isShorthandPropertyAssignment(stateProp)) {
          walkConfigObject(stateProp.name);
        }
      }
    }
  };

  const walkConfigObject = (expr: ts.Expression): void => {
    for (const node of resolveLocal(expr)) {
      if (visitedConfigs.has(node) || !ts.isObjectLiteralExpression(node)) continue;
      visitedConfigs.add(node);
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) {
          walkConfigObject(prop.expression);
          continue;
        }
        if (ts.isMethodDeclaration(prop)) {
          const name = propertyNameText(prop.name);
          if (name === 'setup' || name === 'run' || name === 'failed' || name === 'initial') {
            recordRoot(prop);
          } else if (
            name === 'calls' || name === 'follows' || name === 'loads' || name === 'arms' || name === 'starts'
          ) {
            collectFunctionReturnedBuilderTable(prop);
          }
          continue;
        }
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
        const name = propertyNameText(prop.name);
        if (!name) continue;
        const valueExpr = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
        if (name === 'on' || name === 'internal' || name === 'answers' || name === 'invariants') {
          collectTableEntries(valueExpr);
        } else if (name === 'setup' || name === 'run' || name === 'failed' || name === 'initial') {
          for (const target of resolveLocal(valueExpr)) {
            recordRoot(target);
          }
        } else if (name === 'calls' || name === 'follows' || name === 'loads' || name === 'arms' || name === 'starts') {
          collectBuilderTable(valueExpr);
        } else if (name === 'states') {
          walkStatesMap(valueExpr);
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
  readonly manifestPath: readonly string[];
  readonly message: string;
}

/** Resolves an identifier through local `const alias = orig` initializers (cycle-safe) to its origin expression(s). */
function resolveLocalBindingChain(
  ident: ts.Identifier,
  checker: ts.TypeChecker,
  seen = new Set<ts.Node>(),
): { readonly sym: ts.Symbol | undefined; readonly originExpr?: ts.Expression } {
  const sym = checker.getSymbolAtLocation(ident);
  if (!sym) return { sym: undefined };
  const decls = sym.declarations ?? [];
  if (decls.length === 1 && ts.isVariableDeclaration(decls[0]!) && decls[0]!.initializer) {
    const init = unwrapExpr(decls[0]!.initializer);
    if (!seen.has(init)) {
      seen.add(init);
      if (ts.isIdentifier(init)) {
        return resolveLocalBindingChain(init, checker, seen);
      }
      if (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
        return { sym, originExpr: init };
      }
    }
  }
  return { sym };
}

function isEventsImportSpecifier(decl: ts.Declaration): 'tell' | 'broadcast' | undefined {
  if (!ts.isImportSpecifier(decl)) return undefined;
  const importedName = (decl.propertyName ?? decl.name).text;
  if (importedName !== 'tell' && importedName !== 'broadcast') return undefined;
  const importDecl = decl.parent.parent.parent;
  if (
    ts.isImportDeclaration(importDecl)
    && ts.isStringLiteral(importDecl.moduleSpecifier)
    && EVENTS_SPECIFIER.test(importDecl.moduleSpecifier.text)
  ) {
    return importedName;
  }
  return undefined;
}

function isEventsNamespaceExpr(expr: ts.Expression, checker: ts.TypeChecker): boolean {
  const inner = unwrapExpr(expr);
  if (!ts.isIdentifier(inner)) return false;
  const { sym } = resolveLocalBindingChain(inner, checker);
  const decls = sym?.declarations ?? [];
  for (const decl of decls) {
    if (ts.isNamespaceImport(decl)) {
      const importDecl = decl.parent.parent;
      if (
        ts.isImportDeclaration(importDecl)
        && ts.isStringLiteral(importDecl.moduleSpecifier)
        && EVENTS_SPECIFIER.test(importDecl.moduleSpecifier.text)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** True when a callee expression invokes module-level `tell` / `broadcast` imported from an `events` facade. */
function importedAmbientEventSend(
  callee: ts.Expression,
  checker: ts.TypeChecker,
): 'tell' | 'broadcast' | undefined {
  const inner = unwrapExpr(callee);

  if (ts.isIdentifier(inner)) {
    const { sym, originExpr } = resolveLocalBindingChain(inner, checker);
    if (originExpr) return importedAmbientEventSend(originExpr, checker);
    if (!sym) return undefined;
    for (const decl of sym.declarations ?? []) {
      const found = isEventsImportSpecifier(decl);
      if (found) return found;
    }
    const aliased = resolveAliasedSymbol(sym, checker);
    if (aliased && aliased !== sym) {
      const targetName = aliased.name;
      if (
        (targetName === 'tell' || targetName === 'broadcast')
        && aliased.declarations?.some(d => EVENTS_FILE_PATH.test(d.getSourceFile().fileName))
      ) {
        return targetName;
      }
    }
    return undefined;
  }

  if (ts.isPropertyAccessExpression(inner) && (inner.name.text === 'tell' || inner.name.text === 'broadcast')) {
    if (isEventsNamespaceExpr(inner.expression, checker)) return inner.name.text;
    const sym = resolveAliasedSymbol(checker.getSymbolAtLocation(inner.name), checker);
    if (sym?.declarations?.some(d => EVENTS_FILE_PATH.test(d.getSourceFile().fileName))) {
      return inner.name.text;
    }
    return undefined;
  }

  if (
    ts.isElementAccessExpression(inner)
    && ts.isStringLiteralLike(inner.argumentExpression)
    && (inner.argumentExpression.text === 'tell' || inner.argumentExpression.text === 'broadcast')
  ) {
    if (isEventsNamespaceExpr(inner.expression, checker)) return inner.argumentExpression.text;
    const receiverType = checker.getTypeAtLocation(inner.expression);
    const constituents = receiverType.isUnion() ? receiverType.types : [receiverType];
    for (const part of constituents) {
      if (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void)) continue;
      const propSym = resolveAliasedSymbol(part.getProperty(inner.argumentExpression.text), checker);
      if (propSym?.declarations?.some(d => EVENTS_FILE_PATH.test(d.getSourceFile().fileName))) {
        return inner.argumentExpression.text;
      }
    }
    return undefined;
  }

  return undefined;
}

function isEarsImportSpecifier(decl: ts.Declaration): boolean {
  if (!ts.isImportSpecifier(decl)) return false;
  const importedName = (decl.propertyName ?? decl.name).text;
  if (importedName !== 'transact') return false;
  const importDecl = decl.parent.parent.parent;
  return (
    ts.isImportDeclaration(importDecl)
    && ts.isStringLiteral(importDecl.moduleSpecifier)
    && EARS_SPECIFIER.test(importDecl.moduleSpecifier.text)
  );
}

function isEarsReceiver(expr: ts.Expression, checker: ts.TypeChecker): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) {
    const { sym } = resolveLocalBindingChain(inner, checker);
    for (const decl of sym?.declarations ?? []) {
      if (ts.isNamespaceImport(decl)) {
        const importDecl = decl.parent.parent;
        if (
          ts.isImportDeclaration(importDecl)
          && ts.isStringLiteral(importDecl.moduleSpecifier)
          && EARS_SPECIFIER.test(importDecl.moduleSpecifier.text)
        ) {
          return true;
        }
      }
    }
  }
  const type = checker.getTypeAtLocation(inner);
  const constituents = type.isUnion() ? type.types : [type];
  for (const part of constituents) {
    if (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void)) continue;
    const typeSym = part.getSymbol();
    if (typeSym && EARS_RECEIVER_TYPES.has(typeSym.name)) return true;
    if (typeSym?.declarations?.some(d => EARS_FILE_PATH.test(d.getSourceFile().fileName))) return true;
    const propSym = resolveAliasedSymbol(part.getProperty('transact'), checker);
    if (propSym?.declarations?.some(d => EARS_FILE_PATH.test(d.getSourceFile().fileName))) return true;
  }
  return false;
}

/**
 * TypeChecker-backed detection of EARS `transact()` calls: catches aliased imports (`transact as tx`),
 * local re-bindings (`const tx = transact`), and `ears.transact` / `boundEars()['transact']`, while
 * ignoring unrelated domain methods (`ledger.transact()`) and shadowed non-EARS local helpers.
 */
function isEarsTransactCall(callee: ts.Expression, checker: ts.TypeChecker): boolean {
  const inner = unwrapExpr(callee);

  if (ts.isIdentifier(inner)) {
    const { sym, originExpr } = resolveLocalBindingChain(inner, checker);
    if (originExpr) return isEarsTransactCall(originExpr, checker);
    if (!sym) return inner.text === 'transact';
    const decls = sym.declarations ?? [];
    for (const decl of decls) {
      if (isEarsImportSpecifier(decl)) return true;
    }
    const aliased = resolveAliasedSymbol(sym, checker);
    if (aliased && aliased !== sym) {
      if (
        aliased.name === 'transact'
        && aliased.declarations?.some(d => EARS_FILE_PATH.test(d.getSourceFile().fileName))
      ) {
        return true;
      }
    }
    // Declared directly inside an EARS module itself.
    if (sym.name === 'transact' && decls.some(d => EARS_FILE_PATH.test(d.getSourceFile().fileName))) {
      return true;
    }
    return false;
  }

  if (ts.isPropertyAccessExpression(inner) && inner.name.text === 'transact') {
    if (isEarsReceiver(inner.expression, checker)) return true;
    const sym = resolveAliasedSymbol(checker.getSymbolAtLocation(inner.name), checker);
    if (sym?.declarations?.some(d => EARS_FILE_PATH.test(d.getSourceFile().fileName))) return true;
    return false;
  }

  if (
    ts.isElementAccessExpression(inner)
    && ts.isStringLiteralLike(inner.argumentExpression)
    && inner.argumentExpression.text === 'transact'
  ) {
    return isEarsReceiver(inner.expression, checker);
  }

  return false;
}

function scanHandlerNode(
  root: ts.Node,
  ownerManifestPath: readonly string[],
  checker: ts.TypeChecker,
  realPackRoot: string,
  canonicalOf: (filePath: string) => string,
  violations: HandlerViolation[],
): void {
  const sf = root.getSourceFile();
  const file = canonicalOf(sf.fileName);

  const report = (node: ts.Node, message: string): void => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({
      file,
      line: pos.line + 1,
      column: pos.character + 1,
      manifestPath: ownerManifestPath,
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

    // 2. Call expressions: EARS transact(), ambient tell/broadcast, Date.now()/Date(...), blocking browser dialogs
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);

      // 2a. EARS transact(...) (direct, aliased, re-bound, or on Ears receiver)
      if (isEarsTransactCall(callee, checker)) {
        const label = ts.isIdentifier(callee) ? `${callee.text}()` : `${callee.getText(sf)}()`;
        report(
          node,
          `Do not call transact() (${label}) inside a state machine handler: synchronous steps already run inside host.transact (use savepoint() for nested rollback inside a step, or raise an internal commit event for post-await writes).`,
        );
      }

      // 2b. Ambient module-level tell() / broadcast()
      const ambient = importedAmbientEventSend(callee, checker);
      if (ambient) {
        report(
          node,
          `Do not call module-level ${ambient}() inside a state machine handler: use scope.${ambient} so sends stay step-scoped and testable.`,
        );
      }

      // 2c. Wall clock: Date.now(), Date['now'](), and non-`new` Date(...) (ECMA-262 §21.4.2.1 ignores all args)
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
      } else if (isDateGlobal(callee)) {
        report(
          node,
          'Do not read wall-clock time (Date()) inside a state machine handler: read scope.now so steps remain deterministic.',
        );
      }

      // 2d. Blocking browser dialogs: confirm/alert/prompt (flag global DOM calls, ignore local shadowed bindings)
      if (ts.isIdentifier(callee) && DIALOG_GLOBALS.has(callee.text)) {
        const sym = checker.getSymbolAtLocation(callee);
        const isLocalBinding = Boolean(
          sym?.declarations?.some(d => isInsideLocalPack(d.getSourceFile().fileName, realPackRoot, canonicalOf)),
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

/** Drops handler roots that are already lexically contained inside another collected root in the same source file. */
function pruneContainedRoots(roots: Map<ts.Node, readonly string[]>): Array<[ts.Node, readonly string[]]> {
  const byFile = new Map<ts.SourceFile, Array<[ts.Node, readonly string[]]>>();
  for (const entry of roots) {
    const sf = entry[0].getSourceFile();
    let list = byFile.get(sf);
    if (!list) {
      list = [];
      byFile.set(sf, list);
    }
    list.push(entry);
  }
  const kept: Array<[ts.Node, readonly string[]]> = [];
  for (const list of byFile.values()) {
    list.sort((a, b) => a[0].pos - b[0].pos || b[0].end - a[0].end);
    const active: ts.Node[] = [];
    for (const [node, manifestPath] of list) {
      while (active.length > 0 && active[active.length - 1]!.end <= node.pos) {
        active.pop();
      }
      const enclosing = active[active.length - 1];
      if (enclosing && enclosing.pos <= node.pos && enclosing.end >= node.end) {
        continue;
      }
      active.push(node);
      kept.push([node, manifestPath]);
    }
  }
  return kept;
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
  const canonicalOf = createCanonicalizer();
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
    const rel = path.relative(realPackRoot, canonicalOf(file));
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
        const locFile = graph.location?.file ?? file;
        const locLine = graph.location?.line ?? 1;
        const locCol = graph.location?.column ?? 1;
        const manifestPath = manifestPathByGraph.get(graph)
          ?? pathForFinding({ file: locFile, line: locLine, column: locCol });
        pushDiagnostic(
          locFile,
          locLine,
          locCol,
          manifestPath,
          'Machine declares an UPDATE_STATE partial-context backdoor event: model explicit domain events instead.',
          graph.title,
        );
      }
    }
  }

  if (files.length === 0) return diagnostics;

  // 2. TypeChecker-resolved handler inspection across all state(...) definitions in discovered files.
  const program = ts.createProgram([...files], options, host);
  const checker = program.getTypeChecker();
  const handlerRoots = new Map<ts.Node, readonly string[]>();

  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const findMachines = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isStateDefinitionCall(node, checker)) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const ownerPath = pathForFinding({
          file: canonicalOf(sf.fileName),
          line: pos.line + 1,
          column: pos.character + 1,
        });
        const recordRoot = (root: ts.Node): void => {
          const existing = handlerRoots.get(root);
          if (!existing || (existing.length === 0 && ownerPath.length > 0)) {
            handlerRoots.set(root, ownerPath);
          }
        };
        collectMachineHandlers(node.arguments[0]!, checker, realPackRoot, canonicalOf, recordRoot);
      }
      ts.forEachChild(node, findMachines);
    };
    findMachines(sf);
  }

  const violations: HandlerViolation[] = [];
  for (const [root, ownerPath] of pruneContainedRoots(handlerRoots)) {
    scanHandlerNode(root, ownerPath, checker, realPackRoot, canonicalOf, violations);
  }

  for (const v of violations) {
    const resolvedPath = v.manifestPath.length > 0 ? v.manifestPath : pathForFinding(v);
    pushDiagnostic(v.file, v.line, v.column, resolvedPath, v.message);
  }

  return diagnostics;
}

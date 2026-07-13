import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { expandControlledWorkflowStageRoute } from './openapi-route-expansion.mjs';

const root = path.resolve(import.meta.dirname, '..');
const backendSource = path.join(root, 'backend', 'src');
const openapiPath = path.join(root, 'docs', 'spec', '03_backend', '05_OPENAPI.yaml');
const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete']);
const require = createRequire(import.meta.url);

let ts;
try {
  // TypeScript is already the backend compiler dependency. Using its parser avoids
  // false positives from comments, tests, chained .get() calls, and multiline routes.
  ts = require(path.join(root, 'backend', 'node_modules', 'typescript', 'lib', 'typescript.js'));
} catch (error) {
  console.error('TypeScript parser is unavailable. Run `npm --prefix backend install` first.');
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(target) : [target];
  });
}

function normalizePath(value) {
  const withoutQuery = value.split('?', 1)[0];
  const withoutBase = withoutQuery.replace(/^\/api\/v1(?=\/|$)/, '') || '/';
  const withParameters = withoutBase.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
  return withParameters.length > 1 ? withParameters.replace(/\/+$/, '') : withParameters;
}

function addUniqueOperation(operations, operation, source, errors, kind) {
  const existing = operations.get(operation);
  if (existing) {
    errors.push(`${kind} duplicates ${operation}: ${existing} and ${source}`);
    return;
  }
  operations.set(operation, source);
}

function runtimeOperations() {
  const files = [
    ...walk(path.join(backendSource, 'modules')).filter((file) => file.endsWith('.controller.ts')),
    path.join(backendSource, 'app.ts'),
  ];
  const operations = new Map();
  const errors = [];

  for (const file of files) {
    const sourceText = fs.readFileSync(file, 'utf8');
    const relativeFile = path.relative(root, file);
    const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const enclosingFunctionName = (node) => {
      let current = node.parent;
      while (current) {
        if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
        current = current.parent;
      }
      return null;
    };
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text.toLowerCase();
        const receiver = node.expression.expression;
        const isExpressRouter = ts.isIdentifier(receiver)
          && (receiver.text === 'app' || receiver.text.endsWith('Router'));
        if (isExpressRouter && httpMethods.has(method)) {
          const routeArgument = node.arguments[0];
          if (routeArgument && ts.isTemplateExpression(routeArgument)) {
            const span = routeArgument.templateSpans.length === 1 ? routeArgument.templateSpans[0] : null;
            const expanded = span && ts.isIdentifier(span.expression)
              ? expandControlledWorkflowStageRoute({
                relativeFile,
                receiverName: receiver.text,
                enclosingFunctionName: enclosingFunctionName(node),
                expressionName: span.expression.text,
                templateHead: routeArgument.head.text,
                suffix: span.literal.text,
                method,
                sourceText,
              })
              : null;
            if (expanded) {
              const location = sourceFile.getLineAndCharacterOfPosition(routeArgument.getStart(sourceFile));
              const source = `${relativeFile}:${location.line + 1}`;
              for (const route of expanded) {
                addUniqueOperation(operations, `${method.toUpperCase()} ${normalizePath(route)}`, source, errors, 'runtime');
              }
            } else {
              const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
              errors.push(`runtime route must use a static string: ${relativeFile}:${location.line + 1}`);
            }
          } else if (!routeArgument || !ts.isStringLiteralLike(routeArgument)) {
            const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            errors.push(
              `runtime route must use a static string: ${relativeFile}:${location.line + 1}`,
            );
          } else {
            const location = sourceFile.getLineAndCharacterOfPosition(routeArgument.getStart(sourceFile));
            const source = `${relativeFile}:${location.line + 1}`;
            if (/^\/internal(?:\/|$)/.test(routeArgument.text)) {
              ts.forEachChild(node, visit);
              return;
            }
            const operation = `${method.toUpperCase()} ${normalizePath(routeArgument.text)}`;
            addUniqueOperation(operations, operation, source, errors, 'runtime');
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { operations, errors };
}

function unquoteYamlKey(value) {
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Extract only the OpenAPI `paths` mapping. This intentionally is not a general
 * YAML parser, but it is indentation-aware and rejects duplicates that YAML
 * parsers commonly overwrite silently.
 */
function documentedOperations() {
  const lines = fs.readFileSync(openapiPath, 'utf8').split(/\r?\n/);
  const operations = new Map();
  const operationIds = new Map();
  const errors = [];
  const documentedPaths = new Map();
  let inPaths = false;
  let currentPath = null;
  let currentOperation = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!inPaths) {
      if (/^paths:\s*(?:#.*)?$/.test(line)) inPaths = true;
      continue;
    }
    if (/^[A-Za-z][A-Za-z0-9_-]*:\s*(?:#.*)?$/.test(line)) break;

    const pathMatch = line.match(/^  ((?:\/[^:]*)|(?:['"]\/.*['"])):\s*(?:#.*)?$/);
    if (pathMatch) {
      currentPath = normalizePath(unquoteYamlKey(pathMatch[1]));
      currentOperation = null;
      const source = `line ${index + 1}`;
      if (documentedPaths.has(currentPath)) {
        errors.push(`OpenAPI duplicates path ${currentPath}: ${documentedPaths.get(currentPath)} and ${source}`);
      } else {
        documentedPaths.set(currentPath, source);
      }
      continue;
    }

    const methodMatch = line.match(/^    (get|post|put|patch|delete):\s*(?:#.*)?$/);
    if (currentPath && methodMatch && httpMethods.has(methodMatch[1])) {
      currentOperation = `${methodMatch[1].toUpperCase()} ${currentPath}`;
      addUniqueOperation(operations, currentOperation, `line ${index + 1}`, errors, 'OpenAPI');
      continue;
    }

    const operationIdMatch = line.match(/^      operationId:\s*([^\s#]+)\s*(?:#.*)?$/);
    if (currentOperation && operationIdMatch) {
      const operationId = unquoteYamlKey(operationIdMatch[1]);
      const source = `${currentOperation} at line ${index + 1}`;
      if (operationIds.has(operationId)) {
        errors.push(`OpenAPI duplicates operationId ${operationId}: ${operationIds.get(operationId)} and ${source}`);
      } else {
        operationIds.set(operationId, source);
      }
    }
  }

  for (const [operation, source] of operations) {
    if (![...operationIds.values()].some((value) => value.startsWith(`${operation} at `))) {
      errors.push(`OpenAPI operation has no operationId: ${operation} (${source})`);
    }
  }
  return { operations, operationIds, errors };
}

const runtimeResult = runtimeOperations();
const documentedResult = documentedOperations();
const runtime = runtimeResult.operations;
const documented = documentedResult.operations;
const errors = [...runtimeResult.errors, ...documentedResult.errors];
const missing = [...runtime.entries()].filter(([operation]) => !documented.has(operation));
const stale = [...documented.entries()].filter(([operation]) => !runtime.has(operation));

if (errors.length || missing.length || stale.length) {
  if (errors.length) {
    console.error('\nOpenAPI route coverage integrity errors:');
    for (const error of errors) console.error(`  ${error}`);
  }
  if (missing.length) {
    console.error('\nOpenAPI missing runtime operations:');
    for (const [operation, source] of missing) console.error(`  ${operation}  (${source})`);
  }
  if (stale.length) {
    console.error('\nOpenAPI contains operations with no runtime route:');
    for (const [operation, source] of stale) console.error(`  ${operation}  (${source})`);
  }
  console.error(
    `\nroute coverage failed: runtime=${runtime.size}, documented=${documented.size}, operationIds=${documentedResult.operationIds.size}`,
  );
  process.exit(1);
}

console.log(
  `OpenAPI route coverage passed: runtime=${runtime.size}, documented=${documented.size}, operationIds=${documentedResult.operationIds.size}`,
);

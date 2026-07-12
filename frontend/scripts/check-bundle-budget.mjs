import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const KIB = 1024;

// Phase 5-H locked baseline (raw/gzip): initial 398043/128492,
// largest async 165498/50275, ELK worker 1440662/437048, CSS 62863/11748.
// Category limits retain 8-24% headroom while preventing route or worker regressions.
export const DEFAULT_BUDGETS = Object.freeze({
  initialRaw: 430 * KIB,
  initialGzip: 140 * KIB,
  asyncRaw: 200 * KIB,
  asyncGzip: 60 * KIB,
  workerRaw: 1536 * KIB,
  workerGzip: 460 * KIB,
  cssRaw: 70 * KIB,
  cssGzip: 14 * KIB,
});

export const EXPECTED_LAZY_ROUTES = Object.freeze([
  'src/pages/ApiKeyManagementPage.tsx',
  'src/pages/CanvasPage.tsx',
  'src/pages/DashboardPage.tsx',
  'src/pages/GovernancePage.tsx',
  'src/pages/PlanningPage.tsx',
  'src/pages/RequirementListPage.tsx',
  'src/pages/WorkPoolPage.tsx',
]);

export class BundleBudgetError extends Error {
  constructor(publicViolations) {
    super(`Bundle budget failed:\n${publicViolations.map((violation) => `- ${violation}`).join('\n')}`);
    this.name = 'BundleBudgetError';
    this.violations = publicViolations;
  }
}

function measure(file) {
  const content = fs.readFileSync(file);
  return { raw: content.length, gzip: gzipSync(content, { level: 9 }).length };
}

function formatBytes(value) {
  return `${(value / KIB).toFixed(1)} KiB`;
}

function exceeds(label, actual, maximum, violations) {
  if (actual > maximum) {
    violations.push(`${label}: ${formatBytes(actual)} > ${formatBytes(maximum)}`);
  }
}

function isWorkerAsset(file) {
  return /(?:^|[.-])worker(?:[.-]|$)|elk(?:\.bundled)?/i.test(path.basename(file));
}

function manifestClosure(manifest, entryKey) {
  const visited = new Set();
  const visit = (key) => {
    if (visited.has(key)) return;
    const record = manifest[key];
    if (!record) throw new Error(`manifest import 不存在: ${key}`);
    visited.add(key);
    for (const imported of record.imports ?? []) visit(imported);
  };
  visit(entryKey);
  return visited;
}

export function checkBundleBudget({
  distDir = path.resolve(process.cwd(), 'dist'),
  budgets = DEFAULT_BUDGETS,
  expectedLazyRoutes = EXPECTED_LAZY_ROUTES,
} = {}) {
  const manifestPath = path.join(distDir, '.vite', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new BundleBudgetError([`缺少 Vite manifest: ${manifestPath}`]);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = Object.entries(manifest).filter(([, record]) => record.isEntry === true);
  if (entries.length !== 1) {
    throw new BundleBudgetError([`必须恰好有 1 个入口，实际 ${entries.length}`]);
  }

  const violations = [];
  for (const route of expectedLazyRoutes) {
    if (manifest[route]?.isDynamicEntry !== true) violations.push(`路由未懒加载: ${route}`);
  }

  const initialKeys = manifestClosure(manifest, entries[0][0]);
  const initialFiles = [...initialKeys]
    .map((key) => manifest[key].file)
    .filter((file) => typeof file === 'string' && file.endsWith('.js'));
  const assetsDir = path.join(distDir, 'assets');
  const assetFiles = fs.readdirSync(assetsDir)
    .filter((file) => file.endsWith('.js') || file.endsWith('.css'))
    .map((file) => path.join(assetsDir, file));
  const jsFiles = assetFiles.filter((file) => file.endsWith('.js'));
  const cssFiles = assetFiles.filter((file) => file.endsWith('.css'));
  const workerFiles = jsFiles.filter(isWorkerAsset);
  if (workerFiles.length === 0) violations.push('缺少独立 ELK/Web Worker 产物');

  const initialNames = new Set(initialFiles.map((file) => path.basename(file)));
  const initialMetrics = initialFiles
    .map((file) => measure(path.join(distDir, file)))
    .reduce((total, current) => ({ raw: total.raw + current.raw, gzip: total.gzip + current.gzip }), { raw: 0, gzip: 0 });
  const workerMetrics = workerFiles
    .map(measure)
    .reduce((total, current) => ({ raw: total.raw + current.raw, gzip: total.gzip + current.gzip }), { raw: 0, gzip: 0 });
  const cssMetrics = cssFiles
    .map(measure)
    .reduce((total, current) => ({ raw: total.raw + current.raw, gzip: total.gzip + current.gzip }), { raw: 0, gzip: 0 });

  exceeds('initial JS raw', initialMetrics.raw, budgets.initialRaw, violations);
  exceeds('initial JS gzip', initialMetrics.gzip, budgets.initialGzip, violations);
  exceeds('ELK worker raw', workerMetrics.raw, budgets.workerRaw, violations);
  exceeds('ELK worker gzip', workerMetrics.gzip, budgets.workerGzip, violations);
  exceeds('CSS total raw', cssMetrics.raw, budgets.cssRaw, violations);
  exceeds('CSS total gzip', cssMetrics.gzip, budgets.cssGzip, violations);

  const workerNames = new Set(workerFiles.map((file) => path.basename(file)));
  const asyncChunks = [];
  for (const file of jsFiles) {
    const name = path.basename(file);
    if (initialNames.has(name) || workerNames.has(name)) continue;
    const metrics = measure(file);
    asyncChunks.push({ file: name, ...metrics });
    exceeds(`async chunk ${name} raw`, metrics.raw, budgets.asyncRaw, violations);
    exceeds(`async chunk ${name} gzip`, metrics.gzip, budgets.asyncGzip, violations);
  }
  for (const name of initialNames) {
    if (workerNames.has(name)) violations.push(`Worker 进入初始依赖闭包: ${name}`);
  }

  if (violations.length > 0) throw new BundleBudgetError(violations);
  const largestAsync = asyncChunks.reduce(
    (largest, current) => current.raw > largest.raw ? current : largest,
    { file: 'none', raw: 0, gzip: 0 },
  );
  return {
    lazyRoutes: expectedLazyRoutes.length,
    initialFiles,
    initial: initialMetrics,
    workerFiles: workerFiles.map((file) => path.basename(file)),
    worker: workerMetrics,
    largestAsync,
    css: cssMetrics,
  };
}

function printReport(report) {
  console.log('Bundle budget passed');
  console.log(`  lazy routes: ${report.lazyRoutes}`);
  console.log(`  initial JS: ${formatBytes(report.initial.raw)} raw / ${formatBytes(report.initial.gzip)} gzip`);
  console.log(
    `  largest async: ${report.largestAsync.file} ${formatBytes(report.largestAsync.raw)} raw / ${formatBytes(report.largestAsync.gzip)} gzip`,
  );
  console.log(`  ELK worker: ${formatBytes(report.worker.raw)} raw / ${formatBytes(report.worker.gzip)} gzip`);
  console.log(`  CSS total: ${formatBytes(report.css.raw)} raw / ${formatBytes(report.css.gzip)} gzip`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    printReport(checkBundleBudget());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BundleBudgetError, EXPECTED_LAZY_ROUTES, checkBundleBudget } from './check-bundle-budget.mjs';

const temporaryDirectories = [];

function fixture({ includeWorker = true, oversizedAsync = false } = {}) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-bundle-budget-'));
  temporaryDirectories.push(distDir);
  fs.mkdirSync(path.join(distDir, '.vite'), { recursive: true });
  fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
  const manifest = {
    'index.html': { file: 'assets/main.js', isEntry: true, imports: [] },
    'src/pages/TestPage.tsx': { file: 'assets/TestPage.js', isDynamicEntry: true },
  };
  fs.writeFileSync(path.join(distDir, '.vite', 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(distDir, 'assets', 'main.js'), 'export const main = true;');
  fs.writeFileSync(
    path.join(distDir, 'assets', 'TestPage.js'),
    oversizedAsync ? Buffer.alloc(2048, 1) : 'export const page = true;',
  );
  fs.writeFileSync(path.join(distDir, 'assets', 'index.css'), 'body{}');
  if (includeWorker) fs.writeFileSync(path.join(distDir, 'assets', 'layout.worker.js'), 'self.onmessage=()=>{};');
  return distDir;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('bundle budget gate', () => {
  it('tracks the seven supported lazy routes without the removed activity page', () => {
    expect(EXPECTED_LAZY_ROUTES).toEqual([
      'src/pages/ApiKeyManagementPage.tsx',
      'src/pages/CanvasPage.tsx',
      'src/pages/DashboardPage.tsx',
      'src/pages/GovernancePage.tsx',
      'src/pages/PlanningPage.tsx',
      'src/pages/RequirementListPage.tsx',
      'src/pages/WorkPoolPage.tsx',
    ]);
  });

  it('accepts a split entry, lazy route, and dedicated worker within category budgets', () => {
    const report = checkBundleBudget({
      distDir: fixture(),
      expectedLazyRoutes: ['src/pages/TestPage.tsx'],
      budgets: {
        initialRaw: 1024, initialGzip: 1024,
        asyncRaw: 1024, asyncGzip: 1024,
        workerRaw: 1024, workerGzip: 1024,
        cssRaw: 1024, cssGzip: 1024,
      },
    });
    expect(report.lazyRoutes).toBe(1);
    expect(report.workerFiles).toEqual(['layout.worker.js']);
  });

  it('fails when the worker artifact is missing', () => {
    expect(() => checkBundleBudget({
      distDir: fixture({ includeWorker: false }),
      expectedLazyRoutes: ['src/pages/TestPage.tsx'],
    })).toThrowError(new BundleBudgetError(['缺少独立 ELK/Web Worker 产物']));
  });

  it('fails when an expected route is no longer a dynamic entry', () => {
    expect(() => checkBundleBudget({
      distDir: fixture(),
      expectedLazyRoutes: ['src/pages/MissingPage.tsx'],
    })).toThrow(/路由未懒加载: src\/pages\/MissingPage\.tsx/);
  });

  it('fails an oversized async chunk independently of the initial and worker budgets', () => {
    try {
      checkBundleBudget({
        distDir: fixture({ oversizedAsync: true }),
        expectedLazyRoutes: ['src/pages/TestPage.tsx'],
        budgets: {
          initialRaw: 4096, initialGzip: 4096,
          asyncRaw: 1024, asyncGzip: 4096,
          workerRaw: 4096, workerGzip: 4096,
          cssRaw: 4096, cssGzip: 4096,
        },
      });
      throw new Error('expected bundle budget to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(BundleBudgetError);
      expect(error.violations.some((violation) => violation.includes('async chunk TestPage.js raw'))).toBe(true);
    }
  });
});

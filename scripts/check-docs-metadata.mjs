#!/usr/bin/env node

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const repoRoot = path.resolve(import.meta.dirname, '..');
const docsRoot = path.join(repoRoot, 'docs', 'spec');
const manifestPath = path.join(docsRoot, 'manifest.json');
const checksumsPath = path.join(docsRoot, 'DOCS_CHECKSUMS.sha256');
const metadataFiles = new Set(['manifest.json', 'DOCS_CHECKSUMS.sha256']);
const canonicalAgentPath = '../../AGENTS.md';
const expectedStartFiles = [
  canonicalAgentPath,
  '00_START_HERE.md',
  '00_DOCUMENT_INDEX.md',
];
const write = process.argv.includes('--write');
const unexpectedArguments = process.argv.slice(2).filter((argument) => argument !== '--write');

if (unexpectedArguments.length > 0) {
  console.error(`Unknown arguments: ${unexpectedArguments.join(', ')}`);
  process.exit(2);
}

function comparePaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => comparePaths(left.name, right.name))
    .flatMap((entry) => {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Documentation metadata does not accept symlinks: ${path.relative(repoRoot, target)}`);
      }
      if (entry.isDirectory()) return walk(target);
      if (entry.isFile()) return [target];
      throw new Error(`Unsupported documentation entry: ${path.relative(repoRoot, target)}`);
    });
}

function fileType(relativePath) {
  const extension = path.extname(relativePath).slice(1).toLowerCase();
  if (!extension) throw new Error(`Documentation file has no extension: ${relativePath}`);
  return extension === 'yml' ? 'yaml' : extension;
}

function resolveInventoryPath(relativePath) {
  return path.resolve(docsRoot, relativePath);
}

function sha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sha256Text(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const nestedAgentPath = path.join(docsRoot, 'AGENTS.md');
if (!fs.existsSync(path.join(repoRoot, 'AGENTS.md'))) {
  throw new Error('The canonical repository-root AGENTS.md is missing');
}
if (fs.existsSync(nestedAgentPath)) {
  throw new Error('docs/spec/AGENTS.md must not exist; the repository-root AGENTS.md is the single source');
}

const docsFiles = walk(docsRoot)
  .map((filePath) => path.relative(docsRoot, filePath).split(path.sep).join('/'))
  .filter((relativePath) => !metadataFiles.has(relativePath));
const inventoryPaths = [canonicalAgentPath, ...docsFiles].sort(comparePaths);

const manifest = {
  name: 'multi_agent_collab_system_docs',
  version: 'v0.4',
  generated_at: '2026-07-13',
  description: '多 Agent 协作开发系统完整工程文档包',
  maintenance_note: '由 scripts/check-docs-metadata.mjs 从仓库根 AGENTS.md 与 docs/spec 目录确定性生成；CI 使用 npm run check:docs 校验，更新时运行 npm run check:docs -- --write。',
  start_files: expectedStartFiles,
  files: inventoryPaths.map((relativePath) => {
    const filePath = resolveInventoryPath(relativePath);
    return {
      path: relativePath,
      size_bytes: fs.statSync(filePath).size,
      type: fileType(relativePath),
    };
  }),
};
const expectedManifest = `${JSON.stringify(manifest, null, 2)}\n`;

if (write) fs.writeFileSync(manifestPath, expectedManifest);

const checksumPaths = [...inventoryPaths, 'manifest.json'].sort(comparePaths);
const expectedChecksums = `${checksumPaths
  .map((relativePath) => {
    const digest = relativePath === 'manifest.json'
      ? sha256Text(expectedManifest)
      : sha256(resolveInventoryPath(relativePath));
    return `${digest} *${relativePath}`;
  })
  .join('\n')}\n`;

if (write) {
  fs.writeFileSync(checksumsPath, expectedChecksums);
  console.log(
    `Documentation metadata updated: manifestFiles=${inventoryPaths.length}, checksums=${checksumPaths.length}`,
  );
  process.exit(0);
}

const errors = [];
if (!fs.existsSync(manifestPath)) {
  errors.push('docs/spec/manifest.json is missing');
} else if (fs.readFileSync(manifestPath, 'utf8') !== expectedManifest) {
  errors.push('docs/spec/manifest.json does not match the deterministic inventory');
}
if (!fs.existsSync(checksumsPath)) {
  errors.push('docs/spec/DOCS_CHECKSUMS.sha256 is missing');
} else if (fs.readFileSync(checksumsPath, 'utf8') !== expectedChecksums) {
  errors.push('docs/spec/DOCS_CHECKSUMS.sha256 does not match current file contents');
}

if (errors.length > 0) {
  for (const error of errors) console.error(`- ${error}`);
  console.error('Run `npm run check:docs -- --write` and commit the regenerated metadata.');
  process.exit(1);
}

console.log(
  `Documentation metadata passed: manifestFiles=${inventoryPaths.length}, checksums=${checksumPaths.length}`,
);

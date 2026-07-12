import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface E2eGitFixture {
  root: string;
  verifierTempRoot: string;
  remoteUrl: string;
  branch: string;
  headCommitSha: string;
  changedFile: string;
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args[0]} failed: ${stderr.trim()}`));
      else resolve(stdout.trim());
    });
  });
}

export async function createE2eGitFixture(): Promise<E2eGitFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-e2e-git-'));
  const worktree = path.join(root, 'worktree');
  const remote = path.join(root, 'order-service.git');
  const verifierTempRoot = path.join(root, 'verifier-temp');
  const changedFile = 'src/modules/payment/pay.ts';
  await fs.mkdir(worktree, { recursive: true });
  await fs.mkdir(verifierTempRoot, { mode: 0o700 });
  await git(worktree, ['init', '--initial-branch=main']);
  await git(worktree, ['config', 'user.name', 'E2E Developer']);
  await git(worktree, ['config', 'user.email', 'developer@e2e.test']);
  await fs.writeFile(path.join(worktree, 'README.md'), '# E2E trusted Git remote\n', 'utf8');
  await git(worktree, ['add', '--', 'README.md']);
  await git(worktree, ['commit', '-m', 'chore: initialize E2E repository']);
  const branch = 'feature/pay';
  await git(worktree, ['switch', '-c', branch]);
  const changedPath = path.join(worktree, changedFile);
  await fs.mkdir(path.dirname(changedPath), { recursive: true });
  await fs.writeFile(changedPath, 'export const couponPayment = true;\n', 'utf8');
  await git(worktree, ['add', '--', changedFile]);
  await git(worktree, ['commit', '-m', 'feat: support coupon payment']);
  const headCommitSha = await git(worktree, ['rev-parse', 'HEAD']);
  await git(root, ['clone', '--bare', worktree, remote]);
  return {
    root,
    verifierTempRoot,
    remoteUrl: pathToFileURL(remote).toString(),
    branch,
    headCommitSha,
    changedFile,
  };
}

export async function destroyE2eGitFixture(fixture: E2eGitFixture | null): Promise<void> {
  if (fixture) await fs.rm(fixture.root, { recursive: true, force: true });
}

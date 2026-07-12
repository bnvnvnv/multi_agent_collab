import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface GitTestRepository {
  name: string;
  worktreePath: string;
  remotePath: string;
  remoteUrl: string;
  branch: string;
  baseCommitSha: string;
  headCommitSha: string;
  changedFile: string;
}

export interface GitTestFixture extends GitTestRepository {
  root: string;
  verifierTempRoot: string;
  repositoryId: string | null;
}

let currentFixture: GitTestFixture | null = null;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args[0]} failed: ${stderr.trim()}`));
        else resolve(stdout.trim());
      },
    );
  });
}

export async function createGitTestRepository(
  root: string,
  name: string,
  changedFile = 'src/modules/payment/pay.ts',
): Promise<GitTestRepository> {
  const worktreePath = path.join(root, `${name}-worktree`);
  const remotePath = path.join(root, `${name}.git`);
  await fs.mkdir(worktreePath, { recursive: true });
  await git(worktreePath, ['init', '--initial-branch=main']);
  await git(worktreePath, ['config', 'user.name', 'MAC Test Developer']);
  await git(worktreePath, ['config', 'user.email', 'developer@example.test']);
  await fs.writeFile(path.join(worktreePath, 'README.md'), '# Git verifier fixture\n', 'utf8');
  await git(worktreePath, ['add', '--', 'README.md']);
  await git(worktreePath, ['commit', '-m', 'chore: initialize verifier fixture']);
  const baseCommitSha = await git(worktreePath, ['rev-parse', 'HEAD']);
  const branch = 'feature/pay';
  await git(worktreePath, ['switch', '-c', branch]);
  const changedPath = path.join(worktreePath, changedFile);
  await fs.mkdir(path.dirname(changedPath), { recursive: true });
  await fs.writeFile(changedPath, 'export const verifiedPayment = true;\n', 'utf8');
  await git(worktreePath, ['add', '--', changedFile]);
  await git(worktreePath, ['commit', '-m', 'feat: add verified payment change']);
  const headCommitSha = await git(worktreePath, ['rev-parse', 'HEAD']);
  await git(root, ['clone', '--bare', worktreePath, remotePath]);
  return {
    name,
    worktreePath,
    remotePath,
    remoteUrl: pathToFileURL(remotePath).toString(),
    branch,
    baseCommitSha,
    headCommitSha,
    changedFile,
  };
}

export async function appendGitTestCommit(
  repository: GitTestRepository,
  changedFile: string,
  content: string,
  message: string,
): Promise<string> {
  const changedPath = path.join(repository.worktreePath, changedFile);
  await fs.mkdir(path.dirname(changedPath), { recursive: true });
  await fs.writeFile(changedPath, content, 'utf8');
  await git(repository.worktreePath, ['add', '--', changedFile]);
  await git(repository.worktreePath, ['commit', '-m', message]);
  await git(repository.worktreePath, [
    'push', '--force', repository.remotePath, `${repository.branch}:${repository.branch}`,
  ]);
  return git(repository.worktreePath, ['rev-parse', 'HEAD']);
}

export async function createGitTestFixture(): Promise<GitTestFixture> {
  if (currentFixture) await destroyGitTestFixture();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-git-test-'));
  const verifierTempRoot = path.join(root, 'verifier-temp');
  await fs.mkdir(verifierTempRoot, { mode: 0o700 });
  const repository = await createGitTestRepository(root, 'order-service');
  currentFixture = { root, verifierTempRoot, repositoryId: null, ...repository };
  return currentFixture;
}

export function getGitTestFixture(): GitTestFixture {
  if (!currentFixture) throw new Error('Git test fixture is not initialized');
  return currentFixture;
}

export function setGitTestRepositoryId(repositoryId: string): void {
  getGitTestFixture().repositoryId = repositoryId;
}

export async function destroyGitTestFixture(): Promise<void> {
  const fixture = currentFixture;
  currentFixture = null;
  if (fixture) await fs.rm(fixture.root, { recursive: true, force: true });
}

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRepositoryPathScope, repositoryPathScopeCoversFile } from '../../common/path-scope.js';

export const GIT_VERIFIER_VERSION = 'git-cli-v2';

const SHA_PATTERN = /^[0-9a-fA-F]{40,64}$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_REPOSITORY_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_COMMITS = 200;
const DEFAULT_MAX_CHANGED_FILES = 10_000;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MAX_QUEUE = 20;
const DEFAULT_QUEUE_TIMEOUT_MS = 10_000;

export interface VerifiedGitCommit {
  sha: string;
  message: string | null;
  authorName: string | null;
  committedAt: string | null;
}

export interface GitVerificationResult {
  refName: string;
  requestedHeadCommitSha: string;
  baseCommitSha: string | null;
  targetRefName: string;
  targetRefCommitSha: string;
  baselinePolicy: 'target_ref_merge_base';
  headCommitSha: string;
  treeSha: string;
  diffHash: string;
  changedFiles: string[];
  commits: VerifiedGitCommit[];
  verifierVersion: string;
}

export interface ChangedFileScopeEvidence {
  valid: boolean;
  noChangedFiles: boolean;
  taskPathScopes: string[];
  submittedPathScopes: string[];
  invalidTaskPathScopes: string[];
  invalidSubmittedPathScopes: string[];
  filesOutsideTaskPathScopes: string[];
  filesOutsideSubmittedPathScopes: string[];
}

/**
 * Relate Git-derived file facts to both immutable Task path scopes and the
 * submitter's path declarations. Missing or non-provable scope evidence fails closed.
 */
export function evaluateChangedFileScopeEvidence(input: {
  changedFiles: string[];
  taskPathScopes: string[];
  submittedPathScopes: string[];
}): ChangedFileScopeEvidence {
  const taskPathScopes = [...new Set(input.taskPathScopes)];
  const submittedPathScopes = [...new Set(input.submittedPathScopes)];
  const validTaskScopes = taskPathScopes.filter((scope) => parseRepositoryPathScope(scope));
  const validSubmittedScopes = submittedPathScopes.filter((scope) => parseRepositoryPathScope(scope));
  const filesOutsideTaskPathScopes = input.changedFiles.filter(
    (file) => !validTaskScopes.some((scope) => repositoryPathScopeCoversFile(scope, file)),
  );
  const filesOutsideSubmittedPathScopes = input.changedFiles.filter(
    (file) => !validSubmittedScopes.some((scope) => repositoryPathScopeCoversFile(scope, file)),
  );
  const noChangedFiles = input.changedFiles.length === 0;
  return {
    valid: !noChangedFiles
      && validTaskScopes.length > 0
      && validSubmittedScopes.length > 0
      && filesOutsideTaskPathScopes.length === 0
      && filesOutsideSubmittedPathScopes.length === 0,
    noChangedFiles,
    taskPathScopes,
    submittedPathScopes,
    invalidTaskPathScopes: taskPathScopes.filter((scope) => !parseRepositoryPathScope(scope)),
    invalidSubmittedPathScopes: submittedPathScopes.filter((scope) => !parseRepositoryPathScope(scope)),
    filesOutsideTaskPathScopes,
    filesOutsideSubmittedPathScopes,
  };
}

export class GitVerificationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

interface Limits {
  timeoutMs: number;
  totalTimeoutMs: number;
  maxRepositoryBytes: number;
  maxDiffBytes: number;
  maxOutputBytes: number;
  maxCommits: number;
  maxChangedFiles: number;
  maxConcurrency: number;
  maxQueue: number;
  queueTimeoutMs: number;
}

interface SafeRemote {
  remote: string;
  policy: 'https_allowlist' | 'local_test_only';
  curlResolve: string | null;
}

function positiveEnv(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new GitVerificationError('GIT_VERIFIER_CONFIGURATION_ERROR', `${name} 配置无效`);
  }
  return value;
}

function limits(): Limits {
  return {
    timeoutMs: positiveEnv('GIT_VERIFIER_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1_000, 300_000),
    totalTimeoutMs: positiveEnv(
      'GIT_VERIFIER_TOTAL_TIMEOUT_MS', DEFAULT_TOTAL_TIMEOUT_MS, 5_000, 600_000,
    ),
    maxRepositoryBytes: positiveEnv(
      'GIT_VERIFIER_MAX_REPOSITORY_BYTES', DEFAULT_MAX_REPOSITORY_BYTES, 1_048_576, 2_147_483_647,
    ),
    maxDiffBytes: positiveEnv('GIT_VERIFIER_MAX_DIFF_BYTES', DEFAULT_MAX_DIFF_BYTES, 1_024, 268_435_456),
    maxOutputBytes: positiveEnv('GIT_VERIFIER_MAX_OUTPUT_BYTES', DEFAULT_MAX_OUTPUT_BYTES, 1_024, 268_435_456),
    maxCommits: positiveEnv('GIT_VERIFIER_MAX_COMMITS', DEFAULT_MAX_COMMITS, 1, 10_000),
    maxChangedFiles: positiveEnv('GIT_VERIFIER_MAX_CHANGED_FILES', DEFAULT_MAX_CHANGED_FILES, 1, 100_000),
    maxConcurrency: positiveEnv('GIT_VERIFIER_MAX_CONCURRENCY', DEFAULT_MAX_CONCURRENCY, 1, 32),
    maxQueue: positiveEnv('GIT_VERIFIER_MAX_QUEUE', DEFAULT_MAX_QUEUE, 0, 1_000),
    queueTimeoutMs: positiveEnv(
      'GIT_VERIFIER_QUEUE_TIMEOUT_MS', DEFAULT_QUEUE_TIMEOUT_MS, 100, 120_000,
    ),
  };
}

const nonPublicIpv4Networks = new net.BlockList();
const nonPublicIpv6Networks = new net.BlockList();
const globalIpv6Networks = new net.BlockList();
globalIpv6Networks.addSubnet('2000::', 3, 'ipv6');
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonPublicIpv4Networks.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001:10::', 28], ['2001:db8::', 32], ['fc00::', 7],
  ['fe80::', 10], ['ff00::', 8],
] as const) nonPublicIpv6Networks.addSubnet(network, prefix, 'ipv6');

/** Only globally routable addresses may back an HTTPS Git remote. */
export function isPublicNetworkAddress(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0];
  const kind = net.isIP(normalized);
  if (kind === 4) return !nonPublicIpv4Networks.check(normalized, 'ipv4');
  if (kind === 6) {
    return globalIpv6Networks.check(normalized, 'ipv6')
      && !nonPublicIpv6Networks.check(normalized, 'ipv6');
  }
  return false;
}

/** http.curloptResolve was added in Git 2.37; older clients silently ignore the key. */
export function gitVersionSupportsPinnedDns(versionOutput: string): boolean {
  const match = versionOutput.match(/git version (\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!match) return false;
  const version = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  const minimum = [2, 37, 0];
  for (let index = 0; index < minimum.length; index += 1) {
    if (version[index] > minimum[index]) return true;
    if (version[index] < minimum[index]) return false;
  }
  return true;
}

let pinnedDnsCapability: Promise<void> | null = null;

async function requirePinnedDnsCapableGit(): Promise<void> {
  pinnedDnsCapability ??= new Promise<void>((resolve, reject) => {
    execFile('git', ['version'], { timeout: 5_000, encoding: 'utf8' }, (error, stdout) => {
      if (!error && gitVersionSupportsPinnedDns(stdout)) {
        resolve();
        return;
      }
      reject(new GitVerificationError(
        'GIT_VERIFIER_CONFIGURATION_ERROR',
        'HTTPS Git 验证需要 Git 2.37+ 以固定 DNS 解析结果',
      ));
    });
  });
  return pinnedDnsCapability;
}

function httpsAllowlist(): Set<string> {
  return new Set(
    (process.env.GIT_VERIFIER_HTTPS_ALLOWLIST ?? '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** Validate transport and allowlist before any Git process receives the URL. */
export async function validateRepositoryRemote(gitUrl: string, resolveDns = true): Promise<SafeRemote> {
  const value = gitUrl.trim();
  const localCandidate = value.startsWith('file:') || path.isAbsolute(value);
  if (localCandidate) {
    if (process.env.GIT_VERIFIER_ALLOW_LOCAL !== 'true') {
      throw new GitVerificationError('GIT_URL_NOT_ALLOWED', '本地 Git remote 仅允许在显式测试模式使用');
    }
    const configuredRoot = process.env.GIT_VERIFIER_LOCAL_ROOT?.trim();
    if (!configuredRoot) {
      throw new GitVerificationError('GIT_VERIFIER_CONFIGURATION_ERROR', '本地测试模式缺少 GIT_VERIFIER_LOCAL_ROOT');
    }
    let candidate: string;
    try {
      if (value.startsWith('file:')) {
        const parsed = new URL(value);
        if (parsed.protocol !== 'file:' || (parsed.hostname && parsed.hostname !== 'localhost')) {
          throw new Error('invalid file URL');
        }
        candidate = fileURLToPath(parsed);
      } else {
        candidate = value;
      }
      const [root, remote] = await Promise.all([fs.realpath(configuredRoot), fs.realpath(candidate)]);
      if (!isInside(root, remote)) {
        throw new GitVerificationError('GIT_URL_NOT_ALLOWED', '本地 Git remote 超出允许根目录');
      }
      const stat = await fs.stat(remote);
      if (!stat.isDirectory()) throw new Error('remote is not a directory');
      return { remote, policy: 'local_test_only', curlResolve: null };
    } catch (error) {
      if (error instanceof GitVerificationError) throw error;
      throw new GitVerificationError('GIT_URL_NOT_ALLOWED', '本地 Git remote 不存在或格式无效');
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new GitVerificationError('GIT_URL_NOT_ALLOWED', 'Git remote 必须是 allowlist 内的 HTTPS URL');
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || (parsed.port && parsed.port !== '443')
    || parsed.hash
    || parsed.search
  ) {
    throw new GitVerificationError('GIT_URL_NOT_ALLOWED', 'Git remote 仅允许无凭证的 HTTPS URL');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!httpsAllowlist().has(hostname)) {
    throw new GitVerificationError('GIT_URL_NOT_ALLOWED', 'Git remote 主机不在 GIT_VERIFIER_HTTPS_ALLOWLIST', {
      hostname,
    });
  }
  let curlResolve: string | null = null;
  if (resolveDns) {
    let addresses: Array<{ address: string }>;
    try {
      addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new GitVerificationError('GIT_REMOTE_UNREACHABLE', 'Git remote 主机无法解析');
    }
    if (!addresses.length || addresses.some(({ address }) => !isPublicNetworkAddress(address))) {
      throw new GitVerificationError('GIT_URL_NOT_ALLOWED', 'Git remote 解析到非公网地址');
    }
    const pinnedAddress = [...new Set(addresses.map(({ address }) => address.toLowerCase()))].sort()[0];
    const curlAddress = net.isIP(pinnedAddress) === 6 ? `[${pinnedAddress}]` : pinnedAddress;
    // CURLOPT_RESOLVE keeps TLS SNI/certificate validation on hostname while removing DNS TOCTOU.
    curlResolve = `${hostname}:443:${curlAddress}`;
  }
  return { remote: parsed.toString(), policy: 'https_allowlist', curlResolve };
}

export async function repositoryVerifierConfig(gitUrl: string): Promise<Record<string, unknown>> {
  const safe = await validateRepositoryRemote(gitUrl, false);
  const configured = limits();
  return {
    transportPolicy: safe.policy,
    verifierVersion: GIT_VERIFIER_VERSION,
    timeoutMs: configured.timeoutMs,
    totalTimeoutMs: configured.totalTimeoutMs,
    maxRepositoryBytes: configured.maxRepositoryBytes,
    maxDiffBytes: configured.maxDiffBytes,
    maxCommits: configured.maxCommits,
    maxConcurrency: configured.maxConcurrency,
  };
}

function assertObjectId(value: string, field: string): string {
  const normalized = value.trim().toLowerCase();
  if (!SHA_PATTERN.test(normalized)) {
    throw new GitVerificationError('GIT_INVALID_OBJECT_ID', `${field} 必须是完整 Git object id`);
  }
  return normalized;
}

function assertBranch(branch: string): string {
  const value = branch.trim();
  if (
    !value
    || value.length > 240
    || value.startsWith('-')
    || value.startsWith('/')
    || value.endsWith('/')
    || value.endsWith('.')
    || value.includes('..')
    || value.includes('@{')
    || /[\x00-\x20~^:?*[\\]/.test(value)
    || value.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
  ) {
    throw new GitVerificationError('GIT_INVALID_REF', 'branch 不是安全的 Git branch 名称');
  }
  return value;
}

function gitEnvironment(home: string, policy: SafeRemote['policy']): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS: '/bin/false',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PROTOCOL_FROM_USER: '0',
    GIT_ALLOW_PROTOCOL: policy === 'local_test_only' ? 'file' : 'https',
  };
}

interface GitCommandOptions {
  cwd?: string;
  maxBuffer?: number;
  timeoutMs: number;
  deadlineAt: number;
  env: NodeJS.ProcessEnv;
  curlResolve?: string | null;
  allowExitCodeOne?: boolean;
}

interface GitCommandResult {
  stdout: Buffer;
  exitCode: number;
}

function runGit(args: string[], options: GitCommandOptions): Promise<GitCommandResult> {
  const remainingMs = options.deadlineAt - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(new GitVerificationError('GIT_VERIFICATION_TIMEOUT', 'Git 验证超过总时限'));
  }
  const baseArgs = [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'submodule.recurse=false',
    '-c', 'filter.lfs.smudge=',
    '-c', 'filter.lfs.required=false',
    '-c', 'http.followRedirects=false',
    ...(options.curlResolve ? ['-c', `http.curloptResolve=${options.curlResolve}`] : []),
    '-c', `protocol.file.allow=${options.env.GIT_ALLOW_PROTOCOL === 'file' ? 'always' : 'never'}`,
    ...args,
  ];
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      baseArgs,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: Math.max(1, Math.min(options.timeoutMs, remainingMs)),
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_OUTPUT_BYTES,
        encoding: 'buffer',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const exitCode = typeof (error as NodeJS.ErrnoException & { code?: number } | null)?.code === 'number'
          ? ((error as unknown as { code: number }).code)
          : 0;
        if (!error || (options.allowExitCodeOne && exitCode === 1)) {
          resolve({ stdout: stdout as Buffer, exitCode });
          return;
        }
        const killed = (error as unknown as { killed?: boolean }).killed;
        const timedOut = killed || Date.now() >= options.deadlineAt;
        const code = timedOut ? 'GIT_VERIFICATION_TIMEOUT' : 'GIT_COMMAND_FAILED';
        const diagnostic = (stderr as Buffer | undefined)?.toString('utf8').trim().slice(0, 1_000);
        reject(new GitVerificationError(code, timedOut ? 'Git 验证超时' : 'Git 无法验证指定 remote/ref', {
          ...(diagnostic ? { diagnostic } : {}),
        }));
      },
    );
  });
}

interface VerificationWaiter {
  resolve: (release: () => void) => void;
  reject: (error: GitVerificationError) => void;
  timer: NodeJS.Timeout;
}

let activeVerifications = 0;
const verificationWaiters: VerificationWaiter[] = [];

function releaseVerificationSlot(): void {
  activeVerifications = Math.max(0, activeVerifications - 1);
  const next = verificationWaiters.shift();
  if (!next) return;
  clearTimeout(next.timer);
  activeVerifications += 1;
  let released = false;
  next.resolve(() => {
    if (released) return;
    released = true;
    releaseVerificationSlot();
  });
}

async function acquireVerificationSlot(configured: Limits): Promise<() => void> {
  if (activeVerifications < configured.maxConcurrency) {
    activeVerifications += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseVerificationSlot();
    };
  }
  if (verificationWaiters.length >= configured.maxQueue) {
    throw new GitVerificationError('GIT_VERIFIER_BUSY', 'Git 验证队列已满，请稍后重试', {
      active: activeVerifications,
      queued: verificationWaiters.length,
    });
  }
  return new Promise<() => void>((resolve, reject) => {
    const waiter = {} as VerificationWaiter;
    waiter.resolve = resolve;
    waiter.reject = reject;
    waiter.timer = setTimeout(() => {
      const index = verificationWaiters.indexOf(waiter);
      if (index >= 0) verificationWaiters.splice(index, 1);
      reject(new GitVerificationError('GIT_VERIFIER_BUSY', '等待 Git 验证资源超时，请稍后重试'));
    }, configured.queueTimeoutMs);
    waiter.timer.unref();
    verificationWaiters.push(waiter);
  });
}

async function directorySize(root: string, limit: number): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop()!;
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const candidate = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(candidate);
      else if (entry.isFile()) {
        total += (await fs.stat(candidate)).size;
        if (total > limit) {
          throw new GitVerificationError('GIT_REPOSITORY_TOO_LARGE', 'Git fetch 超过仓库大小限制', {
            maxRepositoryBytes: limit,
          });
        }
      } else if (entry.isSymbolicLink()) {
        throw new GitVerificationError('GIT_UNSAFE_REPOSITORY', 'Git 临时目录包含符号链接');
      }
    }
  }
  return total;
}

function lines(buffer: Buffer): string[] {
  return buffer.toString('utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function parseChangedFiles(output: Buffer, maximum: number): string[] {
  const decoded = output.toString('utf8');
  if (decoded.includes('\uFFFD')) {
    throw new GitVerificationError('GIT_UNSUPPORTED_PATH_ENCODING', 'Git diff 包含非 UTF-8 文件路径');
  }
  const files = decoded.split('\0').filter(Boolean);
  if (files.length > maximum) {
    throw new GitVerificationError('GIT_TOO_MANY_CHANGED_FILES', 'Git diff 文件数超过限制', {
      maxChangedFiles: maximum,
    });
  }
  for (const file of files) {
    if (file.length > 4_096 || path.isAbsolute(file) || file.split('/').includes('..')) {
      throw new GitVerificationError('GIT_UNSAFE_CHANGED_PATH', 'Git diff 包含不安全文件路径');
    }
  }
  return [...new Set(files)].sort();
}

async function commitMetadata(
  gitDir: string,
  shas: string[],
  options: GitCommandOptions,
): Promise<VerifiedGitCommit[]> {
  const commits: VerifiedGitCommit[] = [];
  for (const sha of shas) {
    const metadata = (
      await runGit(['--git-dir', gitDir, 'show', '-s', '--format=%H%x00%s%x00%an%x00%aI', sha], options)
    ).stdout.toString('utf8').replace(/\r?\n$/, '').split('\0');
    if (metadata.length !== 4 || metadata[0].toLowerCase() !== sha) {
      throw new GitVerificationError('GIT_METADATA_INVALID', 'Git commit metadata 无法解析');
    }
    commits.push({
      sha,
      message: metadata[1] || null,
      authorName: metadata[2] || null,
      committedAt: metadata[3] || null,
    });
  }
  return commits;
}

export async function verifyGitReference(input: {
  gitUrl: string;
  branch: string;
  targetBranch: string;
  headCommitSha: string;
}): Promise<GitVerificationResult> {
  const configured = limits();
  const branch = assertBranch(input.branch);
  const targetBranch = assertBranch(input.targetBranch);
  if (branch === targetBranch) {
    throw new GitVerificationError(
      'GIT_TARGET_BRANCH_CONFLICT',
      'ChangeSet source branch 不能与仓库受信目标分支相同',
      { branch, targetBranch },
    );
  }
  const requestedHead = assertObjectId(input.headCommitSha, 'headCommitSha');
  const safeRemote = await validateRepositoryRemote(input.gitUrl, true);
  if (safeRemote.policy === 'https_allowlist') await requirePinnedDnsCapableGit();
  const configuredTempRoot = process.env.GIT_VERIFIER_TEMP_ROOT?.trim();
  if (configuredTempRoot) await fs.mkdir(configuredTempRoot, { recursive: true, mode: 0o700 });
  const temp = await fs.mkdtemp(path.join(configuredTempRoot ?? os.tmpdir(), 'mac-git-verify-'));
  const gitDir = path.join(temp, 'repository.git');
  const home = path.join(temp, 'home');
  await fs.mkdir(home, { mode: 0o700 });
  const commandOptions: GitCommandOptions = {
    env: gitEnvironment(home, safeRemote.policy),
    timeoutMs: configured.timeoutMs,
    deadlineAt: Number.MAX_SAFE_INTEGER,
    maxBuffer: configured.maxOutputBytes,
    curlResolve: safeRemote.curlResolve,
  };
  const refName = `refs/heads/${branch}`;
  const remoteRef = `refs/remotes/origin/${branch}`;
  const targetRefName = `refs/heads/${targetBranch}`;
  const remoteTargetRef = `refs/remotes/target/${targetBranch}`;
  let releaseSlot: (() => void) | null = null;

  try {
    releaseSlot = await acquireVerificationSlot(configured);
    commandOptions.deadlineAt = Date.now() + configured.totalTimeoutMs;
    if (safeRemote.policy === 'local_test_only') {
      const bare = (
        await runGit(['--git-dir', safeRemote.remote, 'rev-parse', '--is-bare-repository'], commandOptions)
      ).stdout.toString('utf8').trim();
      if (bare !== 'true') throw new GitVerificationError('GIT_URL_NOT_ALLOWED', '本地测试 remote 必须是 bare repository');
    }
    await runGit(['init', '--bare', gitDir], commandOptions);
    await runGit(['--git-dir', gitDir, 'remote', 'add', 'origin', safeRemote.remote], commandOptions);
    try {
      await runGit([
        '--git-dir', gitDir,
        'fetch', '--no-tags', '--force', '--prune', '--depth=1',
        'origin', `+${targetRefName}:${remoteTargetRef}`,
      ], commandOptions);
    } catch (error) {
      if (error instanceof GitVerificationError) {
        if (['GIT_VERIFICATION_TIMEOUT', 'GIT_VERIFIER_BUSY'].includes(error.code)) throw error;
        throw new GitVerificationError('GIT_TARGET_REF_NOT_FOUND', '仓库受信目标分支无法获取', { targetBranch });
      }
      throw error;
    }
    try {
      await runGit([
        '--git-dir', gitDir,
        'fetch', '--no-tags', '--force', '--prune', `--depth=${configured.maxCommits + 1}`,
        'origin', `+${refName}:${remoteRef}`,
      ], commandOptions);
    } catch (error) {
      if (error instanceof GitVerificationError) {
        if (['GIT_VERIFICATION_TIMEOUT', 'GIT_VERIFIER_BUSY'].includes(error.code)) throw error;
        throw new GitVerificationError('GIT_BRANCH_NOT_FOUND', '指定 branch 无法从仓库远端获取', { branch });
      }
      throw error;
    }
    await directorySize(gitDir, configured.maxRepositoryBytes);

    const remoteHead = lines((await runGit(['--git-dir', gitDir, 'rev-parse', remoteRef], commandOptions)).stdout)[0];
    const targetRefCommit = lines(
      (await runGit(['--git-dir', gitDir, 'rev-parse', remoteTargetRef], commandOptions)).stdout,
    )[0]?.toLowerCase();
    if (!targetRefCommit || !SHA_PATTERN.test(targetRefCommit)) {
      throw new GitVerificationError('GIT_METADATA_INVALID', '受信目标分支 OID 无法解析');
    }
    let head: string;
    try {
      head = lines((await runGit(['--git-dir', gitDir, 'rev-parse', `${requestedHead}^{commit}`], commandOptions)).stdout)[0];
    } catch {
      const remoteHeads = lines(
        (await runGit(['--git-dir', gitDir, 'ls-remote', '--heads', 'origin'], commandOptions)).stdout,
      );
      if (remoteHeads.some((line) => line.split(/\s+/)[0]?.toLowerCase() === requestedHead)) {
        throw new GitVerificationError('GIT_BRANCH_MISMATCH', 'headCommitSha 属于该仓库的其他 branch', { branch });
      }
      throw new GitVerificationError('GIT_HEAD_NOT_FOUND', 'headCommitSha 不存在于指定仓库/branch');
    }
    if (!head || head.toLowerCase() !== requestedHead) {
      throw new GitVerificationError('GIT_HEAD_NOT_FOUND', 'headCommitSha 未解析为指定 commit');
    }
    if (remoteHead?.toLowerCase() !== head.toLowerCase()) {
      throw new GitVerificationError('GIT_HEAD_NOT_BRANCH_TIP', 'headCommitSha 必须是指定远端 source branch 的当前 tip', {
        branch,
        remoteHead: remoteHead?.toLowerCase() ?? null,
      });
    }
    const reachable = lines(
      (await runGit(['--git-dir', gitDir, 'rev-list', `--max-count=${configured.maxCommits + 1}`, remoteHead], commandOptions)).stdout,
    ).map((sha) => sha.toLowerCase());
    if (!reachable.includes(head.toLowerCase())) {
      throw new GitVerificationError('GIT_HEAD_NOT_REACHABLE', 'headCommitSha 不可从指定远端 branch 到达', {
        branch,
      });
    }

    let base: string | null;
    try {
      base = lines(
        (await runGit(['--git-dir', gitDir, 'merge-base', targetRefCommit, head], commandOptions)).stdout,
      )[0]?.toLowerCase() ?? null;
    } catch (error) {
      if (error instanceof GitVerificationError && error.code === 'GIT_VERIFICATION_TIMEOUT') throw error;
      base = null;
    }
    if (!base) {
      throw new GitVerificationError('GIT_BASELINE_NOT_FOUND', 'source branch 与受信目标分支没有可验证 merge-base', {
        targetBranch,
        targetRefCommit,
      });
    }
    if (base === head) throw new GitVerificationError('GIT_EMPTY_RANGE', 'baseCommitSha 与 headCommitSha 不能相同');

    const range = `${base}..${head}`;
    const commitShas = lines(
      (await runGit(['--git-dir', gitDir, 'rev-list', '--reverse', '--topo-order', range], commandOptions)).stdout,
    ).map((sha) => sha.toLowerCase());
    if (!commitShas.length) throw new GitVerificationError('GIT_EMPTY_RANGE', 'Git 变更范围不包含 commit');
    if (commitShas.length > configured.maxCommits) {
      throw new GitVerificationError('GIT_TOO_MANY_COMMITS', 'Git 变更范围 commit 数超过限制', {
        maxCommits: configured.maxCommits,
      });
    }

    const changedArgs = ['--git-dir', gitDir, 'diff', '--name-only', '-z', '--no-renames', base, head];
    const changedFiles = parseChangedFiles(
      (await runGit(changedArgs, commandOptions)).stdout,
      configured.maxChangedFiles,
    );
    const diffArgs = ['--git-dir', gitDir, 'diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', base, head];
    let diff: Buffer;
    try {
      diff = (
        await runGit(diffArgs, { ...commandOptions, maxBuffer: configured.maxDiffBytes })
      ).stdout;
    } catch (error) {
      if (error instanceof GitVerificationError && error.code === 'GIT_COMMAND_FAILED') {
        throw new GitVerificationError('GIT_DIFF_TOO_LARGE', 'Git diff 超过大小限制', {
          maxDiffBytes: configured.maxDiffBytes,
        });
      }
      throw error;
    }
    if (diff.length > configured.maxDiffBytes) {
      throw new GitVerificationError('GIT_DIFF_TOO_LARGE', 'Git diff 超过大小限制', {
        maxDiffBytes: configured.maxDiffBytes,
      });
    }
    const treeSha = lines((await runGit(['--git-dir', gitDir, 'rev-parse', `${head}^{tree}`], commandOptions)).stdout)[0];
    const commits = await commitMetadata(gitDir, commitShas, commandOptions);
    return {
      refName,
      requestedHeadCommitSha: requestedHead,
      baseCommitSha: base,
      targetRefName,
      targetRefCommitSha: targetRefCommit,
      baselinePolicy: 'target_ref_merge_base',
      headCommitSha: head.toLowerCase(),
      treeSha: treeSha.toLowerCase(),
      diffHash: `sha256:${crypto.createHash('sha256').update(diff).digest('hex')}`,
      changedFiles,
      commits,
      verifierVersion: GIT_VERIFIER_VERSION,
    };
  } finally {
    try {
      await fs.rm(temp, { recursive: true, force: true });
    } finally {
      releaseSlot?.();
    }
  }
}

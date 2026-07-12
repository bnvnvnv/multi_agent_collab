import { describe, expect, it } from 'vitest';
import {
  evaluateChangedFileScopeEvidence,
  isPublicNetworkAddress,
  validateRepositoryRemote,
} from './git-verifier.js';

describe('Git verifier network boundary', () => {
  it('rejects private, reserved, and IPv4-mapped IPv6 addresses', () => {
    for (const address of [
      '127.0.0.1',
      '169.254.169.254',
      '172.31.1.2',
      '100.64.0.1',
      '192.0.2.1',
      '::1',
      'fc00::1',
      'fe80::1',
      '2001:db8::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
    ]) expect(isPublicNetworkAddress(address), address).toBe(false);
  });

  it('accepts representative globally routable IPv4 and IPv6 addresses', () => {
    expect(isPublicNetworkAddress('8.8.8.8')).toBe(true);
    expect(isPublicNetworkAddress('2606:4700:4700::1111')).toBe(true);
  });

  it('rejects query credentials before invoking Git', async () => {
    const previous = process.env.GIT_VERIFIER_HTTPS_ALLOWLIST;
    process.env.GIT_VERIFIER_HTTPS_ALLOWLIST = 'example.com';
    try {
      await expect(validateRepositoryRemote('https://example.com/repo.git?token=secret', false)).rejects.toMatchObject({
        code: 'GIT_URL_NOT_ALLOWED',
      });
    } finally {
      if (previous === undefined) delete process.env.GIT_VERIFIER_HTTPS_ALLOWLIST;
      else process.env.GIT_VERIFIER_HTTPS_ALLOWLIST = previous;
    }
  });
});

describe('Git verifier changed-file scope evidence', () => {
  it('requires every trusted file to be covered by both Task and submitted path scopes', () => {
    expect(evaluateChangedFileScopeEvidence({
      changedFiles: ['handoff_validator/cli.py', 'tests/test_cli.py'],
      taskPathScopes: ['handoff_validator/**', 'tests/*'],
      submittedPathScopes: ['handoff_validator/**', 'tests/**'],
    })).toMatchObject({
      valid: true,
      filesOutsideTaskPathScopes: [],
      filesOutsideSubmittedPathScopes: [],
    });

    expect(evaluateChangedFileScopeEvidence({
      changedFiles: ['src/allowed.ts', 'secrets/outside.ts'],
      taskPathScopes: ['src/**'],
      submittedPathScopes: ['src/**'],
    })).toMatchObject({
      valid: false,
      filesOutsideTaskPathScopes: ['secrets/outside.ts'],
      filesOutsideSubmittedPathScopes: ['secrets/outside.ts'],
    });
  });

  it('fails closed when file or scope evidence is empty or uses unsupported interior globs', () => {
    expect(evaluateChangedFileScopeEvidence({
      changedFiles: [], taskPathScopes: ['src/**'], submittedPathScopes: ['src/**'],
    })).toMatchObject({ valid: false, noChangedFiles: true });
    expect(evaluateChangedFileScopeEvidence({
      changedFiles: ['src/a.ts'], taskPathScopes: [], submittedPathScopes: ['src/**'],
    }).valid).toBe(false);
    expect(evaluateChangedFileScopeEvidence({
      changedFiles: ['src/a.ts'], taskPathScopes: ['src/**'], submittedPathScopes: [],
    }).valid).toBe(false);
    expect(evaluateChangedFileScopeEvidence({
      changedFiles: ['src/a.ts'], taskPathScopes: ['src/*/a.ts'], submittedPathScopes: ['src/**'],
    })).toMatchObject({ valid: false, invalidTaskPathScopes: ['src/*/a.ts'] });
    expect(evaluateChangedFileScopeEvidence({
      changedFiles: ['src/a.ts'], taskPathScopes: ['src/*/*'], submittedPathScopes: ['src/**'],
    })).toMatchObject({ valid: false, invalidTaskPathScopes: ['src/*/*'] });
    expect(evaluateChangedFileScopeEvidence({
      changedFiles: ['src/a.ts'], taskPathScopes: ['src/**/**'], submittedPathScopes: ['src/**'],
    })).toMatchObject({ valid: false, invalidTaskPathScopes: ['src/**/**'] });
  });
});

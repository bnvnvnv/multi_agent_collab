import { describe, expect, it } from 'vitest';
import {
  decryptEnvironmentCredentials,
  encryptEnvironmentCredentials,
  getTestEnvironmentCapability,
  requireTestEnvironmentProvider,
} from './capability.js';

describe('测试环境 provider 能力检测', () => {
  it('TEST_ENV_PROVIDER 缺失或空白时报告未配置', () => {
    expect(getTestEnvironmentCapability({})).toEqual({
      capability: 'test_environment_operations',
      configurationKey: 'TEST_ENV_PROVIDER',
      requestedProvider: null,
      configured: false,
      available: false,
      reason: 'provider_not_configured',
    });
    expect(getTestEnvironmentCapability({ TEST_ENV_PROVIDER: '   ' }).reason).toBe('provider_not_configured');
  });

  it('未知 provider 不会重新启用元数据模拟', () => {
    const capability = getTestEnvironmentCapability({ TEST_ENV_PROVIDER: 'docker' });
    expect(capability).toMatchObject({
      requestedProvider: 'docker',
      configured: true,
      available: false,
      reason: 'provider_not_implemented',
    });
    expect(() => requireTestEnvironmentProvider({ TEST_ENV_PROVIDER: 'docker' })).toThrowError(
      expect.objectContaining({
        code: 'CAPABILITY_NOT_CONFIGURED',
        httpStatus: 501,
        details: expect.objectContaining({
          requestedProvider: 'docker',
          reason: 'provider_not_implemented',
        }),
      }),
    );
  });

  it('docker-postgres 只有在 32 字节凭证加密密钥存在时才可用', () => {
    expect(getTestEnvironmentCapability({ TEST_ENV_PROVIDER: 'docker-postgres' })).toMatchObject({
      available: false,
      reason: 'encryption_key_missing',
    });
    expect(getTestEnvironmentCapability({
      TEST_ENV_PROVIDER: 'docker-postgres',
      TEST_ENV_ENCRYPTION_KEY: 'invalid',
    })).toMatchObject({ available: false, reason: 'encryption_key_invalid' });
    expect(getTestEnvironmentCapability({
      TEST_ENV_PROVIDER: 'docker-postgres',
      TEST_ENV_ENCRYPTION_KEY: '11'.repeat(32),
    })).toMatchObject({ available: true, reason: 'provider_ready' });
  });

  it('环境凭证使用 environment/generation 作为 AES-GCM 绑定上下文', () => {
    const env = { TEST_ENV_ENCRYPTION_KEY: '22'.repeat(32) };
    const encrypted = encryptEnvironmentCredentials('env-1', 3, { database: { username: 'u', password: 'p' } }, env);
    expect(JSON.stringify(encrypted)).not.toContain('"p"');
    expect(decryptEnvironmentCredentials('env-1', 3, encrypted, env)).toEqual({
      database: { username: 'u', password: 'p' },
    });
    expect(() => decryptEnvironmentCredentials('env-1', 4, encrypted, env)).toThrow('无法解密');
  });
});

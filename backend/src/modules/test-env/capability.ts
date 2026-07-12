import crypto from 'node:crypto';
import { Errors } from '../../common/errors.js';
import { DockerPostgresProvider } from './docker-postgres-provider.js';

export const TEST_ENV_PROVIDER_ENV = 'TEST_ENV_PROVIDER';
export const TEST_ENV_ENCRYPTION_KEY_ENV = 'TEST_ENV_ENCRYPTION_KEY';
export const DOCKER_POSTGRES_PROVIDER = 'docker-postgres';

export interface TestEnvironmentCapability {
  capability: 'test_environment_operations';
  configurationKey: typeof TEST_ENV_PROVIDER_ENV;
  requestedProvider: string | null;
  configured: boolean;
  available: boolean;
  reason: 'provider_ready' | 'provider_not_configured' | 'provider_not_implemented' | 'encryption_key_missing' | 'encryption_key_invalid';
}

type TestEnvironmentProviderEnv = Partial<
  Pick<NodeJS.ProcessEnv, typeof TEST_ENV_PROVIDER_ENV | typeof TEST_ENV_ENCRYPTION_KEY_ENV>
>;

let provider: DockerPostgresProvider | null = null;

function parseEncryptionKey(raw: string | undefined): Buffer | null {
  if (!raw?.trim()) return null;
  const value = raw.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  return key.length === 32 ? key : null;
}

export function getTestEnvironmentCapability(
  env: TestEnvironmentProviderEnv = process.env,
): TestEnvironmentCapability {
  const requestedProvider = env[TEST_ENV_PROVIDER_ENV]?.trim() || null;
  let reason: TestEnvironmentCapability['reason'];
  if (!requestedProvider) reason = 'provider_not_configured';
  else if (requestedProvider !== DOCKER_POSTGRES_PROVIDER) reason = 'provider_not_implemented';
  else if (!env[TEST_ENV_ENCRYPTION_KEY_ENV]?.trim()) reason = 'encryption_key_missing';
  else if (!parseEncryptionKey(env[TEST_ENV_ENCRYPTION_KEY_ENV])) reason = 'encryption_key_invalid';
  else reason = 'provider_ready';
  return {
    capability: 'test_environment_operations',
    configurationKey: TEST_ENV_PROVIDER_ENV,
    requestedProvider,
    configured: requestedProvider !== null,
    available: reason === 'provider_ready',
    reason,
  };
}

export function requireTestEnvironmentProvider(
  env: TestEnvironmentProviderEnv = process.env,
): DockerPostgresProvider {
  const capability = getTestEnvironmentCapability(env);
  if (!capability.available) {
    throw Errors.capabilityNotConfigured('test_environment_operations', {
      configurationKey: capability.configurationKey,
      requestedProvider: capability.requestedProvider,
      configured: capability.configured,
      reason: capability.reason,
      encryptionKeyConfiguration: TEST_ENV_ENCRYPTION_KEY_ENV,
    });
  }
  provider ??= new DockerPostgresProvider();
  return provider;
}

export function encryptEnvironmentCredentials(
  environmentId: string,
  generation: number,
  value: unknown,
  env: TestEnvironmentProviderEnv = process.env,
): { ciphertext: string; iv: string; tag: string } {
  const key = parseEncryptionKey(env[TEST_ENV_ENCRYPTION_KEY_ENV]);
  if (!key) throw Errors.serverConfiguration('测试环境凭证加密密钥缺失或无效');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${environmentId}:${generation}`));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

export function decryptEnvironmentCredentials<T>(
  environmentId: string,
  generation: number,
  encrypted: { ciphertext: string; iv: string; tag: string },
  env: TestEnvironmentProviderEnv = process.env,
): T {
  const key = parseEncryptionKey(env[TEST_ENV_ENCRYPTION_KEY_ENV]);
  if (!key) throw Errors.serverConfiguration('测试环境凭证加密密钥缺失或无效');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'));
    decipher.setAAD(Buffer.from(`${environmentId}:${generation}`));
    decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
    return JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(encrypted.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8'),
    ) as T;
  } catch {
    throw Errors.serverConfiguration('测试环境凭证无法解密', { environmentId, generation });
  }
}

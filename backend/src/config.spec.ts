import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.js';

const productionEnvironment = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://collab:secret@postgres:5432/collab',
  PUBLIC_ORIGIN: 'http://localhost:5173',
  SESSION_COOKIE_SECURE: 'false',
  TRUST_PROXY_HOPS: '1',
  BOOTSTRAP_TOKEN: 'bootstrap-token-at-least-thirty-two-characters',
  IDEMPOTENCY_ENCRYPTION_KEY: '11'.repeat(32),
  RATE_LIMIT_HMAC_KEY: '22'.repeat(32),
  SEED: 'false',
} as const;

describe('startup configuration', () => {
  it('defaults seed and local HTTP cookies to false', () => {
    const config = parseConfig({ NODE_ENV: 'development' });

    expect(config.seed).toBe(false);
    expect(config.sessionCookieSecure).toBe(false);
    expect(config.port).toBe(3000);
    expect(config.trustProxyHops).toBe(0);
    expect(config.logRequests).toBe(false);
    expect(config.rateLimitRegistrationLimit).toBe(5);
    expect(config.rateLimitRegistrationWindowSeconds).toBe(3_600);
    expect(config.rateLimitLoginFailureLimit).toBe(20);
  });

  it('accepts an explicit production HTTP-local deployment contract', () => {
    const config = parseConfig(productionEnvironment);

    expect(config.publicOrigin).toBe('http://localhost:5173');
    expect(config.sessionCookieSecure).toBe(false);
    expect(config.seed).toBe(false);
    expect(config.logRequests).toBe(true);
  });

  it('allows an explicit production request-log kill switch', () => {
    expect(parseConfig({ ...productionEnvironment, LOG_REQUESTS: 'false' }).logRequests).toBe(false);
  });

  it('accepts HTTPS only with Secure cookies and a trusted proxy', () => {
    const config = parseConfig({
      ...productionEnvironment,
      PUBLIC_ORIGIN: 'https://collab.example.com',
      SESSION_COOKIE_SECURE: 'true',
    });

    expect(config.publicProtocol).toBe('https');
    expect(config.sessionCookieSecure).toBe(true);
  });

  it.each([
    [{ ...productionEnvironment, PUBLIC_ORIGIN: 'https://collab.example.com' }, 'SESSION_COOKIE_SECURE'],
    [{ ...productionEnvironment, PUBLIC_ORIGIN: 'https://collab.example.com', TRUST_PROXY_HOPS: '0' }, 'TRUST_PROXY_HOPS'],
    [{ ...productionEnvironment, SESSION_COOKIE_SECURE: 'true' }, 'SESSION_COOKIE_SECURE'],
    [{ ...productionEnvironment, PUBLIC_ORIGIN: 'https://collab.example.com/path' }, 'PUBLIC_ORIGIN'],
    [{ ...productionEnvironment, IDEMPOTENCY_ENCRYPTION_KEY: 'weak' }, 'IDEMPOTENCY_ENCRYPTION_KEY'],
    [{ ...productionEnvironment, RATE_LIMIT_HMAC_KEY: 'weak' }, 'RATE_LIMIT_HMAC_KEY'],
    [{ ...productionEnvironment, RATE_LIMIT_HMAC_KEY: productionEnvironment.IDEMPOTENCY_ENCRYPTION_KEY }, 'RATE_LIMIT_HMAC_KEY'],
    [{ ...productionEnvironment, SEED: 'true' }, 'SEED'],
  ])('rejects an unsafe deployment contract mentioning %s', (environment, expectedVariable) => {
    expect(() => parseConfig(environment)).toThrow(expectedVariable);
  });

  it('reports all missing production-critical variables without echoing secrets', () => {
    expect(() => parseConfig({ NODE_ENV: 'production' })).toThrow(/DATABASE_URL/);
    expect(() => parseConfig({ NODE_ENV: 'production' })).toThrow(/PUBLIC_ORIGIN/);
    expect(() => parseConfig({ NODE_ENV: 'production' })).toThrow(/BOOTSTRAP_TOKEN/);
    expect(() => parseConfig({ NODE_ENV: 'production' })).toThrow(/IDEMPOTENCY_ENCRYPTION_KEY/);
    expect(() => parseConfig({ NODE_ENV: 'production' })).toThrow(/RATE_LIMIT_HMAC_KEY/);
  });
});
